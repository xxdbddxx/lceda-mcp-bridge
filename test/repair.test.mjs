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

test('locked lines, cycles, mixed widths and lost branch connections are refused', () => {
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
