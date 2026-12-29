import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';

const run = promisify(execFile);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const doctorSchema = z.object({
  connected: z.boolean(), bridgeVersion: z.string().nullable(),
  versionMatch: z.boolean().nullable(), resultChannel: z.boolean().nullable(),
});
const sessionSchema = z.object({
  sessionId: id, status: z.string(), origin: z.string(), headless: z.boolean(),
});
const documentSchema = z.object({ uuid: id, documentType: z.number().int() });
const layerId = z.number().int().positive();
const mm = z.number().finite().refine(v => Number.isFinite(v/0.0254));
const point = z.tuple([mm,mm]);
const scopeIds = z.array(z.string().min(1)).min(1).optional();
const silkPatch = z.object({
  allowedAttributeIds:scopeIds,allowedComponentIds:scopeIds,save:z.boolean().default(false),
  updates:z.array(z.object({id:z.string().min(1),x:mm,y:mm,rotation:z.number().finite(),
    alignMode:z.number().int().min(1).max(9).optional(),mirror:z.boolean().optional(),
    fontSize:mm.refine(n => n > 0).optional(),lineWidth:mm.refine(n => n > 0).optional()}).strict()).min(1),
}).strict().refine(p => p.allowedAttributeIds || p.allowedComponentIds);
const patchSchema = z.object({
  allowedNets:z.array(z.string().min(1)).min(1),allowedLayers:z.array(layerId).min(1),
  allowViaChanges:z.boolean().default(false),deleteViaIds:z.array(z.string().min(1)).default([]),
  addVias:z.array(z.object({net:z.string().min(1),x:mm,y:mm,drill:mm.refine(v => v > 0),
    diameter:mm.refine(v => v > 0),viaType:z.literal(0).default(0)}).strict()
    .refine(v => v.diameter > v.drill)).default([]),
  deleteLineIds:z.array(z.string().min(1)).default([]),
  addLines:z.array(z.object({net:z.string().min(1),layer:layerId,start:point,end:point,
    width:mm.refine(v => v > 0)}).strict()).default([]),
  save:z.boolean().default(false),rebuildPours:z.boolean().default(false),
}).strict();

async function execute(args) {
  const binary = process.env.LCEDA_CLI || 'lceda-pro';
  try {
    const result = await run(binary, args, {
      windowsHide: true, timeout: 35000, maxBuffer: 32 * 1024 * 1024, shell: false,
    });
    return result.stdout;
  } catch (err) {
    // Node's default error includes the entire command and possibly board data.
    if (err.code === 'ENOENT') throw Error('CLI_NOT_FOUND: set LCEDA_CLI');
    if (err.killed || err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      throw Error('CLI_TIMEOUT_OR_OUTPUT_LIMIT');
    if (err.stdout) {
      try {
        const result = JSON.parse(err.stdout);
        if (result.ok === false) return err.stdout;
      } catch { /* fall through */ }
    }
    throw Error('CLI_PROCESS_FAILED');
  }
}

// Serialized verbatim into the editor. Never interpolate input or accept JS from MCP.
async function invokeActive(eda, args) {
  const info = () => eda.dmt_SelectControl.getCurrentDocumentInfo();
  const start = await info();
  if (!args.documentUuid) return start ? { uuid: start.uuid, documentType: start.documentType } : null;
  const guard = d => {
    if (d?.documentType !== 3 || d.uuid !== args.documentUuid ||
        d.parentProjectUuid !== start.parentProjectUuid || d.tabId !== start.tabId)
      throw Error('PCB_CHANGED');
  };
  guard(start);
  const attr = eda.pcb_PrimitiveAttribute;
  const fields = ['x','y','rotation','alignMode','fontSize','lineWidth','mirror'];
  const pick = (a,keys) => Object.fromEntries(keys.filter(k => a[k] != null).map(k => [k,a[k]]));
  const attributes = async () => (await attr.getAll()).map(a => {
    const keys = ['primitiveId','parentPrimitiveId','layer','key','value','keyVisible','valueVisible','primitiveLock',...fields];
    return Object.fromEntries(keys.map(k => [k,a[k] ?? a['getState_'+k[0].toUpperCase()+k.slice(1)]?.()]));
  });
  if (args.mode === 'patchSilk' || args.mode === 'undoSilk') {
    const doc = eda.pcb_Document, undo = args.mode === 'undoSilk';
    const all = await attributes(), seen = new Set();
    const updates = args.rows.map(([id,...values]) => ({id,...Object.fromEntries(fields.map((k,i) => [k,values[i]]))}));
    const beforeAttributesMil = updates.map(({id}) => {
      const matches = all.filter(a => a.primitiveId === id), a = matches[0];
      if (matches.length !== 1 || seen.has(id) || a.key !== 'Designator' || a.valueVisible !== true ||
          a.primitiveLock || ![3,4].includes(a.layer) ||
          (args.allowedAttributeIds && !args.allowedAttributeIds.includes(id)) ||
          (args.allowedComponentIds && !args.allowedComponentIds.includes(a.parentPrimitiveId)))
        throw Error('DELETE_TARGET_REJECTED');
      seen.add(id);
      return {id,...pick(a,fields)};
    });
    guard(await info());
    if (undo && typeof doc?.undoLastCommandGroup === 'function' && await doc.undoLastCommandGroup() !== false) {
      guard(await info());
      return {documentUuid:start.uuid,method:'undoLastCommandGroup'};
    }
    if (['beginCommandGroup','commitCommandGroup','rollbackCommandGroup'].some(k => typeof doc?.[k] !== 'function'))
      throw Error('COMMAND_GROUP_UNSUPPORTED');
    const group = await doc.beginCommandGroup('pcbilot-silkscreen-patch');
    const groupId = group?.groupId ?? group;
    if (typeof groupId !== 'string' || !groupId.trim()) throw Error('COMMAND_GROUP_FAILED');
    try {
      for (const u of updates) {
        guard(await info());
        const values = pick(u,fields);
        if (!undo) for (const k of ['x','y','fontSize','lineWidth']) if (k in values) values[k] /= .0254;
        if (await attr.modify(u.id,values) === false) throw Error('ATTRIBUTE_MODIFY_FAILED');
      }
      guard(await info());
      if (await doc.commitCommandGroup(groupId) === false) throw Error('COMMAND_GROUP_COMMIT_FAILED');
    } catch (err) {
      if (await doc.rollbackCommandGroup(groupId) === false) throw Error('ROLLBACK_FAILED');
      throw err;
    }
    guard(await info());
    if (args.save && await doc.save() === false) throw Error('SAVE_FAILED');
    return undo ? {documentUuid:start.uuid,method:'inversePatch'} :
      {documentUuid:start.uuid,beforeAttributesMil,commandGroupId:groupId,updatedCount:seen.size,saved:args.save};
  }
  if (args.mode === 'patchTracks') {
    const lines = eda.pcb_PrimitiveLine;
    const deletedLinesMil = [], createdLineIds = [];
    if (args.deleteLineIds.length) {
      const byId = new Map((await lines.getAll()).map(l => [l.primitiveId,l]));
      for (const id of args.deleteLineIds) {
        const line = byId.get(id);
        if (!line || line.primitiveLock || !args.allowedNets.includes(line.net) ||
            !args.allowedLayers.includes(line.layer)) throw Error('DELETE_TARGET_REJECTED');
        const {net,layer,startX,startY,endX,endY,lineWidth} = line;
        deletedLinesMil.push({net,layer,startX,startY,endX,endY,lineWidth});
      }
      guard(await info());
    }
    const vias = eda.pcb_PrimitiveVia, deletedViasMil = [], createdViaIds = [];
    const viaChanges = args.deleteViaIds.length || args.addVias.length;
    if (args.deleteViaIds.length) {
      const byId = new Map((await vias.getAll()).map(v => [v.primitiveId,v]));
      for (const id of args.deleteViaIds) {
        const v = byId.get(id);
        if (!v || v.primitiveLock || !args.allowedNets.includes(v.net)) throw Error('DELETE_TARGET_REJECTED');
        const {net,x,y,holeDiameter,diameter,viaType,designRuleBlindViaName} = v;
        deletedViasMil.push({net,x,y,holeDiameter,diameter,viaType,designRuleBlindViaName});
        byId.delete(id);
      }
      guard(await info());
    }
    const doc = eda.pcb_Document;
    const affectedLayers = viaChanges ? [...new Set(args.allowedLayers)].sort((a,b) => a-b) :
      [...new Set([...deletedLinesMil,...args.addLines].map(l => l.layer))].sort((a,b) => a-b);
    if (viaChanges && ['beginCommandGroup','commitCommandGroup','rollbackCommandGroup']
      .some(k => typeof doc?.[k] !== 'function')) throw Error('COMMAND_GROUP_UNSUPPORTED');
    if (args.rebuildPours && (typeof eda.pcb_PrimitivePour?.rebuildCopperRegionsByLayer !== 'function' ||
        ['beginCommandGroup','commitCommandGroup','rollbackCommandGroup'].some(k => typeof doc?.[k] !== 'function')))
      throw Error('POUR_REBUILD_UNSUPPORTED');
    let groupId, rebuiltPouredCount;
    if (typeof doc?.beginCommandGroup === 'function') {
      const grp = await doc.beginCommandGroup('pcbilot-track-patch');
      groupId = grp?.groupId;
      if (typeof groupId !== 'string' || !groupId.trim()) throw Error('COMMAND_GROUP_FAILED');
    }
    try {
      if (args.deleteLineIds.length) {
        guard(await info());
        if (await lines.delete(args.deleteLineIds) === false) throw Error('DELETE_FAILED');
      }
      if (args.deleteViaIds.length) {
        guard(await info());
        if (await vias.delete(args.deleteViaIds) === false) throw Error('DELETE_FAILED');
      }
      for (const v of args.addVias) {
        guard(await info());
        const via = await vias.create(v.net,v.xMil,v.yMil,v.drillMil,v.diameterMil,0,null,null,false);
        const id = via?.primitiveId ?? via?.getState_PrimitiveId?.();
        if (!id) throw Error('CREATE_FAILED');
        createdViaIds.push(id);
      }
      for (const l of args.addLines) {
        guard(await info());
        const line = await lines.create(l.net,l.layer,l.startXMil,l.startYMil,l.endXMil,l.endYMil,l.widthMil,false);
        const id = line?.primitiveId ?? line?.getState_PrimitiveId?.();
        if (!id) throw Error('CREATE_FAILED');
        createdLineIds.push(id);
      }
      if (args.rebuildPours) {
        guard(await info());
        const rebuilt = affectedLayers.length ? await eda.pcb_PrimitivePour.rebuildCopperRegionsByLayer(affectedLayers) : [];
        rebuiltPouredCount = Array.isArray(rebuilt) ? rebuilt.length : 0;
      }
      if (groupId) {
        guard(await info());
        if (await doc.commitCommandGroup(groupId) === false) throw Error('COMMAND_GROUP_COMMIT_FAILED');
      }
    } catch (err) {
      if (groupId) {
        try {
          const rolledBack = await doc.rollbackCommandGroup?.(groupId);
          // Native copper rebuilds are outside the command group's undo history.
          if (rolledBack !== false && rebuiltPouredCount !== undefined && affectedLayers.length) {
            guard(await info());
            await eda.pcb_PrimitivePour.rebuildCopperRegionsByLayer(affectedLayers);
          }
        } catch { /* preserve original failure */ }
      }
      throw err;
    }
    if (args.save === true) {
      guard(await info());
      await eda.pcb_Document.save();
    }
    guard(await info());
    return {documentUuid:start.uuid,deletedCount:args.deleteLineIds.length,createdLineIds,
      ...(viaChanges ? {deletedViaCount:args.deleteViaIds.length,createdViaIds,deletedViasMil} : {}),
      deletedLinesMil,commandGroupId:groupId ?? null,saved:args.save,
      ...(args.rebuildPours ? {rebuiltPourLayers:affectedLayers,rebuiltPouredCount} : {})};
  }
  if (args.mode === 'undoPatch') {
    const {createdLineIds:ids,deletedLinesMil:deleted} = args;
    const {createdViaIds:viaIds = [],deletedViasMil:oldVias = []} = args;
    const native = typeof eda.pcb_Document?.undoLastCommandGroup === 'function';
    const layers = Array.isArray(args.rebuiltPourLayers) ? args.rebuiltPourLayers : [];
    if (layers.length && (!native || typeof eda.pcb_PrimitivePour?.rebuildCopperRegionsByLayer !== 'function'))
      throw Error('UNDO_UNSUPPORTED');
    if (native) {
      if (await eda.pcb_Document.undoLastCommandGroup() === false) throw Error('UNDO_FAILED');
    } else {
      if (!Array.isArray(ids) || !Array.isArray(deleted) || !Array.isArray(viaIds) || !Array.isArray(oldVias) ||
          !(ids.length || deleted.length || viaIds.length || oldVias.length) ||
          viaIds.some(id => typeof id !== 'string' || !id) ||
          oldVias.some(v => !v?.net || ![v.x,v.y,v.holeDiameter,v.diameter].every(Number.isFinite) ||
            !(v.diameter > v.holeDiameter && v.holeDiameter > 0)) ||
          ids.some(id => typeof id !== 'string' || !id) ||
          deleted.some(l => !l?.net || !Number.isInteger(l.layer) || !(l.lineWidth > 0) ||
            ![l.startX,l.startY,l.endX,l.endY,l.lineWidth].every(Number.isFinite))) throw Error('UNDO_UNSUPPORTED');
      const lines = eda.pcb_PrimitiveLine;
      if (ids.length && await lines.delete(ids) === false) throw Error('DELETE_FAILED');
      const vias = eda.pcb_PrimitiveVia;
      if (viaIds.length) {
        guard(await info());
        if (await vias.delete(viaIds) === false) throw Error('DELETE_FAILED');
      }
      for (const v of oldVias) {
        guard(await info());
        if (!await vias.create(v.net,v.x,v.y,v.holeDiameter,v.diameter,v.viaType ?? 0,
          v.designRuleBlindViaName ?? null,null,false)) throw Error('CREATE_FAILED');
      }
      for (const l of deleted) {
        guard(await info());
        const line = await lines.create(l.net,l.layer,l.startX,l.startY,l.endX,l.endY,l.lineWidth,false);
        if (!line) throw Error('CREATE_FAILED');
      }
    }
    if (layers.length) {
      guard(await info());
      await eda.pcb_PrimitivePour.rebuildCopperRegionsByLayer(layers);
    }
    guard(await info());
    return {documentUuid:start.uuid,method:native ? 'undoLastCommandGroup' : 'inversePatch'};
  }
  if (args.mode === 'saveDocument') {
    if (await eda.pcb_Document.save() === false) throw Error('SAVE_FAILED');
    guard(await info());
    return {documentUuid:start.uuid,saved:true};
  }
  if (args.mode === 'drc') {
    if (typeof eda.pcb_Drc?.checkDetailed !== 'function') throw Error('DRC_UNSUPPORTED');
    const res = await eda.pcb_Drc.checkDetailed({includeGroups:true});
    guard(await info());
    return {documentUuid:start.uuid,state:res?.state,totalCount:res?.totalCount,failedItems:res?.failedItems,
      groups:Array.isArray(res?.groups) ? res.groups : [],
      violations:Array.isArray(res?.violations) ? res.violations : []};
  }
  const board = { rawUnits: 'mil', copperLayers: await eda.pcb_Layer.getTheNumberOfCopperLayers() };
  if (typeof attr?.getAll === 'function') board.attributes = (await attributes())
    .filter(a => ['Designator','Value'].includes(a.key) || [3,4].includes(a.layer))
    .sort((a,b) => a.primitiveId < b.primitiveId ? -1 : a.primitiveId > b.primitiveId ? 1 : 0);
  if (typeof eda.pcb_Layer?.getStackup === 'function') board.stackup = await eda.pcb_Layer.getStackup();
  const drc = eda.pcb_Drc;
  if (typeof drc?.getCurrentRuleConfiguration === 'function') board.designRulesRaw = {
    ruleConfig:await drc.getCurrentRuleConfiguration(),
    netRules:typeof drc.getNetRules === 'function' ? await drc.getNetRules() : [],
    netByNetRules:typeof drc.getNetByNetRules === 'function' ? await drc.getNetByNetRules() : null,
  };
  if (typeof eda.pcb_Layer.getAllLayers === 'function') {
    const layers = await eda.pcb_Layer.getAllLayers();
    const ids = layers.filter(l => l && l.layerStatus !== 0 && (l.type === 'SIGNAL' || l.type === 'PLANE') &&
      Number.isInteger(l.id) && l.id > 0).map(l => l.id);
    if (ids.length) board.copperLayerIds = [...new Set(ids)].sort((a,b) => a-b);
  }
  for (const [key, name] of Object.entries({
    lines: 'Line', vias: 'Via', pads: 'Pad', arcs: 'Arc', polylines: 'Polyline',
    pours: 'Pour', fills: 'Fill', regions: 'Region',
  })) board[key] = await eda['pcb_Primitive' + name].getAll();
  if (typeof eda.pcb_PrimitivePoured?.getAll === 'function') {
    // Strict complex paths use 10 mil canvas units. Sweep and rotation are degrees.
    function ringMil(ring) {
      if (!Array.isArray(ring)) return ring;
      const [kind,x,y,w,h,rot,round] = ring;
      if (kind === 'R') return ['R',x*10,y*10,w*10,h*10,rot ?? 0,(round ?? 0)*10];
      if (kind === 'CIRCLE') return ['CIRCLE',x*10,y*10,w*10];
      return ring.map((v,i) => typeof v === 'number' && ring[i-1] !== 'ARC' && ring[i-1] !== 'CARC' ? v*10 : v);
    }
    board.poured = (await eda.pcb_PrimitivePoured.getAll()).map(p => ({
      primitiveId:p.primitiveId ?? p.getState_PrimitiveId(),
      pourPrimitiveId:p.pourPrimitiveId ?? p.getState_PourPrimitiveId(),
      layer:p.layer ?? p.getState_Layer(),
      fills:(p.pourFills ?? p.getState_PourFills?.() ?? []).map(f => ({
        id:String(f.id ?? ''),fill:Boolean(f.fill),lineWidth:Number(f.lineWidth ?? 0)*10,
        rings:f.path?.getSourceStrictComplex?.()?.map(ringMil) ?? (Array.isArray(f.rings) ? f.rings : []),
      })),
    }));
  }
  const nets = await eda.pcb_Net.getAllNetsName();
  const components = [];
  const all = await eda.pcb_PrimitiveComponent.getAll();
  async function readComponent(c) {
    const primitiveId = c.getState_PrimitiveId();
    const pins = await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId);
    return {
      primitiveId, designator: c.getState_Designator(), layer: c.getState_Layer(),
      xMm: c.getState_X() * 0.0254, yMm: c.getState_Y() * 0.0254,
      rotation: c.getState_Rotation(), locked: c.getState_PrimitiveLock(),
      pinsRawMil: pins.map(p => ({ primitiveId: p.getState_PrimitiveId() })),
    };
  }
  for (let i = 0; i < all.length; i += 32) {
    components.push(...await Promise.all(all.slice(i, i + 32).map(readComponent)));
  }
  guard(await info());
  return { documentUuid: start.uuid, board, nets, components };
}

export function officialCli(runCommand = execute) {
  async function command(...args) {
    const stdout = await runCommand(args);
    let result;
    try { result = JSON.parse(stdout.trim()); }
    catch { throw Error('CLI_INVALID_JSON'); }
    if (result?.ok !== true || !Object.hasOwn(result, 'value')) {
      const code = result?.error?.code;
      throw Error('CLI_FAILURE: ' + (/^[A-Z0-9_]+$/.test(code) ? code : 'INVALID_RESPONSE'));
    }
    return result.value;
  }
  const doctor = async () => doctorSchema.parse(await command('doctor'));
  const sessions = async () => z.array(sessionSchema).parse(await command('session', 'list'))
    .filter(s => s.status === 'alive');
  async function invoke(sessionId, args) {
    id.parse(sessionId);
    const health = await doctor();
    if (!health.connected || health.versionMatch !== true || health.resultChannel !== true)
      throw Error('CLI_NOT_READY');
    if (!(await sessions()).some(s => s.sessionId === sessionId)) throw Error('SESSION_NOT_ALIVE');
    return command('invoke', '--session', sessionId, '--timeout', '30000',
      '--code', 'return (' + invokeActive.toString() + ')(eda, __CLI__.args)', '--args', JSON.stringify(args));
  }
  // Avoid Windows command-line overflow on full-board attribute batches.
  const silkRows = updates => updates.map(a => [a.id,a.x,a.y,a.rotation,a.alignMode,a.fontSize,a.lineWidth,a.mirror]);
  return {
    doctor, sessions,
    async applySilkscreenPatch(sessionId,documentUuid,patch) {
      id.parse(documentUuid);
      const {updates,...scope} = silkPatch.parse(patch);
      const result = await invoke(sessionId,{documentUuid,mode:'patchSilk',...scope,rows:silkRows(updates)});
      if (result?.documentUuid !== documentUuid) throw Error('PCB_MISMATCH');
      return result;
    },
    async undoSilkscreenPatch(sessionId,documentUuid,{documentUuid:source,beforeAttributesMil:updates}) {
      id.parse(documentUuid);
      if (source !== documentUuid || !updates?.length) throw Error('PCB_MISMATCH');
      const result = await invoke(sessionId,{documentUuid,mode:'undoSilk',rows:silkRows(updates)});
      if (result?.documentUuid !== documentUuid) throw Error('PCB_MISMATCH');
      return result;
    },
    async applyTrackPatch(sessionId,documentUuid,patch) {
      id.parse(documentUuid);
      const data = patchSchema.parse(patch);
      const viaChanges = data.deleteViaIds.length || data.addVias.length;
      if (!(data.deleteLineIds.length || data.addLines.length || viaChanges) ||
          (viaChanges && !data.allowViaChanges) || data.addVias.some(v => !data.allowedNets.includes(v.net)) ||
          data.addLines.some(l => !data.allowedNets.includes(l.net) || !data.allowedLayers.includes(l.layer) ||
            (l.start[0] === l.end[0] && l.start[1] === l.end[1]))) throw Error('PATCH_OUT_OF_SCOPE');
      const addLines = data.addLines.map(({net,layer,start,end,width}) => ({net,layer,
        startXMil:start[0]/0.0254,startYMil:start[1]/0.0254,endXMil:end[0]/0.0254,endYMil:end[1]/0.0254,
        widthMil:width/0.0254}));
      const addVias = data.addVias.map(({net,x,y,drill,diameter}) => ({net,xMil:x/0.0254,yMil:y/0.0254,
        drillMil:drill/0.0254,diameterMil:diameter/0.0254}));
      const result = await invoke(sessionId,{documentUuid,mode:'patchTracks',...data,addLines,addVias});
      if (result?.documentUuid !== documentUuid) throw Error('PCB_MISMATCH');
      return result;
    },
    async undoTrackPatch(sessionId,documentUuid,patchResult = {}) {
      id.parse(documentUuid);
      const {createdLineIds,deletedLinesMil,createdViaIds,deletedViasMil} = patchResult;
      const result = await invoke(sessionId,{documentUuid,mode:'undoPatch',createdLineIds,deletedLinesMil,createdViaIds,deletedViasMil,
        rebuiltPourLayers:patchResult.rebuiltPourLayers});
      if (result?.documentUuid !== documentUuid) throw Error('PCB_MISMATCH');
      return result;
    },
    async saveDocument(sessionId,documentUuid) {
      id.parse(documentUuid);
      const result = await invoke(sessionId,{documentUuid,mode:'saveDocument'});
      if (result?.documentUuid !== documentUuid) throw Error('PCB_MISMATCH');
      return result;
    },
    async document(sessionId) {
      return documentSchema.nullable().parse(await invoke(sessionId, {}));
    },
    async drc(sessionId, documentUuid) {
      id.parse(documentUuid);
      const result = await invoke(sessionId,{documentUuid,mode:'drc'});
      if (result?.documentUuid !== documentUuid) throw Error('PCB_MISMATCH');
      if (!['passed','failed'].includes(result.state) || result.failedItems !== 0) throw Error('DRC_INCOMPLETE');
      const {totalCount,groups,violations} = z.object({
        totalCount:z.number().int().nonnegative(),
        groups:z.array(z.object({name:z.unknown(),count:z.coerce.number().int().nonnegative().default(0)})),
        violations:z.array(z.union([z.string(),z.record(z.unknown())])),
      }).parse(result);
      return {documentUuid,state:result.state,total:totalCount,
        groups:groups.map(g => ({name:String(g.name ?? ''),count:g.count}))
          .sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
        items:violations.map(v => typeof v === 'string' ? v :
          String(v.ruleName ?? v.type ?? v.name ?? 'drc') + ': ' +
          String(v.message ?? v.description ?? v.detail ?? JSON.stringify(v))).sort().slice(0,200),
        itemsTruncated:violations.length > 200};
    },
    async snapshot(sessionId, documentUuid) {
      id.parse(documentUuid);
      const result = await invoke(sessionId, { documentUuid });
      if (result?.documentUuid !== documentUuid || !result.board) throw Error('PCB_MISMATCH');
      return result;
    },
  };
}
