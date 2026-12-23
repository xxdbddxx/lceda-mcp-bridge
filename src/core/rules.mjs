import { analyzeTopology } from './topology.mjs';

const catalog = ['LONG_DIAGONAL_TRUNK','SHORT_SEGMENT_STAIRCASE','REDUNDANT_DETOUR','VIA_IN_SMD_PAD']
  .map(ruleId => ({ruleId,category:ruleId === 'VIA_IN_SMD_PAD' ? 'manufacturing' : 'style',defaultSeverity:'warning'}));
const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const order = (a,b) => compare(a.ruleId,b.ruleId) || compare(a.net ?? '',b.net ?? '') ||
  (a.layer ?? -1)-(b.layer ?? -1) || compare(a.primitiveIds[0],b.primitiveIds[0]) ||
  compare(JSON.stringify(a.primitiveIds),JSON.stringify(b.primitiveIds));
const positive = n => Number.isFinite(n) && n > 0;
const plain = o => o != null && typeof o === 'object' && [null,Object.prototype].includes(Object.getPrototypeOf(o));
const invalid = () => { throw Error('INVALID_RULE_OPTIONS'); };
const distance = ([x,y],[u,v]) => Math.hypot(x-u,y-v);
const sum = rows => rows.reduce((n,r) => n+r.length,0);
// Allow roundoff at inclusive thresholds without applying the endpoint tolerance.
const above = (a,b) => a-b > 8*Number.EPSILON*Math.max(1,a,b);

function settings(model,options) {
  if (!plain(options)) invalid();
  const {maxChamferMm = 0.4,staircaseMinSegments = 3,staircaseMaxSegmentMm = 0.4,
    detourMinExcessMm = 0.2,exceptions = {},topologyResult,copperLayerIds,multiLayerId = 12,
    toleranceMm = 1e-4} = options;
  const layer = n => Number.isInteger(n) && n > 0;
  if (![maxChamferMm,staircaseMaxSegmentMm,detourMinExcessMm].every(positive) ||
      !Number.isInteger(staircaseMinSegments) || staircaseMinSegments < 2 || !plain(exceptions) ||
      !layer(multiLayerId) || !Number.isFinite(toleranceMm) || toleranceMm < 0 ||
      (copperLayerIds !== undefined && (!Array.isArray(copperLayerIds) || !copperLayerIds.length ||
        ![...copperLayerIds].every(layer)))) invalid();
  function ids(key) {
    const values = exceptions[key];
    if (values !== undefined && (!Array.isArray(values) || ![...values].every(v => typeof v === 'string'))) invalid();
    return new Set(values);
  }
  const nets = ids('exemptNets'), pads = ids('thermalPadIds'), vias = ids('exemptViaIds');
  if (topologyResult !== undefined && (topologyResult?.schema !== 'lceda.topology/v1' ||
      topologyResult.documentUuid !== model?.documentUuid)) invalid();
  const topology = topologyResult ?? analyzeTopology(model,{copperLayerIds,multiLayerId,toleranceMm});
  return {maxChamferMm,staircaseMinSegments,staircaseMaxSegmentMm,detourMinExcessMm,
    nets,pads,vias,topology,multiLayerId,tol:toleranceMm,copper:new Set(topology.copperLayerIds)};
}

// Match topology's mil dimensions and elliptical OVAL convention.
function padGeometry(p) {
  const [kind,w,h] = p.shapeRawMil;
  if (!positive(w) || (kind !== 'CIRCLE' && (!positive(h) || !['RECT','ELLIPSE','OVAL'].includes(kind)))) {
    return {kind:typeof kind === 'string' ? kind : 'UNKNOWN',area:null,
      contains:(x,y,tol) => Math.hypot(x-p.x,y-p.y) <= tol};
  }
  const rx = w*0.0127, ry = kind === 'CIRCLE' ? rx : h*0.0127;
  const angle = p.rotationDeg*Math.PI/180, c = Math.cos(angle), s = Math.sin(angle);
  const r = Math.min(rx,ry), hx = rx-r, hy = ry-r;
  function contains(x,y,tol) {
    const dx = x-p.x, dy = y-p.y;
    const u = Math.abs(c*dx+s*dy), v = Math.abs(c*dy-s*dx);
    if (kind === 'OVAL') return Math.hypot(Math.max(0,u-hx),Math.max(0,v-hy)) <= r+tol;
    if (kind === 'RECT') return Math.hypot(Math.max(0,u-rx),Math.max(0,v-ry)) <= tol;
    return Math.hypot(u/(rx+tol),v/(ry+tol)) <= 1;
  }
  if (kind === 'OVAL') return {kind,area:4*(hx+hy)*r+Math.PI*r*r,contains};
  return {kind,area:(kind === 'RECT' ? 4 : Math.PI)*rx*ry,contains};
}

function segment(line,reverse) {
  const [a,b] = reverse ? [line.end,line.start] : [line.start,line.end];
  const dx = b[0]-a[0], dy = b[1]-a[1];
  return {a,b,dx,dy,length:Math.hypot(dx,dy),id:line.id};
}

// Cluster endpoints transitively, then walk each edge once, anchors before cycles.
function* chains(lines,tol,contact) {
  const points = lines.flatMap(l => [l.start,l.end]);
  const parent = points.map((_,i) => i);
  function root(i) {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  }
  const sorted = parent.toSorted((i,j) => points[i][0]-points[j][0]);
  for (const [k,i] of sorted.entries()) {
    for (let m = k-1; m >= 0; m--) {
      const j = sorted[m];
      if (points[i][0]-points[j][0] > tol) break;
      if (distance(points[i],points[j]) <= tol) parent[root(i)] = root(j);
    }
  }
  const vertices = Map.groupBy(points.map((_,i) => i),root);
  const anchors = new Set();
  for (const [v,ends] of vertices) {
    if (ends.length !== 2 || ends.some(i => contact(...points[i]))) anchors.add(v);
  }
  const seen = new Set();
  for (const v of [...anchors,...vertices.keys()]) {
    for (let i of vertices.get(v)) {
      const path = [];
      while (!seen.has(i >> 1)) {
        seen.add(i >> 1);
        path.push(segment(lines[i >> 1],i % 2));
        const next = root(i ^ 1);
        if (anchors.has(next)) break;
        const [a,b] = vertices.get(next);
        i = a === (i ^ 1) ? b : a;
      }
      if (path.length) yield {path,cycle:!anchors.has(v)};
    }
  }
}

const same = (a,b) => a.dx*b.dx+a.dy*b.dy > 0 &&
  Math.abs(a.dx*b.dy-a.dy*b.dx) <= 1e-9*a.length*b.length;
const diagonal = (s,tol) => Math.abs(s.dx) > tol && Math.abs(s.dy) > tol;

function directions({path,cycle},tol) {
  const runs = [];
  for (const s of path) {
    if (!s.length) continue;
    const last = runs.at(-1);
    if (last && same(last.at(-1),s)) last.push(s);
    else runs.push([s]);
  }
  if (cycle && runs.length > 1 && same(runs.at(-1).at(-1),runs[0][0])) {
    const tail = runs.pop();
    runs[0] = tail.concat(runs[0]);
  }
  return runs.map(parts => ({parts,length:sum(parts),diag:parts.every(s => diagonal(s,tol))}));
}

function style(chain,opts,report) {
  const {tol,maxChamferMm,staircaseMaxSegmentMm,staircaseMinSegments,detourMinExcessMm} = opts;
  const runs = directions(chain,tol);
  for (const {parts,length,diag} of runs) {
    if (!diag || !above(length,maxChamferMm)) continue;
    const {dx,dy} = parts[0];
    report(0,parts,{lengthMm:length,maxChamferMm,segmentCount:parts.length,
      angleDeg:Math.atan2(Math.abs(dy),Math.abs(dx))*180/Math.PI});
  }
  // Cut a ring at a long run so short runs across the traversal seam stay together.
  const cut = chain.cycle ? runs.findIndex(r => above(r.length,staircaseMaxSegmentMm)) : -1;
  const ordered = cut > 0 ? runs.slice(cut).concat(runs.slice(0,cut)) : runs;
  let short = [];
  for (const run of [...ordered,null]) {
    if (run && !above(run.length,staircaseMaxSegmentMm)) {
      short.push(run);
      continue;
    }
    if (short.length >= staircaseMinSegments) {
      const parts = short.flatMap(r => r.parts);
      const a = parts[0].a, b = parts.at(-1).b;
      const horizontal = r => Math.abs(r.parts[0].dy) <= tol;
      const alternating = short.every((r,i) => !i || horizontal(r) !== horizontal(short[i-1]));
      if (short.some(r => r.diag) || (alternating && Math.abs(a[0]-b[0]) > tol && Math.abs(a[1]-b[1]) > tol)) {
        report(1,parts,{segmentCount:short.length,totalLengthMm:sum(short),chordLengthMm:distance(a,b),
          maxSegmentMm:short.reduce((max,r) => Math.max(max,r.length),0)});
      }
    }
    short = [];
  }
  if (runs.length < 3) return;
  const {path} = chain, a = path[0].a, b = path.at(-1).b;
  const dx = Math.abs(a[0]-b[0]), dy = Math.abs(a[1]-b[1]);
  const pathLengthMm = sum(path), directLengthMm = distance(a,b), manhattanLengthMm = dx+dy;
  const excessMm = pathLengthMm-(Math.min(dx,dy) <= tol ? directLengthMm : manhattanLengthMm);
  if (!above(detourMinExcessMm,excessMm)) report(2,path,{pathLengthMm,directLengthMm,manhattanLengthMm,
    excessMm,bendCount:runs.length-1});
}

function location(points) {
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
  for (const [x,y] of points) {
    left = Math.min(left,x);
    bottom = Math.min(bottom,y);
    right = Math.max(right,x);
    top = Math.max(top,y);
  }
  return {x:left/2+right/2,y:bottom/2+top/2,bboxMm:[left,bottom,right,top]};
}

export function evaluateRules(model,options = {}) {
  if (options?.topologyResult !== undefined && (model?.schema !== 'lceda.board/v1' ||
      !Array.isArray(model.pads) || !Array.isArray(model.lines) || !Array.isArray(model.vias)))
    throw Error('INVALID_BOARD_MODEL');
  const opts = settings(model,options);
  const {topology,copper,multiLayerId,tol} = opts;
  const unknown = new Map(topology.nets.map(n => [n.name,n.unknownReasons]));
  const findings = [], exempted = [];
  function record(index,net,layer,ids,points,evidence,reason,extra = [],confidence = 'high') {
    const {ruleId,category,defaultSeverity:severity} = catalog[index];
    const key = {ruleId,net,layer,primitiveIds:ids.sort()};
    if (reason) exempted.push({...key,reason});
    else findings.push({...key,category,severity,locationMm:location(points),evidence,confidence,
      uncoveredReasons:[...new Set([...(unknown.get(net) ?? []),...extra])].sort()});
  }
  const pads = model.pads.map(p => ({...p,...padGeometry(p)}));
  const lines = model.lines.filter(l => copper.has(l.layer)).sort((a,b) => compare(a.id,b.id));
  for (const [net,group] of Map.groupBy(lines,l => l.net)) {
    const through = model.vias.filter(v => v.net === net && v.viaType === 0 && v.blindRule === null);
    for (const [layer,rows] of Map.groupBy(group,l => l.layer)) {
      const local = pads.filter(p => p.net === net && (p.layer === layer || p.layer === multiLayerId));
      const contact = (x,y) => local.some(p => p.contains(x,y,tol)) ||
        through.some(v => Math.hypot(v.x-x,v.y-y) <= v.diameter/2+tol);
      const report = (index,parts,evidence) => record(index,net || null,layer,parts.map(p => p.id),
        parts.flatMap(p => [p.a,p.b]),evidence,opts.nets.has(net) && 'EXEMPT_NET');
      for (const chain of chains(rows,tol,contact)) style(chain,opts,report);
    }
  }
  for (const p of pads) {
    if (!copper.has(p.layer) || p.layer === multiLayerId || p.holeRawMil !== null) continue;
    const complex = p.area === null;
    for (const v of model.vias) {
      if (!p.contains(v.x,v.y,tol+(complex ? v.diameter/2 : 0))) continue;
      const reason = opts.pads.has(p.id) ? 'THERMAL_PAD_EXEMPTION' : opts.vias.has(v.id) && 'EXEMPT_VIA';
      const extra = [...(unknown.get(p.net) ?? [])];
      if (complex) extra.push('COMPLEX_PAD_SHAPE');
      record(3,v.net || p.net || null,p.layer,[p.id,v.id],[[p.x,p.y],[v.x,v.y]],
        {viaId:v.id,padId:p.id,padLayer:p.layer,padShapeKind:p.kind,drillMm:v.drill,
          viaDiameterMm:v.diameter,padAreaMm2:p.area},reason,extra,complex ? 'low' : 'high');
    }
  }
  const byRule = Object.fromEntries(catalog.map(r => [r.ruleId,0]));
  const byCategory = {style:0,manufacturing:0}, bySeverity = {warning:0,info:0};
  for (const f of findings) {
    byRule[f.ruleId]++;
    byCategory[f.category]++;
    bySeverity[f.severity]++;
  }
  return {schema:'lceda.rules/v1',documentUuid:model.documentUuid,units:'mm',
    rulesEvaluated:catalog.map(r => ({...r})),topologyCoverage:topology.coverage,
    findings:findings.sort(order),exempted:exempted.sort(order),
    summary:{totalFindings:findings.length,byRule,byCategory,bySeverity,
      exemptedCount:exempted.length,coverageComplete:topology.coverage.complete}};
}
