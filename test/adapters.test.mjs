import test from 'node:test';
import assert from 'node:assert/strict';
import { officialCli } from '../src/adapters/official-cli.mjs';
import { bridgeSnapshot } from '../src/adapters/bridge.mjs';

const healthy = { connected:true, bridgeVersion:'4.1.128', versionMatch:true, resultChannel:true };
const alive = { sessionId:'s', headless:true, origin:'cli', status:'alive', path:'private', title:'private' };
const mock = (invoke, health = healthy) => officialCli(async args => JSON.stringify({ ok:true,
  value: args[0] === 'doctor' ? health : args[0] === 'session'
    ? [alive, {...alive,sessionId:'old',status:'closed'}] : await invoke(args) }));

test('CLI hides project paths, excludes closed sessions and never picks a default', async () => {
  const cli = mock(() => null);
  assert.deepEqual(await cli.sessions(), [{ sessionId:'s', status:'alive', headless:true, origin:'cli' }]);
  assert.equal(await cli.document('s'), null);
  await assert.rejects(cli.document('old'), /SESSION_NOT_ALIVE/);
  await assert.rejects(cli.document('--help;exit'));
  await assert.rejects(cli.snapshot('s', 'x"'));
});
test('doctor success without a ready bridge cannot authorize a read', async () => {
  for (const key of ['connected','versionMatch','resultChannel']) {
    await assert.rejects(mock(assert.fail, {...healthy,[key]:false}).snapshot('s','d'), /CLI_NOT_READY/);
  }
});
test('JSON envelope and business result checked separately', async () => {
  for (const text of ['','not-json','null','{"ok":false,"error":{"code":"FAILED"}}','{"ok":true}'])
    await assert.rejects(officialCli(async () => text).doctor(), /CLI_/);
  await assert.rejects(mock(() => ({documentUuid:'x',board:{}})).snapshot('s','d'), /PCB_MISMATCH/);
});
test('the fixed editor reader uses separate arguments and catches active-tab changes', async () => {
  let tab = 't';
  const eda = { dmt_SelectControl:{getCurrentDocumentInfo:async () => ({uuid:'d',documentType:3,tabId:tab})},
    pcb_Layer:{getTheNumberOfCopperLayers:async () => 2}, pcb_Net:{getAllNetsName:async () => []} };
  for (const name of ['Line','Via','Pad','Arc','Polyline','Pour','Fill','Region','Component'])
    eda['pcb_Primitive'+name] = { getAll: async () => [] };
  const cli = mock(args => {
    const code = args[args.indexOf('--code')+1];
    const params = JSON.parse(args[args.indexOf('--args')+1]);
    return Function('eda','__CLI__',code)(eda,{args:params});
  });
  assert.equal((await cli.snapshot('s','d')).board.rawUnits, 'mil');
  const layers = [null,{id:16,type:'SIGNAL',layerStatus:0},{id:3,type:'SILKSCREEN'},
    {id:4,type:'OTHER'},{id:0,type:'SIGNAL'},{id:1.5,type:'PLANE'}];
  eda.pcb_Layer.getAllLayers = async () => layers;
  assert.equal('copperLayerIds' in (await cli.snapshot('s','d')).board,false);
  layers.push({id:15,type:'PLANE',layerStatus:1},{id:1,type:'SIGNAL'},{id:1,type:'SIGNAL'});
  assert.deepEqual((await cli.snapshot('s','d')).board.copperLayerIds,[1,15]);
  await assert.rejects(cli.snapshot('s','other'), /PCB_CHANGED/);
  eda.pcb_Net.getAllNetsName = async () => { tab = 'new'; return []; };
  await assert.rejects(cli.snapshot('s','d'), /PCB_CHANGED/);
});
function bridge(page, document = () => ({uuid:'d',documentType:3})) {
  return bridgeSnapshot(async (method,args) => {
    assert.equal(args.documentUuid, 'd');
    if (method === 'document') return {document:document()};
    if (method === 'layout_geometry') return page(args.offset);
    if (method === 'routing_geometry') return {pours:[],fills:[],regions:[]};
    if (method === 'board_geometry') return {rawUnits:'mil'};
    if (method === 'nets') return [];
    assert.fail(method);
  },'d');
}
test('extension reads all component pages, including empty boards', async () => {
  for (const total of [0,20,41]) {
    const snapshot = await bridge(offset => ({offset,total,components:Array(Math.min(20,total-offset)).fill({})}));
    assert.equal(snapshot.components.length,total);
  }
});
test('extension rejects stalled pagination, count changes and mismatched projects', async () => {
  await assert.rejects(bridge(() => ({offset:0,total:1,components:[]})), /INVALID_COMPONENT_PAGE/);
  await assert.rejects(bridge(offset => ({offset,total:offset+2,components:[{}]})), /INVALID_COMPONENT_PAGE/);
  let seq = 0;
  await assert.rejects(bridge(() => ({offset:0,total:0,components:[]}),
    () => ({uuid:'d',documentType:3,parentProjectUuid:String(seq++)})), /PCB_CHANGED/);
});
