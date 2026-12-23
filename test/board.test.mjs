import test from 'node:test';
import assert from 'node:assert/strict';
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
