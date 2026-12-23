import test from 'node:test';
import assert from 'node:assert/strict';
import { boardModel } from '../src/core/board.mjs';
import { analyzeTopology } from '../src/core/topology.mjs';
import { evaluateRules } from '../src/core/rules.mjs';

// Public synthetic captures. All input coordinates are in mil.
const fixture = () => ({documentUuid:'synthetic',nets:[],components:[],board:{rawUnits:'mil',copperLayers:2,
  lines:[],pads:[],vias:[],arcs:[],polylines:[],pours:[],fills:[],regions:[]}});
const pad = (net,primitiveId,x,y,padNumber = '1') => ({net,primitiveId,x,y,padNumber,layer:1,
  rotation:0,pad:['CIRCLE',30],primitiveLock:false});
const via = (net,primitiveId,x,y,viaType = 0) => ({net,primitiveId,x,y,viaType,
  diameter:20,holeDiameter:10,primitiveLock:false});
const path = (net,points) => points.slice(1).map(([endX,endY],i) => ({net,primitiveId:net+'-'+i,
  layer:1,lineWidth:5,primitiveLock:false,startX:points[i][0],startY:points[i][1],endX,endY}));

function analyze(raw,exceptions) {
  const model = boardModel(raw);
  const topology = analyzeTopology(model,{copperLayerIds:[1,2]});
  return {model,topology,rules:evaluateRules(model,{topologyResult:topology,exceptions})};
}

test('supplied topology cannot bypass board validation', () => {
  const {model,topology} = analyze(fixture());
  for (const broken of [null,...['schema','pads','lines','vias'].map(key => ({...model,[key]:null}))])
    assert.throws(() => evaluateRules(broken,{topologyResult:topology}),{message:'INVALID_BOARD_MODEL'});
});

test('synthetic ground truth covers all rules, exemptions, clean routes and unknown copper', t => {
  const raw = fixture();
  raw.nets = ['D','S','U','P','Clean','Exempt','Thermal','Unknown'];
  raw.board.lines = [
    ...path('D',[[0,0],[40,40]]),
    ...path('S',[[0,100],[8,100],[8,108],[16,108],[16,116]]),
    ...path('U',[[0,200],[0,240],[80,240],[80,200]]),
    ...path('Clean',[[0,300],[80,300],[88,308],[88,380]]),
    ...path('Exempt',[[0,400],[40,440]]),
  ];
  raw.board.pads = [pad('P','p',0,500),pad('Thermal','thermal',0,600)];
  raw.board.vias = [via('P','v',0,500),via('Thermal','heat',0,600),via('Unknown','blind',0,700,1)];
  raw.board.pours = [{primitiveId:'pour',net:'Unknown',layer:1}];
  const run = () => analyze(raw,{exemptNets:['Exempt'],thermalPadIds:['thermal']});
  const result = run(), {topology,rules} = result;
  const expected = new Set(['LONG_DIAGONAL_TRUNK:D:D-0','SHORT_SEGMENT_STAIRCASE:S:S-0,S-1,S-2,S-3',
    'REDUNDANT_DETOUR:U:U-0,U-1,U-2','VIA_IN_SMD_PAD:P:p,v']);
  const remaining = new Set(expected);
  const tp = rules.findings.filter(f => remaining.delete([f.ruleId,f.net,f.primitiveIds.join(',')].join(':'))).length;
  const metrics = {tp,fp:rules.findings.length-tp,fn:remaining.size};
  t.diagnostic(JSON.stringify(metrics));
  assert.deepEqual(metrics,{tp:expected.size,fp:0,fn:0});
  assert.deepEqual(rules.exempted.map(e => [e.net,e.reason]),
    [['Exempt','EXEMPT_NET'],['Thermal','THERMAL_PAD_EXEMPTION']]);
  assert.deepEqual(topology.coverage.unknownReasons,['BLIND_VIA_SPAN_UNKNOWN','UNPARSED_POURS']);
  assert.equal(topology.coverage.complete,false);
  assert.equal(topology.summary.canClaimFullyConnected,false);
  const baseline = JSON.stringify(result);
  for (let i = 1; i < 3; i++) assert.equal(JSON.stringify(run()),baseline);
});

test('200 two-pad components, 600 traces and 100 vias stay within the analysis budget', t => {
  const raw = fixture();
  for (let i = 0; i < 200; i++) {
    const net = 'N'+i, y = i*100, end = y+(i%2)*40;
    raw.nets.push(net);
    const pads = [pad(net,'a'+i,0,y),pad(net,'b'+i,180,end,'2')];
    raw.components.push({primitiveId:'c'+i,designator:'R'+i,xMm:90*0.0254,yMm:(y+end)*0.0127,
      layer:1,locked:false,rotation:0,pinsRawMil:pads.map(({primitiveId}) => ({primitiveId}))});
    raw.board.pads.push(...pads);
    raw.board.lines.push(...path(net,[[0,y],[60,end],[120,end],[180,end]]));
    if (i%2 === 0) raw.board.vias.push(via(net,'v'+i,120,y));
  }
  const heap = process.memoryUsage().heapUsed, start = performance.now();
  const {model,topology,rules} = analyze(raw);
  const elapsedMs = performance.now()-start, heapDeltaBytes = process.memoryUsage().heapUsed-heap;
  t.diagnostic(JSON.stringify({elapsedMs,heapDeltaBytes}));
  assert.ok(elapsedMs < 2000,elapsedMs+' ms');
  assert.deepEqual([model.components.length,model.pads.length,model.lines.length,model.vias.length],[200,400,600,100]);
  assert.equal(topology.summary.connectedNets,200);
  assert.equal(topology.summary.canClaimFullyConnected,true);
  for (const key of ['component','pad','line','via'])
    assert.deepEqual(topology.nets.flatMap(n => n[key+'Ids']).sort(),model[key+'s'].map(p => p.id));
  assert.deepEqual(rules.findings.map(f => [f.ruleId,...f.primitiveIds]),
    raw.nets.filter((_,i) => i%2).sort().map(net => ['LONG_DIAGONAL_TRUNK',net+'-0']));
});
