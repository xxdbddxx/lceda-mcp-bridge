import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePhysics } from '../src/core/physics.mjs';

const track = (id,net,layer,y = 0,width = .35,start = 0,end = 10) =>
  ({id,net,layer,width,start:[start,y],end:[end,y]});
const board = (...lines) => ({schema:'lceda.board/v1',lines,copperLayers:2});
const stack = (ids,t = .035) => ({layers:ids.flatMap((layerId,i) => [
  ...(i ? [{kind:'dielectric',layerId:100+i,zIndex:2*i-1,thicknessMm:.2,permittivity:4.5}] : []),
  {kind:'copper',layerId,zIndex:2*i,thicknessMm:t},
]).reverse()});
const near = (x,expected,tol = 1e-6) => assert.ok(Math.abs(x-expected) < tol,`${x} vs ${expected}`);
const differentialPairs = [{posNet:'P',negNet:'N',targetOhms:90}];

test('physics rejects invalid boards, thresholds and net selectors',() => {
  assert.throws(() => analyzePhysics(null),/INVALID_BOARD_MODEL/);
  for (const options of [null,[],new Date(),{nets:'P'},{referenceNets:[1]},{powerNets:[' ']},
    {tempRiseC:0},{maxSplitCrossingMm:NaN},{maxReturnViaDistanceMm:Infinity},{maxDecouplingLoopMm:-1},
    {differentialPairs:[{posNet:'P',negNet:'P'}]},{differentialPairs:[{...differentialPairs[0],targetOhms:0}]}])
    assert.throws(() => analyzePhysics(board(),options),/INVALID_PHYSICS_OPTIONS/);
});

test('missing material data suppresses every electrical estimate',() => {
  const model = board(track('p','P',1),track('n','N',1,.7));
  for (const change of [null,l => l.splice(1,1),l => l[0].thicknessMm = 0,l => l[1].permittivity = 1,
    l => l[1].permittivity = Infinity,l => delete l[1].thicknessMm,l => l[1].zIndex = 0]) {
    if (change) {
      model.stackup = stack([1,2]);
      change(model.stackup.layers);
    }
    const r = analyzePhysics(model,{differentialPairs});
    assert.equal(r.impedanceStatus,'STACKUP_INCOMPLETE');
    assert.equal(r.stackupValid,false);
    for (const key of ['singleEnded','currentCapacity','differentialPairs']) assert.deepEqual(r[key],[]);
  }
});

test('microstrip, antiparallel USB overlap, target error and 1/2 oz bottlenecks',() => {
  const model = board(track('p','P',1),track('n','N',1,.7,.35,12,2),track('neck','P',1,0,.175,-1,0),
    track('g','GND',2),track('far','N',1,4),track('outside','N',1,.7,.35,11,13));
  for (const [t,amps] of [[.035,1.11720022],[.07,1.84662095]]) {
    model.stackup = stack([1,2],t);
    const r = analyzePhysics(model,{differentialPairs});
    assert.equal(r.stackupValid,true);
    assert.equal(r.singleEnded.length,2);
    const p = r.singleEnded[1];
    assert.equal(p.model,'microstrip');
    assert.equal(p.trunkWidthMm,.35);
    assert.equal(p.minWidthMm,.175);
    near(p.z0Ohms,50,4);
    near(r.currentCapacity[0].currentA,amps);
    near(r.currentCapacity[1].currentA,amps*.5**.725);
    const [pair] = r.differentialPairs;
    near(pair.coupledLengthMm,8);
    near(pair.spacingMm,.35);
    near(pair.zDiffOhms,90,5);
    near(pair.deltaOhms,pair.zDiffOhms-90);
    near(pair.deltaPercent,pair.deltaOhms/90*100);
    model.lines.reverse();
    assert.deepEqual(analyzePhysics(model,{differentialPairs}),r);
  }
});

test('inner layer stripline uses both dielectrics and half the external current coefficient',() => {
  const model = {...board(track('p','P',15),track('n','N',15,.55),track('ext','P',2)),
    copperLayers:4,stackup:stack([1,15,16,2])};
  const r = analyzePhysics(model,{differentialPairs});
  const z = r.singleEnded[0];
  assert.equal(z.model,'stripline');
  near(z.z0Ohms,35.65,.15);
  near(r.differentialPairs[0].zDiffOhms,64.8,.1);
  near(r.currentCapacity[0].currentA,.55860011);
  assert.equal(analyzePhysics(model,{nets:['P']}).singleEnded.length,2);
});

test('opposite winding cuts a slot, solid copper covers, stroke fills are ignored without stackup',() => {
  const mm = points => points.map(v => v/.0254);
  const outer = mm([-1,-2,11,-2,11,2,-1,2]);
  const slot = mm([4,-1,4,1,6,1,6,-1]);
  const model = board(track('cross','P',1),track('clear','P',1,1.5));
  model.rawMil = {pours:[{primitiveId:'plane',net:'GND'}]};
  model.pouredMil = [{pourPrimitiveId:'plane',layer:2,fills:[
    {fill:true,rings:[outer,slot]},{fill:false,rings:[outer]}]}];
  const {findings} = analyzePhysics(model);
  assert.equal(findings.length,1);
  assert.equal(findings[0].ruleId,'RETURN_PATH_DISCONTINUITY');
  assert.equal(findings[0].subtype,'SPLIT_PLANE_CROSSING');
  assert.equal(findings[0].primitiveId,'cross');
  near(findings[0].uncoveredSpanMm,2);
  assert.deepEqual(analyzePhysics(model,{maxSplitCrossingMm:2}).findings,[]);
  model.pouredMil[0].fills[0].rings.pop();
  assert.deepEqual(analyzePhysics(model).findings,[]);
});

test('inner tracks prefer the closer of two adjacent reference planes',() => {
  const model = {...board(track('p','P',15)),copperLayers:4,stackup:stack([1,15,16,2])};
  model.stackup.layers.find(l => l.zIndex === 3).thicknessMm = .1;
  model.rawMil = {pours:[{primitiveId:'a',net:'GND'},{primitiveId:'b',net:'GND'}]};
  model.pouredMil = [1,16].map(layer => ({layer,pourPrimitiveId:layer === 1 ? 'a' : 'b',
    fills:[{fill:true,rings:[['R',-10,50,layer === 1 ? 500 : 100,100]]}]}));
  assert.equal(analyzePhysics(model).findings[0].referenceLayer,16);
});

test('only through transitions need a nearby through return via',() => {
  const model = board(track('a','P',1),track('b','P',2));
  model.vias = [{id:'v',x:0,y:0,net:'P',diameter:.6}];
  const [missing] = analyzePhysics(model).findings;
  assert.equal(missing.subtype,'MISSING_RETURN_VIA');
  assert.equal(missing.nearestReturnViaMm,null);
  model.vias.push({id:'g',net:'GND',x:.8,y:0,diameter:.6});
  assert.deepEqual(analyzePhysics(model).findings,[]);
  model.vias[1].x = 4;
  assert.equal(analyzePhysics(model).findings[0].nearestReturnViaMm,4);
  model.lines.pop();
  assert.deepEqual(analyzePhysics(model).findings,[]);
});

test('decoupling selects a matching local capacitor per supply pin, including absent capacitors',() => {
  const model = board();
  model.components = [{id:'u',designator:'U1',padIds:['p','g','x','y']},
    {id:'c',designator:'C1',padIds:['a','b']}];
  model.pads = ['p','g','x','y','a','b'].map((id,i) =>
    ({id,net:['V','AG','X','Y','V','AG'][i],x:i >= 4 ? 1 : 0,y:i%2}));
  const opts = {referenceNets:['AG']};
  assert.deepEqual(analyzePhysics(model,opts).findings,[]);
  model.pads[4].x = model.pads[5].x = 15;
  const [far] = analyzePhysics(model,opts).findings;
  assert.equal(far.ruleId,'DECOUPLING_LOOP_EXCESS');
  assert.equal(far.nearestCapacitor,'C1');
  assert.equal(far.loopLengthMm,31);
  model.components.pop();
  assert.equal(analyzePhysics(model,{...opts,powerNets:['V']}).findings[0].loopLengthMm,null);
});
