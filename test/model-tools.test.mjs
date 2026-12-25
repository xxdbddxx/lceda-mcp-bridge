import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { registerModelTools } from '../src/model-tools.mjs';

const doc = {documentUuid:'pcb'};

test('circuit is bound to frozen handle and document',async () => {
  const {call,cli}=setup();
  const {handle}=await call('pcb_model_capture',{...doc,source:'cli',sessionId:'s'});
  cli.snapshot=() => assert.fail('unexpected refresh');
  const run=options => call('pcb_model_circuit',{...doc,handle,...options});
  assert.deepEqual(await run({maxFilterStubMm:0}),{schema:'lceda.circuit/v1',documentUuid:'pcb',findings:[]});
  await assert.rejects(run({documentUuid:'wrong'}),/MISMATCHED/);
  await assert.rejects(run({maxKelvinTapOffsetMm:-1}));
});

function setup() {
  const tools = new Map();
  const raw = { ...doc,nets:['A','B'],components:[],board:{rawUnits:'mil',copperLayers:2,
    lines:[],pads:[],vias:[],arcs:[],polylines:[],pours:[],regions:[],fills:[]} };
  const server = {registerTool:(name,meta,fn) => tools.set(name,args => fn(z.object(meta.inputSchema).parse(args)))};
  const cli = {snapshot:async () => raw, doctor:async () => ({connected:false})};
  const bridge = async method => ({
    document:{document:{uuid:'pcb',documentType:3}}, board_geometry:raw.board,
    routing_geometry:raw.board,nets:raw.nets,layout_geometry:{offset:0,total:0,components:[]},
  })[method];
  registerModelTools(server,bridge,cli);
  return { raw, cli, call:async (name,args) => {
    const value = await tools.get(name)(args);
    if (value.isError) throw Error(value.content[0].text);
    return JSON.parse(value.content[0].text);
  }};
}
test('physics reads only the bound frozen snapshot and forwards analysis options',async () => {
  const {raw,call} = setup();
  raw.board.lines = ['A','B'].map((net,i) => ({primitiveId:net,net,layer:1,lineWidth:10,
    startX:0,endX:100,startY:i*20,endY:i*20,primitiveLock:false}));
  raw.board.stackup = {unit:'um',layers:[1,100,2].map((layerId,zIndex) => ({layerId,zIndex,
    ...(zIndex === 1 ? {kind:'dielectric',thickness:200,permittivity:4.5} : {kind:'copper',thickness:35})}))};
  const {handle} = await call('pcb_model_capture',{...doc,source:'cli',sessionId:'s'});
  raw.board.lines = [];
  const run = args => call('pcb_model_physics',{...doc,handle,...args});
  const r = await run({tempRiseC:20,differentialPairs:[{posNet:'A',negNet:'B',targetOhms:90}]});
  assert.equal(r.schema,'lceda.physics/v1');
  assert.equal(r.currentCapacity[0].tempRiseC,20);
  assert.equal(r.differentialPairs[0].targetOhms,90);
  assert.equal((await run({nets:['B']})).singleEnded.length,1);
  await assert.rejects(run({documentUuid:'other'}),/MISMATCHED/);
});

test('edit plans survive recapture, enforce scope and compare native DRC baselines', async () => {
  const {raw,cli,call} = setup();
  const line = (primitiveId,startX,startY,endX,endY,net = 'A') =>
    ({primitiveId,startX,startY,endX,endY,net,layer:1,lineWidth:10,primitiveLock:false});
  const other = line('d',0,300,200,300,'B');
  raw.board.lines = [line('a',0,0,0,40),line('b',0,40,200,40),line('c',200,40,200,0),other];
  const capture = async () => (await call('pcb_model_capture',{...doc,source:'cli',sessionId:'s'})).handle;
  const handle = await capture();
  const create = args => call('pcb_edit_plan_create',{...doc,handle,allowedNets:['A'],allowedLayers:[1],...args});
  const verify = (planHandle,afterHandle,args) => call('pcb_edit_plan_verify',{...doc,planHandle,afterHandle,...args});
  await assert.rejects(create(),/BACKUP_REQUIRED/);
  const backupPath = 'original.epro2';
  await assert.rejects(create({backupPath,includeNativeDrc:true}),/SESSION_REQUIRED_FOR_DRC/);
  const first = await create({backupPath});
  assert.equal(first.baseline.drcTotal,null);
  const native = {runNativeDrc:true,sessionId:'s'};
  await assert.rejects(verify(first.planHandle,handle,native),/DRC_BASELINE_OR_SESSION_REQUIRED/);
  let total = 0;
  cli.drc = async (sid,uuid) => {
    assert.deepEqual([sid,uuid],['s','pcb']);
    return {total,items:total ? ['gap'] : []};
  };
  const {planHandle,baseline} = await create({backupPath,includeNativeDrc:true,sessionId:'s'});
  assert.equal(baseline.drcTotal,0);
  await assert.rejects(verify(first.planHandle,handle),/STALE_OR_MISMATCHED_PLAN/);
  await assert.rejects(verify(planHandle,handle,{runNativeDrc:true}),/DRC_BASELINE_OR_SESSION_REQUIRED/);
  assert.equal((await verify(planHandle,await capture())).verdict,'NO_OP');
  raw.board.lines = [line('straight',0,0,200,0),other];
  const after = await capture();
  assert.equal((await verify(planHandle,after,native)).verdict,'PASS');
  total++;
  const regression = await verify(planHandle,after,native);
  assert.equal(regression.verdict,'ROLLBACK_REQUIRED');
  assert.ok(regression.violations.some(v => v.code === 'NATIVE_DRC_REGRESSION'));
  other.endX++;
  const outside = await verify(planHandle,await capture());
  assert.equal(outside.verdict,'ROLLBACK_REQUIRED');
  assert.ok(outside.violations.some(v => v.code === 'OUT_OF_SCOPE_NET_CHANGE'));
});
test('CLI and bridge produce the same summary, stale handles fail and pages stay frozen', async () => {
  const {call,raw} = setup();
  const cli = await call('pcb_model_capture',{...doc,source:'cli',sessionId:'s'});
  const bridge = await call('pcb_model_capture',{...doc,source:'bridge'});
  assert.deepEqual(cli.counts,bridge.counts);
  raw.nets.push('C');
  const page = handle => call('pcb_model_page',{...doc,handle,section:'nets'});
  await assert.rejects(page(cli.handle),/STALE/);
  assert.deepEqual((await page(bridge.handle)).items,['A','B']);
  await assert.rejects(call('pcb_model_page',{handle:bridge.handle,documentUuid:'x',section:'nets'}),/MISMATCHED/);
});
test('a disconnected CLI never falls back to an unintended session or bridge', async () => {
  const {call} = setup();
  assert.deepEqual(await call('eda_cli_status',{}),{connected:false,sessions:[]});
  await assert.rejects(call('pcb_model_capture',{...doc,source:'cli'}),/MISMATCH/);
  await assert.rejects(call('pcb_model_capture',{...doc,source:'bridge',sessionId:'s'}),/MISMATCH/);
});

test('analysis tools are read-only, idempotent and validate paging and exceptions', () => {
  const tools = new Map();
  registerModelTools({registerTool:(name,meta) => tools.set(name,meta)},null,{});
  const input = {...doc,handle:'00000000-0000-4000-8000-000000000001'};
  for (const name of ['pcb_model_topology','pcb_model_rules']) {
    const {annotations,inputSchema} = tools.get(name);
    assert.deepEqual(annotations,{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false});
    const schema = z.object(inputSchema);
    assert.deepEqual(schema.parse(input),{...input,offset:0,limit:20});
    for (const bad of [{limit:101},{offset:-1},{copperLayerIds:[]},{toleranceMm:Infinity}])
      assert.equal(schema.safeParse({...input,...bad}).success,false);
    if (name === 'pcb_model_rules')
      assert.equal(schema.safeParse({...input,exceptions:{unknown:[]}}).success,false);
  }
});

async function analysisFixture(count = 1) {
  const {raw,call} = setup();
  const capture = () => call('pcb_model_capture',{...doc,source:'cli',sessionId:'s'});
  const stale = await capture();
  const base = {net:'A',primitiveLock:false};
  for (let i = 0; i < count; i++) {
    raw.board.lines.push({...base,primitiveId:'l'+i,layer:1,lineWidth:10,
      startX:i*100,startY:0,endX:i*100+40,endY:40});
    raw.board.pours.push({primitiveId:'q'+i,net:'B'});
  }
  raw.board.pads.push({...base,primitiveId:'p',layer:1,x:0,y:0,pad:['CIRCLE',30],rotation:0,padNumber:'1'});
  raw.board.vias.push({...base,primitiveId:'v',x:0,y:0,diameter:20,holeDiameter:10,viaType:0});
  const {handle} = await capture();
  raw.board.lines.length = raw.board.vias.length = raw.board.pours.length = 0;
  const run = (tool,args) => call('pcb_model_'+tool,{...doc,handle,copperLayerIds:[2,1],...args});
  for (const tool of ['topology','rules']) {
    for (const args of [{handle:stale.handle},{documentUuid:'other'}])
      await assert.rejects(run(tool,args),{message:'STALE_OR_MISMATCHED_MODEL'});
  }
  return {topology:args => run('topology',args),rules:args => run('rules',args)};
}

test('frozen topology filters before paging and reports whole-board coverage', async () => {
  const {topology} = await analysisFixture();
  const first = await topology({limit:1});
  assert.deepEqual([first.totalNets,first.offset,first.limit,first.next],[2,0,1,1]);
  assert.equal(first.nets[0].name,'A');
  const last = await topology({offset:first.next,limit:1});
  assert.equal(last.next,null);
  assert.equal(last.nets[0].name,'B');
  assert.deepEqual(first.coverage,{complete:false,unknownReasons:['UNPARSED_POURS'],opaqueCount:1,
    opaquePrimitives:[{kind:'pour',id:'q0',net:'B',layer:null,reason:'UNPARSED_POURS'}],opaqueTruncated:false});
  assert.deepEqual((await topology({status:'unknown'})).nets,last.nets);
  assert.deepEqual((await topology({net:'A'})).nets,first.nets);
  assert.equal((await topology({net:'A',status:'unknown'})).totalNets,0);
});

test('frozen rules filter findings and exemptions independently of pagination', async () => {
  const {rules} = await analysisFixture();
  const first = await rules({limit:1});
  assert.deepEqual([first.totalFindings,first.offset,first.limit,first.next],[2,0,1,1]);
  assert.deepEqual(first.topologyCoverage,{complete:false,unknownReasons:['UNPARSED_POURS'],opaqueCount:1});
  const last = await rules({offset:first.next,limit:1});
  assert.equal(last.next,null);
  assert.equal(last.findings[0].ruleId,'VIA_IN_SMD_PAD');
  assert.deepEqual((await rules({ruleId:'LONG_DIAGONAL_TRUNK'})).findings,first.findings);
  assert.deepEqual((await rules({category:'manufacturing'})).findings,last.findings);
  assert.equal((await rules({net:'B'})).totalFindings,0);
  const exceptions = {exemptNets:['A'],thermalPadIds:['p']};
  const filtered = await rules({exceptions,category:'manufacturing',net:'A'});
  assert.equal(filtered.totalFindings,0);
  assert.deepEqual(filtered.exempted.map(e => e.reason),['THERMAL_PAD_EXEMPTION']);
  assert.equal((await rules({exceptions,net:'B'})).exemptedTotal,0);
  assert.equal((await rules({maxChamferMm:2})).totalFindings,1);
  assert.deepEqual(await rules({limit:1}),first);
});

test('opaque and exempted previews are capped at 50 after filtering', async () => {
  const {topology,rules} = await analysisFixture(51);
  const c = (await topology()).coverage;
  assert.deepEqual([c.opaqueCount,c.opaquePrimitives.length,c.opaqueTruncated],[51,50,true]);
  const r = await rules({exceptions:{exemptNets:['A'],exemptViaIds:['v']},ruleId:'LONG_DIAGONAL_TRUNK'});
  assert.deepEqual([r.exemptedTotal,r.exempted.length,r.exemptedTruncated],[51,50,true]);
});

test('repair planning and guarded execution refresh the frozen model only after writing', async () => {
  const {raw,cli,call} = setup();
  raw.board.lines = [{primitiveId:'a',net:'A',layer:1,lineWidth:10,primitiveLock:false,
    startX:0,startY:0,endX:40,endY:40}];
  const {handle} = await call('pcb_model_capture',{...doc,source:'cli',sessionId:'s'});
  const repair = args => call('pcb_repair_plan',{...doc,handle,...args});
  assert.equal((await repair({exceptions:{exemptNets:['A']}})).summary.totalTargetFindings,0);
  const {combinedPatch:patch} = await repair();
  const {planHandle} = await call('pcb_edit_plan_create',{...doc,handle,allowedNets:['A'],backupPath:'a.epro2'});
  const edit = args => call('pcb_track_edit_apply',{...doc,planHandle,patch,...args});
  let writes = 0;
  cli.applyTrackPatch = async (sid,uuid,p) => {
    writes++;
    assert.deepEqual([sid,uuid,p.save,p.deleteLineIds],['s','pcb',false,['a']]);
    raw.board.lines = p.addLines.map(({net,layer,start,end,width},i) => ({
      primitiveId:'new'+i,net,layer,lineWidth:width/0.0254,primitiveLock:false,
      startX:start[0]/0.0254,startY:start[1]/0.0254,endX:end[0]/0.0254,endY:end[1]/0.0254}));
    return {ok:true};
  };
  await assert.rejects(edit({planHandle:handle}),/STALE_OR_MISMATCHED_PLAN/);
  assert.equal((await edit()).status,'PREVIEW_READY');
  await assert.rejects(edit({apply:true}),/SESSION_REQUIRED_FOR_APPLY/);
  const apply = {apply:true,sessionId:'s'};
  const blocked = await edit({...apply,patch:{...patch,addLines:[{...patch.addLines[0],net:'B'}]}});
  assert.equal(blocked.status,'BLOCKED');
  assert.equal(writes,0);
  const result = await edit(apply);
  assert.equal(result.status,'PASS');
  assert.equal(writes,1);
  await assert.rejects(repair(),/STALE_OR_MISMATCHED_MODEL/);
  assert.equal((await repair({handle:result.afterHandle})).summary.totalTargetFindings,0);
});
test('track apply undoes DRC regression and exposes only a verified restoration handle', async () => {
  const {raw,cli,call} = setup();
  const sessionId = 's';
  const {handle} = await call('pcb_model_capture',{...doc,source:'cli',sessionId});
  cli.drc = async () => ({total:raw.board.lines.length});
  const {planHandle} = await call('pcb_edit_plan_create',{...doc,handle,allowedNets:['A'],
    backupPath:'before.epro2',includeNativeDrc:true,sessionId});
  const patch = {deleteLineIds:[],addLines:[{net:'A',layer:1,start:[0,0],end:[1,0],width:0.254}]};
  const edit = () => call('pcb_track_edit_apply',{...doc,sessionId,planHandle,patch,apply:true,save:true,runNativeDrc:true});
  const events = [], patchResult = {commandGroupId:'g'};
  cli.applyTrackPatch = async (sid,uuid,p) => {
    assert.equal(p.save,false);
    raw.board.lines = [{primitiveId:'a',net:'A',layer:1,lineWidth:10,primitiveLock:false,
      startX:0,startY:0,endX:40,endY:0}];
    return patchResult;
  };
  cli.saveDocument = async () => events.push('save');
  cli.undoTrackPatch = async (sid,uuid,r) => {
    events.push([sid,uuid,r]);
    raw.board.lines = [];
    return {method:'undoLastCommandGroup'};
  };
  const result = await edit();
  assert.equal(result.status,'ROLLED_BACK');
  assert.ok(result.outcome.violations.some(v => v.code === 'NATIVE_DRC_REGRESSION'));
  assert.notEqual(result.afterHandle,handle);
  const page = await call('pcb_model_page',{...doc,handle:result.afterHandle,section:'lines'});
  assert.deepEqual(page.items,[]);
  cli.undoTrackPatch = async () => { throw Error('undo failed'); };
  const failed = await edit();
  assert.equal(failed.status,'DISK_RESTORE_REQUIRED');
  assert.ok(!('afterHandle' in failed));
  assert.deepEqual(events,[[sessionId,'pcb',patchResult]]);
});

test('rules tool filters engineering findings and forwards per-net limits', async () => {
  const {raw,call} = setup();
  raw.board.lines = ['A','B'].map((net,i) => ({net,primitiveId:'l'+i,layer:1,primitiveLock:false,
    lineWidth:10,startX:0,endX:100,startY:i*18,endY:i*18}));
  const {handle} = await call('pcb_model_capture',{...doc,source:'cli',sessionId:'s'});
  const run = (ruleId,options = {}) => call('pcb_model_rules',{...doc,handle,copperLayerIds:[1,2],ruleId,...options});
  const options = {netClearancesMm:{A:.254},minNetWidthsMm:{B:{minWidthMm:1,maxNeckdownMm:1}}};
  for (const id of ['SAME_NET_REDUNDANT_LOOP','CLOSE_DRILL_HOLES','NET_CLEARANCE_VIOLATION','EXCESSIVE_NECKDOWN_LENGTH']) {
    assert.equal((await run(id)).totalFindings,0);
    const r = await run(id,options);
    assert.deepEqual(r.findings.map(f => f.ruleId),id.startsWith('NET_') || id.startsWith('EXCESSIVE_') ? [id] : []);
  }
});

test('repair tool widens only on request using the configured net width', async () => {
  const {raw,call} = setup();
  raw.board.lines = [{primitiveId:'a',net:'A',layer:1,lineWidth:10,primitiveLock:false,
    startX:0,startY:0,endX:100,endY:0}];
  const {handle} = await call('pcb_model_capture',{...doc,source:'cli',sessionId:'s'});
  const args = {...doc,handle,minNetWidthsMm:{A:1}};
  assert.equal((await call('pcb_repair_plan',args)).proposals.length,0);
  const plan = await call('pcb_repair_plan',{...args,repairNeckdowns:true});
  assert.deepEqual(plan.combinedPatch.addLines.map(l => l.width),[1]);
});

test('track edit and standalone verification expose explicit pour options', async () => {
  const {raw,cli,call} = setup();
  raw.board.pours = [{primitiveId:'q',net:'B',layer:1}];
  raw.board.poured = [];
  const {handle} = await call('pcb_model_capture',{...doc,source:'cli',sessionId:'s'});
  const {planHandle} = await call('pcb_edit_plan_create',{...doc,handle,allowedNets:['A'],backupPath:'b.epro2'});
  const patch = {deleteLineIds:[],addLines:[{net:'A',layer:1,start:[0,0],end:[5,0],width:0.2}]};
  const input = {...doc,planHandle,patch,rebuildPours:true};
  assert.deepEqual((await call('pcb_track_edit_apply',input)).preview.pourRebuildLayers,[1]);
  cli.applyTrackPatch = async (sid,uuid,p) => {
    assert.equal(p.rebuildPours,true);
    raw.board.poured = [{primitiveId:'cu',pourPrimitiveId:'q',layer:1,
      fills:[{fill:true,lineWidth:0,rings:[['R',0,100,200,100]]}]}];
    return {rebuiltPourLayers:[1]};
  };
  const {status,afterHandle} = await call('pcb_track_edit_apply',{...input,sessionId:'s',apply:true});
  assert.equal(status,'PASS');
  const verify = args => call('pcb_edit_plan_verify',{...doc,planHandle,afterHandle,...args});
  assert.equal((await verify()).verdict,'ROLLBACK_REQUIRED');
  assert.equal((await verify({allowPouredLayers:[1]})).verdict,'PASS');
});

test('MCP repair flags opt into via proposals and edit schemas validate through vias', async () => {
  const {raw,call} = setup();
  const base = {net:'A',primitiveLock:false};
  raw.board.pads = [{...base,primitiveId:'p',layer:1,x:0,y:0,padNumber:'1',rotation:0,pad:['RECT',40,40]},
    {...base,primitiveId:'wall',net:'B',layer:1,x:400,y:0,padNumber:'2',rotation:0,pad:['RECT',20,800]}];
  raw.board.vias = [{...base,primitiveId:'v',x:0,y:0,holeDiameter:10,diameter:20,viaType:0}];
  raw.board.lines = [{...base,primitiveId:'l',layer:1,lineWidth:8,startX:300,startY:0,endX:500,endY:80}];
  const {handle} = await call('pcb_model_capture',{...doc,source:'cli',sessionId:'s'});
  const repair = args => call('pcb_repair_plan',{...doc,handle,...args});
  assert.equal((await repair()).proposals.length,0);
  const {combinedPatch:patch} = await repair({allowLayerJump:true,relocateViaInPad:true});
  assert.deepEqual(patch.deleteViaIds,['v']);
  assert.ok(patch.addLines.some(l => l.layer === 2));
  const {planHandle} = await call('pcb_edit_plan_create',{...doc,handle,allowedNets:['A'],
    allowViaChanges:true,backupPath:'a.epro2'});
  const edit = p => call('pcb_track_edit_apply',{...doc,planHandle,patch:p});
  assert.equal((await edit(patch)).status,'PREVIEW_READY');
  for (const extra of [{viaType:1},{drill:5},{x:Infinity}])
    await assert.rejects(edit({addVias:[{...patch.addVias[0],...extra}]}),z.ZodError);
});

test('silkscreen tools preview the frozen plan and verify CLI readback before saving',async () => {
  const {raw,call,cli} = setup();
  raw.components.push({primitiveId:'c',designator:'R1',layer:1,xMm:2,yMm:2,rotation:0,locked:false,pinsRawMil:[]});
  const a = {primitiveId:'a',parentPrimitiveId:'c',key:'Designator',value:'R1',layer:3,x:0,y:0,
    fontSize:20,lineWidth:5,valueVisible:true};
  raw.board.attributes = [a,a,{...a,primitiveId:'hidden',valueVisible:false}];
  const sessionId = 's', {handle} = await call('pcb_model_capture',{...doc,source:'cli',sessionId});
  const {planHandle,patch} = await call('pcb_silkscreen_plan',{...doc,handle});
  assert.deepEqual(patch.allowedAttributeIds,['a']);
  const edit = args => call('pcb_silkscreen_apply',{...doc,planHandle,...args});
  assert.equal((await edit({})).status,'PREVIEW_READY');
  let saved = false;
  cli.applySilkscreenPatch = async (s,d,p) => {
    assert.deepEqual(p,{...patch,save:false});
    const {x,y,rotation,alignMode} = p.updates[0];
    Object.assign(a,{x:x/.0254,y:y/.0254,rotation,alignMode});
    return {};
  };
  cli.saveDocument = async () => { saved = true; };
  assert.equal((await edit({apply:true,sessionId,save:true})).status,'PASS');
  assert.ok(saved);
});
