import test from 'node:test';
import assert from 'node:assert/strict';
import { auditSilkscreen,planSilkscreenPlacement,executeSilkscreenEdit } from '../src/core/silkscreen.mjs';
import { boardModel } from '../src/core/board.mjs';
import { boardFingerprint,createEditPlan,verifyEditOutcome } from '../src/core/edit-guard.mjs';

function arrayBoard() {
  const components = Array.from({length:6},(_,i) => ({id:'c'+i,layer:1,x:2+i%3*2.6,y:2+Math.floor(i/3)*2}));
  const pads = components.flatMap(c => [-1,1].map(sign => ({id:c.id+sign,layer:1,componentId:c.id,
    x:c.x+sign*.5,y:c.y,rotationDeg:0,shapeRawMil:['RECT',20,24]})));
  const silkscreen = components.map(({id},i) => ({id:'a'+i,componentId:id,text:'R'+i,layer:3,
    key:'Designator',visible:true,x:2.5,y:2,fontSizeMm:.5,lineWidthMm:.08,rotationDeg:0,alignMode:5,mirror:false,locked:false}));
  return {schema:'lceda.board/v1',documentUuid:'d',copperLayers:2,nets:[],components,pads,silkscreen,
    lines:[],vias:[],rawMil:{polylines:[{layer:11,polygon:{polygon:['R',0,250,370,250]}}]}};
}
const placed = (model,plan) => ({...model,silkscreen:model.silkscreen.map(a => plan.proposals.find(p => p.id === a.id)?.after ?? a)});

test('silk audit reports all five rules, including rotated mirrored text',() => {
  const m = arrayBoard();
  m.vias.push({x:2.5,y:2,drill:.3});
  Object.assign(m.silkscreen[5],{x:.3,y:3,rotationDeg:90,alignMode:3,mirror:true});
  assert.deepEqual([...new Set(auditSilkscreen(m).violations.map(v => v.ruleId))].sort(),
    ['DESIGNATOR_AMBIGUOUS','ON_DRILL','ON_PAD','OUTSIDE_OUTLINE','TEXT_OVERLAP'].map(s => 'SILKSCREEN_'+s));
});

test('2x3 array has six deterministic, unambiguous, collision-free placements',() => {
  const m = arrayBoard(), plan = planSilkscreenPlacement(m);
  assert.equal(plan.proposals.length,6);
  assert.deepEqual(plan,planSilkscreenPlacement(m));
  assert.deepEqual(auditSilkscreen(placed(m,plan)).violations,[]);
  for (const {after:a} of plan.proposals) {
    const d = c => Math.hypot(Math.max(0,Math.abs(a.x-c.x)-.754),Math.max(0,Math.abs(a.y-c.y)-.3048));
    const own = d(m.components.find(c => c.id === a.componentId));
    assert.ok(own <= .441 && m.components.every(c => c.id === a.componentId || own+.05 < d(c)));
  }
});

test('hidden, orphan, locked and impossible labels stay put',() => {
  const m = arrayBoard();
  m.silkscreen[0].locked = true;
  m.silkscreen[1].visible = false;
  m.silkscreen[2].componentId = null;
  m.vias.push({x:4,y:3,drill:30});
  const plan = planSilkscreenPlacement(m);
  assert.deepEqual(plan.patch.updates,[]);
  assert.deepEqual(plan.skipped.map(p => p.reason),['LOCKED_ATTRIBUTE','ORPHAN_ATTRIBUTE',
    ...Array(3).fill('CLEARANCE_OR_AMBIGUITY_CONFLICT')]);
});

test('silk edit previews, blocks stale input, defers save and verifies rollback',async () => {
  const model = arrayBoard(), plan = planSilkscreenPlacement(model);
  let current = model, saves = 0, writes = 0;
  const args = {model,plan,save:true,readSnapshot:async () => current,
    applyPatch:async patch => { assert.equal(patch.save,false); writes++; current = placed(model,plan); return {}; },
    rollbackPatch:async () => { current = model; },saveDocument:async () => { saves++; }};
  assert.equal((await executeSilkscreenEdit(args)).status,'PREVIEW_READY');
  assert.equal(writes,0);
  args.apply = true;
  assert.equal((await executeSilkscreenEdit(args)).status,'PASS');
  assert.notEqual(boardFingerprint(current).value,boardFingerprint(model).value);
  assert.equal((await executeSilkscreenEdit(args)).status,'BLOCKED');
  current = model;
  const result = await executeSilkscreenEdit({...args,runNativeDrc:true,beforeDrc:{total:0},readDrc:async () => ({total:1})});
  assert.equal(result.status,'ROLLED_BACK');
  assert.equal(result.rollbackVerified,true);
  assert.equal(saves,1);
  const bad = await executeSilkscreenEdit({...args,applyPatch:async () => { current = {...placed(model,plan),lines:[{}]}; },
    rollbackPatch:async () => {}});
  assert.equal(bad.status,'DISK_RESTORE_REQUIRED');
  assert.equal(saves,1);
});

test('legacy snapshot fingerprint stays stable and only scoped label geometry may change',() => {
  const board = {rawUnits:'mil',copperLayers:2,pads:[],lines:[],vias:[],arcs:[],polylines:[],regions:[],pours:[],fills:[]};
  const capture = () => boardModel({documentUuid:'d',nets:[],components:[],board});
  assert.equal('silkscreen' in capture(),false);
  assert.equal(boardFingerprint(capture()).value,'5668dfff0f2cc99c75707ce67daa6d1cba3e13552c5935fb8c2478597a1271ba');
  board.attributes = [{primitiveId:'a',key:'Designator',layer:3,valueVisible:true,value:'R1',x:1,y:1}];
  const plan = createEditPlan(capture(),{allowedNets:['N'],requireBackup:false});
  board.attributes[0].x++;
  const check = allowSilkscreenIds => verifyEditOutcome(plan,capture(),{allowSilkscreenIds}).verdict;
  assert.equal(check([]),'ROLLBACK_REQUIRED');
  assert.equal(check(['a']),'PASS');
  board.attributes[0].value = 'R2';
  assert.equal(check(['a']),'ROLLBACK_REQUIRED');
});

test('bottom text ignores top pads and text, but respects plated slots and fixed bottom text',() => {
  const m = arrayBoard(), a = m.silkscreen[0];
  a.layer = 4;
  m.components[0].layer = 2;
  const codes = () => auditSilkscreen(m).violations.filter(v => v.attributeId === a.id).map(v => v.ruleId);
  assert.deepEqual(codes(),[]);
  m.pads[1].holeRawMil = ['SLOT',10,20];
  m.silkscreen.push({...a,id:'fixed',key:'Comment'});
  assert.deepEqual(codes(),['SILKSCREEN_ON_DRILL','SILKSCREEN_ON_PAD','SILKSCREEN_TEXT_OVERLAP']);
  const plan = planSilkscreenPlacement(m,{allowedComponentIds:['c0'],targetFontSizeMm:.45,targetLineWidthMm:.07});
  assert.deepEqual(plan.patch.allowedAttributeIds,['a0']);
  assert.equal(plan.patch.updates[0].fontSize,.45);
  assert.equal(plan.patch.updates[0].lineWidth,.07);
});

test('silkscreen entrypoints validate board model, options, plan schema, callbacks and NO_OP save behavior',async () => {
  const m = arrayBoard();
  for (const bad of [null,{}, {schema:'wrong'}]) {
    assert.throws(() => auditSilkscreen(bad),/INVALID_BOARD_MODEL/);
    assert.throws(() => planSilkscreenPlacement(bad),/INVALID_BOARD_MODEL/);
  }
  for (const opts of [null,[],{padClearanceMm:-0.1},{drillClearanceMm:NaN},{maxAdjacencyMm:0},{unknown:true}]) {
    assert.throws(() => auditSilkscreen(m,opts),/INVALID_SILKSCREEN_OPTIONS/);
    assert.throws(() => planSilkscreenPlacement(m,opts),/INVALID_SILKSCREEN_OPTIONS/);
  }
  const plan = planSilkscreenPlacement(m);
  await assert.rejects(executeSilkscreenEdit({model:m,plan:{...plan,schema:'wrong'},apply:true}),/INVALID_SILKSCREEN_PLAN/);
  await assert.rejects(executeSilkscreenEdit({model:m,plan,apply:true}),/INVALID_EDIT_CALLBACKS/);
  await assert.rejects(executeSilkscreenEdit({model:m,plan,apply:true,save:true,
    readSnapshot:async () => m,applyPatch:async () => ({})}),/INVALID_EDIT_CALLBACKS/);
  let drcReads = 0;
  const drifted = {...m,lines:[{id:'x',net:'N',layer:1,width:.2,start:[0,0],end:[1,0],locked:false}]};
  const blocked = await executeSilkscreenEdit({model:m,plan,apply:true,runNativeDrc:true,
    readSnapshot:async () => drifted,applyPatch:async () => ({}),
    readDrc:async () => { drcReads++; return {total:0}; }});
  assert.equal(blocked.status,'BLOCKED');
  assert.equal(blocked.blockedReasons[0].code,'BASELINE_DRIFT');
  assert.equal(drcReads,0);
  let saves = 0;
  const noopPlan = {...plan,proposals:[],patch:{allowedAttributeIds:[],updates:[]}};
  const noop = await executeSilkscreenEdit({model:m,plan:noopPlan,apply:true,save:true,
    readSnapshot:async () => m,saveDocument:async () => { saves++; }});
  assert.equal(noop.status,'NO_OP');
  assert.equal(noop.saved,false);
  assert.equal(saves,0);
});
