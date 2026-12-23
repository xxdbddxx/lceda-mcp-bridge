import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { parseEprj3Log, parseEpcb2ToBoard } from '../src/core/eprj3-parser.mjs';
import { boardModel } from '../src/core/board.mjs';
import { analyzeTopology } from '../src/core/topology.mjs';
import { evaluateRules } from '../src/core/rules.mjs';

const row = (type,id,payload,ticket = 1) => JSON.stringify({type,id,ticket})+'||'+
  (payload === null ? '' : JSON.stringify(payload))+'|\n';
const head = (uuid = 'p',docType = 'PCB',client = 'a') => row('DOCHEAD',undefined,{uuid,docType,client});
const layer = row('LAYER','top',{layerId:1,layerType:'TOP',use:true});
const line = {layerId:1,startX:0,startY:0,endX:100,endY:0,width:10,netName:'A'};
const pad = {layerId:1,centerX:10,centerY:0,num:'1',padAngle:0,defaultPad:{padType:'RECT',width:10,height:20}};
const records = log => parseEprj3Log(log).documents[0].recordsByType;

test('PCB isolates library geometry and instantiates referenced footprint pins only',() => {
  const library = row('LINE','other',line)+row('PAD','pin',pad)+row('POLY','outline',{});
  const log = '\uFEFF\n'+head('s','SYMBOL')+library+head('f','FOOTPRINT')+library+
    head()+layer+row('LINE','trace',line)+row('PAD','free',pad)+
    row('COMPONENT','c',{x:100,y:200,angle:90,layerId:1})+
    row('ATTR','a',{parentId:'c',key:'Footprint',value:'f'})+
    row('ATTR','d',{parentId:'c',key:'Designator',value:'R1'})+
    row('PAD_NET','["PAD_NET","c","1","pin"]',{padNet:'A'})+
    row('NET','["NET","A"]',{})+row('NET','["NET","B"]',{});
  const {model:m,stats} = parseEpcb2ToBoard(log.replaceAll('\n','\r\n'));
  assert.equal(stats.totalDocuments,3);
  assert.deepEqual(m.lines.map(l => l.id),['trace']);
  assert.deepEqual(m.rawMil.polylines,[]);
  assert.deepEqual(m.nets,['A','B']);
  assert.deepEqual(m.pads.map(p => [p.id,p.componentId,p.net]),[['cpin','c','A'],['free',null,null]]);
  assert.equal(m.pads[0].y,210*0.0254);
  assert.equal(m.components[0].designator,'R1');
});

test('numeric ticket precedes client and file order',() => {
  const log = head()+row('LINE','x',line,10)+head('p','PCB','z')+row('LINE','x',{},9);
  assert.deepEqual(records(log).LINE[0].payload,line);
});

test('equal tickets prefer greater block client then last occurrence',() => {
  const log = head('p','PCB','z')+row('ATTR','x',{value:1})+row('ATTR','x',{value:'a||b'})+
    head()+row('ATTR','x',{value:3});
  assert.equal(records(log).ATTR[0].payload.value,'a||b');
});

test('winning tombstones suppress stale updates, lower tickets cannot delete',() => {
  const log = head()+row('LINE','x',line)+row('LINE','x',null,5)+row('LINE','x',line,4)+
    row('LINE','y',line,3)+row('LINE','y',null,2)+row('ATTR','x',{});
  const [doc] = parseEprj3Log(log).documents;
  assert.equal(doc.deletedCount,1);
  assert.equal(doc.liveCount,2);
  assert.deepEqual(doc.recordsByType.LINE.map(r => r.id),['y']);
  assert.equal(parseEprj3Log(log+row('LINE','y',null,6).slice(0,-2)).documents[0].deletedCount,2);
});

test('DELETE_DOC, explicit PCB selection and ambiguous documents',() => {
  const log = head()+layer+head('q')+layer;
  assert.throws(() => parseEpcb2ToBoard(log),/MULTIPLE_PCB_DOCUMENTS/);
  assert.throws(() => parseEpcb2ToBoard(log,{documentUuid:'x'}),/PCB_DOCUMENT_NOT_FOUND/);
  assert.equal(parseEpcb2ToBoard(log,{documentUuid:'p'}).documentUuid,'p');
  assert.equal(parseEpcb2ToBoard(log+row('DELETE_DOC',undefined,{uuid:'p'})).documentUuid,'q');
  assert.equal(parseEpcb2ToBoard(log+row('DELETE_DOC',undefined,null)).documentUuid,'p');
});

test('invalid JSON, framing, missing PCB and missing layers fail closed',() => {
  for (const bad of ['{bad}||{}|','{"type":"NET","id":"x","ticket":1}||{bad}|',row('LINE','x',null).slice(0,-2)])
    assert.throws(() => parseEprj3Log(head()+bad+'\n'+layer),/INVALID_EPRJ3_LINE/);
  assert.throws(() => parseEpcb2ToBoard(head('f','FOOTPRINT')),/PCB_DOCUMENT_NOT_FOUND/);
  assert.throws(() => parseEpcb2ToBoard(head()),/NO_ACTIVE_COPPER_LAYERS/);
});

test('active copper, via dimensions and opaque native geometry',() => {
  const log = head()+row('LAYER','inner',{layerId:15,layerType:'SIGNAL',use:true})+layer+
    row('LAYER','off',{layerId:2,layerType:'BOTTOM',use:false})+
    row('LAYER','mask',{layerId:5,layerType:'TOP_SOLDER_MASK',use:true})+
    row('VIA','v',{centerX:10,centerY:20,viaDiameter:24,holeDiameter:12,viaType:'NORMAL',netName:'A'})+
    ['ARC','FILL','REGION'].map(t => row(t,t,{layerId:1,netName:'B'})).join('');
  const {model:m} = parseEpcb2ToBoard(log);
  assert.deepEqual(m.copperLayerIds,[1,15]);
  assert.deepEqual(m.nets,['A','B']);
  assert.equal(m.vias[0].drill,12*0.0254);
  for (const key of ['arcs','fills','regions']) assert.equal(m.rawMil[key][0].net,'B');
});

const pcb = new URL('../work/phase1/official/pcb/PCB1.epcb2',import.meta.url);
const raw = new URL('../work/phase1/raw.json',import.meta.url);
test('official PCB1 matches client snapshot, topology and rules',{skip:!existsSync(pcb) || !existsSync(raw)},() => {
  const {model:m} = parseEpcb2ToBoard(readFileSync(pcb,'utf8'));
  const reference = boardModel(JSON.parse(readFileSync(raw,'utf8').replace(/^\uFEFF/,'')));
  for (const b of [m,reference]) {
    assert.equal(b.documentUuid,'31fcc6617aca97ff');
    assert.equal(b.copperLayers,2);
    assert.deepEqual(b.nets,['GND','VCC']);
    assert.deepEqual([b.lines.length,b.pads.length,b.components.length,b.rawMil.pours.length,
      b.rawMil.polylines.length,b.vias.length],[2,25,12,2,1,0]);
  }
  assert.deepEqual(m.copperLayerIds,[1,2]);
  assert.deepEqual(m.pads,reference.pads);
  assert.deepEqual(m.lines,reference.lines);
  // Older snapshots only recorded the layer count. Compare under the same explicit stack.
  const expected = analyzeTopology(reference,{copperLayerIds:reference.copperLayerIds ?? [1,2]});
  const actual = analyzeTopology(m);
  assert.deepEqual(actual,expected);
  assert.deepEqual(evaluateRules(m,{topologyResult:actual}),evaluateRules(reference,{topologyResult:expected}));
});
