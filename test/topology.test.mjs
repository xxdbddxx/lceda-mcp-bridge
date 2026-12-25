import test from 'node:test';
import assert from 'node:assert/strict';
import { boardModel } from '../src/core/board.mjs';
import { boardFingerprint } from '../src/core/edit-guard.mjs';
import { analyzeTopology } from '../src/core/topology.mjs';

const native = {copperLayerIds:[15,2,1,15]};
const base = {net:'N',primitiveLock:false};
const line = (primitiveId,startX,startY,endX,endY,layer = 1) =>
  ({...base,primitiveId,startX,startY,endX,endY,layer,lineWidth:10});
const pad = (primitiveId,x,y,shape = ['CIRCLE',20],layer = 1,rotation = 0) =>
  ({...base,primitiveId,x,y,pad:shape,layer,rotation,padNumber:'1'});
const via = (primitiveId,x,y) =>
  ({...base,primitiveId,x,y,diameter:20,holeDiameter:10,viaType:0});
const part = (primitiveId,pin) => ({primitiveId,designator:'R1',xMm:0,yMm:0,rotation:0,
  layer:1,locked:false,pinsRawMil:[{primitiveId:pin}]});

function fixture(board = {}) {
  return {documentUuid:'pcb',nets:['N'],components:[],board:{rawUnits:'mil',copperLayers:3,
    lines:[],pads:[],vias:[],arcs:[],polylines:[],pours:[],fills:[],regions:[],...board}};
}
const analyze = (board,options = native) => analyzeTopology(boardModel(fixture(board)),options);

test('invalid or incomplete models are rejected', () => {
  const m = boardModel(fixture());
  for (const value of [null,{}, {...m,schema:'other'}, {...m,pads:null}, {...m,rawMil:{}}]) {
    assert.throws(() => analyzeTopology(value),{message:'INVALID_BOARD_MODEL'});
  }
});

test('endpoints, T junctions, crossings, overlap and rotated pads form one component', () => {
  const result = analyze({lines:[line('a',0,0,100,0),line('b',100,0,200,0),
    line('t',50,0,50,100),line('x',25,60,75,60),line('o',180,0,240,0)],
    pads:[pad('r',0,15,['RECT',40,6],1,90),pad('e',240,15,['ELLIPSE',40,6],1,90)]});
  const [net] = result.nets;
  assert.equal(net.status,'connected');
  assert.equal(net.knownGeometryConnected,true);
  assert.deepEqual(net.connectedComponents,[{id:'cc-1',nodeIds:['a','b','e','o','r','t','x'],layers:[1]}]);
  assert.equal(result.summary.canClaimFullyConnected,true);
});

test('same name and nearby endpoints do not bridge a gap outside tolerance', () => {
  const board = {lines:[line('z',0,0,10,0),line('a',20.01,0,30,0)]};
  const result = analyze(board);
  assert.equal(result.nets[0].status,'disconnected');
  assert.equal(result.nets[0].knownGeometryConnected,false);
  assert.deepEqual(result.nets[0].connectedComponents,[
    {id:'cc-1',nodeIds:['a'],layers:[1]},{id:'cc-2',nodeIds:['z'],layers:[1]}]);
  assert.equal(analyze(board,{...native,toleranceMm:0.001}).nets[0].status,'connected');
  assert.equal(result.summary.canClaimFullyConnected,false);
});

const pair = [line('a',0,0,100,0),line('b',0,0,100,0,2)];
test('overlapping traces on opposite layers need a physical bridge', () => {
  assert.equal(analyze({lines:pair}).nets[0].status,'disconnected');
  const lines = [...pair,line('i',50,5,50,100,15)];
  const [net] = analyze({lines,vias:[via('v',50,0)]}).nets;
  assert.equal(net.status,'connected');
  assert.deepEqual(net.connectedComponents[0].layers,[1,2,15]);
  for (const layer of [12,30]) {
    const pads = [pad('p',50,8,['CIRCLE',20],layer)];
    assert.equal(analyze({lines:pair,pads},{...native,multiLayerId:layer}).nets[0].status,'connected');
  }
});

test('blind type or rule leaves a separate node without an assumed layer span', () => {
  for (const patch of [{viaType:1},{designRuleBlindViaName:'blind'}]) {
    const [net] = analyze({lines:pair,vias:[{...via('v',50,0),...patch}]}).nets;
    assert.equal(net.status,'unknown');
    assert.equal(net.knownGeometryConnected,false);
    assert.deepEqual(net.opaqueIds.vias,['v']);
    assert.deepEqual(net.unknownReasons,['BLIND_VIA_SPAN_UNKNOWN']);
    assert.deepEqual(net.connectedComponents[2],{id:'cc-3',nodeIds:['v'],layers:[]});
  }
});

test('opaque copper prevents claims even when known traces connect', () => {
  const board = {lines:[line('a',0,0,10,0),line('b',10,0,20,0)],
    polylines:[{primitiveId:'edge',net:'N',layer:11}],regions:[{primitiveId:'keepout',net:'N',layer:1}]};
  assert.equal(analyze(board).summary.canClaimFullyConnected,true);
  for (const key of ['pours','fills','arcs','polylines']) {
    const result = analyze({...board,[key]:[{primitiveId:'raw',net:'N',layer:1}]});
    const [net] = result.nets;
    assert.equal(net.status,'unknown');
    assert.equal(net.knownGeometryConnected,true);
    assert.deepEqual(net.opaqueIds[key],['raw']);
    assert.deepEqual(net.unknownReasons,['UNPARSED_'+key.toUpperCase()]);
    assert.equal(result.coverage.complete,false);
    assert.equal(result.summary.canClaimFullyConnected,false);
  }
  const result = analyze({...board,polylines:[{primitiveId:'u',layer:1.5,net:''}]});
  assert.deepEqual(result.coverage.opaquePrimitives,[
    {kind:'polyline',id:'u',net:null,layer:null,reason:'UNPARSED_POLYLINES'}]);
  assert.equal(result.nets[0].status,'connected');
  assert.equal(result.summary.canClaimFullyConnected,false);
});

test('non-copper lines and pads are excluded from the graph', () => {
  const result = analyze({lines:[line('a',0,0,10,0),line('b',22,0,30,0),line('s',10,0,22,0,3),
    {...line('u',10,0,20,0),net:''}],pads:[pad('p',15,0,['CIRCLE',40],3)]});
  assert.deepEqual(result.anomalies.nonCopperLines,[{id:'s',layer:3,net:'N'}]);
  assert.deepEqual(result.anomalies.nonCopperPads,[{id:'p',layer:3,net:'N'}]);
  assert.deepEqual(result.nets[0].padIds,[]);
  assert.deepEqual(result.nets[0].standalonePadIds,[]);
  assert.deepEqual(result.nets[0].componentIds,[]);
  assert.deepEqual(result.anomalies.unassignedLines,['u']);
  assert.deepEqual(result.coverage.unknownReasons,['NON_COPPER_LINES_EXCLUDED','NON_COPPER_PADS_EXCLUDED']);
  assert.equal(result.nets[0].status,'disconnected');
  assert.deepEqual(result.nets[0].lineIds,['a','b']);
});

test('ownership, unassigned objects, duplicate designators and undeclared nets survive', () => {
  const input = fixture({pads:[pad('b',20,0),pad('a',0,0),{...pad('u',0,0),net:null},
    {...pad('p',5,0),net:'EXTRA'}],vias:[{...via('v',0,0),net:''}]});
  input.components = [part('c2','b'),part('c1','a')];
  input.nets.push('EMPTY');
  const {nets,anomalies,summary} = analyzeTopology(boardModel(input),native);
  assert.deepEqual(anomalies.duplicateDesignators,[{designator:'R1',componentIds:['c1','c2']}]);
  assert.deepEqual(anomalies.standalonePadIds,['p','u']);
  assert.deepEqual(anomalies.unassignedPads,['u']);
  assert.deepEqual(anomalies.unassignedVias,['v']);
  assert.deepEqual(nets.map(n => n.status),['empty','single_node','connected']);
  assert.equal(nets[1].declared,false);
  assert.equal(nets[1].knownGeometryConnected,null);
  assert.deepEqual(nets[1].standalonePadIds,['p']);
  assert.deepEqual(nets[2].componentIds,['c1','c2']);
  assert.deepEqual(summary,{netCount:3,connectedNets:1,disconnectedNets:0,unknownNets:0,
    emptyNets:1,singleNodeNets:1,canClaimFullyConnected:true});
});

test('complex and malformed pads only touch at their centers', () => {
  for (const shape of [['POLYGON',100,100],['RECT',0,20],['CIRCLE','40'],['OVAL',20]]) {
    const pads = [pad('p',0,0,shape)];
    const [net] = analyze({pads,lines:[line('l',6,0,100,0)]}).nets;
    assert.equal(net.status,'unknown');
    assert.deepEqual(net.unknownReasons,['COMPLEX_PAD_SHAPE']);
    assert.deepEqual(net.opaqueIds.pads,['p']);
    assert.equal(net.knownGeometryConnected,false);
    assert.equal(analyze({pads,lines:[line('l',-10,0,10,0)]}).nets[0].knownGeometryConnected,true);
  }
});

test('pad edges meet vias and pads without center containment, curved corners stay clear', () => {
  const pads = [pad('r',0,0,['RECT',20,20]),pad('e',19,0,['OVAL',20,10])];
  assert.equal(analyze({pads,vias:[via('v',38,0)]}).nets[0].status,'connected');
  const oval = pad('o',0,0,['ELLIPSE',40,10],1,90);
  assert.equal(analyze({pads:[oval],lines:[line('l',9,18,20,18)]}).nets[0].status,'disconnected');
});

test('only explicit layer tables permit complete coverage', () => {
  const result = analyze({});
  assert.equal(result.layerSource,'native-layer-table');
  assert.equal(result.schema,'lceda.topology/v1');
  assert.equal(result.documentUuid,'pcb');
  assert.equal(result.units,'mm');
  assert.deepEqual(result.copperLayerIds,[1,2,15]);
  assert.equal(result.coverage.complete,true);
  for (const layers of [[1],[1,2],[1,2,15,16]]) {
    const inferred = analyze({copperLayers:layers.length},{copperLayerIds:undefined});
    assert.deepEqual(inferred.copperLayerIds,layers);
    assert.equal(inferred.layerSource,'inferred-from-copperLayers');
    assert.deepEqual(inferred.coverage.unknownReasons,['INFERRED_COPPER_LAYERS']);
    assert.equal(inferred.summary.canClaimFullyConnected,false);
  }
});

test('invalid topology options throw', () => {
  for (const [key,values] of Object.entries({
    copperLayerIds:[null,1,[],[1,-1],[0],[1.5],['1'],Array(1)],
    multiLayerId:[null,0,-1,1.5,'12'],
    toleranceMm:[null,-1,NaN,Infinity,'0']
  })) {
    for (const value of values) {
      assert.throws(() => analyze({},{[key]:value}),new Error('INVALID_TOPOLOGY_OPTIONS'));
    }
  }
  assert.doesNotThrow(() => analyze({},{toleranceMm:0}));
});

test('reordering independent input collections preserves the complete result', () => {
  const input = fixture({pads:[pad('z',0,0),pad('a',10,0)],vias:[via('y',0,0),via('v',5,5)],
    lines:[...pair].map(l => ({...l,primitiveId:'line-'+l.primitiveId})),
    pours:[{primitiveId:'q',net:'N'},{primitiveId:'p',net:'N'}]});
  input.components = [part('c2','z'),part('c1','a')];
  input.nets.push('A');
  const first = analyzeTopology(boardModel(input),native);
  input.nets.reverse();
  input.components.reverse();
  for (const rows of Object.values(input.board)) if (Array.isArray(rows)) rows.reverse();
  assert.deepEqual(analyzeTopology(boardModel(input),native),first);
});

test('explicit options override native model layers, which override inference', () => {
  const model = boardModel(fixture({copperLayerIds:[16,2,1]}));
  const result = analyzeTopology(model);
  assert.equal(result.layerSource,'native-layer-table');
  assert.deepEqual(result.copperLayerIds,[1,2,16]);
  assert.deepEqual(result.coverage.unknownReasons,[]);
  assert.deepEqual(analyzeTopology(model,native).copperLayerIds,[1,2,15]);
  for (const copperLayerIds of [[],[0],[2.5],null,'1'])
    assert.throws(() => analyzeTopology({...model,copperLayerIds},native),/INVALID_BOARD_MODEL/);
});

test('track capsules contact along sides and require finite positive widths', () => {
  const wide = {...line('w',0,0,100,0),lineWidth:40};
  for (const [gap,status] of [[-0.1,'connected'],[0.1,'disconnected']]) {
    assert.equal(analyze({lines:[wide],pads:[pad('p',50,30+gap)]}).nets[0].status,status);
    assert.equal(analyze({lines:[wide,line('b',20,25+gap,80,25+gap)]}).nets[0].status,status);
  }
  const m = boardModel(fixture({lines:[wide]}));
  for (const width of [0,-1,Infinity,NaN,undefined]) {
    m.lines[0].width = width;
    assert.throws(() => analyzeTopology(m),/INVALID_BOARD_MODEL/);
  }
});

test('rotated stadium shoulder extends beyond ellipse', () => {
  for (const kind of ['OVAL','ELLIPSE']) {
    const pads = [pad('p',0,0,[kind,80,20],1,90),pad('s',-9,30,['CIRCLE',1])];
    assert.equal(analyze({pads}).nets[0].status,kind === 'OVAL' ? 'connected' : 'disconnected');
  }
});

const solid = (...rings) => ({fill:true,lineWidth:0,rings});
const outer = ['M',0,0,'L',0,100,200,100,200,0,'Z'];
const plane = (...fills) => ({
  pads:[25,175].map(x => ({...pad('p'+x,x,50),net:'GND'})),
  pours:[{primitiveId:'q',net:'GND',layer:1}],
  poured:[{primitiveId:'cu',pourPrimitiveId:'q',layer:1,fills}],
});

test('rebuilt copper connects pads and distinct fill islands stay separate', () => {
  const result = analyze(plane(solid(outer)));
  assert.equal(result.nets[0].status,'connected');
  assert.deepEqual(result.coverage.unknownReasons,[]);
  assert.equal(result.summary.canClaimFullyConnected,true);
  const [net] = analyze(plane(solid(['R',0,100,90,100,0]),{...solid(['R',110,100,90,100]),id:'east'})).nets;
  assert.equal(net.status,'disconnected');
  assert.deepEqual(net.connectedComponents.map(c => c.nodeIds),[['cu#0','p25'],['cu#east','p175']]);
});

test('nonzero winding cancels only opposite rings and keeps copper inside a cutout isolated', () => {
  const hole = [150,25,195,25,195,75,150,75];
  const board = plane(solid(outer,hole),solid(['R',160,65,30,30]));
  assert.equal(analyze(board).nets[0].status,'disconnected');
  assert.equal(analyze(plane(solid(outer,hole))).nets[0].status,'disconnected');
  assert.equal(analyze(plane(solid(outer,[150,25,150,75,195,75,195,25]))).nets[0].status,'connected');
});

test('two positive semicircles cut a pad clearance out of clockwise copper', () => {
  const hole = [155,50,'ARC',180,195,50,'ARC',180,155,50];
  const board = plane(solid(['R',0,100,200,100],hole));
  const result = analyze(board);
  assert.deepEqual(result.coverage.unknownReasons,[]);
  assert.equal(result.nets[0].status,'disconnected');
  assert.deepEqual(result.nets[0].connectedComponents.map(c => c.nodeIds),[['cu#0','p25'],['p175']]);
  board.pads[1] = {...pad('p125',125,50),net:'GND'};
  assert.equal(analyze(board).nets[0].status,'connected');
});

test('stroked fill boundaries meet other fills, tracks and vias on shared layers', () => {
  const board = plane({...solid(['R',0,100,90,100]),lineWidth:10},solid(['R',94,100,106,100]));
  board.lines = [{...line('l',50,109,60,109),net:'GND'}];
  board.vias = [{...via('v',-14,50),net:'GND'}];
  assert.equal(analyze(board).nets[0].status,'connected');
  board.lines[0].layer = 2;
  assert.equal(analyze(board).nets[0].status,'disconnected');
});

test('missing, disabled or partially unsupported pours contribute no nodes', () => {
  const board = plane(solid(outer)), [part] = board.poured;
  for (const poured of [[],[{...part,layer:3}],[{...part,pourPrimitiveId:'other'}],[{...part,fills:[]}],
    ...[solid(),solid(['R',0,50,50,50,1]),solid([0,0,'C',5,10,20,30]),
      solid([0,0,'ARC',360,10,20,30,40]),solid([0,0,'ARC',180,0,0,30,40]),solid([0,0,1,1,2]),
      {...solid(outer),fill:false}].map(f => [{...part,fills:[solid(outer),f]}])]) {
    const [net] = analyze({...board,poured}).nets;
    assert.equal(net.status,'unknown');
    assert.deepEqual(net.unknownReasons,['UNPARSED_POURS']);
    assert.equal(net.knownGeometryConnected,false);
  }
});

test('poured primitives are sorted, unique within poured and fingerprinted', () => {
  const board = plane(solid(outer));
  board.poured.push({...board.poured[0],primitiveId:'a',layer:2});
  const m = boardModel(fixture(board));
  assert.deepEqual(m.pouredMil.map(p => p.primitiveId),['a','cu']);
  const before = boardFingerprint(m).value;
  m.pouredMil[0].fills = [];
  assert.notEqual(boardFingerprint(m).value,before);
  board.poured[0].primitiveId = 'q';
  assert.doesNotThrow(() => boardModel(fixture(board)));
  board.poured[1].primitiveId = 'q';
  assert.throws(() => boardModel(fixture(board)),/DUPLICATE_PRIMITIVE_ID/);
});

test('four open thermal spokes bridge a circular clearance without filling open paths', () => {
  const copper = solid(outer,[155,50,'ARC',180,195,50,'ARC',180,155,50]);
  const spokes = [[22,0],[-22,0],[0,22],[0,-22]].map(([x,y]) =>
    ({fill:false,lineWidth:10,rings:[[175,50,'L',175+x,50+y]]}));
  const result = analyze(plane(copper,...spokes));
  assert.equal(result.coverage.complete,true);
  assert.equal(result.nets[0].status,'connected');
  assert.equal(analyze(plane(copper)).nets[0].status,'disconnected');
  const open = {fill:false,lineWidth:10,rings:[[0,50,0,100,200,100,200,50]]};
  assert.equal(analyze(plane(open)).nets[0].connectedComponents.length,3);
  const pocket = plane(open);
  pocket.pads[0].y = 75;
  assert.equal(analyze(pocket).nets[0].connectedComponents.length,3);
  for (const bad of [{...open,lineWidth:0},{...open,rings:[[1,1,1,1]]}])
    assert.deepEqual(analyze(plane(bad)).coverage.unknownReasons,['UNPARSED_POURS']);
});

test('copper arcs join tracks, exclude the chord and ignore non-copper layers', () => {
  const lines = [line('a',-20,0,0,0),line('b',100,0,120,0)];
  const arc = {...line('arc',0,0,100,0),arcAngle:180};
  const arcs = [arc,{primitiveId:'silk',layer:3,net:'N'}];
  const result = analyze({lines,arcs});
  assert.equal(result.coverage.complete,true);
  assert.equal(result.nets[0].status,'connected');
  assert.equal(analyze({arcs,vias:[via('v',50,0)]}).nets[0].status,'disconnected');
  for (const bad of [{primitiveId:'raw',net:'N',layer:1},{...arc,arcAngle:360},{...arc,endX:0}])
    assert.deepEqual(analyze({arcs:[bad]}).coverage.unknownReasons,['UNPARSED_ARCS']);
});

test('rounded corners, regular polygons and rotated reentrant pad edges', () => {
  const l = ['POLYGON',[0,0,100,0,100,20,20,20,20,100,0,100]];
  for (const [shape,inside,outside] of [
    [['RECT',100,100,80],[38,38],[49,49]],
    [['NGON',100,6],[49,0],[0,49]], [['NGON',100,8],[49,0],[47,19]],
    [l,[10,60],[60,60]]
  ]) {
    for (const [x,y,status] of [[...inside,'connected'],[...outside,'disconnected']]) {
      const pads = [pad('p',100,100,shape,1,90),pad('q',100-y,100+x,['CIRCLE',1])];
      assert.equal(analyze({pads}).nets[0].status,status);
    }
  }
  const vias = [via('v',55,55)];
  for (const [round,status] of [[0,'connected'],[100,'disconnected']]) {
    const pads = [pad('p',0,0,['RECT',100,100,round])];
    assert.equal(analyze({pads,vias}).nets[0].status,status);
  }
  for (const shape of [['RECT',20,20,101],['NGON',30,65],['POLYGON',[0,0,1,1,2,2]]])
    assert.deepEqual(analyze({pads:[pad('p',0,0,shape)]}).coverage.unknownReasons,['COMPLEX_PAD_SHAPE']);
});

test('blind vias connect only the inclusive physical span and reject missing endpoints',() => {
  const ids = [1,15,16,2], board = {copperLayers:4,copperLayerIds:ids,
    lines:ids.map(id => line('l'+id,0,0,50,0,id)),
    vias:[{...via('v',0,0),viaType:1,designRuleBlindViaName:'L1-L15'}],
    designRules:{blindViaSpans:{'L1-L15':[1,15]}}};
  const result = () => analyze(board,{});
  assert.equal(result().coverage.complete,true);
  const connected = () => result().nets[0].connectedComponents.find(c => c.nodeIds.includes('v'));
  assert.deepEqual(connected().nodeIds,['l1','l15','v']);
  board.stackup = {unit:'mm',layers:[1,16,15,2].map((layerId,zIndex) => ({layerId,zIndex,kind:'copper'}))};
  assert.deepEqual(connected().layers,[1,15,16]);
  board.vias[0].designRuleBlindViaName = 'unknown';
  assert.deepEqual(connected().layers,[]);
  assert.deepEqual(result().coverage.unknownReasons,['BLIND_OR_BURIED_VIA_SPAN_UNKNOWN']);
});
