// MIT-NC (Non-Commercial)
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { analyzeTopology } from '../src/core/topology.mjs';
import {loadEprj3Project,parseEprj3Log} from '../src/core/eprj3-parser.mjs';
import {evaluateRules} from '../src/core/rules.mjs';
import {planTrackRepairs} from '../src/core/repair.mjs';
import {analyzePhysics} from '../src/core/physics.mjs';
import {auditCircuitSemantics} from '../src/core/circuit.mjs';
import {auditSilkscreen,planSilkscreenPlacement} from '../src/core/silkscreen.mjs';

const root = new URL('./fixtures/reference-4layer-mcu/',import.meta.url);
const {model,schematic,documentUuid} = await loadEprj3Project(fileURLToPath(root));
const near = (a,b) => assert.ok(Math.abs(a-b)<.001,a+' vs '+b);

test('four-layer folder keeps native ids, stack, pad bindings and schematic nets in sync',async () => {
  assert.equal(documentUuid,'4400120044001200');
  const logs = await Promise.all(['pcb/PCB1.epcb2','sch/Schematic1/P1.esch2']
    .map(file => readFile(new URL(file,root),'utf8')));
  const {documents} = parseEprj3Log(logs);
  assert.equal(documents.filter(d => d.docType==='FOOTPRINT').length,4);
  const page = documents.find(d => d.docType==='SCH_PAGE');
  assert.equal(page.uuid,'d400120044001200');
  // The native editor needs the page's parent link even when the manifest lists it.
  assert.equal(page.recordsByType.META[0].payload.schematic,'c400120044001200');
  assert.equal(page.recordsByType.META[0].payload.parent,'c400120044001200');
  const ids = new Set();
  const local = new Set();
  let docType;
  for (const line of logs.join('\n').trim().split(/\r?\n/).filter(Boolean)) {
    const [header,body] = line.slice(0,-1).split('||');
    const {type,id} = JSON.parse(header);
    if (type==='DOCHEAD') {
      docType = JSON.parse(body).docType;
      local.clear();
    }
    if (!id || id===type || id.startsWith('[')) continue;
    if (docType==='FOOTPRINT' && ['PAD','ATTR'].includes(type)) {
      assert.match(id,/^e\d+$/);
      assert.ok(!local.has(id),id);
      local.add(id);
      continue;
    }
    if (docType==='PCB' && type==='ATTR') {
      const {parentId,key,origin} = JSON.parse(body);
      assert.match(parentId,/^[a-f0-9]{16}$/);
      assert.equal(id,parentId+{Device:'e0',Footprint:'e100',Designator:'e101',Value:'e102'}[key]);
      assert.ok(['CENTER_MIDDLE','LEFT_BOTTOM'].includes(origin));
    } else assert.match(id,/^[a-f0-9]{16}$/);
    assert.ok(!ids.has(id),id);
    ids.add(id);
  }
  assert.deepEqual(model.copperLayerIds,[1,2,15,16]);
  assert.deepEqual(model.stackup.layers.map(l => l.layerId),[1,361,15,362,16,363,2]);
  near(model.stackup.totalThicknessMm,1.6);
  model.stackup.layers.forEach((l,i) => {
    near(l.thicknessMm,[.035,.2,.035,1.06,.035,.2,.035][i]);
    if (i%2) assert.equal(l.permittivity,4.5);
  });
  near(model.designRules.defaultClearanceMm,.1524);
  near(model.designRules.defaultDrillClearanceMm,.3);
  assert.equal(model.components.length,120);
  assert.equal(model.pads.length,300);
  const labels = model.silkscreen.filter(a => a.visible);
  assert.equal(labels.length,120);
  assert.equal(schematic.components.length,120);
  assert.equal(schematic.components.find(c => c.designator==='R1').value,'10mR');
  for (const {designator,id} of model.components) {
    assert.ok(labels.some(a => a.componentId===id && a.text===designator && a.layer===3));
    const pins = schematic.components.find(c => c.designator===designator).pins;
    const bindings = list => list.map(p => [p.number,p.net]).sort();
    assert.deepEqual(bindings(model.pads.filter(p => p.componentId===id)),bindings(pins),designator);
  }
});

test('one combined repair clears all findings, widens VBUS and preserves every net',() => {
  const before = evaluateRules(model).findings;
  for (const rule of ['LONG_DIAGONAL_TRUNK','SHORT_SEGMENT_STAIRCASE','REDUNDANT_DETOUR',
    'SAME_NET_REDUNDANT_LOOP','EXCESSIVE_NECKDOWN_LENGTH','VIA_IN_SMD_PAD'])
    assert.ok(before.some(f => f.ruleId===rule),rule);
  assert.ok(!before.some(f => f.ruleId==='NET_CLEARANCE_VIOLATION'));
  const options = {repairNeckdowns:true,relocateViaInPad:true};
  const blocked = 'GPIO_U1_11';
  assert.ok(planTrackRepairs(model,options).skipped.some(f => f.net===blocked && f.reason==='CLEARANCE_CONFLICT'));
  const {combinedPatch:p} = planTrackRepairs(model,{...options,allowLayerJump:true});
  assert.equal(p.addVias.filter(v => v.net===blocked).length,2);
  assert.ok(p.addLines.some(l => l.net===blocked && l.layer===2));
  assert.deepEqual(p.deleteViaIds,[model.vias[0].id]);
  assert.ok(p.addVias.some(v => v.net==='VIA_TEST'));
  assert.ok(p.addLines.some(l => l.net==='VIA_TEST' && l.layer===1));
  const apply = (rows,removed,added,prefix) => rows.filter(r => !removed.includes(r.id))
    .concat(added.map((r,i) => ({...r,id:prefix+i,locked:false})));
  const after = {...model,lines:apply(model.lines,p.deleteLineIds,p.addLines,'line'),
    vias:apply(model.vias,p.deleteViaIds,p.addVias.map(v => ({blindRule:null,...v})),'via')};
  const trunk = after.lines.filter(l => l.net==='VBUS');
  assert.equal(trunk.length,3);
  for (const l of trunk) near(l.width,1);
  assert.deepEqual(evaluateRules(after).findings,[]);
  const groups = board => analyzeTopology(board).nets.map(n => [n.name,n.connectedComponents.length]);
  assert.deepEqual(groups(after),groups(model));
});

test('USB coupling, current estimates, split reference and remote Buck bypass',() => {
  // The offline loader retains pour boundaries. Supply ideal solid fills only for this analysis.
  const pouredMil = model.rawMil.pours.filter(p => p.net==='GND' && p.layer===15).map(p => {
    const [kind,x,y,w,h] = p.path[0];
    assert.equal(kind,'R');
    return {pourPrimitiveId:p.primitiveId,layer:p.layer,fills:[
      {fill:true,rings:[[x,y,x+w,y,x+w,y-h,x,y-h]]},
    ]};
  });
  assert.equal(pouredMil.length,2);
  const result = analyzePhysics({...model,pouredMil},{
    differentialPairs:[{posNet:'USB_DP',negNet:'USB_DM',targetOhms:90}],
  });
  assert.equal(result.impedanceStatus,'OK');
  assert.ok(result.singleEnded.length && result.currentCapacity.length);
  const [pair] = result.differentialPairs;
  assert.deepEqual([pair.posNet,pair.negNet,pair.model],['USB_DP','USB_DM','microstrip']);
  assert.ok(pair.zDiffOhms>0 && pair.coupledLengthMm>15);
  const split = result.findings.find(f => f.ruleId==='RETURN_PATH_DISCONTINUITY' && f.net==='CLK_FAST');
  assert.equal(split.referenceLayer,15);
  near(split.uncoveredSpanMm,2.54);
  assert.ok(result.findings.some(f => f.ruleId==='DECOUPLING_LOOP_EXCESS' && f.designator==='U2' &&
    f.nearestCapacitor==='C2' && f.loopLengthMm>30));
});

test('circuit audit distinguishes the ADC stub and shared shunt path',() => {
  const receiver = model.components.find(c => c.designator==='U3');
  const pin = model.pads.find(p => p.componentId===receiver.id && p.number==='1');
  const sense = model.lines.find(l => l.net==='SHUNT_IN' && l.width<=.35);
  assert.equal(pin.net,sense.net);
  assert.deepEqual(sense.end,[pin.x,pin.y]);
  assert.deepEqual(auditCircuitSemantics(model).findings.map(f => f.ruleId).sort(),
    ['KELVIN_SENSE_SHARED_POWER_PATH','SERIES_PASSIVE_BYPASSED']);
  const {findings} = auditCircuitSemantics(model,{schematic});
  assert.equal(findings.length,2);
  const rc = findings.find(f => f.ruleId==='SERIES_PASSIVE_BYPASSED');
  assert.deepEqual([rc.net,rc.resistor,rc.capacitor,rc.receiver],['ADC_FILT','R2','C1','U1']);
  near(rc.capacitorStubMm,4);
  const tap = findings.find(f => f.ruleId==='KELVIN_SENSE_SHARED_POWER_PATH');
  assert.deepEqual([tap.net,tap.shunt,tap.senseReceiver],['SHUNT_IN','R1','U3']);
  const pad = model.pads.find(p => p.componentId===model.components.find(c => c.designator==='R1').id && p.number==='2');
  near(tap.tapLocation.x-pad.x,2.9972);
});

test('all 120 visible labels can be placed without ink or ownership conflicts',() => {
  const {violations} = auditSilkscreen(model);
  assert.ok(violations.length>=12);
  for (const rule of ['SILKSCREEN_ON_PAD','SILKSCREEN_TEXT_OVERLAP','SILKSCREEN_DESIGNATOR_AMBIGUOUS'])
    assert.ok(violations.filter(v => v.ruleId===rule).length>=4);
  const {proposals} = planSilkscreenPlacement(model);
  const moves = new Map(proposals.map(p => [p.id,p.after]));
  const after = {...model,silkscreen:model.silkscreen.map(a => moves.get(a.id) ?? a)};
  assert.deepEqual(auditSilkscreen(after).summary,{checked:120,violations:0});
});
