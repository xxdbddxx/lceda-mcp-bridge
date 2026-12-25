import test from 'node:test';
import assert from 'node:assert/strict';
import { boardFingerprint,createEditPlan } from '../src/core/edit-guard.mjs';
import { executeTrackEdit } from '../src/core/edit-executor.mjs';

const straight = {net:'A',layer:1,start:[0,0],end:[5,0],width:0.2};
const line = (id,start,end) => ({...straight,id,start,end,locked:false});
const before = {schema:'lceda.board/v1',units:'mm',documentUuid:'pcb',copperLayers:2,copperLayerIds:[1,2],
  nets:['A','B'],undeclaredNets:[],components:[],vias:[],
  pads:[0,5].map((x,i) => ({id:'p'+i,componentId:null,net:'A',layer:1,x,y:0,rotationDeg:0,
    shapeRawMil:['CIRCLE',20],holeRawMil:null,locked:false})),
  lines:[line('a',[0,0],[0,1]),line('b',[0,1],[5,1]),line('c',[5,1],[5,0])],
  rawMil:{arcs:[],polylines:[],pours:[],fills:[],regions:[]}};

const options = {allowedNets:['A'],allowedLayers:[1],backupPath:'before.epro2'};
const plan = createEditPlan(before,options);
const patch = {deleteLineIds:['c','a','b','a'],addLines:[straight]};
const after = {...before,lines:[line('new',[0,0],[5,0])]};

test('default preview deduplicates targets and computes exact lengths without editor access', async () => {
  const result = await executeTrackEdit({plan,patch,save:true,readSnapshot:assert.fail,applyPatch:assert.fail});
  assert.deepEqual(result,{schema:'lceda.edit-execution/v1',documentUuid:'pcb',mode:'preview',
    status:'PREVIEW_READY',applied:false,blockedReasons:[],outcome:null,preview:{deleteCount:3,addCount:1,
      affectedNets:['A'],affectedLayers:[1],deletedLengthMm:7,addedLengthMm:5,lengthDeltaMm:-2}});
});

test('invalid edits block before reads or writes', async () => {
  const plan = createEditPlan({...before,lines:[...before.lines,
    {...line('d',[0,8],[5,8]),locked:true},{...line('e',[0,9],[5,9]),net:'B'},
    {...line('f',[0,10],[5,10]),layer:2}]},options);
  const add = change => ({addLines:[{...straight,...change}]});
  for (const [data,code] of [[{},'EMPTY_PATCH'],[{deleteLineIds:['d']},'LOCKED_LINE'],
    [{deleteLineIds:['e']},'OUT_OF_SCOPE_NET'],[{deleteLineIds:['f']},'OUT_OF_SCOPE_LAYER'],
    [{deleteLineIds:['missing']},'UNKNOWN_LINE_ID'],[add({net:'B'}),'OUT_OF_SCOPE_NET'],
    [add({layer:2}),'OUT_OF_SCOPE_LAYER'],[add({end:[0,0]}),'INVALID_LINE_GEOMETRY'],
    [add({start:[0,Infinity]}),'INVALID_LINE_GEOMETRY'],[add({width:0}),'INVALID_LINE_GEOMETRY']]) {
    const result = await executeTrackEdit({plan,patch:data,apply:true,readSnapshot:assert.fail,applyPatch:assert.fail});
    assert.equal(result.status,'BLOCKED');
    assert.equal(result.applied,false);
    assert.deepEqual(result.blockedReasons.map(r => r.code),[code]);
  }
});

test('baseline drift or document switch blocks the patch', async () => {
  for (const model of [after,{...before,documentUuid:'other'}]) {
    const result = await executeTrackEdit({plan,patch,apply:true,readSnapshot:async () => model,applyPatch:assert.fail});
    assert.equal(result.status,'BLOCKED');
    assert.equal(result.applied,false);
    assert.deepEqual(result.blockedReasons,[{code:'BASELINE_DRIFT',detail:boardFingerprint(model).value}]);
  }
});

test('invalid plan and missing DRC inputs fail before writing', async () => {
  const request = {plan,patch,apply:true,readSnapshot:assert.fail,applyPatch:assert.fail};
  await assert.rejects(executeTrackEdit({...request,plan:{schema:plan.schema}}),/INVALID_EDIT_PLAN/);
  await assert.rejects(executeTrackEdit({...request,runNativeDrc:true}),/DRC_BASELINE_REQUIRED/);
  await assert.rejects(executeTrackEdit({...request,runNativeDrc:true,beforeDrc:{total:0}}),/INVALID_EDIT_CALLBACKS/);
});

test('implicit layers use explicit copper IDs or the standard inner layer sequence', async () => {
  for (const copperLayerIds of [[1,2,17],undefined]) {
    const implicit = createEditPlan({...before,copperLayers:3,copperLayerIds},{...options,allowedLayers:undefined});
    for (const layer of [15,17]) {
      const result = await executeTrackEdit({plan:implicit,patch:{addLines:[{...straight,layer}]}});
      assert.equal(result.status,layer === (copperLayerIds ? 17 : 15) ? 'PREVIEW_READY' : 'BLOCKED');
    }
  }
});

async function apply(model,extra = {}) {
  const snapshots = [before,model];
  let writes = 0;
  const result = await executeTrackEdit({plan,patch,apply:true,save:true,readSnapshot:async () => snapshots.shift(),
    applyPatch:async data => {
      assert.equal(snapshots.length,1);
      assert.deepEqual(data,{...patch,deleteLineIds:['a','b','c'],allowedNets:['A'],allowedLayers:[1],save:true});
      writes++;
      return {createdLineIds:['new']};
    },...extra});
  assert.equal(writes,1);
  assert.equal(snapshots.length,0);
  assert.equal(result.applied,true);
  assert.equal(result.status,result.outcome.verdict);
  return result;
}

test('verified straightening passes', async () => {
  const result = await apply(after);
  assert.equal(result.status,'PASS');
  assert.deepEqual(result.patchResult,{createdLineIds:['new']});
});

test('lost connectivity and native DRC regressions identify the rollback target', async () => {
  for (const [result,code] of [
    [await apply({...after,lines:after.lines.slice(0,-1)}),'TOPOLOGY_REGRESSION'],
    [await apply(after,{runNativeDrc:true,beforeDrc:{total:0},readDrc:async () => ({total:1})}),'NATIVE_DRC_REGRESSION'],
  ]) {
    assert.equal(result.status,'ROLLBACK_REQUIRED');
    assert.equal(result.outcome.rollbackTarget,options.backupPath);
    assert.deepEqual(result.outcome.violations.map(v => v.code),[code]);
  }
});

async function transaction({total = 1,model = after,restored = before,autoRollback = true,error} = {}) {
  const events = [], snapshots = [before,model,restored], patchResult = {commandGroupId:'g'};
  const result = await executeTrackEdit({plan,patch,apply:true,save:true,autoRollback,runNativeDrc:true,
    beforeDrc:{total:0},readSnapshot:async () => {
      await Promise.resolve();
      events.push('snapshot');
      return snapshots.shift();
    },
    applyPatch:async p => { assert.equal(p.save,false); events.push('patch'); return patchResult; },
    readDrc:async () => { events.push('drc'); return {total}; },
    saveDocument:async () => { events.push('save'); return {saved:true}; },
    rollbackPatch:async r => {
      events.push('undo');
      assert.equal(r,patchResult);
      if (error) throw error;
      return {method:'undoLastCommandGroup'};
    }});
  assert.deepEqual(events.splice(0,4),['snapshot','patch','snapshot','drc']);
  return {result,events};
}

test('deferred save follows serial verification for PASS and NO_OP', async () => {
  for (const [model,status] of [[after,'PASS'],[before,'NO_OP']]) {
    const {result,events} = await transaction({total:0,model});
    assert.equal(result.status,status);
    assert.equal(result.saved,true);
    assert.deepEqual(events,['save']);
  }
});

test('DRC regression undoes without saving and verifies baseline', async () => {
  const {result,events} = await transaction();
  assert.deepEqual(events,['undo','snapshot']);
  assert.deepEqual([result.status,result.applied,result.rolledBack,result.rollbackVerified,result.saved],
    ['ROLLED_BACK',true,true,true,false]);
  assert.equal(result.rollbackInfo.method,'undoLastCommandGroup');
  assert.equal(result.outcome.verdict,'ROLLBACK_REQUIRED');
});

test('undo failure or wrong restored snapshot requires offline restore', async () => {
  for (const [args,reason] of [[{error:Error('undo rejected')},'undo rejected'],
    [{restored:after},'ROLLBACK_FINGERPRINT_MISMATCH'],
    [{restored:{...before,documentUuid:'other'}},'ROLLBACK_DOCUMENT_MISMATCH']]) {
    const {result,events} = await transaction(args);
    assert.deepEqual(events,args.error ? ['undo'] : ['undo','snapshot']);
    assert.deepEqual([result.status,result.applied,result.rolledBack,result.rollbackVerified,result.saved],
      ['DISK_RESTORE_REQUIRED',true,false,false,false]);
    assert.equal(result.rollbackError,reason);
    assert.equal(result.outcome.rollbackTarget,options.backupPath);
  }
});

test('autoRollback must be boolean and disabling it leaves rollback pending', async () => {
  await assert.rejects(transaction({autoRollback:1}),/INVALID_EDIT_OPTIONS/);
  const {result,events} = await transaction({autoRollback:false});
  assert.deepEqual(events,[]);
  assert.equal(result.status,'ROLLBACK_REQUIRED');
  assert.equal(result.saved,false);
});

test('rebuild opt-in previews borders and verifies original copper after native undo', async () => {
  const model = {...before,rawMil:{...before.rawMil,pours:[{primitiveId:'q',net:'B',layer:1}]},pouredMil:[]};
  const plan = createEditPlan(model,{...options,allowedLayers:[1,2]});
  const pouredMil = [{primitiveId:'cu',pourPrimitiveId:'q',layer:1,
    fills:[{fill:true,lineWidth:0,rings:[['R',0,100,200,100]]}]}];
  const input = {plan,patch,rebuildPours:true};
  await assert.rejects(executeTrackEdit({...input,rebuildPours:1}),/INVALID_EDIT_OPTIONS/);
  const {preview} = await executeTrackEdit({...input,patch:{...patch,addLines:[{...straight,layer:2}]}});
  assert.equal(preview.rebuildPours,true);
  assert.deepEqual(preview.affectedLayers,[1,2]);
  assert.deepEqual(preview.pourRebuildLayers,[1]);
  assert.deepEqual((await executeTrackEdit({...input,rebuildPours:false})).preview,
    (await executeTrackEdit({plan,patch})).preview);
  for (const status of ['PASS','ROLLED_BACK','DISK_RESTORE_REQUIRED']) {
    const snapshots = [model,{...model,lines:after.lines,pouredMil},
      status === 'ROLLED_BACK' ? model : {...model,pouredMil}];
    const result = await executeTrackEdit({...input,apply:true,runNativeDrc:true,beforeDrc:{total:0},
      readSnapshot:async () => snapshots.shift(),readDrc:async () => ({total:status === 'PASS' ? 0 : 1}),
      applyPatch:async p => { assert.equal(p.rebuildPours,true); return {rebuiltPourLayers:[1]}; },
      rollbackPatch:async r => {
        assert.deepEqual(r.rebuiltPourLayers,[1]);
        return {method:'undoLastCommandGroup'};
      }});
    assert.equal(result.status,status);
    if (status === 'ROLLED_BACK') {
      assert.equal(result.rollbackVerified,true);
      assert.equal(result.rollbackInfo.method,'undoLastCommandGroup');
      assert.equal(result.outcome.beforeFingerprint,boardFingerprint(model).value);
    }
    if (status === 'DISK_RESTORE_REQUIRED') assert.equal(result.rollbackError,'ROLLBACK_FINGERPRINT_MISMATCH');
  }
});

test('via-only preflight enforces scope and geometry before reading', async () => {
  const v = {net:'A',x:2,y:1,diameter:.6,drill:.3,viaType:0};
  const model = {...before,vias:[{...v,id:'v',locked:true,blindRule:null}]};
  const enabled = createEditPlan(model,{...options,allowViaChanges:true});
  for (const [p,patch,code] of [[plan,{addVias:[v]},'VIA_CHANGE_NOT_ALLOWED'],
    [enabled,{deleteViaIds:['v']},'LOCKED_VIA'],[enabled,{deleteViaIds:['x']},'UNKNOWN_VIA_ID'],
    [enabled,{addVias:[{...v,net:'B'}]},'OUT_OF_SCOPE_NET'],
    ...[{drill:.6},{x:Infinity},{viaType:1}].map(o => [enabled,{addVias:[{...v,...o}]},'INVALID_VIA_GEOMETRY'])]) {
    const r = await executeTrackEdit({plan:p,patch,apply:true,readSnapshot:assert.fail,applyPatch:assert.fail});
    assert.equal(r.status,'BLOCKED');
    assert.equal(r.blockedReasons[0].code,code);
  }
  await assert.rejects(executeTrackEdit({plan,patch:{addVias:null}}),/INVALID_PATCH/);
  assert.deepEqual(await executeTrackEdit({plan,patch:{...patch,addVias:[],deleteViaIds:[]}}),
    await executeTrackEdit({plan,patch}));
});
test('via preview includes every scoped layer and rollback verifies restoration', async () => {
  const v = {net:'A',x:2,y:1,diameter:.6,drill:.3,viaType:0};
  const input = {plan:createEditPlan(before,{...options,allowedLayers:[2,1],allowViaChanges:true}),
    patch:{addVias:[v]},rebuildPours:true};
  const {preview} = await executeTrackEdit(input);
  assert.deepEqual([preview.deleteViaCount,preview.addViaCount,preview.affectedLayers],[0,1,[1,2]]);
  for (const net of ['A','B']) {
    const snapshots = [before,{...before,vias:[{...v,net,id:'v',blindRule:null,locked:false}]},before];
    const r = await executeTrackEdit({...input,apply:true,readSnapshot:async () => snapshots.shift(),
      applyPatch:async p => {
        assert.equal(p.allowViaChanges,true);
        assert.deepEqual(p.addVias,[v]);
        return {createdViaIds:['v']};
      },rollbackPatch:async p => assert.deepEqual(p.createdViaIds,['v'])});
    assert.equal(r.status,net === 'A' ? 'PASS' : 'ROLLED_BACK');
  }
});
