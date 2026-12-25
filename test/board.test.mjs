import test from 'node:test';
import assert from 'node:assert/strict';
import { boardFingerprint } from '../src/core/edit-guard.mjs';
import { boardModel, modelPage } from '../src/core/board.mjs';

function fixture() {
  const base = {net:'SIG',primitiveLock:false};
  return {documentUuid:'pcb', nets:['SIG','GND'], components:[
    {primitiveId:'c',designator:'C1',xMm:2.54,yMm:-1,rotation:90,layer:1,locked:true,
      pinsRawMil:[{primitiveId:'p'}]}],
    board:{rawUnits:'mil',copperLayers:4,
      lines:[{...base,primitiveId:'l',layer:15,startX:100,startY:-100,endX:200,endY:0,lineWidth:10}],
      vias:[{...base,primitiveId:'v',x:200,y:0,diameter:20,holeDiameter:10,viaType:0}],
      pads:[{...base,primitiveId:'p',layer:1,x:100,y:-100,padNumber:'1',rotation:90,pad:['RECT',10,20]}],
      arcs:[],polylines:[{primitiveId:'edge',layer:11,polygon:{polygon:['R',0,0,100,100]}}],
      pours:[],fills:[],regions:[]}};
}
test('mil converted exactly once, component and standalone pads stay distinct', () => {
  const input = fixture();
  input.board.pads.push({...input.board.pads[0],primitiveId:'q',net:null});
  const m = boardModel(input);
  assert.equal(m.components[0].x, 2.54);
  assert.deepEqual(m.lines[0].start,[2.54,-2.54]);
  assert.equal(m.pads[0].y,-2.54);
  assert.equal(m.pads[0].componentId,'c');
  assert.equal(m.pads[1].componentId,null);
  assert.equal(m.vias[0].drill,0.254);
  assert.equal(m.lines[0].layer,15);
  assert.equal(m.rawMil.polylines[0].polygon.polygon[3],100);
});
test('nets, stable order, pagination and native units', () => {
  const input = fixture();
  input.board.vias[0].net = 'EXTRA';
  const m = boardModel(input);
  assert.deepEqual(m.undeclaredNets,['EXTRA']);
  assert.deepEqual(m.nets,['EXTRA','GND','SIG']);
  assert.equal(modelPage(m,{section:'nets',limit:2}).next,2);
  assert.equal(modelPage(m,{section:'nets',offset:2}).next,null);
  assert.equal(modelPage(m,{section:'polylines'}).sectionUnits,'mil');
  assert.throws(() => modelPage(m,{section:'constructor'}));
  assert.throws(() => modelPage(m,{limit:0}));
});
test('reject duplicate IDs, missing references and ambiguous pad ownership', () => {
  const d = fixture();
  d.board.vias[0].primitiveId = 'l';
  assert.throws(() => boardModel(d), /DUPLICATE/);
  const f = fixture();
  f.board.pads = [];
  assert.throws(() => boardModel(f), /MISSING_COMPONENT_PAD/);
  const g = fixture();
  g.components.push({...g.components[0],primitiveId:'d'});
  assert.throws(() => boardModel(g), /MULTIPLE_PAD_OWNERS/);
});
test('missing fields and unsupported units cannot silently produce an empty board', () => {
  for (const patch of [{rawUnits:'mm'},{regions:undefined},{copperLayers:0},{vias:[{}]}]) {
    const input = fixture();
    Object.assign(input.board,patch);
    assert.throws(() => boardModel(input));
  }
});

test('native copper ids are optional, normalized and omitted from pages', () => {
  const input = fixture(), old = boardModel(input);
  assert.equal('copperLayerIds' in old,false);
  input.board.copperLayerIds = [16,2,15,1,2];
  const model = boardModel(input);
  assert.deepEqual(model.copperLayerIds,[1,2,15,16]);
  assert.deepEqual(modelPage(model),modelPage(old));
  for (const ids of [[],[0],[1.5],null]) {
    input.board.copperLayerIds = ids;
    assert.throws(() => boardModel(input));
  }
});

test('stack units and native defaults, classes, pairs and spans are fingerprinted deterministically',() => {
  const input = fixture(), b = input.board;
  const hash = () => boardFingerprint(boardModel(input)).value;
  const legacy = hash();
  const safe = n => ({unit:'mil',tables:{1:{content:[[n]]}}});
  b.designRulesRaw = {ruleConfig:{name:'demo',config:{
    Spacing:{'Safe Spacing':{normal:{...safe(5),isSetDefault:true},wide:safe(10),extra:safe(20)},
      'Other Spacing':{base:{isSetDefault:true,form:{hole2Hole:.3}}}},
    Physics:{Track:{wide:{form:{data:{1:{minValue:.4,defaultValue:.5,maxValue:1}}}}},
      'Blind/Buried Via':{base:{table:[{name:'v',startLayer:1,endLayer:15}]}}}}},
    netRules:[{type:'netClass',name:'power','Safe Spacing':'wide',Track:'wide',
      sub:[{name:'Z','Safe Spacing':'default'},{name:'A','Safe Spacing':'extra'}]}],
    netByNetRules:{'Safe Spacing':[{netA:'Z',netB:'A',ruleName:'extra'}]}};
  const r = boardModel(input).designRules;
  assert.equal(r.defaultClearanceMm,.127);
  assert.equal(r.defaultDrillClearanceMm,.3);
  assert.deepEqual(Object.keys(r.netClearancesMm),['A','Z']);
  assert.deepEqual(r.netClearancesMm,{A:.508,Z:.254});
  assert.deepEqual(r.netTrackWidthsMm.Z,{min:.4,preferred:.5,max:1});
  assert.deepEqual(r.netPairClearancesMm,{'["A","Z"]':.508});
  assert.deepEqual(r.blindViaSpans,{v:[1,15]});
  const rulesOnly = hash();
  b.designRules = r;
  assert.deepEqual(boardModel(input).designRules,r);
  assert.equal(hash(),rulesOnly);
  delete b.designRules;
  assert.notEqual(legacy,rulesOnly);
  for (const [unit,thickness] of [['mil',10],['mm',.254],['um',254]]) {
    b.stackup = {unit,totalThickness:2*thickness,layers:[2,1].map(layerId =>
      ({layerId,kind:'copper',zIndex:layerId,thickness}))};
    const s = boardModel(input).stackup;
    assert.equal(s.totalThicknessMm,.508);
    assert.equal(s.layers[0].thicknessMm,.254);
    assert.equal(s.layers[0].layerId,1);
    const current = hash();
    assert.notEqual(current,rulesOnly);
    b.stackup.layers.reverse();
    b.designRulesRaw.netRules[0].sub.reverse();
    assert.equal(hash(),current);
  }
});
