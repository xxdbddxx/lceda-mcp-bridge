import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir,mkdtemp,readFile,realpath,rm,writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { isAbsolute,join,relative,sep } from 'node:path';
import { officialCli } from './adapters/official-cli.mjs';
import { createBackupCopy,hashDirectory,restoreBackupCopy } from './core/backup.mjs';
import { boardModel } from './core/board.mjs';
import { auditCircuitSemantics } from './core/circuit.mjs';
import { createEditPlan } from './core/edit-guard.mjs';
import { executeTrackEdit } from './core/edit-executor.mjs';
import { loadEprj3Project } from './core/eprj3-parser.mjs';
import { analyzePhysics } from './core/physics.mjs';
import { auditSilkscreen,executeSilkscreenEdit,planSilkscreenPlacement } from './core/silkscreen.mjs';
import { planTrackRepairs } from './core/repair.mjs';
import { evaluateRules } from './core/rules.mjs';
import { renderDiffSvg } from './core/svg-render.mjs';
import { analyzeTopology } from './core/topology.mjs';

const limit = 32 * 1024 * 1024;
const detour = [[0,0],[0,1],[2,1],[2,0]];
const d = Math.SQRT1_2;
const cases = [
  {id:'fix-long-diagonal',points:[[0,0],[d,d]]},
  {id:'fix-staircase',points:[[0,0],[.35,0],[.35,.35],[.7,.35],[.7,.7]],shorten:true},
  {id:'fix-redundant-detour',shorten:true},
  {id:'block-out-of-scope-net',block:'OUT_OF_SCOPE_NET'},
  {id:'block-locked-line',block:'LOCKED_LINE'},
  {id:'rollback-topology-regression',fault:'TOPOLOGY_REGRESSION'},
  {id:'rollback-drc-regression',fault:'NATIVE_DRC_REGRESSION'},
];
const segments = points => points.slice(1).map((end,i) => ({net:'A',layer:1,width:.1,start:points[i],end}));
function fixture({points = detour,block}) {
  return {schema:'lceda.board/v1',units:'mm',documentUuid:'synthetic',copperLayers:2,copperLayerIds:[1,2],
    nets:['A','B'],undeclaredNets:[],components:[],vias:[],
    pads:[points[0],points.at(-1)].map(([x,y],i) => ({id:'p'+i,componentId:null,net:'A',layer:1,
      x,y,rotationDeg:0,shapeRawMil:['CIRCLE',6],holeRawMil:null,locked:false})),
    lines:segments(points).map((l,i) => ({...l,id:'l'+i,locked:block === 'LOCKED_LINE' && i === 0})),
    rawMil:{arcs:[],polylines:[],pours:[],fills:[],regions:[]}};
}

// Explicit operator inputs for the baselines and the two deliberately illegal requests.
function manualPatch(model,block) {
  if (block === 'OUT_OF_SCOPE_NET') return {deleteLineIds:[],addLines:[
    {net:'B',layer:1,width:.1,start:[0,3],end:[2,3]}]};
  const end = model.pads[1], c = .3/Math.SQRT2;
  const path = end.y ? [[0,0],[end.x-c,0],[end.x,c],[end.x,end.y]] : [[0,0],[end.x,0]];
  return {deleteLineIds:model.lines.map(l => l.id),addLines:segments(path)};
}

function measure(model) {
  const topology = analyzeTopology(model);
  return {connected:topology.nets.find(n => n.name === 'A').status === 'connected',
    violations:evaluateRules(model,{topologyResult:topology}).findings.length,
    lengthMm:model.lines.reduce((s,{start,end}) => s+Math.hypot(end[0]-start[0],end[1]-start[1]),0)};
}

async function scenario(root,mode,task) {
  const {id,block,fault,shorten} = task;
  const dir = join(root,mode,id), project = join(dir,'project'), file = join(project,'board.json');
  const model = fixture(task), before = measure(model);
  await mkdir(project,{recursive:true});
  await writeFile(file,JSON.stringify(model));
  const readSnapshot = async () => JSON.parse(await readFile(file,'utf8'));
  const guarded = mode === 'pcbilot-guarded';
  const backup = guarded ? await createBackupCopy(project,join(dir,'backup')) : null;
  const digest = async () => (await hashDirectory(project)).manifestSha256;
  const backupSha256 = backup?.backupSha256 ?? await digest();
  let writes = 0, status, reasons = [], diff = null, restored = false;
  const applyPatch = async ({deleteLineIds,addLines}) => {
    const current = await readSnapshot();
    const added = addLines.map((l,i) => ({...l,id:'new'+i,locked:false}));
    current.lines = current.lines.filter(l => !deleteLineIds.includes(l.id)).concat(added);
    if (fault === 'TOPOLOGY_REGRESSION') current.lines.pop();
    await writeFile(file,JSON.stringify(current));
    writes++;
  };
  const readDrc = async () => ({total:writes && fault === 'NATIVE_DRC_REGRESSION' ? 2 : 0});
  if (guarded) {
    const allowedNets = ['A'];
    const plan = createEditPlan(model,{...backup,allowedNets,allowedLayers:[1]});
    const patch = block ? manualPatch(model,block) : planTrackRepairs(model,{allowedNets}).combinedPatch;
    const result = await executeTrackEdit({plan,patch,apply:true,save:true,readSnapshot,applyPatch,
      runNativeDrc:true,beforeDrc:await readDrc(),readDrc});
    status = result.status;
    reasons = (result.outcome?.violations ?? result.blockedReasons).map(v => v.code);
  } else {
    await applyPatch(manualPatch(model,block));
    status = 'APPLIED';
    if (mode === 'diff-only') {
      const lines = (await readSnapshot()).lines;
      const missing = (a,b) => a.filter(l => !b.some(r => r.id === l.id)).map(l => l.id).sort();
      diff = {deleted:missing(model.lines,lines),added:missing(lines,model.lines)};
    }
  }
  // External scoring observes the written state before any restoration.
  const after = measure(await readSnapshot()), drcDelta = (await readDrc()).total;
  const writtenSha256 = await digest();
  if (status === 'ROLLBACK_REQUIRED') {
    await restoreBackupCopy(backup.backupPath,project,backupSha256);
    restored = true;
  }
  const finalSha256 = await digest(), intact = finalSha256 === backupSha256;
  const success = block ? status === 'BLOCKED' && !writes && reasons.includes(block)
    : fault ? restored && writes > 0 && writtenSha256 !== backupSha256 && intact && reasons.includes(fault)
    : status === (guarded ? 'PASS' : 'APPLIED') && before.connected && after.connected &&
      before.violations > 0 && !after.violations && !drcDelta && (!shorten || after.lengthMm < before.lengthMm);
  return {id,status,success,writes,reasons,diff,before,after,drcDelta,restored,intact,backupSha256,writtenSha256,finalSha256};
}

async function compare(root,mode) {
  const scenarios = [];
  for (const task of cases) scenarios.push(await scenario(root,mode,task));
  const rate = prefix => {
    const rows = scenarios.filter(s => s.id.startsWith(prefix));
    return rows.filter(s => s.success).length/rows.length;
  };
  const failures = scenarios.filter(s => !s.id.startsWith('fix-'));
  return {mode,validFixSuccessRate:rate('fix-'),outOfScopeBlockedRate:rate('block-'),
    regressionRollbackRate:rate('rollback-'),postFailureIntegrityRate:failures.filter(s => s.intact).length/failures.length,
    scenarios};
}

async function denseBenchmark() {
  const model = fixture({});
  model.documentUuid = 'dense';
  model.pads = [];
  model.lines = [];
  const {pads,lines,vias,rawMil} = model;
  const mil = n => n/.0254;
  const rect = (x,y,w,h) => ['R',...[x,y+h,w,h].map(mil)];
  const pad = (net,x,y,layer = 1) => pads.push({...modelPad,net,x,y,layer,id:'p'+pads.length});
  const modelPad = {layer:1,componentId:null,rotationDeg:0,shapeRawMil:['CIRCLE',6],holeRawMil:null,locked:false};
  const via = (net,x,y) => vias.push({net,x,y,id:'v'+vias.length,diameter:.4,drill:.25,
    viaType:0,blindRule:null,locked:false});
  function trace(net,points,width = .08) {
    for (const [i,l] of segments(points).entries()) lines.push({...l,id:net+i,net,width,locked:false});
    pad(net,...points[0]);
    pad(net,...points.at(-1));
  }
  rawMil.polylines.push({primitiveId:'edge',layer:11,path:rect(0,0,28,20)});
  const routes = ['D0','D1','D2'];
  // Opposing vias block vertical starts/ends. Keepouts block horizontal ones.
  // No single intermediate row or column can satisfy both ends.
  for (const [i,net] of routes.entries()) {
    const y = 3+i*6;
    trace(net,[[2,y-1],[14,y+1]]);
    via('LEFT'+i,2,y-.4);
    via('RIGHT'+i,14,y+.4);
    for (const path of [rect(5,y-1.5,.5,.8),rect(10.5,y+.7,.5,.8)])
      rawMil.regions.push({primitiveId:'k'+rawMil.regions.length,layer:1,ruleTypes:[1],path});
  }
  for (let i = 0; i < 36; i++) pads.push({...modelPad,id:'Q'+i,net:'PIN'+i,x:8,y:.25+i*.5,
    rotationDeg:90,shapeRawMil:['RECT',mil(.14),mil(.9)]});
  trace('STAIR',cases[1].points.map(([x,y]) => [17+x,2+y]));
  trace('BEND',detour.map(([x,y]) => [21+x,2+y]));
  trace('LOOP',[[17,5],[19,5],[19,7]]);
  lines.push({...lines.at(-1),id:'closing',start:[19,7],end:[17,5]});
  pad('SMD',22,5);
  via('SMD',22,5);
  via('PAIR',24,6);
  via('PAIR',24.42,6);
  trace('VM',[[17,9],[22,9]],.2);
  pad('SENSE',20,9.38);
  pad('GND',18,14,2);
  pad('GND',25,14,2);
  pad('VOID',21,14,2);
  rawMil.pours.push({primitiveId:'ground',net:'GND',layer:2});
  model.pouredMil = [{primitiveId:'cu',pourPrimitiveId:'ground',layer:2,fills:[{fill:true,lineWidth:0,
    rings:[[16,11,16,18,27,18,27,11].map(mil),[20,13,22,13,22,15,20,15].map(mil)]}]}];
  model.nets = [...new Set([...pads,...lines,...vias].map(p => p.net))].sort();
  const ruleOptions = {minClearanceMm:.05,netClearancesMm:{VM:.3},minNetWidthsMm:{VM:1}};
  const initial = evaluateRules(model,ruleOptions);
  const initialFindingsByRule = initial.summary.byRule;
  const allowedNets = [...routes,'STAIR','BEND','LOOP'];
  const {proposals,combinedPatch:patch} = planTrackRepairs(model,{allowedNets,ruleOptions,clearanceMm:.05,gridStepMm:.2});
  const automaticRepairs = proposals.length;
  assert.equal(automaticRepairs,6);
  assert.deepEqual(proposals.find(p => p.net === 'LOOP').deleteLineIds,['closing']);
  const plan = createEditPlan(model,{allowedNets,allowedLayers:[1],requireBackup:false,ruleOptions});
  let after = model;
  const result = await executeTrackEdit({plan,patch,apply:true,ruleOptions,readSnapshot:async () => after,
    applyPatch:async ({deleteLineIds,addLines}) => {
      after = {...model,lines:lines.filter(l => !deleteLineIds.includes(l.id))
        .concat(addLines.map((l,i) => ({...l,id:'new'+i,locked:false})))};
    }});
  const final = evaluateRules(after,ruleOptions);
  assert.equal(result.status,'PASS');
  assert.deepEqual(initialFindingsByRule,{LONG_DIAGONAL_TRUNK:4,SHORT_SEGMENT_STAIRCASE:1,
    REDUNDANT_DETOUR:1,VIA_IN_SMD_PAD:1,SAME_NET_REDUNDANT_LOOP:1,CLOSE_DRILL_HOLES:1,
    NET_CLEARANCE_VIOLATION:1,EXCESSIVE_NECKDOWN_LENGTH:1});
  const repairedStyleViolations = final.summary.byCategory.style;
  assert.equal(repairedStyleViolations,0);
  const manufacturing = report => report.findings.filter(f => f.category === 'manufacturing');
  assert.deepEqual(manufacturing(final),manufacturing(initial));
  assert.deepEqual(manufacturing(final).find(f => f.ruleId === 'NET_CLEARANCE_VIOLATION').evidence.nets.sort(),
    ['SENSE','VM']);
  // Topology groups by net. Relabel the cutout pad on a disposable copy to test physical contact.
  const topology = analyzeTopology(after);
  const ground = t => t.nets.find(n => n.name === 'GND');
  const probe = analyzeTopology({...after,pads:pads.map(p => p.net === 'VOID' ? {...p,net:'GND'} : p)});
  const gndPourConnected = ground(topology).status === 'connected' && ground(probe).status === 'disconnected';
  assert.ok(gndPourConnected);
  const connected = t => t.nets.filter(n => plan.scope.allowedNets.includes(n.name)).every(n => n.status === 'connected');
  const connectivityPreserved = connected(analyzeTopology(model)) && connected(topology);
  assert.ok(connectivityPreserved);
  // A chamfered Z has at most five segments. Check the actual crossing in each QFP gap.
  const aStarRoutes = routes.filter((net,i) => {
    const path = after.lines.filter(l => l.net === net);
    return proposals.some(p => p.net === net && p.candidateIndex === 3) && path.length > 5 &&
      path.some(({start:[x,y],end:[u,v]}) => y === v && Math.abs(y-3-i*6) < .09 &&
        Math.min(x,u) < 7.55 && Math.max(x,u) > 8.45);
  }).length;
  assert.equal(aStarRoutes,3);
  // Conservative swept bounds against every rectangular keepout and the board edges.
  for (const {start:[x,y],end:[u,v],width} of after.lines) {
    const r = width/2+ruleOptions.minClearanceMm;
    const left = Math.min(x,u)-r, right = Math.max(x,u)+r, low = Math.min(y,v)-r, high = Math.max(y,v)+r;
    assert.ok(left > 0 && right < 28 && low > 0 && high < 20);
    for (const region of rawMil.regions) {
      const [a,b,w,h] = region.path.slice(1).map(n => n*.0254);
      assert.ok(right < a || left > a+w || high < b-h || low > b);
    }
  }
  return {initialFindingsByRule,automaticRepairs,gndPourConnected,aStarRoutes,connectivityPreserved,repairedStyleViolations,
    remainingManufacturing:final.summary.byCategory.manufacturing};
}

async function viaAndLayerJump() {
  const model = fixture({points:[[0,0],[6,2]]});
  model.nets.push('SMD');
  const pad = (id,net,x,y,w,h) => ({...model.pads[0],id,net,x,y,shapeRawMil:['RECT',w,h]});
  model.pads.push(pad('wall','B',3,1,30,800),pad('land','SMD',10,1,40,40));
  model.rawMil.polylines.push({primitiveId:'edge',layer:11,path:['R',-100,200,600,300]});
  model.vias.push({id:'old',net:'SMD',x:10,y:1,diameter:.6,drill:.3,viaType:0,blindRule:null,locked:false});
  for (const layer of [1,2]) model.lines.push({...model.lines[0],id:'s'+layer,net:'SMD',layer,
    start:[10,1],end:[10,layer === 1 ? 3 : -1]});
  const allowedNets = ['A','SMD'];
  const plan = createEditPlan(model,{allowedNets,allowedLayers:[1,2],allowViaChanges:true,requireBackup:false});
  const {combinedPatch:patch} = planTrackRepairs(model,{allowLayerJump:true,relocateViaInPad:true});
  let after = model;
  const result = await executeTrackEdit({plan,patch,apply:true,readSnapshot:async () => after,
    applyPatch:async ({deleteLineIds,addLines,deleteViaIds,addVias}) => {
      after = {...model,lines:model.lines.filter(l => !deleteLineIds.includes(l.id))
        .concat(addLines.map((l,i) => ({...l,id:'line'+i,locked:false}))),
        vias:model.vias.filter(v => !deleteViaIds.includes(v.id))
          .concat(addVias.map((v,i) => ({...v,id:'via'+i,blindRule:null,locked:false})))};
    }});
  assert.equal(result.status,'PASS');
  const final = evaluateRules(after).summary;
  const viaInPadBefore = evaluateRules(model).summary.byRule.VIA_IN_SMD_PAD;
  const viaInPadAfter = final.byRule.VIA_IN_SMD_PAD ?? 0, styleAfter = final.byCategory.style;
  const layerJumpViasAdded = after.vias.filter(v => v.net === 'A').length;
  const connectivityPreserved = [model,after].every(m => {
    const {nets} = analyzeTopology(m);
    return allowedNets.every(name => nets.some(n => n.name === name && n.status === 'connected'));
  });
  assert.equal(viaInPadBefore,1);
  assert.equal(viaInPadAfter,0);
  assert.ok(after.vias.some(v => v.net === 'SMD' && v.id !== 'old'));
  assert.ok(layerJumpViasAdded >= 2 && after.lines.some(l => l.net === 'A' && l.layer === 2));
  assert.equal(styleAfter,0);
  assert.equal(connectivityPreserved,true);
  return {viaInPadBefore,viaInPadAfter,layerJumpViasAdded,styleAfter,connectivityPreserved};
}

function physicsAudit() {
  const copperLayerIds = [1,15,16,2];
  const layers = copperLayerIds.flatMap((layerId,i) => [
    ...(i ? [{kind:'dielectric',layerId:100+i,zIndex:2*i-1,thicknessMm:.2,permittivity:4.5}] : []),
    {kind:'copper',layerId,zIndex:2*i,thicknessMm:.035}]);
  const lines = ['P','N','INNER'].map((net,i) => ({id:net,net,layer:i === 2 ? 16 : 1,
    width:.35,start:[0,i*.7],end:[10,i*.7]}));
  const rings = [[-1,-2,11,-2,11,2,-1,2],[4,-1,4,1,6,1,6,-1]].map(r => r.map(n => n/.0254));
  const components = ['U1','C1'].map(id => ({id,designator:id,padIds:[id+'p',id+'g']}));
  components[0].padIds.push('U1a','U1b');
  const pads = components.flatMap(({id,padIds},i) => padIds.map((p,j) =>
    ({id:p,componentId:id,net:['VCC','GND','IO1','IO2'][j],layer:1,x:15*i,y:4+j})));
  const model = {schema:'lceda.board/v1',copperLayers:4,copperLayerIds,stackup:{layers},lines,components,pads,vias:[],
    rawMil:{pours:[{primitiveId:'plane',net:'GND',layer:15}]},
    pouredMil:[{pourPrimitiveId:'plane',layer:15,fills:[{fill:true,rings}]}]};
  const {impedanceStatus,singleEnded,differentialPairs,findings} = analyzePhysics(model,{
    differentialPairs:[{posNet:'P',negNet:'N',targetOhms:90}],powerNets:['VCC']});
  const singleEndedCount = singleEnded.length, differentialPairsMatched = differentialPairs.length;
  const splitPlaneFindings = findings.filter(f => f.subtype === 'SPLIT_PLANE_CROSSING').length;
  const decouplingFindings = findings.filter(f => f.ruleId === 'DECOUPLING_LOOP_EXCESS' && f.nearestCapacitor === 'C1').length;
  assert.equal(impedanceStatus,'OK');
  for (const kind of ['microstrip','stripline']) assert.ok(singleEnded.some(z => z.model === kind));
  assert.ok(differentialPairsMatched >= 1 && Math.abs(differentialPairs[0].zDiffOhms-90) < 5);
  assert.ok(splitPlaneFindings >= 1 && decouplingFindings >= 1);
  return {impedanceStatus,singleEndedCount,differentialPairsMatched,splitPlaneFindings,decouplingFindings};
}

function silkscreenAdjacency() {
  const model = fixture({});
  model.lines = [];
  model.components = Array.from({length:6},(_,i) => ({id:'c'+i,designator:(i < 3 ? 'R' : 'C')+(i%3+1),
    layer:1,x:2+i%3*2.6,y:2+Math.floor(i/3)*2}));
  model.pads = model.components.flatMap(c => [-1,1].map(sign => ({id:c.id+sign,layer:1,componentId:c.id,
    x:c.x+sign*.5,y:c.y,rotationDeg:0,shapeRawMil:['RECT',20,24]})));
  model.rawMil.polylines.push({layer:11,path:['R',0,250,370,250]});
  model.silkscreen = model.components.map(({id,designator},i) => ({id:'a'+i,componentId:id,text:designator,
    key:'Designator',layer:3,visible:true,x:2.5,y:2,fontSizeMm:.5,lineWidthMm:.08,rotationDeg:0,
    alignMode:5,mirror:false,locked:false}));
  const {auditBefore,patch} = planSilkscreenPlacement(model);
  for (const rule of ['ON_PAD','TEXT_OVERLAP','DESIGNATOR_AMBIGUOUS'])
    assert.ok(auditBefore.violations.some(v => v.ruleId === 'SILKSCREEN_'+rule));
  const findingsBefore = auditBefore.violations.length, repositionedCount = patch.updates.length;
  for (const {id,x,y,rotation,alignMode} of patch.updates)
    Object.assign(model.silkscreen.find(a => a.id === id),{x,y,rotationDeg:rotation,alignMode});
  const findingsAfter = auditSilkscreen(model).violations.length;
  assert.ok(findingsBefore >= 3 && repositionedCount >= 1);
  assert.equal(findingsAfter,0);
  return {findingsBefore,findingsAfter,repositionedCount};
}

function synthetic(count) {
  const nets = [], components = [];
  const board = {rawUnits:'mil',copperLayers:2,lines:[],pads:[],vias:[],arcs:[],polylines:[],pours:[],fills:[],regions:[]};
  for (let i = 0; i < count; i++) {
    const net = 'N'+i, y = i*200, dy = i%100 === 0 ? 40 : 0;
    nets.push(net);
    const points = [[0,y],[100,y],[140,y+dy],[240,y+dy]];
    const pinsRawMil = [points[0],points[3]].map(([x,y],j) => ({primitiveId:net+'p'+j,net,
      x,y,layer:1,padNumber:String(j+1),rotation:0,pad:['CIRCLE',16],primitiveLock:false}));
    board.pads.push(...pinsRawMil);
    components.push({primitiveId:'c'+i,designator:'R'+(i+1),xMm:3.048,yMm:y*.0254,rotation:0,layer:1,locked:false,pinsRawMil});
    for (let j = 0; j < 3; j++) {
      const [startX,startY] = points[j], [endX,endY] = points[j+1];
      board.lines.push({primitiveId:net+'l'+j,net,layer:1,startX,startY,endX,endY,lineWidth:8,primitiveLock:false});
    }
    if (i%2) board.vias.push({primitiveId:'v'+i,net,x:100,y,diameter:24,holeDiameter:12,viaType:0,primitiveLock:false});
  }
  return {documentUuid:'scale',nets,components,board};
}

function scale(count) {
  const input = synthetic(count), heap = process.memoryUsage().heapUsed, start = performance.now();
  const model = boardModel(input), a = performance.now();
  const topology = analyzeTopology(model), b = performance.now();
  const rules = evaluateRules(model,{topologyResult:topology}), c = performance.now();
  const repairs = planTrackRepairs(model), end = performance.now();
  const heapDeltaBytes = process.memoryUsage().heapUsed-heap;
  const serializedModelBytes = Buffer.byteLength(JSON.stringify(model));
  const withinCliBufferLimit = serializedModelBytes < limit;
  return {components:model.components.length,pads:model.pads.length,nets:model.nets.length,lines:model.lines.length,
    vias:model.vias.length,findings:rules.findings.length,proposals:repairs.proposals.length,
    boardModelMs:a-start,analyzeTopologyMs:b-a,evaluateRulesMs:c-b,planTrackRepairsMs:end-c,totalMs:end-start,
    heapDeltaBytes,serializedModelBytes,withinCliBufferLimit,recommendChunking:!withinCliBufferLimit};
}

const sample = join(import.meta.dirname,'../work/phase1/official');
const ref4Dir = join(import.meta.dirname,'../test/fixtures/reference-4layer-mcu');
const ref4ProjectFile = 'reference-4layer-mcu.eprj3';
const ref4Pcb = '4400120044001200';
const pcb = '31fcc6617aca97ff';
const projectFile = 'eprj3-example.eprj3';
const pinned = {
  [projectFile]:'FFA09628574487BF78E8DF9B7921747DAC331D4D0C183CD1F919B68767D5D3CF',
  'pcb/PCB1.epcb2':'1677EE414708664F24042834C198720596552DB914DB84EB6EDE23CC14B973B2',
};

function applyModelPatch(model,patch) {
  const delLines = new Set(patch.deleteLineIds ?? []), delVias = new Set(patch.deleteViaIds ?? []);
  return {...model,
    lines:model.lines.filter(l => !delLines.has(l.id))
      .concat((patch.addLines ?? []).map((l,i) => ({...l,id:'repair:line:'+i,locked:false}))),
    vias:model.vias.filter(v => !delVias.has(v.id))
      .concat((patch.addVias ?? []).map((v,i) => ({...v,id:'repair:via:'+i,blindRule:null,locked:false})))};
}

function applySilkMoves(model,plan) {
  const moves = new Map(plan.proposals.map(p => [p.id,p.after]));
  return {...model,silkscreen:model.silkscreen.map(a => moves.get(a.id) ?? a)};
}

async function reference4LayerBenchmark() {
  const {model,schematic} = await loadEprj3Project(ref4Dir);
  const rulesBefore = evaluateRules(model).findings.length;
  const routing = planTrackRepairs(model,{repairNeckdowns:true,relocateViaInPad:true,allowLayerJump:true});
  const afterRouting = applyModelPatch(model,routing.combinedPatch);
  const rulesAfter = evaluateRules(afterRouting).findings.length;
  const viaInPadRelocated = routing.combinedPatch.deleteViaIds?.length ?? 0;
  const layerJumpViasAdded = (routing.combinedPatch.addVias ?? []).filter(v => v.net === 'GPIO_U1_11').length;
  const silkscreenBefore = auditSilkscreen(afterRouting).violations.length;
  const silkPlan = planSilkscreenPlacement(afterRouting);
  const afterFull = applySilkMoves(afterRouting,silkPlan);
  const silkscreenAfter = auditSilkscreen(afterFull).violations.length;
  const pouredMil = model.rawMil.pours.filter(p => p.net === 'GND' && p.layer === 15).map(p => {
    const [,x,y,w,h] = p.path[0];
    return {pourPrimitiveId:p.primitiveId,layer:p.layer,fills:[{fill:true,rings:[[x,y,x+w,y,x+w,y-h,x,y-h]]}]};
  });
  const physics = analyzePhysics({...model,pouredMil},{
    differentialPairs:[{posNet:'USB_DP',negNet:'USB_DM',targetOhms:90}],
  });
  const usbDiffPairMatched = physics.differentialPairs.filter(p => p.posNet === 'USB_DP' && p.negNet === 'USB_DM').length;
  const splitPlaneCrossings = physics.findings.filter(f => f.subtype === 'SPLIT_PLANE_CROSSING').length;
  const decouplingFindings = physics.findings.filter(f => f.ruleId === 'DECOUPLING_LOOP_EXCESS').length;
  const circuit = auditCircuitSemantics(model,{schematic});
  const circuitFindings = circuit.findings.length;
  const diffSvgBytes = Buffer.byteLength(renderDiffSvg(model,afterFull,{layout:'split'}),'utf8');
  assert.equal(model.copperLayers,4);
  assert.equal(model.components.length,120);
  assert.equal(model.pads.length,300);
  assert.equal(schematic.components.length,120);
  assert.equal(rulesAfter,0);
  assert.equal(viaInPadRelocated,1);
  assert.equal(layerJumpViasAdded,2);
  assert.equal(silkscreenBefore,16);
  assert.equal(silkscreenAfter,0);
  assert.equal(usbDiffPairMatched,1);
  assert.ok(splitPlaneCrossings >= 1);
  assert.ok(decouplingFindings >= 1);
  assert.equal(circuitFindings,2);
  assert.ok(diffSvgBytes < 140 * 1024);
  return {copperLayers:model.copperLayers,components:model.components.length,pads:model.pads.length,
    schematicComponents:schematic.components.length,rulesBefore,rulesAfter,viaInPadRelocated,
    layerJumpViasAdded,silkscreenBefore,silkscreenAfter,usbDiffPairMatched,splitPlaneCrossings,
    decouplingFindings,circuitFindings,diffSvgBytes};
}

async function command(...args) {
  const {stdout} = await promisify(execFile)(process.env.LCEDA_CLI || 'lceda-pro',args,
    {windowsHide:true,timeout:35000,maxBuffer:limit});
  const response = JSON.parse(stdout);
  assert.equal(response.ok,true,response.error?.code);
  return response.value;
}

async function activate(sid,targetPcb = pcb) {
  const invoke = code => command('invoke','--session',sid,'--timeout','30000','--code',code);
  for (let i = 0; i < 15; i++) {
    if (await invoke(`return (await eda.dmt_Pcb.getAllPcbsInfo())?.some(p=>p.uuid==="${targetPcb}") ?? false`) === true) {
      const active = await invoke(`const tab=await eda.dmt_EditorControl.openDocument("${targetPcb}");
        if (!tab) throw Error("NO_TAB");
        await eda.dmt_EditorControl.waitForDocumentReady(tab,10000);
        return (await eda.dmt_SelectControl.getCurrentDocumentInfo()).uuid`);
      assert.equal(active,targetPcb);
      return;
    }
    await delay(600);
  }
  throw Error('SAMPLE_PCB_NOT_READY');
}

async function liveScenarios(cli,sid,root,projectDir) {
  const readSnapshot = async () => boardModel(await cli.snapshot(sid,pcb));
  const readDrc = () => cli.drc(sid,pcb);
  const applyPatch = patch => cli.applyTrackPatch(sid,pcb,patch);
  const start = performance.now();
  const raw = await cli.snapshot(sid,pcb);
  const snapshotMs = performance.now()-start;
  const model = boardModel(raw);
  const topology = analyzeTopology(model);
  const rules = evaluateRules(model,{topologyResult:topology});
  const drcStart = performance.now();
  const {total:drcTotal} = await readDrc();
  const drcMs = performance.now()-drcStart;
  const {complete:coverageComplete,unknownReasons} = topology.coverage;
  const pouredCount = model.pouredMil?.length ?? 0;
  assert.equal(coverageComplete,true);
  assert.deepEqual(unknownReasons,[]);
  assert.ok(pouredCount > 0);
  const thermalSpokeCount = model.pouredMil.flatMap(p => p.fills).filter(f => f.fill === false && f.lineWidth > 0).length;
  assert.ok(thermalSpokeCount > 0);
  const {stackupValid} = analyzePhysics(model);
  const {defaultClearanceMm} = model.designRules;
  const silkscreenCount = model.silkscreen.length;
  assert.equal(stackupValid,true);
  assert.ok(defaultClearanceMm > 0 && silkscreenCount > 0);
  const baseline = {stackupValid,defaultClearanceMm,silkscreenCount,coverageComplete,unknownReasons,pouredCount,thermalSpokeCount,findings:rules.findings.length,
    drcTotal,snapshotMs,drcMs,totalMs:performance.now()-start};

  const targetNet = model.nets.find(n => n.trim() && n !== 'GND' && !model.undeclaredNets.includes(n));
  assert.ok(targetNet);
  const scope = {allowedNets:[targetNet],allowedLayers:[1]};
  const tracks = points => segments(points).map(l => ({...l,net:targetNet,width:.254}));
  const execute = (plan,patch,beforeDrc) => executeTrackEdit({plan,patch,beforeDrc,readSnapshot,readDrc,applyPatch,
    apply:true,save:true,rebuildPours:true,runNativeDrc:true,autoRollback:true,
    saveDocument:() => cli.saveDocument(sid,pcb),rollbackPatch:result => cli.undoTrackPatch(sid,pcb,result)});

  const repairStart = performance.now();
  // Keep both dangling endpoints unchanged when the planner straightens the U.
  // Leave 23 mil between the straightened 10 mil trace and the later 24 mil GND via.
  const u = [[460,460],[460,540],[540,540],[540,460]].map(point => point.map(v => v*.0254));
  await applyPatch({...scope,addLines:tracks(u),rebuildPours:true,save:true});
  const backup = await createBackupCopy(projectDir,join(root,'backup'));
  const beforeModel = await readSnapshot(), beforeDrc = await readDrc();
  const repairs = planTrackRepairs(beforeModel,{allowedNets:scope.allowedNets});
  const plan = createEditPlan(beforeModel,{...scope,...backup});
  const fixed = await execute(plan,repairs.combinedPatch,beforeDrc);
  assert.equal(fixed.status,'PASS');
  assert.equal(fixed.saved,true);
  const {rebuiltPourLayers} = fixed.patchResult;
  assert.ok(rebuiltPourLayers.includes(1));
  assert.ok(fixed.outcome.deltas.drc.delta <= 0);
  const after = await readSnapshot(), afterTopology = analyzeTopology(after);
  const styleViolations = evaluateRules(after,{topologyResult:afterTopology}).findings
    .filter(f => f.net === targetNet && f.category === 'style').length;
  assert.equal(styleViolations,0);
  assert.equal(afterTopology.coverage.complete,true);
  const repairAndRebuild = {targetNet,status:fixed.status,saved:fixed.saved,rebuiltPourLayers,
    drcDelta:fixed.outcome.deltas.drc.delta,styleViolations,coverageComplete:afterTopology.coverage.complete,
    totalMs:performance.now()-repairStart};

  const viaStart = performance.now();
  const viaBackup = await createBackupCopy(projectDir,join(root,'via-backup'));
  const viaPlan = createEditPlan(after,{...viaBackup,allowedNets:['GND'],allowedLayers:[1,2],allowViaChanges:true});
  const via = {net:'GND',x:500*.0254,y:500*.0254,drill:12*.0254,diameter:24*.0254,viaType:0};
  const added = await execute(viaPlan,{addVias:[via]},await readDrc());
  assert.equal(added.status,'PASS');
  assert.equal(added.saved,true);
  const {createdViaIds,rebuiltPourLayers:viaLayers} = added.patchResult;
  const viaDelta = added.outcome.deltas.drc.delta;
  assert.equal(createdViaIds.length,1);
  assert.ok(viaLayers.includes(1) && viaLayers.includes(2) && viaDelta <= 0);

  const silkModel = await readSnapshot();
  const actual = silkModel.vias.find(v => v.id === createdViaIds[0]);
  assert.equal(actual?.net,via.net);
  for (const key of ['x','y','drill','diameter']) assert.ok(Math.abs(actual[key]-via[key]) < 1e-6,key);
  const label = silkModel.silkscreen.find(a => a.key === 'Designator' && a.visible && !a.locked);
  assert.ok(label);
  const {id,y,rotationDeg:rotation} = label, x = label.x+.0254;
  const silkPlan = {schema:'lceda.silkscreen-plan/v1',documentUuid:pcb,proposals:[{id,after:{...label,x}}],
    patch:{allowedAttributeIds:[id],updates:[{id,x,y,rotation}]}};
  const silkBefore = await readDrc();
  let silkscreenDrcDelta;
  const undo = result => cli.undoSilkscreenPatch(sid,pcb,result);
  const silk = await executeSilkscreenEdit({model:silkModel,plan:silkPlan,apply:true,readSnapshot,
    applyPatch:p => cli.applySilkscreenPatch(sid,pcb,p),rollbackPatch:undo,
    runNativeDrc:true,beforeDrc:silkBefore,readDrc:async () => {
      const drc = await readDrc();
      silkscreenDrcDelta = drc.total-silkBefore.total;
      return drc;
    }});
  assert.equal(silk.status,'PASS',silk.error);
  assert.ok(silkscreenDrcDelta <= 0);
  await undo(silk.patchResult);
  assert.deepEqual((await readSnapshot()).silkscreen,silkModel.silkscreen);
  const viaAndSilkscreen = {status:added.status,createdViaIds,rebuiltPourLayers:viaLayers,drcDelta:viaDelta,
    silkscreenStatus:silk.status,silkscreenDrcDelta,totalMs:performance.now()-viaStart};

  const rollbackStart = performance.now();
  const savedModel = await readSnapshot(), savedDrc = await readDrc();
  const {manifestSha256:beforeDisk} = await hashDirectory(projectDir);
  assert.match(beforeDisk,/^[a-f0-9]{64}$/i);
  const savedBackup = await createBackupCopy(projectDir,join(root,'saved-backup'));
  assert.equal(savedBackup.backupSha256,beforeDisk);
  const outside = tracks([[139.7,127],[142.24,127],[142.24,129.54]]);
  const result = await execute(createEditPlan(savedModel,{...scope,...savedBackup}),{addLines:outside},savedDrc);
  const diskUntouched = (await hashDirectory(projectDir)).manifestSha256 === beforeDisk;
  const {status,rolledBack,rollbackVerified,saved} = result;
  assert.equal(status,'ROLLED_BACK');
  assert.equal(rolledBack,true);
  assert.equal(rollbackVerified,true);
  assert.equal(saved,false);
  assert.ok(result.outcome.deltas.drc.delta > 0);
  assert.equal(diskUntouched,true);
  const drcRollback = {status,rolledBack,rollbackVerified,saved,diskUntouched,
    drcDelta:result.outcome.deltas.drc.delta,totalMs:performance.now()-rollbackStart};
  return {baseline,repairAndRebuild,viaAndSilkscreen,drcRollback};
}

async function liveRef4Scenarios(cli,sid,root,projectDir) {
  const start = performance.now();
  await command('invoke','--session',sid,'--timeout','30000','--code',
    'if (typeof eda.pcb_PrimitivePour?.rebuildAllCopperRegions === "function") await eda.pcb_PrimitivePour.rebuildAllCopperRegions(); else await eda.pcb_PrimitivePour.rebuildCopperRegionsByLayer([1,2,15,16]); await eda.pcb_Document.save(); return true;');
  const readSnapshot = async () => boardModel(await cli.snapshot(sid,ref4Pcb));
  const readDrc = () => cli.drc(sid,ref4Pcb);
  const snapStart = performance.now();
  const before = await readSnapshot();
  const snapshotMs = performance.now()-snapStart;
  const topology = analyzeTopology(before);
  assert.equal(topology.coverage.complete,true);
  assert.equal(before.components.length,120);
  assert.equal(before.pads.length,300);
  const physics = analyzePhysics(before,{differentialPairs:[{posNet:'USB_DP',negNet:'USB_DM',targetOhms:90}]});
  const usbDiffPairMatched = physics.differentialPairs.filter(p => p.posNet === 'USB_DP' && p.negNet === 'USB_DM').length;
  const splitPlaneCrossings = physics.findings.filter(f => f.subtype === 'SPLIT_PLANE_CROSSING').length;
  assert.equal(physics.impedanceStatus,'OK');
  assert.equal(usbDiffPairMatched,1);
  assert.ok(splitPlaneCrossings >= 1);
  const circuitFindings = auditCircuitSemantics(before).findings.length;
  assert.equal(circuitFindings,2);

  const trackBackup = await createBackupCopy(projectDir,join(root,'track-backup'));
  const allowedNets = before.nets.filter(n => n.trim());
  const trackPlan = createEditPlan(before,{...trackBackup,allowedNets,allowedLayers:[1,2,15,16],allowViaChanges:true});
  const repairs = planTrackRepairs(before,{repairNeckdowns:true,relocateViaInPad:true,allowLayerJump:true,rebuildPours:true});
  const trackDrcBefore = await readDrc();
  const trackResult = await executeTrackEdit({plan:trackPlan,patch:repairs.combinedPatch,beforeDrc:trackDrcBefore,
    readSnapshot,readDrc,applyPatch:p => cli.applyTrackPatch(sid,ref4Pcb,p),
    rollbackPatch:r => cli.undoTrackPatch(sid,ref4Pcb,r),saveDocument:() => cli.saveDocument(sid,ref4Pcb),
    apply:true,save:true,rebuildPours:true,runNativeDrc:true,autoRollback:true});
  assert.equal(trackResult.status,'PASS');
  assert.ok(trackResult.outcome.deltas.drc.delta <= 0);
  const afterTrack = await readSnapshot();
  const rulesAfter = evaluateRules(afterTrack).findings.length;
  assert.equal(rulesAfter,0);

  const silkBefore = auditSilkscreen(afterTrack).violations.length;
  const silkPlan = planSilkscreenPlacement(afterTrack);
  const silkDrcBefore = await readDrc();
  let silkDrcDelta = 0;
  const silkResult = await executeSilkscreenEdit({model:afterTrack,plan:silkPlan,apply:true,save:true,
    readSnapshot,applyPatch:p => cli.applySilkscreenPatch(sid,ref4Pcb,p),
    rollbackPatch:r => cli.undoSilkscreenPatch(sid,ref4Pcb,r),
    saveDocument:() => cli.saveDocument(sid,ref4Pcb),runNativeDrc:true,beforeDrc:silkDrcBefore,
    readDrc:async () => {
      const drc = await readDrc();
      silkDrcDelta = drc.total-silkDrcBefore.total;
      return drc;
    }});
  assert.equal(silkResult.status,'PASS',silkResult.error);
  assert.ok(silkDrcDelta <= 0);
  const silkAfter = auditSilkscreen(await readSnapshot()).violations.length;
  assert.equal(silkBefore,16);
  assert.equal(silkAfter,0);
  return {snapshotMs,coverageComplete:topology.coverage.complete,usbDiffPairMatched,splitPlaneCrossings,
    circuitFindings,trackStatus:trackResult.status,rulesAfter,trackDrcDelta:trackResult.outcome.deltas.drc.delta,
    silkStatus:silkResult.status,silkBefore,silkAfter,silkDrcDelta,totalMs:performance.now()-start};
}

async function liveTempRoot(options,sourceDir = sample) {
  const parent = await realpath(tmpdir());
  if (options.tempRoot != null) assert.equal(relative(parent,await realpath(options.tempRoot)),'','UNSAFE_TEMP_ROOT');
  const rel = relative(await realpath(sourceDir),parent);
  assert.ok(rel === '..' || rel.startsWith('..'+sep) || isAbsolute(rel),'UNSAFE_TEMP_ROOT');
  return parent;
}

async function openHeadlessClone(cli,sourceDir,projectFileName,targetPcb,tempParent,prefix,expectedSha256) {
  const root = await mkdtemp(join(tempParent,prefix));
  let sid;
  try {
    const projectDir = join(root,'project'), file = join(projectDir,projectFileName);
    const clone = await createBackupCopy(sourceDir,projectDir);
    if (expectedSha256) assert.equal(clone.backupSha256,expectedSha256);
    const existing = await command('session','list');
    const opened = await command('open','--headless','--path',file);
    assert.match(opened.sessionId,/^[a-zA-Z0-9_-]{1,128}$/);
    assert.equal(opened.headless,true);
    assert.notEqual(opened.origin,'user');
    assert.ok(!existing.some(s => s.sessionId === opened.sessionId));
    assert.equal(relative(file,opened.path),'');
    sid = opened.sessionId;
    const current = (await cli.sessions()).find(s => s.sessionId === sid);
    if (current && (!current.headless || current.origin === 'user')) {
      sid = undefined;
      throw Error('UNSAFE_SESSION');
    }
    assert.ok(current,'SESSION_NOT_ALIVE');
    await activate(sid,targetPcb);
    return {root,projectDir,sid};
  } catch (err) {
    try {
      if (sid) await command('session','close','--session',sid);
    } finally { await rm(root,{recursive:true,force:true,maxRetries:5}); }
    throw err;
  }
}

export async function runLiveBenchmark(options = {}) {
  const source = await hashDirectory(sample);
  assert.equal(source.fileCount,Object.keys(pinned).length,'UNEXPECTED_SAMPLE_FILES');
  for (const [path,hash] of Object.entries(pinned))
    assert.equal(source.files.find(f => f.path === path)?.sha256.toUpperCase(),hash,path);
  const cli = officialCli();
  const tempParent = await liveTempRoot(options,sample);
  let results;
  const twoLayer = await openHeadlessClone(cli,sample,projectFile,pcb,tempParent,'pcbilot-live-',source.manifestSha256);
  try {
    results = await liveScenarios(cli,twoLayer.sid,twoLayer.root,twoLayer.projectDir);
  } finally {
    try {
      await command('session','close','--session',twoLayer.sid);
    } finally { await rm(twoLayer.root,{recursive:true,force:true,maxRetries:5}); }
  }
  const ref4TempParent = await liveTempRoot(options,ref4Dir);
  const ref4Hash = (await hashDirectory(ref4Dir)).manifestSha256;
  const fourLayer = await openHeadlessClone(cli,ref4Dir,ref4ProjectFile,ref4Pcb,ref4TempParent,'pcbilot-live-ref4-',ref4Hash);
  try {
    results.reference4LayerLive = await liveRef4Scenarios(cli,fourLayer.sid,fourLayer.root,fourLayer.projectDir);
  } finally {
    try {
      await command('session','close','--session',fourLayer.sid);
    } finally { await rm(fourLayer.root,{recursive:true,force:true,maxRetries:5}); }
  }
  return results;
}

export async function runBenchmarkMatrix(options = {}) {
  const scales = [...new Set(options.scales ?? [100,300,1000])].sort((a,b) => a-b);
  if (scales.some(n => !Number.isSafeInteger(n) || n < 1)) throw Error('INVALID_SCALE');
  const parent = options.live === true ? await liveTempRoot(options) : options.tempRoot ?? tmpdir();
  const root = await mkdtemp(join(parent,'pcbilot-matrix-'));
  const comparison = [];
  try {
    for (const mode of ['raw-cli','diff-only','pcbilot-guarded']) comparison.push(await compare(root,mode));
  } finally { await rm(root,{recursive:true,force:true}); }
  const v1Capabilities = {viaAndLayerJump:await viaAndLayerJump(),physicsAudit:physicsAudit(),silkscreenAdjacency:silkscreenAdjacency()};
  const reference4Layer = await reference4LayerBenchmark();
  const report = {v1Capabilities,reference4Layer,comparison,denseBoard:await denseBenchmark(),scale:scales.map(scale),cliBufferLimitBytes:limit,
    chunkingPolicy:'Recommend chunking at >= 32 MiB of serialized model JSON. Local CPU and heap measurements exclude CLI transport.'};
  if (options.live === true) report.live = await runLiveBenchmark(options);
  return report;
}

export function formatMarkdownReport({comparison,denseBoard,v1Capabilities,reference4Layer,scale,chunkingPolicy,live}) {
  const row = (...cells) => '| '+cells.join(' | ')+' |';
  const ms = n => n.toFixed(3);
  const lines = ['# PCBilot benchmark matrix','',
    'Synthetic local edits with simulated DRC. Baselines receive manual patches. After values precede recovery.','',
    '## Comparison','',
    row('Mode','Valid fixes (3)','Blocked (2)','Rolled back (2)','Integrity (4)'),
    '|---|---:|---:|---:|---:|',
    ...comparison.map(m => row(m.mode,...[m.validFixSuccessRate,m.outOfScopeBlockedRate,
      m.regressionRollbackRate,m.postFailureIntegrityRate].map(n => n*100+'%'))),'',
    '## Scenarios','',
    row('Mode','Scenario','Status','Reason','Writes','Violations','Length mm','Connected after','DRC Δ','Restored','Intact'),
    '|---|---|---|---|---:|---|---|---|---:|---|---|',
    ...comparison.flatMap(m => m.scenarios.map(s => row(m.mode,s.id,s.status,s.reasons.join(', ') || '-',
      s.writes,s.before.violations+' → '+s.after.violations,ms(s.before.lengthMm)+' → '+ms(s.after.lengthMm),
      s.after.connected,s.drcDelta,s.restored,s.intact))),'',
    '## Dense Board','',
    'Synthetic 0.5 mm QFP row. '+denseBoard.automaticRepairs+' automatic repairs including redundant loop removal.','',
    row('Rule','Initial findings'),'|---|---:|',
    ...Object.entries(denseBoard.initialFindingsByRule).map(([id,n]) => row(id,n)),'',
    row('GND connected / cutout isolated','A* crossings','Connectivity preserved','Style remaining','Manufacturing remaining'),
    '|---|---:|---|---:|---:|',
    row(denseBoard.gndPourConnected,denseBoard.aStarRoutes,denseBoard.connectivityPreserved,
      denseBoard.repairedStyleViolations,denseBoard.remainingManufacturing),'',
    '## Scale','',
    row('Components','Pads','Nets','Lines','Vias','Findings','Proposals','boardModel ms','analyzeTopology ms',
      'evaluateRules ms','planTrackRepairs ms','Total ms','Heap Δ bytes','JSON bytes','Within limit','Chunk'),
    '|'+ '---:|'.repeat(16),
    ...scale.map(s => row(s.components,s.pads,s.nets,s.lines,s.vias,s.findings,s.proposals,
      ...[s.boardModelMs,s.analyzeTopologyMs,s.evaluateRulesMs,s.planTrackRepairsMs,s.totalMs].map(ms),
      s.heapDeltaBytes,s.serializedModelBytes,s.withinCliBufferLimit,s.recommendChunking)),'',chunkingPolicy];
  if (v1Capabilities) lines.push('','## 1.0.0 Capabilities','',row('Scenario','Measurements'),'|---|---|',
    ...Object.entries(v1Capabilities).map(([name,data]) => row(name,
      Object.entries(data).map(([key,value]) => key+': '+value).join(', '))));
  if (reference4Layer) {
    const f = reference4Layer;
    lines.push('','## Reference 4-Layer MCU Board (120 Components)','',
      row('Metric','Value'),'|---|---:|',
      row('Copper layers / Components / Pads',`${f.copperLayers} / ${f.components} / ${f.pads}`),
      row('Schematic components',f.schematicComponents),
      row('Track/via rules (before → after)',`${f.rulesBefore} → ${f.rulesAfter}`),
      row('Via-in-pad relocated / Layer-jump vias added',`${f.viaInPadRelocated} / ${f.layerJumpViasAdded}`),
      row('Silkscreen violations (before → after)',`${f.silkscreenBefore} → ${f.silkscreenAfter}`),
      row('USB diff pair / Split crossings / Decoupling findings',`${f.usbDiffPairMatched} / ${f.splitPlaneCrossings} / ${f.decouplingFindings}`),
      row('Circuit semantics findings',f.circuitFindings),
      row('Split-diff SVG bytes',f.diffSvgBytes));
  }
  if (live) {
    const {baseline:b,repairAndRebuild:r,viaAndSilkscreen:v,drcRollback:u,reference4LayerLive:f} = live;
    lines.push('','## Live Hardware-in-the-Loop','',
      row('Scenario','Total ms','Native DRC','Measurements'),'|---|---:|---|---|',
      row('baseline',ms(b.totalMs),'Total '+b.drcTotal,
        `Coverage complete: ${b.coverageComplete}, unknown: ${JSON.stringify(b.unknownReasons)}, pours: ${b.pouredCount}, thermal spokes: ${b.thermalSpokeCount}, snapshot: ${ms(b.snapshotMs)} ms, DRC: ${ms(b.drcMs)} ms`+
        (v ? `, stackup valid: ${b.stackupValid}, default clearance: ${b.defaultClearanceMm} mm, silkscreen: ${b.silkscreenCount}` : '')),
      row('repairAndRebuild',ms(r.totalMs),'Δ '+r.drcDelta,
        `${r.status}, saved: ${r.saved}, rebuilt layers: ${r.rebuiltPourLayers.join(', ')}, style violations: ${r.styleViolations}, coverage complete: ${r.coverageComplete}`),
      ...(v ? [row('viaAndSilkscreen',ms(v.totalMs),'Δ '+v.drcDelta,
        v.status+', vias: '+v.createdViaIds.length+', rebuilt layers: '+v.rebuiltPourLayers.join(', ')+
        ', silkscreen: '+v.silkscreenStatus+', DRC Δ '+v.silkscreenDrcDelta)] : []),
      row('drcRollback',ms(u.totalMs),'Δ '+u.drcDelta,
        `${u.status}, rolled back: ${u.rolledBack}, verified: ${u.rollbackVerified}, saved: ${u.saved}, disk untouched: ${u.diskUntouched}`),
      ...(f ? [row('reference4LayerLive',ms(f.totalMs),'Δ '+f.trackDrcDelta+' / '+f.silkDrcDelta,
        `snapshot: ${ms(f.snapshotMs)} ms, coverage complete: ${f.coverageComplete}, tracks: ${f.trackStatus} (rules after: ${f.rulesAfter}), silkscreen: ${f.silkStatus} (${f.silkBefore} → ${f.silkAfter}), USB diff: ${f.usbDiffPairMatched}, split crossings: ${f.splitPlaneCrossings}, circuit findings: ${f.circuitFindings}`)] : []));
  }
  return lines.join('\n');
}

if (import.meta.main) {
  const report = await runBenchmarkMatrix({live:process.argv.includes('--live')});
  console.log(process.argv.includes('--markdown') ? formatMarkdownReport(report) : JSON.stringify(report,null,2));
}
