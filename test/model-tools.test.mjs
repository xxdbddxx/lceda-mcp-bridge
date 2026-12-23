import test from 'node:test';
import assert from 'node:assert/strict';
import { registerModelTools } from '../src/model-tools.mjs';

const doc = {documentUuid:'pcb'};
function setup() {
  const tools = new Map();
  const raw = { ...doc,nets:['A','B'],components:[],board:{rawUnits:'mil',copperLayers:2,
    lines:[],pads:[],vias:[],arcs:[],polylines:[],pours:[],regions:[],fills:[]} };
  const server = {registerTool:(name,meta,fn) => tools.set(name,fn)};
  const cli = {snapshot:async () => raw, doctor:async () => ({connected:false})};
  const bridge = async method => ({
    document:{document:{uuid:'pcb',documentType:3}}, board_geometry:raw.board,
    routing_geometry:raw.board,nets:raw.nets,layout_geometry:{offset:0,total:0,components:[]},
  })[method];
  registerModelTools(server,bridge,cli);
  return { raw, call:async (name,args) => {
    const value = await tools.get(name)(args);
    if (value.isError) throw Error(value.content[0].text);
    return JSON.parse(value.content[0].text);
  }};
}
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
