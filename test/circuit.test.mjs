import test from 'node:test';
import assert from 'node:assert/strict';
import { auditCircuitSemantics as audit } from '../src/core/circuit.mjs';

const pad=(componentId,number,x,y,net='N') => ({id:componentId+number,componentId,number,x,y,net,
  layer:1,shapeRawMil:['CIRCLE',1/.0254],rotationDeg:0});
const line=(start,end,width=.2,layer=1) => ({start,end,width,layer,net:'N'});
function board(pads,lines) {
  return {schema:'lceda.board/v1',documentUuid:'test',copperLayers:2,pads,lines,vias:[],
    components:[...new Set(pads.map(p => p.componentId))].map(id => ({id,designator:id}))};
}
const resistor=[pad('R1','1',-2,0,'IN'),pad('R1','2',0,0)];
function filter(y) {
  return board([...resistor,pad('C1','1',4,y),pad('C1','2',6,y,'GND'),pad('U1','3',8,0)],
    [line([0,0],[8,0]),...(y ? [line([4,0],[4,y])] : [])]);
}

test('filter uses shortest copper stub from unsplit trunk and ignores disconnected pads',() => {
  assert.deepEqual(audit(filter(0)).findings,[]);
  const m=filter(3.5);
  assert.deepEqual(audit(m).findings,[{ruleId:'SERIES_PASSIVE_BYPASSED',code:'SERIES_PASSIVE_BYPASSED',net:'N',resistor:'R1',capacitor:'C1',
    receiver:'U1',capacitorStubMm:3.5,maxFilterStubMm:1.5,location:{x:4,y:3.5}}]);
  assert.deepEqual(audit(m,{maxFilterStubMm:3.5}).findings,[]);
  assert.deepEqual(audit(m,{rcFilters:[]}).findings,[]);
  m.lines.pop();
  assert.deepEqual(audit(m).findings,[]);
});

test('filter follows vias and respects layer isolation',() => {
  const m=filter(3.5);
  m.lines[1].layer=m.pads[2].layer=2;
  assert.deepEqual(audit(m).findings,[]);
  m.vias.push({x:4,y:0,net:'N',diameter:.6});
  assert.equal(audit(m,{rcFilters:[{resistor:'R1',capacitor:'C1',receiverComponent:'U1'}]}).findings[0].capacitorStubMm,3.5);
});

test('Kelvin independent pad exit vs mid-track tap, with and without component values',() => {
  const shunt=x => ({...board([...resistor,pad('U2','1',x,4),pad('J1','2',9,0)],
    [line([0,0],[9,0],1.2),line([x,0],[x,4])]),componentValues:{R1:'10mR'}});
  assert.deepEqual(audit(shunt(0)).findings,[]);
  const m=shunt(2.5);
  const expected=[{ruleId:'KELVIN_SENSE_SHARED_POWER_PATH',code:'KELVIN_SENSE_SHARED_POWER_PATH',net:'N',shunt:'R1',padNumber:'2',senseReceiver:'U2',
    sharedPowerLengthMm:2,maxKelvinTapOffsetMm:.3,tapLocation:{x:2.5,y:0}}];
  assert.deepEqual(audit(m).findings,expected);
  delete m.componentValues;
  assert.deepEqual(audit(m).findings,expected);
  assert.deepEqual(audit(m,{maxKelvinTapOffsetMm:2}).findings,[]);
  assert.deepEqual(audit(m,{kelvinShunts:[{shunt:'R1',senseComponents:['U3']}]}).findings,[]);
});

test('explicit shunt shares an equal-width branch with a load connector',() => {
  const m=board([...resistor,pad('U2','1',3,4),pad('J1','2',9,0)],
    [line([0,0],[9,0]),line([3,0],[3,4])]);
  assert.deepEqual(audit(m).findings,[]);
  assert.equal(audit(m,{kelvinShunts:[{shunt:'R1'}]}).findings[0].sharedPowerLengthMm,2.5);
});

test('invalid circuit inputs',() => {
  assert.throws(() => audit(null),/INVALID_BOARD_MODEL/);
  for (const o of [null,[],{maxFilterStubMm:-1},{maxKelvinTapOffsetMm:Infinity},{schematic:{}},
    {rcFilters:[{}]},{kelvinShunts:[{shunt:''}]},{referenceNets:[2]}])
    assert.throws(() => audit(filter(0),o),/INVALID_CIRCUIT_OPTIONS/);
});

test('POLYGON and NGON pads resolve edge contacts for filter and Kelvin checks',() => {
  const poly = [[ -60,-20 ],[ 60,-20 ],[ 60,20 ],[ -60,20 ]].flat();
  const shunt = [
    {id:'R11',componentId:'R1',number:'1',x:-4,y:0,net:'IN',layer:1,shapeRawMil:['NGON',40,6],rotationDeg:0},
    {id:'R12',componentId:'R1',number:'2',x:0,y:0,net:'N',layer:1,shapeRawMil:['POLYGON',poly],rotationDeg:0},
    {id:'U21',componentId:'U2',number:'1',x:4,y:4,net:'N',layer:1,shapeRawMil:['CIRCLE',1/.0254],rotationDeg:0},
    {id:'J12',componentId:'J1',number:'2',x:9,y:0,net:'N',layer:1,shapeRawMil:['CIRCLE',1/.0254],rotationDeg:0},
  ];
  // Track starts at the polygon pad's right edge (x = +1.524 mm), not at origin (0,0).
  const m = {...board(shunt,[line([1.524,0],[9,0],1.2),line([4,0],[4,4])]),componentValues:{R1:'10mR'}};
  const f = audit(m).findings;
  assert.equal(f.length,1);
  assert.equal(f[0].ruleId,'KELVIN_SENSE_SHARED_POWER_PATH');
  assert.ok(f[0].sharedPowerLengthMm > 3 && f[0].sharedPowerLengthMm < 3.6);
  // Edge-connected POLYGON receiver pad still catches a bypassed RC filter capacitor.
  const rf = board([
    {id:'R21',componentId:'R2',number:'1',x:-2,y:0,net:'IN',layer:1,shapeRawMil:['NGON',40,6],rotationDeg:0},
    {id:'R22',componentId:'R2',number:'2',x:0,y:0,net:'N',layer:1,shapeRawMil:['POLYGON',poly],rotationDeg:0},
    pad('C1','1',4,3.5),pad('C1','2',6,3.5,'GND'),pad('U1','3',8,0),
  ],[line([1.524,0],[8,0]),line([4,0],[4,3.5])]);
  assert.equal(audit(rf).findings[0].ruleId,'SERIES_PASSIVE_BYPASSED');
});
