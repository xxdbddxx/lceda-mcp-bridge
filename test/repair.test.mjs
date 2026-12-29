import test from 'node:test';
import assert from 'node:assert/strict';
import { planTrackRepairs } from '../src/core/repair.mjs';
import { evaluateRules } from '../src/core/rules.mjs';
import { analyzeTopology } from '../src/core/topology.mjs';
import { createEditPlan } from '../src/core/edit-guard.mjs';
import { executeTrackEdit } from '../src/core/edit-executor.mjs';

function board(points = [[0,0],[1,1]]) {
  return {schema:'lceda.board/v1',units:'mm',documentUuid:'pcb',copperLayers:2,copperLayerIds:[1,2],
    nets:['A','B'],undeclaredNets:[],components:[],pads:[],vias:[],
    lines:points.slice(1).map((end,i) => ({id:'l'+i,net:'A',layer:1,width:0.1,start:points[i],end,locked:false})),
    rawMil:{arcs:[],polylines:[],pours:[],fills:[],regions:[]}};
}
const pad = (x,y,net = 'B') => ({x,y,id:'p'+x,net,layer:12,componentId:null,rotationDeg:0,
  shapeRawMil:['RECT',6,6],holeRawMil:null});
const via = (x,y) => ({x,y,id:'v'+x,net:'B',diameter:0.2,drill:0.1,viaType:0,blindRule:null});
const patched = (m,p) => ({...m,lines:m.lines.filter(l => !p.deleteLineIds.includes(l.id))
  .concat(p.addLines.map((l,i) => ({...l,id:'new'+i,locked:false})))});

test('diagonal repair executes with connected pads and a short chamfer', async () => {
  let model = board();
  model.pads = [pad(0,0,'A'),pad(1,1,'A')];
  const plan = createEditPlan(model,{allowedNets:['A'],backupPath:'before.epro2'});
  const {combinedPatch:patch,proposals} = planTrackRepairs(model);
  assert.equal(proposals[0].candidateIndex,1);
  assert.equal(patch.addLines.length,3);
  const [a,b,c] = patch.addLines;
  assert.equal(a.end[1],0);
  assert.equal(c.start[0],1);
  assert.ok(Math.abs(Math.hypot(b.end[0]-b.start[0],b.end[1]-b.start[1])-0.3) < 1e-12);
  const result = await executeTrackEdit({plan,patch,apply:true,readSnapshot:async () => model,
    applyPatch:async p => { model = patched(model,p); }});
  assert.equal(result.status,'PASS');
  assert.equal(evaluateRules(model).findings.length,0);
  assert.equal(analyzeTopology(model).nets[0].status,'connected');
});

test('stairs and redundant detours shorten without new findings', () => {
  for (const points of [[[0,0],[0.3,0],[0.3,0.3],[0.6,0.3],[0.6,0.6],[0.9,0.6]],
    [[0,0],[0,1],[2,1],[2,0]]]) {
    const m = board(points);
    const r = planTrackRepairs(m);
    assert.ok(r.summary.totalLengthDeltaMm < 0);
    assert.equal(evaluateRules(patched(m,r.combinedPatch)).findings.length,0);
  }
});

test('a chamfer that would recreate a staircase falls back to one clean bend', () => {
  const m = board([[0,0],[0.3,0],[0.3,0.3],[0.6,0.3],[0.6,0.6]]);
  const {combinedPatch} = planTrackRepairs(m);
  assert.equal(combinedPatch.addLines.length,2);
  assert.equal(evaluateRules(patched(m,combinedPatch)).findings.length,0);
});

test('vias, multilayer pads and crossing traces block only the affected candidates', () => {
  for (const kind of ['via','pad','line']) {
    const m = board();
    if (kind === 'via') m.vias.push(via(0.6,0));
    if (kind === 'pad') m.pads.push(pad(0.6,0));
    if (kind === 'line') m.lines.push({...m.lines[0],id:'other',net:'B',start:[0.6,-1],end:[0.6,0.5]});
    assert.equal(planTrackRepairs(m).proposals[0].candidateIndex,2);
    m.vias.push(via(0,0.6));
    const r = planTrackRepairs(m);
    assert.equal(r.skipped[0].reason,'CLEARANCE_CONFLICT');
    assert.deepEqual(r.combinedPatch,{deleteLineIds:[],addLines:[]});
  }
});

test('locked lines, cycles that would introduce detours, mixed widths and lost branch connections are refused', () => {
  const m = board();
  m.lines[0].locked = true;
  assert.equal(planTrackRepairs(m).skipped[0].reason,'LOCKED_LINE');
  const ring = board([[0,0],[0,1],[1,1],[1,0],[0,0]]);
  assert.equal(planTrackRepairs(ring).skipped[0].reason,'NON_SIMPLE_CHAIN');
  const mixed = board([[0,0],[0,1],[2,1],[2,0]]);
  mixed.lines[1].width = 0.2;
  assert.equal(planTrackRepairs(mixed).skipped[0].reason,'HETEROGENEOUS_SEGMENTS');
  const branch = board();
  branch.lines.push({...branch.lines[0],id:'branch',start:[0.5,0.5],end:[0.6,0.5]});
  assert.equal(planTrackRepairs(branch).skipped[0].reason,'NON_SIMPLE_CHAIN');
});

test('deterministic selection, overlapping diagnoses, exceptions and validation', () => {
  const m = board([[0,0],[0,0.3],[0.3,0.3],[0.3,0.1]]);
  const r = planTrackRepairs(m);
  assert.deepEqual(r,planTrackRepairs(m));
  assert.equal(r.skipped[0].reason,'OVERLAPPING_PROPOSAL');
  assert.equal(planTrackRepairs(m,{allowedNets:['B']}).summary.totalTargetFindings,0);
  assert.equal(planTrackRepairs(m,{ruleOptions:{exceptions:{exemptNets:['A']}}}).proposals.length,0);
  assert.throws(() => planTrackRepairs({}),/INVALID_BOARD_MODEL/);
  for (const o of [null,{allowedNets:[1]},{clearanceMm:0},{clearanceMm:Infinity},{chamferMm:-1},
    {chamferMm:NaN},{ruleOptions:{maxChamferMm:0.2}},{ruleOptions:{copperLayerIds:[]}}])
    assert.throws(() => planTrackRepairs(m,o),/INVALID_REPAIR_OPTIONS/);
});

const mil = mm => mm/0.0254;
const rect = (x,y,w,h) => ['R',...[x,y+h,w,h].map(mil)];

test('0.5 mm pitch rotated pads leave a precise narrow channel', () => {
  for (const shape of ['RECT','OVAL','ELLIPSE']) {
    const m = board([[0,0],[4,2]]);
    m.pads = [-0.25,0.25].map(y => ({...pad(1.5,y),id:'p'+y,layer:1,rotationDeg:90,
      shapeRawMil:[shape,mil(0.2),mil(2)]}));
    const options = {clearanceMm:0.1};
    const r = planTrackRepairs(m,options);
    assert.equal(r.proposals[0].candidateIndex,1);
    assert.deepEqual(r.combinedPatch.addLines[0].end[1],0);
    assert.equal(evaluateRules(patched(m,r.combinedPatch),{minClearanceMm:0.1}).findings.length,0);
    m.pads[0].y += 0.001;
    assert.equal(planTrackRepairs(m,options).proposals[0].candidateIndex,2);
  }
});

test('stadium shoulders extend beyond an ellipse but clear rectangular corners', () => {
  const m = board([[0,0],[3,2]]);
  const p = {...pad(-0.9,0.4),shapeRawMil:['OVAL',mil(2),mil(0.4)]};
  m.pads.push(p);
  assert.equal(planTrackRepairs(m).skipped[0].reason,'CLEARANCE_CONFLICT');
  p.shapeRawMil[0] = 'ELLIPSE';
  assert.equal(planTrackRepairs(m).proposals[0].candidateIndex,1);
  p.y = 0.445;
  p.shapeRawMil[0] = 'OVAL';
  assert.equal(planTrackRepairs(m).proposals[0].candidateIndex,1);
  p.shapeRawMil[0] = 'RECT';
  assert.equal(planTrackRepairs(m).skipped[0].reason,'CLEARANCE_CONFLICT');
});

test('blocked L corners use a monotone horizontal Z with two short chamfers', () => {
  const m = board([[0,0],[3,2]]);
  m.vias = [via(3,0),via(0,2)];
  const r = planTrackRepairs(m);
  assert.deepEqual(r,planTrackRepairs(m));
  const lines = r.combinedPatch.addLines;
  assert.equal(r.proposals[0].candidateIndex,3);
  assert.equal(lines.length,5);
  for (const [i,{start:[x,y],end:[u,v]}] of lines.entries()) {
    assert.ok(x <= u && y <= v);
    if (i%2) {
      assert.ok(Math.abs((u-x)-(v-y)) < 1e-12);
      assert.ok(Math.abs(Math.hypot(u-x,v-y)-0.3) < 1e-12);
    } else assert.ok(i === 2 ? x === u : y === v);
    for (const p of m.vias) assert.ok(Math.hypot(Math.max(x-p.x,p.x-u,0),Math.max(y-p.y,p.y-v,0)) >= 0.35);
  }
  assert.equal(evaluateRules(patched(m,r.combinedPatch)).findings.length,0);
});

test('bounded A* crosses staggered gates with off-grid endpoints and no simple Z', () => {
  const m = board([[0,0],[4.1,3.1]]);
  m.rawMil.regions = [[2,-3,0.1,4],[2,2.1,0.1,4],[-3,1.5,4,0.1],[3,1.5,4,0.1]]
    .map((args,i) => ({primitiveId:'gate'+i,path:rect(...args),ruleTypes:[5]}));
  const r = planTrackRepairs(m);
  const lines = r.combinedPatch.addLines;
  assert.deepEqual(lines[0].start,[0,0]);
  assert.deepEqual(lines.at(-1).end,[4.1,3.1]);
  assert.ok(lines.length >= 4);
  assert.equal(evaluateRules(patched(m,r.combinedPatch)).findings.length,0);
});

test('outline, keepout, solid fill, thick polyline and arc block the first route', () => {
  for (const [kind,data] of [
    ['polylines',{path:[70,20,'ARC',-180,30,20]}],
    ['polylines',{layer:11,path:['M',40,-10,'L',40,10]}],
    ['regions',{ruleTypes:[5],polygon:{polygon:rect(1,-0.1,0.2,0.2)}}],
    ['fills',{complexPolygon:{polygon:rect(1,-0.1,0.2,0.2)}}],
    ['polylines',{lineWidth:10,points:[{x:40,y:12},{x:60,y:12}]}],
    ['arcs',{startX:40,startY:12,endX:60,endY:12,referenceX:50,referenceY:2,lineWidth:2}]
  ]) {
    const m = board([[0,0],[3,2]]);
    m.rawMil[kind].push({primitiveId:'wall',layer:1,net:'B',...data});
    assert.equal(planTrackRepairs(m).proposals[0].candidateIndex,2,kind);
    m.rawMil[kind][0].layer = 2;
    assert.equal(planTrackRepairs(m).proposals[0].candidateIndex,1);
  }
});

test('solid interiors and full barriers refuse repairs, exemptions are respected', () => {
  for (const kind of ['regions','fills','polylines']) {
    const m = board();
    const barrier = {primitiveId:'barrier',layer:kind === 'polylines' ? 11 : 1,
      path:kind === 'polylines' ? [20,-200,20,200] : rect(-2,-2,5,5)};
    m.rawMil[kind].push(barrier);
    assert.equal(planTrackRepairs(m).skipped[0].reason,'CLEARANCE_CONFLICT');
    if (kind === 'regions') barrier.ruleTypes = [2];
    else if (kind === 'fills') barrier.net = 'A';
    else barrier.layer = 2;
    assert.equal(planTrackRepairs(m).proposals.length,1);
  }
});

test('unknown pads are local and pours only flag affected layers', () => {
  const m = board();
  m.pads.push({...pad(20,20),shapeRawMil:['POLYGON',[]]});
  const pour = {primitiveId:'pour',layer:2,net:'B',path:rect(-5,-5,10,10)};
  m.rawMil.pours.push(pour);
  assert.equal(planTrackRepairs(m).pourRebuildRecommended,false);
  pour.layer = 1;
  const r = planTrackRepairs(m);
  assert.equal(r.pourRebuildRecommended,true);
  assert.equal(r.proposals[0].pourRebuildRecommended,true);
  assert.equal(r.coverageComplete,false);
  m.pads[0].x = m.pads[0].y = 0;
  assert.equal(planTrackRepairs(m).pourRebuildRecommended,false);
  assert.equal(planTrackRepairs(m).skipped[0].reason,'CLEARANCE_CONFLICT');
});

test('grid configuration requires finite positive numbers', () => {
  for (const key of ['gridStepMm','searchMarginMm']) for (const value of [0,-1,NaN,Infinity,'1'])
    assert.throws(() => planTrackRepairs(board(),{[key]:value}),/INVALID_REPAIR_OPTIONS/);
});

test('later nets avoid accepted traces and can cross removed traces', () => {
  for (const [start,end,expected] of [[[6,0.5],[2,-1],2],[[1,2],[3,3.5],1]]) {
    const m = board([[0,0],[4,4]]);
    m.lines.push({...m.lines[0],id:'other',net:'B',start,end});
    const before = structuredClone(m);
    const r = planTrackRepairs(m);
    assert.deepEqual(r.proposals.map(p => [p.net,p.candidateIndex]),[['A',1],['B',expected]]);
    assert.deepEqual(m,before);
    assert.equal(evaluateRules(patched(m,r.combinedPatch)).findings.length,0);
  }
});

test('a forced nonmonotone detour cannot replace a redundant detour', () => {
  const m = board([[0,0],[0,2],[4,2],[4,0]]);
  m.rawMil.fills.push({primitiveId:'wall',layer:1,net:'B',path:rect(1,-1,2,2)});
  const r = planTrackRepairs(m);
  assert.equal(r.skipped[0].reason,'CLEARANCE_CONFLICT');
  assert.equal(r.proposals.length,0);
});

test('shallow arc permits routing inside its chord disk on the center side', () => {
  const m = board([[0,0],[3,2]]);
  const arc = {primitiveId:'arc',net:'B',layer:1,startX:25,startY:20,endX:95,endY:20,lineWidth:4};
  m.rawMil.arcs.push({...arc,arcAngle:-10});
  assert.equal(planTrackRepairs(m).proposals[0].candidateIndex,1);
  m.rawMil.arcs[0] = arc;
  assert.equal(planTrackRepairs(m).proposals[0].candidateIndex,2);
});

test('first route fits the notch of a custom L pad', () => {
  const m = board();
  m.pads.push({...pad(0,0),shapeRawMil:['POLYGON',[-60,-60,60,-60,60,-20,-20,-20,-20,60,-60,60]]});
  assert.equal(planTrackRepairs(m).proposals[0].candidateIndex,1);
});

test('loop removal prefers the diagonal and preserves connected terminals', () => {
  const m = board([[0,0],[2,0],[2,2],[0,0]]);
  m.pads = [pad(0,0,'A'),pad(2,2,'A')];
  const plan = planTrackRepairs(m);
  assert.deepEqual(plan.combinedPatch,{deleteLineIds:['l2'],addLines:[]});
  assert.equal(plan.proposals[0].findingRuleId,'SAME_NET_REDUNDANT_LOOP');
  const after = patched(m,plan.combinedPatch);
  assert.equal(analyzeTopology(after).nets[0].status,'connected');
  assert.deepEqual(evaluateRules(after).findings,[]);
  for (const l of m.lines) l.locked = true;
  assert.equal(planTrackRepairs(m).skipped[0].reason,'LOCKED_LINE');
});

test('parallel edges retain the wider trunk and resolve multiple cycles deterministically', () => {
  const m = board([[0,0],[2,0],[0,0]]);
  m.lines[0].width = 1;
  assert.deepEqual(planTrackRepairs(m).combinedPatch.deleteLineIds,['l1']);
  m.lines.push({...m.lines[1],id:'l2'});
  assert.deepEqual(planTrackRepairs(m).combinedPatch.deleteLineIds,['l1','l2']);
  m.lines[1].locked = true;
  assert.deepEqual(planTrackRepairs(m).combinedPatch.deleteLineIds,['l0','l2']);
});

test('a unique midpoint pad prevents removal of the preferred edge', () => {
  const m = board([[0,0],[2,0],[2,2],[0,0]]);
  m.pads = [pad(1,1,'A'),pad(2,0,'A')];
  const plan = planTrackRepairs(m);
  assert.deepEqual(plan.proposals[0].deleteLineIds,['l0']);
  assert.equal(analyzeTopology(patched(m,plan.combinedPatch)).nets[0].status,'connected');
});

test('neckdown widening requires opt-in and preserves mixed-width segment endpoints', () => {
  const m = board([[0,0],[1,0],[2,0],[4,0]]);
  m.lines[1].width = .2;
  m.lines[2].width = 1;
  assert.equal(planTrackRepairs(m).proposals.length,0);
  assert.throws(() => planTrackRepairs(m,{repairNeckdowns:1}),/INVALID_REPAIR_OPTIONS/);
  const opts = {repairNeckdowns:true};
  const plan = planTrackRepairs(m,opts);
  assert.equal(plan.proposals[0].lengthDeltaMm,0);
  assert.deepEqual(plan.combinedPatch.addLines,m.lines.slice(0,2).map(({start,end}) =>
    ({net:'A',layer:1,width:1,start,end})));
  assert.deepEqual(evaluateRules(patched(m,plan.combinedPatch)).findings,[]);
  m.pads = [pad(.5,.45),pad(.6,-.45)];
  const blocked = planTrackRepairs(m,opts);
  assert.equal(blocked.skipped[0].reason,'CLEARANCE_CONFLICT');
  assert.deepEqual(blocked.combinedPatch,{deleteLineIds:[],addLines:[]});
});

test('unassigned loops have no net connectivity baseline and are skipped', () => {
  const m = board([[0,0],[2,0],[0,0]]);
  for (const l of m.lines) l.net = '';
  assert.equal(planTrackRepairs(m).skipped[0].reason,'HETEROGENEOUS_SEGMENTS');
});

function repaired(m,p) {
  return {...patched(m,p),vias:m.vias.filter(v => !p.deleteViaIds?.includes(v.id))
    .concat((p.addVias ?? []).map((v,i) => ({...v,id:'nv'+i,locked:false,blindRule:null})))};
}
function inPad() {
  const m = board([[0,0],[0,2]]);
  m.lines.push({...m.lines[0],id:'bottom',layer:2,end:[0,-2]});
  m.pads = [{...pad(0,0,'A'),layer:1,shapeRawMil:['RECT',40,40]}];
  m.vias = [{...via(0,0),net:'A',locked:false}];
  return m;
}
test('via relocation preserves both layers and respects exceptions and scope', () => {
  const m = inPad(), opts = {relocateViaInPad:true};
  for (const options of [{},{...opts,allowedNets:['B']},{...opts,ruleOptions:{exceptions:{thermalPadIds:['p0']}}}])
    assert.deepEqual(planTrackRepairs(m,options).combinedPatch,{deleteLineIds:[],addLines:[]});
  const {combinedPatch:p} = planTrackRepairs(m,opts);
  assert.deepEqual(p.deleteViaIds,['v0']);
  assert.deepEqual(p.addLines.map(l => l.layer),[1,2]);
  assert.ok(p.addVias[0].x >= .808);
  const next = repaired(m,p);
  assert.deepEqual(evaluateRules(next).findings,[]);
  assert.equal(analyzeTopology(next).nets[0].connectedComponents.length,1);
  m.vias[0].locked = true;
  assert.equal(planTrackRepairs(m,opts).skipped[0].reason,'LOCKED_VIA');
});
test('blocked fanout and invalid via options fail safely', () => {
  const m = inPad();
  for (const [i,[x,y]] of [[1,0],[-1,0],[0,1],[0,-1]].entries())
    m.pads.push({...pad(x,y),id:'wall'+i,layer:2,shapeRawMil:['RECT',x ? 20 : 120,y ? 20 : 120]});
  const r = planTrackRepairs(m,{relocateViaInPad:true});
  assert.equal(r.skipped[0].reason,'CLEARANCE_CONFLICT');
  assert.equal(r.proposals.length,0);
  for (const opts of [{allowLayerJump:1},{relocateViaInPad:null},{viaSizeMm:{diameter:.2,drill:.3}}])
    assert.throws(() => planTrackRepairs(m,opts),/INVALID_REPAIR_OPTIONS/);
});
test('top wall requires opt-in layer jump, with existing through vias preferred', () => {
  const m = board([[0,0],[6,2]]);
  m.pads = [pad(0,0,'A'),pad(6,2,'A'),{...pad(3,1),layer:1,shapeRawMil:['RECT',30,800]}];
  m.pads[0].layer = m.pads[1].layer = 1;
  assert.equal(planTrackRepairs(m).skipped[0].reason,'CLEARANCE_CONFLICT');
  for (const reuse of [0,1,2]) {
    m.vias = [[0,1],[6,1]].slice(0,reuse).map(([x,y]) => ({...via(x,y),net:'A'}));
    const {combinedPatch:p} = planTrackRepairs(m,{allowLayerJump:true});
    assert.equal(p.addVias?.length ?? 0,2-reuse);
    assert.ok(p.addLines.some(l => l.layer === 2));
    assert.equal('deleteViaIds' in p,reuse !== 2);
    const next = repaired(m,p);
    assert.deepEqual(evaluateRules(next).findings,[]);
    assert.equal(analyzeTopology(next).nets[0].connectedComponents.length,1);
  }
});

test('relocation checks inner copper, drill clearance and board outline even without traces', () => {
  const m = inPad();
  m.lines = [];
  m.copperLayers = 3;
  m.copperLayerIds = [1,15,2];
  m.rawMil.pours = [{primitiveId:'plane',net:'B',layer:15}];
  m.pouredMil = [{primitiveId:'fill',pourPrimitiveId:'plane',layer:15,
    fills:[{fill:true,rings:[['R',22,50,30,100]]}]}];
  m.rawMil.polylines = [{primitiveId:'edge',layer:11,path:['R',-22,60,90,120]}];
  m.vias.push({...via(0,1.1),id:'other',net:'A'});
  const r = planTrackRepairs(m,{relocateViaInPad:true});
  assert.equal(r.pourRebuildRecommended,true);
  assert.ok(r.combinedPatch.addVias[0].y < 0);
  assert.equal(r.combinedPatch.addLines[0].width,.254);
  assert.deepEqual(evaluateRules(repaired(m,r.combinedPatch)).findings,[]);
});
test('a barrier on both layers leaves the patch empty', () => {
  const m = board([[0,0],[6,2]]);
  m.pads = [{...pad(3,1),shapeRawMil:['RECT',30,800]}];
  const r = planTrackRepairs(m,{allowLayerJump:true});
  assert.equal(r.skipped[0].reason,'CLEARANCE_CONFLICT');
  assert.deepEqual(r.combinedPatch,{deleteLineIds:[],addLines:[]});
});

test('jump sizes follow native defaults and explicit overrides, excluding blind vias', () => {
  const m = board([[0,0],[6,2]]);
  m.pads = [{...pad(3,1),layer:1,shapeRawMil:['RECT',30,800]}];
  m.vias = [{...via(0,1),net:'A',blindRule:'blind'}];
  m.designRules = {defaultViaMm:{drillDefault:.25,diameterDefault:.55}};
  for (const viaSizeMm of [undefined,{drill:.3,diameter:.7}]) {
    const {combinedPatch:p} = planTrackRepairs(m,{allowLayerJump:true,viaSizeMm});
    assert.equal(p.addVias.length,2);
    for (const {diameter,drill} of p.addVias)
      assert.deepEqual({diameter,drill},viaSizeMm ?? {diameter:.55,drill:.25});
  }
});

test('relocating VIA_IN_SMD_PAD reconnects an off-center annular-ring track on layer 2', () => {
  const m = board([[0,0],[0,2]]);
  m.pads = [{...pad(0,0,'A'),layer:1,shapeRawMil:['RECT',40,40]}];
  m.vias = [{...via(0,0),id:'v_in',net:'A',diameter:.6,drill:.3}];
  // Layer-2 track ends on the annular ring (x = 0.22 mm), not at the exact center (0, 0).
  m.lines = [{id:'l2',net:'A',layer:2,width:.2,start:[.22,0],end:[3,0],locked:false}];
  m.rawMil.polylines = [{primitiveId:'edge',layer:11,path:['R',-100,100,300,200]}];
  const r = planTrackRepairs(m,{relocateViaInPad:true});
  assert.deepEqual(r.combinedPatch.deleteViaIds,['v_in']);
  assert.equal(r.combinedPatch.addVias.length,1);
  const after = repaired(m,r.combinedPatch);
  assert.deepEqual(evaluateRules(after).findings,[]);
  assert.equal(analyzeTopology(after).nets.find(n => n.name === 'A').status,'connected');
});

test('rebuildPours ignores unlocked rebuilt inner planes during via placement but preserves locked pours', () => {
  const make = locked => {
    const m = board([[0,0],[0,2]]);
    m.copperLayers = 4;
    m.copperLayerIds = [1,15,16,2];
    m.nets.push('GND');
    m.pads = [{...pad(0,0,'A'),layer:1,shapeRawMil:['RECT',40,40]}];
    m.vias = [{...via(0,0),id:'v_in',net:'A',diameter:.6,drill:.3}];
    m.lines = [];
    m.rawMil.polylines = [{primitiveId:'edge',layer:11,path:['R',-100,100,300,200]}];
    m.rawMil.pours = [{primitiveId:'gnd_plane',net:'GND',layer:15,primitiveLock:locked}];
    m.pouredMil = [{primitiveId:'fill1',pourPrimitiveId:'gnd_plane',layer:15,
      fills:[{fill:true,lineWidth:0,rings:[['R',-100,100,300,200]]}]}];
    return m;
  };
  const unlocked = make(false);
  assert.equal(planTrackRepairs(unlocked,{relocateViaInPad:true}).skipped[0].reason,'CLEARANCE_CONFLICT');
  const planned = planTrackRepairs(unlocked,{relocateViaInPad:true,rebuildPours:true});
  assert.equal(planned.pourRebuildRecommended,true);
  assert.deepEqual(planned.combinedPatch.deleteViaIds,['v_in']);
  assert.equal(planned.combinedPatch.addVias.length,1);
  const locked = make(true);
  assert.equal(planTrackRepairs(locked,{relocateViaInPad:true,rebuildPours:true}).skipped[0].reason,'CLEARANCE_CONFLICT');
  assert.throws(() => planTrackRepairs(unlocked,{rebuildPours:'yes'}),/INVALID_REPAIR_OPTIONS/);
});
