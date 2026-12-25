import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectEprj3Project, loadEprj3Project, parseEprj3Log, parseEpcb2ToBoard } from '../src/core/eprj3-parser.mjs';
import { boardModel } from '../src/core/board.mjs';
import { analyzeTopology } from '../src/core/topology.mjs';
import { evaluateRules } from '../src/core/rules.mjs';
import { parseEsch2Schematic } from '../src/core/eprj3-parser.mjs';
import { execFileSync } from 'node:child_process';

test('only final JSON record may omit terminator',() => {
  const log=head()+layer.slice(0,-2);
  assert.equal(records(log).LAYER.length,1);
  assert.throws(() => parseEprj3Log(log+'\n'+layer),/INVALID_EPRJ3_LINE/);
  assert.equal(parseEsch2Schematic(log),null);
});

test('multi-sheet mirrored pins, T junction, power labels and device value reach CLI',() => fixture(async (root,put) => {
  const attr=(parentId,key,value) => row('ATTR',parentId+key,{parentId,key,value});
  const library=head('d','DEVICE')+row('META','m',{title:'Shunt',attributes:{Symbol:'s',Value:'10mR'}})+
    head('s','SYMBOL')+row('PIN','a',{partId:'A',x:5,y:2})+attr('a','Pin Number','1')+
    row('PIN','b',{partId:'B',x:0,y:0})+attr('b','Pin Number','2');
  const page=(uuid,partId) => head(uuid,'SCH_PAGE')+row('META','m',{title:uuid})+
    row('COMPONENT','r',{x:10,y:10,rotation:90,isMirror:true,partId})+attr('r','Device','d')+attr('r','Designator','R1');
  const first=page('P1','A')+row('WIRE','w',{})+row('LINE','l',{startX:8,startY:5,endX:18,endY:5,lineGroup:'w'})+
    row('LINE','t',{startX:12,startY:5,endX:12,endY:10,lineGroup:'t'})+
    row('COMPONENT','g',{x:12,y:10,partId:'B'})+attr('g','Symbol','s')+attr('g','Name','GND');
  const second=page('P2','B')+row('WIRE','w',{})+attr('w','NET','OUT')+
    row('LINE','l',{startX:10,startY:10,endX:12,endY:10,lineGroup:'w'});
  const s=parseEsch2Schematic([library,first,second]);
  assert.deepEqual(s.components,[{designator:'R1',deviceTitle:'Shunt',value:'10mR',convertToPcb:true,
    pins:[{number:'1',name:'',net:'GND'},{number:'2',name:'',net:'OUT'}]}]);
  assert.deepEqual(s.nets.map(n => n.name),['GND','OUT']);
  await put('demo.eprj3','{}');
  await put('board.epcb2',head()+layer);
  await put('library.elib2',library);
  await put('a.esch2',first);
  await put('b.esch2',second.slice(0,-2));
  const project=await loadEprj3Project(root);
  assert.deepEqual(project.schematic,s);
  assert.deepEqual(project.model.componentValues,{R1:'10mR'});
  const run=action => JSON.parse(execFileSync(process.execPath,['src/inspect.mjs',action,root,'p']));
  const output=run('eprj3');
  assert.equal(output.schematic.componentCount,1);
  assert.deepEqual(output.circuit,run('circuit'));
}));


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

async function fixture(run) {
  const root = await mkdtemp(path.join(tmpdir(),'eprj3-'));
  const put = async (name,data) => {
    const file = path.join(root,name);
    await mkdir(path.dirname(file),{recursive:true});
    await writeFile(file,data);
    return file;
  };
  try { await run(root,put); }
  finally { await rm(root,{recursive:true,force:true}); }
}

test('folder joins library and PCB with later updates and tombstones',() => fixture(async (root,put) => {
  await put('demo.eprj3','\uFEFF{"format":"folder"}');
  await put('lib/pkg.efoo2',head('f','FOOTPRINT')+row('PAD','pin',pad)+row('PAD','gone',pad));
  await put('pcb/Board.epcb2',head()+layer+row('COMPONENT','c',{layerId:1,x:100,y:200,angle:90})+
    row('ATTR','a',{parentId:'c',key:'Footprint',value:'f'}));
  await put('z.elib2','\uFEFF'+head('f','FOOTPRINT')+row('PAD','pin',{...pad,centerX:19.68504},2)+
    row('PAD','gone',null,3));
  const project = await loadEprj3Project(root);
  assert.deepEqual(project.logFiles,['lib/pkg.efoo2','pcb/Board.epcb2','z.elib2']);
  assert.deepEqual(project.stats,{logFileCount:3,totalDocuments:2,liveRecords:3,deletedRecords:0});
  assert.deepEqual(project.model.pads.map(p => [p.id,p.x,p.y]),[['cpin',100*0.0254,219.7*0.0254]]);
  const exact = await loadEprj3Project(root,{sdkPadQuantization:false});
  assert.equal(exact.model.pads[0].y,(200+19.68504)*0.0254);
  await assert.rejects(loadEprj3Project(root,{sdkPadQuantization:0}),/INVALID_EPRJ3_OPTIONS/);
}));

test('file boundaries reset context and preserve client ordering and DELETE_DOC',() => {
  const a = head('p','PCB','z')+row('LINE','x',line)+head('old');
  const b = head()+row('LINE','x',null)+row('DELETE_DOC',undefined,{uuid:'old'});
  assert.deepEqual(parseEprj3Log([a,b]),parseEprj3Log(head('p','PCB','z')+row('LINE','x',line)));
  assert.throws(() => parseEprj3Log([a,layer]),/INVALID_EPRJ3_LINE/);
});

test('index lists multiple PCBs and loader selects by UUID or unambiguous title',() => fixture(async (root,put) => {
  const manifest = title => JSON.stringify({name:'Demo',profile:{pcbs:{b:{title},a:{title:'PCB1',board:'A'}}}});
  const file = await put('demo.eprj3',manifest('PCB2'));
  await put('boards.epcb2',head('b')+layer+row('LINE','x',null)+head('a')+layer);
  const index = await inspectEprj3Project(file);
  assert.deepEqual(index.declaredPcbs,[{uuid:'a',title:'PCB1',boardUuid:'A'},{uuid:'b',title:'PCB2',boardUuid:null}]);
  assert.deepEqual(index.pcbDocuments,[{uuid:'a',liveCount:1,deletedCount:0},{uuid:'b',liveCount:1,deletedCount:1}]);
  await assert.rejects(loadEprj3Project(root),/MULTIPLE_PCB_DOCUMENTS/);
  assert.equal((await loadEprj3Project(file,{documentUuid:'a'})).documentUuid,'a');
  assert.equal((await loadEprj3Project(root,{pcbTitle:'PCB2'})).documentUuid,'b');
  await assert.rejects(loadEprj3Project(root,{pcbTitle:'missing'}),/PCB_DOCUMENT_NOT_FOUND/);
  await put('demo.eprj3',manifest('PCB1'));
  await assert.rejects(loadEprj3Project(root,{pcbTitle:'PCB1'}),/MULTIPLE_PCB_DOCUMENTS/);
}));

test('explicit pad centers and dimensions support unrounded mil values',() => {
  const n = 19.68504;
  const log = head()+layer+row('PAD','p',{...pad,centerX:n,centerY:-n,defaultPad:{padType:'RECT',width:n,height:n}});
  for (const [options,value] of [[{},19.7],[{sdkPadQuantization:true},19.7],[{sdkPadQuantization:false},n]]) {
    const [p] = parseEpcb2ToBoard(log,options).model.pads;
    assert.deepEqual([p.x,p.y,p.shapeRawMil],[value*0.0254,-value*0.0254,['RECT',value,value,0]]);
  }
  assert.throws(() => parseEpcb2ToBoard(log,{sdkPadQuantization:'true'}),/INVALID_EPRJ3_OPTIONS/);
});

test('rejects missing, malformed, unsupported and ambiguous manifests',() => fixture(async (root,put) => {
  await assert.rejects(loadEprj3Project(path.join(root,'missing')),/INVALID_EPRJ3_PROJECT/);
  await assert.rejects(loadEprj3Project(root),/INVALID_EPRJ3_PROJECT/);
  for (const data of ['{','[]','{"profile":{"pcbs":1}}']) {
    await put('a.eprj3',data);
    await assert.rejects(loadEprj3Project(root),/INVALID_EPRJ3_PROJECT/);
  }
  await put('a.eprj3','{"format":"archive"}');
  await assert.rejects(loadEprj3Project(root),/UNSUPPORTED_EPRJ3_FORMAT/);
  await put('a.eprj3','{}');
  await assert.rejects(loadEprj3Project(root),/PCB_DOCUMENT_NOT_FOUND/);
  await put('b.eprj3','{}');
  await assert.rejects(inspectEprj3Project(root),/MULTIPLE_EPRJ3_MANIFESTS/);
}));

test('rejects junctions at entry and inside unrelated folders',() => fixture(async (root,put) => {
  await put('demo.eprj3','{}');
  await put('nested/file.txt','');
  const link = path.join(root,'nested','link');
  await symlink(root,link,'junction');
  await assert.rejects(loadEprj3Project(root),/SYMLINK_NOT_ALLOWED/);
  await assert.rejects(inspectEprj3Project(link),/SYMLINK_NOT_ALLOWED/);
}));

const official = fileURLToPath(new URL('../',pcb));
test('official folder matches standalone PCB1',{skip:!existsSync(path.join(official,'eprj3-example.eprj3'))},async () => {
  const project = await loadEprj3Project(official);
  const expected = parseEpcb2ToBoard(readFileSync(pcb,'utf8'));
  assert.deepEqual(project.model,expected.model);
  assert.deepEqual(project.stats,{logFileCount:1,...expected.stats});
});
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

test('official physical stack and mil rules including via radii',{skip:!existsSync(pcb)},() => {
  const {model:{stackup:s,designRules:r}} = parseEpcb2ToBoard(readFileSync(pcb,'utf8'));
  const near = (n,target) => assert.ok(Math.abs(n-target) < .0001,n+' vs '+target);
  assert.deepEqual(s.layers.filter(l => l.kind === 'copper').map(l => l.layerId),[1,2]);
  near(s.layers.find(l => l.kind === 'dielectric' && l.material === 'FR4').thicknessMm,1.51);
  near(s.totalThicknessMm,1.60);
  near(r.defaultClearanceMm,.102);
  near(r.defaultDrillClearanceMm,.300);
  near(r.defaultTrackWidthMm.min,.127);
  near(r.defaultTrackWidthMm.preferred,.254);
  near(r.defaultViaMm.drillDefault,.305);
  near(r.defaultViaMm.diameterDefault,.610);
});

test('offline via enums and inherited selector bindings',() => {
  const rule = (type,name,ruleContext) => row('RULE',JSON.stringify(['RULE',type,name]),{ruleContext});
  const log = head()+layer+rule('TRACK','wide',{track:{content:[{stroMin:20}]}})+
    rule('BLIND','group',{blinds:{content:[{ruleName:'span',beginLayer:1,endLayerId:15}]}})+
    row('RULE_SELECTOR','["RULE_SELECTOR",["NET_CLASS","power"]]',{ruleKeyValue:{TRACK:'wide'}})+
    row('RULE_SELECTOR','["RULE_SELECTOR",["NET","A"]]',{parent:'power',ruleKeyValue:{TRACK:'default'}})+
    ['BLIND','NORMAL','SUTURE','VIA'].map(viaType => row('VIA',viaType,
      {centerX:0,centerY:0,viaDiameter:24,holeDiameter:12,viaType,netName:'A'})).join('');
  const {model:m} = parseEpcb2ToBoard(log);
  assert.deepEqual(m.vias.map(v => v.viaType),[1,0,2,0]);
  assert.deepEqual(m.designRules.blindViaSpans.span,[1,15]);
  assert.equal(m.designRules.netTrackWidthsMm.A.min,.508);
});

test('ATTR silk origins and dimensions normalize to board units',() => {
  const p = {parentId:'c',layerId:4,key:'Designator',value:'C2',x:100,y:-50,fontSize:20,strokeWidth:5,
    origin:'RIGHT_BOTTOM',angle:90,mirror:true,locked:true,valueVisible:true};
  const {model} = parseEpcb2ToBoard(head()+layer+row('ATTR','s',p)+row('ATTR','f',{key:'Footprint'}));
  assert.deepEqual(model.silkscreen,[{id:'s',componentId:'c',layer:4,key:'Designator',text:'C2',visible:true,
    x:2.54,y:-1.27,fontSizeMm:.508,lineWidthMm:.127,alignMode:9,rotationDeg:90,mirror:true,locked:true}]);
});
