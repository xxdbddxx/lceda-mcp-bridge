import test from 'node:test';
import assert from 'node:assert/strict';
import { boardModel } from '../src/core/board.mjs';
import { analyzeTopology } from '../src/core/topology.mjs';
import { planTrackRepairs } from '../src/core/repair.mjs';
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
    REDUNDANT_DETOUR:0,VIA_IN_SMD_PAD:0,SAME_NET_REDUNDANT_LOOP:0,CLOSE_DRILL_HOLES:0,
    NET_CLEARANCE_VIOLATION:0,EXCESSIVE_NECKDOWN_LENGTH:0},byCategory:{style:1,manufacturing:0},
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
  assert.equal(r.summary.byRule.VIA_IN_SMD_PAD,1);
  const f = r.findings.find(f => f.ruleId === 'VIA_IN_SMD_PAD');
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
  assert.equal(r.summary.byRule.VIA_IN_SMD_PAD,1);
  const f = r.findings.find(f => f.ruleId === 'VIA_IN_SMD_PAD');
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
  const inside = result.findings.filter(f => f.ruleId === 'VIA_IN_SMD_PAD');
  assert.deepEqual(inside.map(f => f.evidence.viaId),['shoulder']);
  near(inside[0].evidence.padAreaMm2,4*hx*r+Math.PI*r*r);
});

const hits = (id,board,options) => check(board,options).findings.filter(f => f.ruleId === id);
const track = (id,net,y,width = .2,layer = 1) =>
  ({...path([[0,y],[2,y]],layer,id)[0],net,lineWidth:mil(width)});

test('2-core retains cycles and parallel edges but strips branches', () => {
  const id = 'SAME_NET_REDUNDANT_LOOP';
  const triangle = path([[0,0],[3,0],[3,4],[0,0]]);
  const tree = [...path([[0,0],[-1,0],[-2,0]],1,'a'),...path([[-1,0],[-1,1]],1,'b')];
  const lines = [...tree,...triangle];
  const loops = hits(id,{lines});
  assert.deepEqual(loops.map(f => f.primitiveIds),[['l0','l1','l2']]);
  assert.deepEqual(loops[0].evidence,{cycleCount:1,segmentCount:3,loopLengthMm:12});
  assert.deepEqual(hits(id,{lines:tree}),[]);
  assert.equal(hits(id,{lines:path([[0,0],[1,0],[0,0]])})[0].evidence.cycleCount,1);
  const r = check({lines},{exceptions:{exemptNets:['N']}});
  assert.equal(r.exempted.find(f => f.ruleId === id).reason,'EXEMPT_NET');
});

test('hole wall clearance distinguishes nets, exemptions, round and slot drills', () => {
  const id = 'CLOSE_DRILL_HOLES';
  const pair = (gap,net) => ({vias:[via('a'),{...via('b',.127+gap),net}]});
  for (const [net,gap,count] of [['B',.24,1],['B',.25,0],['N',.19,1],['N',.22,0],['',.22,1]])
    assert.equal(hits(id,pair(gap,net)).length,count);
  const r = check(pair(.1,'N'),{exceptions:{exemptViaIds:['a']}});
  assert.equal(r.exempted[0].reason,'EXEMPT_VIA');
  for (const hole of [['ROUND',20],['SLOT',10,20]]) {
    const [f] = hits(id,{pads:[{...pad('p'),hole}],vias:[via('v')]});
    near(f.evidence.holeGapMm,-.3175);
    assert.equal(f.evidence.overlapping,true);
  }
});

test('copper clearance is layer aware and uses the larger net requirement', () => {
  const id = 'NET_CLEARANCE_VIOLATION';
  const lines = [track('a','+12V',0),track('b','B',.4),track('c','C',.8),track('d','B',0,.2,2)];
  assert.deepEqual(hits(id,{lines}),[]);
  const graded = hits(id,{lines},{netClearancesMm:{'+12V':.254}});
  assert.deepEqual(graded.map(f => f.primitiveIds),[['a0','b0']]);
  near(graded[0].evidence.actualClearanceMm,.2);
  assert.equal(graded[0].evidence.requiredClearanceMm,.254);
  assert.equal(hits(id,{lines:[lines[0],track('b','B',.3)]}).length,1);
  assert.equal(hits(id,{lines:[lines[0],track('b','+12V',0)]}).length,0);
  const vias = [via('a'),{...via('b',.35),net:'B'}];
  assert.deepEqual(hits(id,{vias},{copperLayerIds:[1,2,15,16]}).map(f => f.layer),[null]);
  const pads = [pad('p',['RECT',mil(2),mil(.2)],1,90)];
  near(hits(id,{pads,lines:[track('b','B',1.2)]})[0].evidence.actualClearanceMm,.1);
  assert.equal(hits(id,{vias:[via('v',1,.32)],lines:[track('b','B',0)]}).length,1);
  const [complex] = hits(id,{pads:[pad('p',['POLYGON'])],lines:[track('b','B',0)]});
  assert.equal(complex.confidence,'low');
  assert.ok(complex.uncoveredReasons.includes('COMPLEX_PAD_SHAPE'));
});

test('zero clearance excludes tangent copper and includes penetration', () => {
  for (const kind of ['RECT','OVAL','ELLIPSE','CIRCLE']) {
    const pads = [pad('p',[kind,mil(2),mil(1)])];
    const y = kind === 'CIRCLE' ? 1.1 : .6;
    for (const delta of [0,-.01]) assert.equal(hits('NET_CLEARANCE_VIOLATION',
      {pads,lines:[track('b','B',y+delta)]},{minClearanceMm:0}).length,Number(delta < 0));
  }
});

test('neckdown clusters use local trunk or explicit minimum and length', () => {
  const id = 'EXCESSIVE_NECKDOWN_LENGTH';
  const fan = x => path([[0,0],[x/2,0],[x,0],[4,0]]).map((l,i) => ({...l,lineWidth:mil(i === 2 ? 1 : .25)}));
  assert.deepEqual(hits(id,{lines:fan(.8)}),[]);
  const [f] = hits(id,{lines:fan(2)});
  assert.deepEqual(f.primitiveIds,['l0','l1']);
  near(f.evidence.neckdownLengthMm,2);
  near(f.evidence.referenceTrunkWidthMm,1);
  const lines = [track('a','OUT1',0,.3)];
  assert.deepEqual(hits(id,{lines}),[]);
  const minNetWidthsMm = {OUT1:{minWidthMm:1,maxNeckdownMm:1}};
  assert.equal(hits(id,{lines},{minNetWidthsMm})[0].evidence.maxAllowedLengthMm,1);
});

test('engineering options reject invalid distances, ratios and maps', () => {
  for (const options of [{minDrillClearanceMm:-1},{sameNetMinDrillClearanceMm:null},{minClearanceMm:Infinity},
    {netClearancesMm:{A:0}},{maxNeckdownLengthMm:0},{neckdownRatio:1},{minNetWidthsMm:[]},
    {minNetWidthsMm:{A:{minWidthMm:1,maxNeckdownMm:-1}}},{minNetWidthsMm:{A:NaN}}])
    assert.throws(() => check({},options),{message:'INVALID_RULE_OPTIONS'});
});

test('large endpoint grid preserves bridged cycles, peels a long tail and ignores zero length', () => {
  const tail = path(Array.from({length:50},(_,i) => [0,-i]),1,'tail');
  const core = path([[0,0],[1,0],[0,0],[0,2],[1,2],[0,2]]);
  const lines = [...tail,...core,...path([[1,2],[1,2]],1,'zero')];
  const loops = hits('SAME_NET_REDUNDANT_LOOP',{lines});
  assert.deepEqual(loops.map(f => f.primitiveIds),[['l0','l1','l2','l3','l4']]);
  assert.equal(loops[0].evidence.cycleCount,2);
});

test('rotated ellipse and stadium use distinct support distances against a track', () => {
  const lines = [{...track('b','B',0),startX:mil(-2)}];
  for (const [kind,radius] of [['ELLIPSE',Math.sqrt(.52)],['OVAL',.8/Math.SQRT2+.2]]) {
    const pads = [{...pad('p',[kind,mil(2),mil(.4)],1,45),y:mil(radius+.2)}];
    const [f] = hits('NET_CLEARANCE_VIOLATION',{lines,pads});
    near(f.evidence.actualClearanceMm,.1);
  }
});

test('blind via spans are excluded from copper while through pads reach the opposite side', () => {
  const id = 'NET_CLEARANCE_VIOLATION', lines = [track('b','B',0,.2,2)];
  assert.deepEqual(hits(id,{lines,vias:[{...via('v'),viaType:1}]}),[]);
  const pads = [{...pad('p',['CIRCLE',20],12),hole:['ROUND',10]}];
  assert.deepEqual(hits(id,{lines,pads}).map(f => f.layer),[2]);
});

test('rounded, regular and concave pads use their actual areas and copper boundaries', () => {
  const l = ['POLYGON',[0,0,100,0,100,20,20,20,20,100,0,100]];
  const r = 1.27, step = Math.PI/3, d = .227;
  for (const [shape,area,inside,outside] of [
    [['RECT',100,100,50],4*r*r-(4-Math.PI)*(r/2)**2,[1,1],Array(2).fill(r/2+(r/2+d)/Math.SQRT2)],
    [['NGON',100,6],3*r*r*Math.sin(step),[0,1],[0,r*Math.sin(step)+d]],
    [l,3600*.0254**2,[.4,1],[.508+d,1]],
    [['POLYGON',[['R',-50,50,100,100],[-20,-20,20,-20,20,20,-20,20]]],
      8400*.0254**2,[1,0],[.508-d,0]]
  ]) {
    const pads = [pad('p',shape)], vias = [via('in',...inside),{...via('out',...outside),net:'B'}];
    const found = hits('VIA_IN_SMD_PAD',{pads,vias});
    assert.deepEqual(found.map(f => f.evidence.viaId),['in']);
    near(found[0].evidence.padAreaMm2,area);
    const clearance = hits('NET_CLEARANCE_VIOLATION',{pads,vias:vias.slice(1)});
    near(clearance[0].evidence.actualClearanceMm,.1);
    assert.deepEqual(hits('NET_CLEARANCE_VIOLATION',{pads,vias:vias.slice(1)},{minClearanceMm:.09}),[]);
  }
});

test('blind copper clearance and SMD checks use only traversed layers',() => {
  const copperLayerIds = [1,2,15,16];
  const b = {copperLayers:4,copperLayerIds,designRules:{blindViaSpans:{'L1-L15':[1,15]}},
    vias:[{...via('v'),viaType:1,designRuleBlindViaName:'L1-L15'}],
    pads:copperLayerIds.map(id => ({...pad('p'+id,undefined,id),net:'B'}))};
  for (const rule of ['NET_CLEARANCE_VIOLATION','VIA_IN_SMD_PAD'])
    assert.deepEqual(hits(rule,b,{copperLayerIds}).map(f => f.layer),[1,15]);
});

test('native spacing, drill and width baselines respect explicit overrides',() => {
  const designRules = {defaultClearanceMm:.32,defaultDrillClearanceMm:.4,
    defaultTrackWidthMm:{min:.1},netTrackWidthsMm:{N:{min:.4}}};
  const b = {designRules,lines:[track('a','N',0),track('b','B',.45)]};
  const gap = 'NET_CLEARANCE_VIOLATION', width = 'EXCESSIVE_NECKDOWN_LENGTH';
  assert.equal(hits(gap,b).length,1);
  assert.equal(hits(gap,b,{minClearanceMm:.1}).length,0);
  assert.equal(hits(width,b).length,1);
  assert.equal(hits(width,b,{minNetWidthsMm:{N:.1}}).length,0);
  const holes = {designRules,vias:[via('a'),{...via('b',.45),net:'B'}]};
  assert.equal(hits('CLOSE_DRILL_HOLES',holes).length,1);
  assert.equal(hits('CLOSE_DRILL_HOLES',holes,{minDrillClearanceMm:.2}).length,0);
  designRules.defaultClearanceMm = .11;
  assert.equal(planTrackRepairs(model(b)).clearanceMm,.11);
  assert.equal(planTrackRepairs(model(b),{clearanceMm:.23}).clearanceMm,.23);
  assert.equal(planTrackRepairs(model(b),{ruleOptions:{minClearanceMm:.3}}).clearanceMm,.2);
  designRules.netClearancesMm = {B:.4};
  assert.equal(hits(gap,b).length,1);
  assert.equal(hits(gap,b,{netClearancesMm:{B:.15}}).length,0);
  designRules.netPairClearancesMm = {'["N","B"]':.5};
  assert.equal(hits(gap,b,{netClearancesMm:{B:.15}}).length,1);
});
