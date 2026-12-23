import test from 'node:test';
import assert from 'node:assert/strict';
import { boardFingerprint,createEditPlan,verifyEditOutcome } from '../src/core/edit-guard.mjs';

const options = {allowedNets:['A'],allowedLayers:[1],backupPath:'original.epro2'};
const line = (id,start,end,net = 'A') => ({id,start,end,net,width:0.2,layer:1,locked:false});
function board() {
  return {schema:'lceda.board/v1',units:'mm',documentUuid:'pcb',copperLayers:2,copperLayerIds:[1,2],
    nets:['A','B'],undeclaredNets:[],components:[{id:'c',designator:'U1',x:0,y:0,padIds:['p','q']}],
    pads:[0,5].map((x,i) => ({id:i ? 'q' : 'p',componentId:'c',net:'A',layer:1,x,y:0,
      rotationDeg:0,shapeRawMil:['CIRCLE',20],holeRawMil:null,locked:false})),
    lines:[line('a',[0,0],[0,1]),line('b',[0,1],[5,1]),line('c1',[5,1],[5,0]),
      line('d',[0,8],[5,8],'B')],
    vias:[{id:'v',net:'B',locked:false,x:0,y:8,diameter:0.6,drill:0.3,viaType:0,blindRule:null}],
    rawMil:{arcs:[],polylines:[],pours:[],fills:[],regions:[]}};
}

test('canonical fingerprints preserve geometry and plan snapshots are immutable', () => {
  const m = board(), f = boardFingerprint(m), plan = createEditPlan(m,options);
  assert.equal(f.algorithm,'sha256');
  assert.match(f.value,/^[a-f0-9]{64}$/);
  for (const a of [m.lines,m.nets,m.pads,m.copperLayerIds,m.components[0].padIds]) a.reverse();
  m.lines[0] = Object.fromEntries(Object.entries(m.lines[0]).reverse());
  assert.deepEqual(boardFingerprint(m),f);
  assert.equal(verifyEditOutcome(plan,m).verdict,'NO_OP');
  m.lines[0].width++;
  assert.notEqual(boardFingerprint(m).value,f.value);
  assert.throws(() => plan.baseline.model.lines[0].start[0]++,TypeError);
  assert.equal(plan.baseline.model.lines[3].width,0.2);
  assert.throws(() => boardFingerprint({}),/INVALID_BOARD_MODEL/);
});

test('backup and scope validation, DRC pairs', () => {
  const m = board();
  assert.throws(() => createEditPlan(m,{allowedNets:['A']}),/BACKUP_REQUIRED/);
  for (const patch of [{allowedNets:[]},{allowedNets:[' ']},{allowedLayers:[0]},{allowViaChanges:1},
    {backupSha256:'bad'},{ruleOptions:{topologyResult:{}}},{ruleOptions:{maxChamferMm:-1}}])
    assert.throws(() => createEditPlan(m,{...options,...patch}),/INVALID_EDIT_PLAN_OPTIONS/);
  const plan = createEditPlan(m,{allowedNets:['B','A','B'],requireBackup:false,allowViaChanges:true});
  assert.deepEqual(plan.scope.allowedNets,['A','B']);
  for (const afterDrc of [undefined,{total:-1},{total:1,items:[1]}])
    assert.throws(() => verifyEditOutcome(plan,m,{beforeDrc:{total:0},afterDrc}),/INVALID_DRC_INPUT/);
  m.vias[0].drill += 0.01;
  assert.equal(verifyEditOutcome(plan,m).verdict,'PASS');
});

test('straightening passes and reversed split lines outside scope are neutral', () => {
  const m = board(), plan = createEditPlan(m,options);
  m.lines.splice(3,1,line('new',[2,8],[0,8],'B'),line('other',[2,8],[5,8],'B'));
  assert.equal(verifyEditOutcome(plan,m).verdict,'PASS');
  m.lines.splice(0,3,line('straight',[0,0],[5,0]));
  const result = verifyEditOutcome(plan,m);
  assert.equal(result.verdict,'PASS');
  assert.equal(result.rollbackTarget,null);
  assert.deepEqual(result.violations,[]);
  assert.equal(result.deltas.topology.after.disconnectedNets,0);
});

test('mil conversion preserves diagonal split neutrality on a locked net', () => {
  const m = board();
  const point = n => [(1000+n)*0.0254,(2000+n)*0.0254];
  const segment = (id,a,b) => ({...line(id,point(a),point(b),'B'),locked:true});
  m.lines.push(segment('diag',0,60));
  const plan = createEditPlan(m,options);
  m.lines.pop();
  m.lines.push(segment('left',0,17),segment('right',60,17));
  assert.equal(verifyEditOutcome(plan,m).verdict,'PASS');
  m.lines.at(-1).end[1] += 0.001;
  rollback(verifyEditOutcome(plan,m),'LOCKED_PRIMITIVE_CHANGED');
});

function rollback(result,code) {
  assert.equal(result.verdict,'ROLLBACK_REQUIRED');
  assert.equal(result.rollbackTarget,options.backupPath);
  assert.ok(result.violations.some(v => v.code === code),JSON.stringify(result.violations));
}

for (const [code,edit] of [
  ['DOCUMENT_MISMATCH',m => m.documentUuid = 'other'],
  ['COPPER_LAYERS_CHANGED',m => m.copperLayerIds.push(15)],
  ['COPPER_LAYERS_CHANGED',m => m.copperLayers++],
  ['OUT_OF_SCOPE_NET_CHANGE',m => m.lines[3].width++],
  ['OUT_OF_SCOPE_LAYER_CHANGE',m => m.lines[1].layer = 2],
  ['VIA_CHANGE_NOT_ALLOWED',m => m.vias[0].drill += 0.05],
  ['VIA_CHANGE_NOT_ALLOWED',m => m.vias[0].x++],
  ['VIA_CHANGE_NOT_ALLOWED',m => m.vias[0].diameter++],
  ['UNEXPECTED_COMPONENT_OR_PAD_CHANGE',m => m.pads[0].x++],
  ['UNEXPECTED_COMPONENT_OR_PAD_CHANGE',m => m.components[0].x++],
  ['UNEXPECTED_COMPONENT_OR_PAD_CHANGE',m => m.rawMil.pours.push({primitiveId:'pour',net:'A'})],
  ['TOPOLOGY_REGRESSION',m => m.lines.splice(1,1)],
]) test(code+' '+edit,() => {
  const m = board(), plan = createEditPlan(m,options);
  edit(m);
  rollback(verifyEditOutcome(plan,m),code);
});

test('locked lines and vias remain protected even in scope', () => {
  for (const key of ['lines','vias']) {
    const m = board();
    m[key][0].locked = true;
    const plan = createEditPlan(m,{...options,allowedNets:m.nets,allowViaChanges:true});
    m[key].shift();
    rollback(verifyEditOutcome(plan,m),'LOCKED_PRIMITIVE_CHANGED');
  }
});

test('swapping disconnected nets still regresses topology', () => {
  const m = board();
  m.vias[0].y = 12;
  const plan = createEditPlan(m,{...options,allowedNets:m.nets,allowViaChanges:true});
  m.vias[0].y = 8;
  m.lines.splice(1,1);
  const result = verifyEditOutcome(plan,m);
  assert.equal(result.deltas.topology.before.disconnectedNets,result.deltas.topology.after.disconnectedNets);
  rollback(result,'TOPOLOGY_REGRESSION');
});

test('DRC regression takes priority over NO_OP', () => {
  const m = board();
  const result = verifyEditOutcome(createEditPlan(m,options),m,{beforeDrc:{total:1},afterDrc:{total:2}});
  rollback(result,'NATIVE_DRC_REGRESSION');
  assert.equal(result.changed,false);
  assert.equal(result.deltas.drc.delta,1);
});
