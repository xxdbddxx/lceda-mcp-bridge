import test from 'node:test';
import assert from 'node:assert/strict';
import { boardModel } from '../src/core/board.mjs';
import { analyzeTopology } from '../src/core/topology.mjs';
import { evaluateRules } from '../src/core/rules.mjs';

const native = {copperLayerIds:[2,1]};
const base = {net:'N',primitiveLock:false};
const mil = mm => mm/0.0254;
const pad = (primitiveId,pad = ['RECT',80,20],layer = 1,rotation = 0) =>
  ({...base,primitiveId,pad,layer,rotation,x:0,y:0,padNumber:'1'});
const via = (primitiveId,x = 0,y = 0) =>
  ({...base,primitiveId,x:mil(x),y:mil(y),diameter:10,holeDiameter:5,viaType:0});
const path = (points,layer = 1,prefix = 'l') => points.slice(1).map(([x,y],i) => ({
  ...base,primitiveId:prefix+i,layer,lineWidth:10,startX:mil(points[i][0]),startY:mil(points[i][1]),
  endX:mil(x),endY:mil(y),
}));
const model = board => boardModel({documentUuid:'pcb',nets:['N'],components:[],
  board:{rawUnits:'mil',copperLayers:2,lines:[],pads:[],vias:[],arcs:[],polylines:[],pours:[],
    fills:[],regions:[],...board}});
const check = (board,options) => evaluateRules(model(board),{...native,...options});
const near = (a,b) => assert.ok(Math.abs(a-b) < 1e-10,a+' != '+b);
const d = 0.3/Math.SQRT2;
const diagonal = path([[0,0],[1,1]]);
const stairs = path([[0,0],[0.2,0],[0.2,0.2],[0.4,0.2],[0.4,0.4]]);
const u = path([[0,0],[0,1],[2,1],[2,0]]);

test('diagonal threshold, evidence, location and summary', () => {
  const r = check({lines:diagonal});
  assert.equal(r.schema,'lceda.rules/v1');
  assert.deepEqual(r.summary,{totalFindings:1,byRule:{LONG_DIAGONAL_TRUNK:1,SHORT_SEGMENT_STAIRCASE:0,
    REDUNDANT_DETOUR:0,VIA_IN_SMD_PAD:0},byCategory:{style:1,manufacturing:0},
    bySeverity:{warning:1,info:0},exemptedCount:0,coverageComplete:true});
  const [f] = r.findings;
  assert.equal(f.ruleId,'LONG_DIAGONAL_TRUNK');
  assert.deepEqual(f.locationMm,{x:0.5,y:0.5,bboxMm:[0,0,1,1]});
  near(f.evidence.lengthMm,Math.SQRT2);
  near(f.evidence.angleDeg,45);
  assert.deepEqual(check({lines:diagonal},{maxChamferMm:2}).findings,[]);
  assert.deepEqual(check({lines:path([[0,0],[0.24,0.32]])}).findings,[]);
});

test('two reversed-endpoint 0.3 mm diagonals merge within tolerance only', () => {
  const lines = [...path([[0,0],[d,d]],1,'z'),...path([[2*d,2*d],[d+0.00005,d+0.00005]])];
  const [f] = check({lines}).findings;
  assert.deepEqual(f.primitiveIds,['l0','z0']);
  assert.equal(f.evidence.segmentCount,2);
  near(f.evidence.lengthMm,0.6-0.00005*Math.SQRT2);
  assert.deepEqual(check({lines},{toleranceMm:0}).findings,[]);
});

test('anchors stop merging at a branch, a pad edge or a through via', () => {
  const lines = path([[-d,-d],[0,0],[d,d]]);
  for (const board of [{lines:[...lines,...path([[0,0],[2,0]],1,'b')]},
    {lines,pads:[{...pad('p'),x:40}]},{lines,vias:[via('v')]}]) {
    assert.deepEqual(check(board).findings,[]);
  }
});

test('cycle seam preserves a split diagonal', () => {
  const lines = path([[0,0],[d,d],[d,-d],[-d,-d],[0,0]]);
  const [f] = check({lines}).findings;
  assert.equal(f.ruleId,'LONG_DIAGONAL_TRUNK');
  assert.deepEqual(f.primitiveIds,['l0','l3']);
});

test('maximal alternating staircase and diagonal zigzag', () => {
  const [f] = check({lines:stairs}).findings;
  assert.equal(f.ruleId,'SHORT_SEGMENT_STAIRCASE');
  assert.equal(f.evidence.segmentCount,4);
  near(f.evidence.maxSegmentMm,0.2);
  near(f.evidence.totalLengthMm,0.8);
  near(f.evidence.chordLengthMm,Math.sqrt(0.32));
  for (const options of [{staircaseMinSegments:5},{staircaseMaxSegmentMm:0.19}]) {
    assert.deepEqual(check({lines:stairs},options).findings,[]);
  }
  const lines = path([[0,0],[0.1,0.1],[0.2,0],[0.3,0.1]]);
  assert.equal(check({lines}).summary.byRule.SHORT_SEGMENT_STAIRCASE,1);
});

test('ordinary chamfer and single L bend have no style findings', () => {
  for (const points of [[[0,0],[2,0],[2+d,d],[2+d,2]],[[0,0],[2,0],[2,2]]]) {
    assert.deepEqual(check({lines:path(points)}).findings,[]);
  }
});

test('U between two vias and non-axial backtrack use measured excess', () => {
  const [f] = check({lines:u,vias:[via('a'),via('b',2)]}).findings;
  assert.equal(f.ruleId,'REDUNDANT_DETOUR');
  assert.deepEqual(f.evidence,{pathLengthMm:4,directLengthMm:2,manhattanLengthMm:2,excessMm:2,bendCount:2});
  const lines = path([[0,0],[0,2],[1,2],[1,1]]);
  assert.equal(check({lines}).findings[0].evidence.excessMm,2);
  assert.deepEqual(check({lines},{detourMinExcessMm:2.1}).findings,[]);
});

test('detour threshold includes exactly 0.2 mm of extra travel', () => {
  const lines = path([[0,0],[0,0.1],[1,0.1],[1,0]]);
  assert.equal(check({lines}).summary.byRule.REDUNDANT_DETOUR,1);
  assert.deepEqual(check({lines},{detourMinExcessMm:0.201}).findings,[]);
});

test('only solid copper SMD pads count, including unassigned blind vias', () => {
  const pads = [pad('p'),pad('multi',['CIRCLE',40],12),{...pad('hole'),hole:['ROUND',10]},pad('silk',undefined,3)];
  const r = check({pads,vias:[{...via('v'),viaType:1,net:''}]});
  assert.equal(r.findings.length,1);
  const [f] = r.findings;
  assert.equal(f.confidence,'high');
  assert.equal(f.category,'manufacturing');
  assert.deepEqual(f.primitiveIds,['p','v']);
  near(f.evidence.padAreaMm2,2.032*0.508);
  near(f.evidence.drillMm,0.127);
  near(f.evidence.viaDiameterMm,0.254);
});

test('rotated rectangle rejects bounding box corners', () => {
  const r = check({pads:[pad('p',undefined,2,45)],vias:[via('in',0.6,0.6),via('out',0.6,-0.6)]});
  assert.deepEqual(r.findings.map(f => [f.layer,f.evidence.viaId]),[[2,'in']]);
});

test('ellipse, oval and circle use curved edges and area', () => {
  for (const kind of ['ELLIPSE','OVAL','CIRCLE']) {
    const r = check({pads:[pad('p',[kind,40,40])],vias:[via('in',0.5),via('out',0.4,0.4)]});
    assert.deepEqual(r.findings.map(f => f.evidence.viaId),['in']);
    near(r.findings[0].evidence.padAreaMm2,Math.PI*0.508**2);
  }
});

test('complex pads use conservative center fallback', () => {
  const r = check({pads:[pad('p',['POLYGON'])],vias:[via('in'),via('out',0.13)]});
  assert.equal(r.findings.length,1);
  const [f] = r.findings;
  assert.equal(f.confidence,'low');
  assert.equal(f.evidence.padAreaMm2,null);
  assert.deepEqual(f.uncoveredReasons,['COMPLEX_PAD_SHAPE']);
});

test('style and manufacturing exemptions remain independent and auditable', () => {
  const board = {lines:diagonal,pads:[pad('p')],vias:[via('v')]};
  const r = check(board,{exceptions:{exemptNets:['N']}});
  assert.deepEqual(r.findings.map(f => f.ruleId),['VIA_IN_SMD_PAD']);
  assert.deepEqual(r.exempted,[{ruleId:'LONG_DIAGONAL_TRUNK',net:'N',layer:1,primitiveIds:['l0'],reason:'EXEMPT_NET'}]);
  for (const [exceptions,reason] of [[{thermalPadIds:['p']},'THERMAL_PAD_EXEMPTION'],[{exemptViaIds:['v']},'EXEMPT_VIA']]) {
    const result = check(board,{exceptions});
    assert.equal(result.summary.exemptedCount,1);
    assert.equal(result.exempted[0].reason,reason);
    assert.equal(result.summary.byCategory.manufacturing,0);
  }
});

test('supplied topology selects copper and carries opaque net reasons', () => {
  const m = model({lines:[...diagonal,...path([[0,0],[2,2]],15,'x')],pours:[{primitiveId:'q',net:'N'}]});
  const topologyResult = analyzeTopology(m,{copperLayerIds:[15]});
  const r = evaluateRules(m,{topologyResult});
  assert.equal(r.topologyCoverage.complete,false);
  assert.deepEqual(r.findings.map(f => [f.layer,f.uncoveredReasons]),[[15,['UNPARSED_POURS']]]);
  assert.deepEqual(check({lines:path([[0,0],[1,1]],11)}).findings,[]);
});

test('invalid rule settings and unrelated topology are rejected', () => {
  const m = model({});
  for (const options of [null,[],{maxChamferMm:NaN},{staircaseMinSegments:1},{staircaseMinSegments:2.5},
    {staircaseMaxSegmentMm:Infinity},{detourMinExcessMm:0},{exceptions:[]},{exceptions:null},
    {exceptions:new Date()},{exceptions:{thermalPadIds:[1]}},{exceptions:{exemptViaIds:'v'}},
    {exceptions:{exemptNets:[null]}},{toleranceMm:-1},{copperLayerIds:[]},{multiLayerId:0},
    {topologyResult:null},{topologyResult:{documentUuid:'pcb'}},{topologyResult:{...analyzeTopology(m),documentUuid:'other'}}]) {
    assert.throws(() => evaluateRules(m,options),{message:'INVALID_RULE_OPTIONS'});
  }
});

test('repeat and shuffled models serialize identically without mutation', () => {
  const m = model({lines:[...stairs,...path([[0,0],[1,1]],2,'z')],pads:[pad('p'),pad('q')],
    vias:[via('v'),via('w')],pours:[{primitiveId:'b',net:'N'},{primitiveId:'a',net:'N'}]});
  const before = structuredClone(m);
  const shuffled = structuredClone(m);
  for (const rows of [shuffled.lines,shuffled.pads,shuffled.vias,shuffled.rawMil.pours]) rows.reverse();
  for (const exceptions of [{},{exemptNets:['N'],thermalPadIds:['p','q']}]) {
    const run = input => JSON.stringify(evaluateRules(input,{exceptions}));
    assert.equal(run(m),run(m));
    assert.equal(run(m),run(shuffled));
  }
  assert.deepEqual(m,before);
});

test('80 by 20 mil stadium includes shoulders and excludes bounding corners', () => {
  const r = 10*0.0254, hx = 30*0.0254;
  const result = check({pads:[pad('p',['OVAL',80,20])],
    vias:[via('shoulder',hx,0.9*r),via('corner',hx+0.9*r,0.9*r)]});
  assert.deepEqual(result.findings.map(f => f.evidence.viaId),['shoulder']);
  near(result.findings[0].evidence.padAreaMm2,4*hx*r+Math.PI*r*r);
});
