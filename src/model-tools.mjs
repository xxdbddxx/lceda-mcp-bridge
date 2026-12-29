import { planSilkscreenPlacement,executeSilkscreenEdit } from './core/silkscreen.mjs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { boardModel, modelPage, sections } from './core/board.mjs';
import { analyzeTopology } from './core/topology.mjs';
import { analyzePhysics, physicsOptions } from './core/physics.mjs';
import { auditCircuitSemantics, circuitOptions } from './core/circuit.mjs';
import { evaluateRules, ruleIds } from './core/rules.mjs';
import { planTrackRepairs } from './core/repair.mjs';
import { executeTrackEdit,throughVia } from './core/edit-executor.mjs';
import { createEditPlan, verifyEditOutcome } from './core/edit-guard.mjs';
import { bridgeSnapshot } from './adapters/bridge.mjs';
import { officialCli } from './adapters/official-cli.mjs';

export function registerModelTools(server, bridgeCall, cli = officialCli()) {
  let saved;
  let savedPlan;
  const sessionId = z.string().min(1);
  function register(name, description, inputSchema, fn, idempotentHint = true, destructiveHint = false) {
    server.registerTool(name, { description, inputSchema,
      annotations:{ readOnlyHint:!destructiveHint, destructiveHint, idempotentHint, openWorldHint:false } },
    async args => {
      try {
        return { content:[{type:'text', text:JSON.stringify(await fn(args))}] };
      } catch (e) {
        const message = e instanceof z.ZodError ? 'INVALID_SNAPSHOT_OR_ARGUMENT: ' +
          e.issues.slice(0,3).map(i => i.path.join('.')).join(', ') : e.message;
        return {isError:true,content:[{type:'text',text:message}]};
      }
    });
  }
  register('eda_cli_status','检查官方桌面 CLI 和活动会话，不展示标题或工程路径。',{},async () => {
    const health = await cli.doctor();
    return { ...health, sessions:health.connected ? await cli.sessions() : [] };
  });
  register('eda_cli_document','读取指定官方会话的当前文档标识，未打开文档返回 null。',
    {sessionId}, args => cli.document(args.sessionId));
  register('pcb_model_capture','从指定数据源采集当前 PCB 的只读快照并返回摘要。替换本进程上次模型，不会保存或打开工程。',
    {source:z.enum(['cli','bridge']), sessionId:sessionId.optional(), documentUuid:z.string().min(1)},
    async args => {
      if ((args.source === 'cli') !== (args.sessionId !== undefined)) throw Error('SESSION_SOURCE_MISMATCH');
      const raw = args.source === 'cli'
        ? await cli.snapshot(args.sessionId,args.documentUuid)
        : await bridgeSnapshot(bridgeCall,args.documentUuid);
      const model = boardModel(raw);
      const handle = randomUUID();
      saved = {handle, model};
      return {handle, source:args.source, ...modelPage(model)};
    }, false);
  function frozen({handle,documentUuid}) {
    if (!saved || saved.handle !== handle || saved.model.documentUuid !== documentUuid)
      throw Error('STALE_OR_MISMATCHED_MODEL');
    return saved.model;
  }
  const page = {handle:z.string().uuid(),documentUuid:z.string().min(1),
    offset:z.number().int().nonnegative().default(0),limit:z.number().int().min(1).max(100).default(20)};
  const layer = z.number().int().positive();
  register('pcb_edit_plan_create','基于冻结模型创建只读改版计划，替换上次计划。仅记录备份信息，可选采集原生 DRC 基线。',
    {handle:page.handle,documentUuid:page.documentUuid,allowedNets:z.array(z.string().min(1)).min(1),
      allowedLayers:z.array(layer).min(1).optional(),allowViaChanges:z.boolean().default(false),
      requireBackup:z.boolean().default(true),backupPath:z.string().min(1).optional(),
      backupSha256:z.string().regex(/^[a-f\d]{64}$/i).optional(),sessionId:sessionId.optional(),
      includeNativeDrc:z.boolean().default(false)},
    async args => {
      const model = frozen(args);
      if (args.includeNativeDrc && !args.sessionId) throw Error('SESSION_REQUIRED_FOR_DRC');
      const {allowedNets,allowedLayers,allowViaChanges,requireBackup,backupPath,backupSha256} = args;
      const plan = createEditPlan(model,{allowedNets,allowedLayers,allowViaChanges,requireBackup,backupPath,backupSha256});
      const beforeDrc = args.includeNativeDrc ? await cli.drc(args.sessionId,args.documentUuid) : undefined;
      const planHandle = randomUUID();
      savedPlan = {handle:planHandle,plan,beforeDrc};
      const {schema,documentUuid,beforeFingerprint,backup,scope,baseline} = plan;
      return {planHandle,schema,documentUuid,beforeFingerprint,backup,scope,
        baseline:{topologySummary:baseline.topologySummary,rulesSummary:baseline.rulesSummary,drcTotal:beforeDrc?.total ?? null}};
    }, false);
  register('pcb_edit_plan_verify','对照改版计划验证新冻结模型，可选复查原生 DRC。仅报告结果，不执行修改或回滚。',
    {planHandle:z.string().uuid(),afterHandle:z.string().uuid(),documentUuid:page.documentUuid,
      allowPouredLayers:z.array(layer).optional(),
      sessionId:sessionId.optional(),runNativeDrc:z.boolean().default(false)},
    async args => {
      if (!savedPlan || savedPlan.handle !== args.planHandle || savedPlan.plan.documentUuid !== args.documentUuid)
        throw Error('STALE_OR_MISMATCHED_PLAN');
      const {plan,beforeDrc} = savedPlan;
      const afterModel = frozen({handle:args.afterHandle,documentUuid:args.documentUuid});
      const {allowPouredLayers} = args;
      if (!args.runNativeDrc) return verifyEditOutcome(plan,afterModel,{allowPouredLayers});
      if (!beforeDrc || !args.sessionId) throw Error('DRC_BASELINE_OR_SESSION_REQUIRED');
      const afterDrc = await cli.drc(args.sessionId,args.documentUuid);
      return verifyEditOutcome(plan,afterModel,{allowPouredLayers,beforeDrc:{total:beforeDrc.total,items:beforeDrc.items},
        afterDrc:{total:afterDrc.total,items:afterDrc.items}});
    });
  const analysis = {...page,copperLayerIds:z.array(layer).min(1).optional(),multiLayerId:layer.optional(),
    toleranceMm:z.number().finite().nonnegative().optional(),net:z.string().min(1).optional()};
  const threshold = z.number().finite().positive().optional();
  const minNetWidthsMm = z.record(z.string(),z.union([z.number().finite().positive(),
        z.object({minWidthMm:z.number().finite().positive(),maxNeckdownMm:threshold}).strict()])).optional();
  const ids = z.array(z.string()).optional();
  let silkPlan;
  const clearance = z.number().finite().nonnegative().optional();
  register('pcb_silkscreen_plan','核查冻结模型的可见位号并生成就近避障方案，不写入画布。',
    {handle:page.handle,documentUuid:page.documentUuid,allowedAttributeIds:ids,allowedComponentIds:ids,
      targetFontSizeMm:threshold,targetLineWidthMm:threshold,padClearanceMm:clearance,drillClearanceMm:clearance,
      edgeClearanceMm:clearance,textClearanceMm:clearance,maxAdjacencyMm:threshold,ambiguityMarginMm:clearance},
    ({handle,documentUuid,...options}) => {
      const model = frozen({handle,documentUuid}), plan = planSilkscreenPlacement(model,options), planHandle = randomUUID();
      silkPlan = {model,plan,planHandle};
      return {planHandle,...plan};
    },false);
  register('pcb_silkscreen_apply','预览位号方案。仅 apply=true 写入，回读核验通过后按需保存。',
    {planHandle:page.handle,documentUuid:page.documentUuid,sessionId:sessionId.optional(),
      apply:z.boolean().default(false),save:z.boolean().default(false),autoRollback:z.boolean().default(true),
      runNativeDrc:z.boolean().default(false)},
    async ({planHandle,documentUuid,sessionId,apply,save,autoRollback,runNativeDrc}) => {
      if (!silkPlan || silkPlan.planHandle !== planHandle || silkPlan.plan.documentUuid !== documentUuid)
        throw Error('STALE_OR_MISMATCHED_PLAN');
      if (apply && !sessionId) throw Error('SESSION_REQUIRED_FOR_APPLY');
      let after;
      const result = await executeSilkscreenEdit({...silkPlan,apply,save,autoRollback,runNativeDrc,
        readSnapshot:async () => (after = boardModel(await cli.snapshot(sessionId,documentUuid))),
        applyPatch:p => cli.applySilkscreenPatch(sessionId,documentUuid,p),
        rollbackPatch:r => cli.undoSilkscreenPatch(sessionId,documentUuid,r),
        saveDocument:() => cli.saveDocument(sessionId,documentUuid),
        readDrc:() => cli.drc(sessionId,documentUuid)});
      if (result.status === 'PASS' || result.rollbackVerified) {
        saved = {handle:randomUUID(),model:after};
        result.afterHandle = saved.handle;
      }
      return result;
    },false,true);
  const exceptions = z.object({exemptNets:ids,thermalPadIds:ids,exemptViaIds:ids}).strict().optional();
  register('pcb_repair_plan','基于冻结模型规划修线，返回毫米单位的候选补丁，不写入画布。',
    {handle:page.handle,documentUuid:page.documentUuid,allowedNets:z.array(z.string().min(1)).optional(),
      relocateViaInPad:z.boolean().default(false),allowLayerJump:z.boolean().default(false),
      repairNeckdowns:z.boolean().default(false),rebuildPours:z.boolean().default(false),minNetWidthsMm,
      clearanceMm:threshold,chamferMm:z.number().finite().nonnegative().optional(),maxChamferMm:threshold,exceptions},
    args => planTrackRepairs(frozen(args),{allowedNets:args.allowedNets,clearanceMm:args.clearanceMm,
      relocateViaInPad:args.relocateViaInPad,allowLayerJump:args.allowLayerJump,
      repairNeckdowns:args.repairNeckdowns,rebuildPours:args.rebuildPours,chamferMm:args.chamferMm,
      ruleOptions:{minNetWidthsMm:args.minNetWidthsMm,maxChamferMm:args.maxChamferMm,exceptions:args.exceptions}}));
  const point = z.tuple([z.number().finite(),z.number().finite()]);
  register('pcb_track_edit_apply','按改版计划预览毫米走线补丁。仅 apply=true 写入指定 CLI 会话，默认不保存。',
    {planHandle:page.handle,documentUuid:page.documentUuid,sessionId:sessionId.optional(),
      patch:z.object({deleteViaIds:z.array(z.string().min(1)).optional(),addVias:z.array(throughVia).optional(),
        deleteLineIds:z.array(z.string().min(1)).default([]),addLines:z.array(z.object({
        net:z.string().min(1),layer,start:point,end:point,width:z.number().finite().positive()}).strict()).default([])}).strict(),
      apply:z.boolean().default(false),save:z.boolean().default(false),autoRollback:z.boolean().default(true),
      runNativeDrc:z.boolean().default(false),rebuildPours:z.boolean().default(false)},
    async ({planHandle,documentUuid,sessionId,patch,apply,save,autoRollback,runNativeDrc,rebuildPours}) => {
      if (!savedPlan || savedPlan.handle !== planHandle || savedPlan.plan.documentUuid !== documentUuid)
        throw Error('STALE_OR_MISMATCHED_PLAN');
      const {plan,beforeDrc} = savedPlan;
      if (apply !== true) return executeTrackEdit({plan,patch,apply:false,rebuildPours});
      if (!sessionId) throw Error('SESSION_REQUIRED_FOR_APPLY');
      let model;
      const result = await executeTrackEdit({plan,patch,apply,save,autoRollback,runNativeDrc,beforeDrc,rebuildPours,
        readSnapshot:async () => (model = boardModel(await cli.snapshot(sessionId,documentUuid))),
        applyPatch:p => cli.applyTrackPatch(sessionId,documentUuid,p),
        rollbackPatch:r => cli.undoTrackPatch(sessionId,documentUuid,r),
        saveDocument:() => cli.saveDocument(sessionId,documentUuid),
        readDrc:() => cli.drc(sessionId,documentUuid)});
      if (!result.applied || result.status === 'DISK_RESTORE_REQUIRED') return result;
      saved = {handle:randomUUID(),model};
      return {...result,afterHandle:saved.handle};
    }, false, true);
  function paginate(rows,{offset = 0,limit = 20}) {
    const items = rows.slice(offset,offset+limit);
    const end = offset+items.length;
    return {items,offset,limit,next:end < rows.length ? end : null};
  }
  function coverageSummary({complete,unknownReasons,opaquePrimitives}) {
    return {complete,unknownReasons,opaqueCount:opaquePrimitives.length};
  }
  register('pcb_model_circuit','核查冻结模型的 RC 滤波电容支线与 Kelvin 采样共用功率路径。',
    {handle:page.handle,documentUuid:page.documentUuid,...circuitOptions.shape},
    ({handle,documentUuid,...options}) => auditCircuitSemantics(frozen({handle,documentUuid}),options));
  register('pcb_model_physics','核算冻结模型的阻抗和载流，检查回流连续性及去耦回路。',
    {handle:page.handle,documentUuid:page.documentUuid,...physicsOptions.shape},
    args => analyzePhysics(frozen(args),args));
  register('pcb_model_page','按句柄和文档 UUID 分页读取冻结的模型，不会自动刷新。注意原始几何单位 mil。',
    {...page,section:z.enum(sections)},args => modelPage(frozen(args),args));
  register('pcb_model_topology','分析冻结快照的网络连通性与覆盖缺口，按网名和状态分页。',
    {...analysis,status:z.enum(['empty','single_node','connected','disconnected','unknown']).optional()},
    args => {
      const {nets,coverage,...result} = analyzeTopology(frozen(args),args);
      const rows = nets.filter(n => (args.net === undefined || n.name === args.net) &&
        (args.status === undefined || n.status === args.status));
      const {items,...paging} = paginate(rows,args);
      const opaque = coverage.opaquePrimitives;
      return {...result,coverage:{...coverageSummary(coverage),opaquePrimitives:opaque.slice(0,50),
        opaqueTruncated:opaque.length > 50},totalNets:rows.length,...paging,nets:items};
    });
  register('pcb_model_rules','对冻结快照执行走线与制造规则检查，分页返回命中项及豁免记录。',
    {...analysis,maxChamferMm:threshold,staircaseMinSegments:z.number().int().min(2).optional(),
      staircaseMaxSegmentMm:threshold,detourMinExcessMm:threshold,
      exceptions,
      minDrillClearanceMm:z.number().finite().nonnegative().optional(),
      sameNetMinDrillClearanceMm:z.number().finite().nonnegative().optional(),
      minClearanceMm:z.number().finite().nonnegative().optional(),
      netClearancesMm:z.record(z.string(),z.number().finite().positive()).optional(),
      maxNeckdownLengthMm:threshold,neckdownRatio:z.number().finite().gt(1).optional(),
      minNetWidthsMm,
      ruleId:z.enum(ruleIds).optional(),
      category:z.enum(['style','manufacturing']).optional()},
    args => {
      const {findings,exempted,topologyCoverage,...result} = evaluateRules(frozen(args),args);
      const allowed = new Set(result.rulesEvaluated.filter(r =>
        (args.ruleId === undefined || r.ruleId === args.ruleId) &&
        (args.category === undefined || r.category === args.category)).map(r => r.ruleId));
      const matches = f => allowed.has(f.ruleId) && (args.net === undefined || f.net === args.net);
      const rows = findings.filter(matches), exemptions = exempted.filter(matches);
      const {items,...paging} = paginate(rows,args);
      return {...result,topologyCoverage:coverageSummary(topologyCoverage),totalFindings:rows.length,
        ...paging,findings:items,exempted:exemptions.slice(0,50),exemptedTotal:exemptions.length,
        exemptedTruncated:exemptions.length > 50};
    });
}
