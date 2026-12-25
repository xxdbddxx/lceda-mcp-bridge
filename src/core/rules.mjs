import { analyzeTopology, orderedCopperLayers, viaCopperLayers, padShape, pointInComplexPolygon } from './topology.mjs';

export const ruleIds = ['LONG_DIAGONAL_TRUNK','SHORT_SEGMENT_STAIRCASE','REDUNDANT_DETOUR','VIA_IN_SMD_PAD',
  'SAME_NET_REDUNDANT_LOOP','CLOSE_DRILL_HOLES','NET_CLEARANCE_VIOLATION','EXCESSIVE_NECKDOWN_LENGTH'];
const catalog = ruleIds
  .map((ruleId,i) => ({ruleId,category:i === 3 || i >= 5 ? 'manufacturing' : 'style',defaultSeverity:'warning'}));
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
  const native = model?.designRules ?? {};
  const {maxChamferMm = 0.4,staircaseMinSegments = 3,staircaseMaxSegmentMm = 0.4,
    detourMinExcessMm = 0.2,exceptions = {},topologyResult,copperLayerIds,multiLayerId = 12,
    toleranceMm = 1e-4,minDrillClearanceMm = positive(native.defaultDrillClearanceMm) ? native.defaultDrillClearanceMm : .25,sameNetMinDrillClearanceMm = .2,
    minClearanceMm = positive(native.defaultClearanceMm) ? native.defaultClearanceMm : .15,netClearancesMm = {},maxNeckdownLengthMm = 1.5,neckdownRatio = 1.8,
    minNetWidthsMm = {}} = options;
  if (![minDrillClearanceMm,sameNetMinDrillClearanceMm,minClearanceMm].every(n => Number.isFinite(n) && n >= 0) ||
      !positive(maxNeckdownLengthMm) || !positive(neckdownRatio) || neckdownRatio <= 1 ||
      !plain(netClearancesMm) || !Object.values(netClearancesMm).every(positive) ||
      !plain(minNetWidthsMm) || !Object.values(minNetWidthsMm).every(v => positive(v) ||
        (plain(v) && positive(v.minWidthMm) && (v.maxNeckdownMm === undefined || positive(v.maxNeckdownMm))))) invalid();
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
  const widths = new Map(), gaps = new Map(), pairs = new Map();
  for (const [net,w] of Object.entries(native.netTrackWidthsMm ?? {}))
    if (positive(w?.min) && w.min !== native.defaultTrackWidthMm?.min) widths.set(net,w.min);
  for (const [net,n] of Object.entries(native.netClearancesMm ?? {})) if (positive(n)) gaps.set(net,n);
  for (const [key,n] of Object.entries(native.netPairClearancesMm ?? {})) if (positive(n)) pairs.set(key,n);
  for (const [net,w] of Object.entries(minNetWidthsMm)) widths.set(net,w);
  for (const [net,n] of Object.entries(netClearancesMm)) gaps.set(net,n);
  const topology = topologyResult ?? analyzeTopology(model,{copperLayerIds,multiLayerId,toleranceMm});
  return {maxChamferMm,staircaseMinSegments,staircaseMaxSegmentMm,detourMinExcessMm,
    minDrillClearanceMm,sameNetMinDrillClearanceMm,minClearanceMm,maxNeckdownLengthMm,neckdownRatio,
    widths,gaps,pairs,legacy:!model.designRules && !model.stackup,ordered:orderedCopperLayers(model,topology.copperLayerIds),spans:native.blindViaSpans,
    nets,pads,vias,topology,multiLayerId,tol:toleranceMm,copper:new Set(topology.copperLayerIds)};
}

// Match topology's mil dimensions and stadium-shaped OVAL convention.
function padGeometry(p) {
  const [kind,w,h] = p.shapeRawMil;
  const geometry = padShape(p);
  if (geometry?.edges) {
    const {edges,area} = geometry;
    const extent = edges.reduce((r,{start}) => Math.max(r,distance(start,[p.x,p.y])),0);
    const contains = (x,y,tol) => pointInComplexPolygon([x,y],edges) || edges.some(({start,end}) =>
      norm(closest([start[0]-x,start[1]-y],[end[0]-x,end[1]-y])) <= tol);
    return {kind,area,contains,extent,edges};
  }
  if (!geometry) {
    return {kind:typeof kind === 'string' ? kind : 'UNKNOWN',area:null,
      contains:(x,y,tol) => Math.hypot(x-p.x,y-p.y) <= tol};
  }
  const rx = w*0.0127, ry = kind === 'CIRCLE' ? rx : h*0.0127;
  const angle = p.rotationDeg*Math.PI/180, c = Math.cos(angle), s = Math.sin(angle);
  const r = kind === 'RECT' ? geometry.cr : Math.min(rx,ry), hx = rx-r, hy = ry-r;
  function contains(x,y,tol) {
    const dx = x-p.x, dy = y-p.y;
    const u = Math.abs(c*dx+s*dy), v = Math.abs(c*dy-s*dx);
    if (kind === 'OVAL' || kind === 'RECT') return Math.hypot(Math.max(0,u-hx),Math.max(0,v-hy)) <= r+tol;
    return Math.hypot(u/(rx+tol),v/(ry+tol)) <= 1;
  }
  if (kind === 'OVAL') return {kind,area:4*(hx+hy)*r+Math.PI*r*r,contains};
  if (kind === 'RECT') return {kind,area:4*rx*ry-(4-Math.PI)*r*r,contains,cr:r};
  return {kind,area:Math.PI*rx*ry,contains};
}

function segment(line,reverse) {
  const [a,b] = reverse ? [line.end,line.start] : [line.start,line.end];
  const dx = b[0]-a[0], dy = b[1]-a[1];
  return {a,b,dx,dy,length:Math.hypot(dx,dy),id:line.id,width:line.width};
}

// Cluster endpoints transitively, then walk each edge once, anchors before cycles.
function graph(lines,tol) {
  const points = lines.flatMap(l => [l.start,l.end]);
  const parent = points.map((_,i) => i);
  function root(i) {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  }
  // Large nets often have thousands of vertically aligned endpoints.
  if (points.length > 64) {
    const cells = new Map(), size = Math.max(tol,1e-9);
    for (const [i,[x,y]] of points.entries()) {
      const u = Math.floor(x/size), v = Math.floor(y/size);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const bucket = cells.get((u+dx)+','+(v+dy));
        if (bucket) for (const j of bucket)
          if (distance(points[i],points[j]) <= tol) parent[root(i)] = root(j);
      }
      const key = u+','+v;
      if (!cells.has(key)) cells.set(key,[]);
      cells.get(key).push(i);
    }
  } else {
    const sorted = parent.toSorted((i,j) => points[i][0]-points[j][0]);
    for (const [k,i] of sorted.entries()) {
      for (let m = k-1; m >= 0; m--) {
        const j = sorted[m];
        if (points[i][0]-points[j][0] > tol) break;
        if (distance(points[i],points[j]) <= tol && root(i) !== root(j)) {
          parent[root(i)] = root(j);
        }
      }
    }
  }
  const vertices = Map.groupBy(points.map((_,i) => i),root);
  return {lines,points,vertices,root};
}

function* chains({lines,points,vertices,root},contact) {
  const anchors = new Set();
  for (const [v,ends] of vertices) {
    if (ends.length !== 2 || ends.some(i => contact.has(points[i]))) anchors.add(v);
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

// Each incidence is an endpoint index. Retain parallel edges and count both ends of a self-loop.
function* clusters({lines,vertices,root},peel) {
  const removed = new Set(), pending = [], degree = new Map();
  if (peel) {
    for (const [v,ends] of vertices) {
      degree.set(v,ends.length);
      if (ends.length === 1) pending.push(v);
    }
    while (pending.length) {
      for (const i of vertices.get(pending.pop())) {
        if (removed.has(i >> 1)) continue;
        removed.add(i >> 1);
        const other = root(i ^ 1), n = degree.get(other)-1;
        degree.set(other,n);
        if (n === 1) pending.push(other);
      }
    }
  }
  if (removed.size === lines.length) return;
  const visited = new Set();
  for (const v of vertices.keys()) {
    if (visited.has(v)) continue;
    pending.push(v);
    const parts = [];
    let count = 0;
    while (pending.length) {
      const u = pending.pop();
      if (visited.has(u)) continue;
      visited.add(u);
      count++;
      for (const i of vertices.get(u)) {
        const j = i >> 1;
        if (removed.has(j)) continue;
        removed.add(j);
        parts.push(segment(lines[j],false));
        pending.push(root(i ^ 1));
      }
    }
    if (parts.length) yield {parts,cycleCount:parts.length-count+1};
  }
}

// A monotone, uniform, axis-aligned run cannot bend, close or neck down.
function straightRun(rows,tol) {
  const first = rows[0], axis = first.start[0] === first.end[0] ? 1 : 0;
  const fixed = first.start[1-axis], sign = Math.sign(first.end[axis]-first.start[axis]);
  let last = -Infinity;
  for (const {start,end,width} of rows) {
    if (width !== first.width || start[1-axis] !== fixed || end[1-axis] !== fixed ||
        sign*start[axis] < last || sign*(end[axis]-start[axis]) <= tol) return false;
    last = sign*end[axis];
  }
  return true;
}

function engineering(g,net,opts,report) {
  const {lines,vertices} = g;
  if (lines.length * 2 > vertices.size) {
    for (const {parts,cycleCount} of clusters(g,true))
      report(4,parts,{cycleCount,segmentCount:parts.length,loopLengthMm:sum(parts)});
  }
  if (!net) return;
  const cfg = opts.widths.get(net), limit = cfg?.maxNeckdownMm ?? opts.maxNeckdownLengthMm;
  const trunk = cfg?.minWidthMm ?? cfg ?? lines.reduce((w,l) => Math.max(w,l.width),0);
  const narrow = lines.filter(l => cfg ? above(trunk,l.width) :
    l.width < trunk && !above(l.width*opts.neckdownRatio,trunk));
  if (!narrow.length) return;
  for (const {parts} of clusters(graph(narrow,opts.tol),false)) {
    const length = sum(parts);
    if (above(length,limit)) report(7,parts,{neckdownLengthMm:length,maxAllowedLengthMm:limit,
      minSegmentWidthMm:parts.reduce((w,p) => Math.min(w,p.width),Infinity),referenceTrunkWidthMm:trunk});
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

// Convex cores with a round offset for tracks, stadium pads and circular rings.
function shape(p) {
  if (p.start) return {x:(p.start[0]+p.end[0])/2,y:(p.start[1]+p.end[1])/2,
    u:(p.end[0]-p.start[0])/2,v:(p.end[1]-p.start[1])/2,r:p.width/2};
  const {x,y,kind} = p;
  if (!kind || p.area === null) return {x,y,r:(p.diameter ?? 0)/2};
  if (p.edges) return {x,y,kind,edges:p.edges,r:0};
  const [,w,h] = p.shapeRawMil, rx = w*.0127, ry = h*.0127;
  if (kind === 'CIRCLE') return {x,y,r:rx};
  const angle = p.rotationDeg*Math.PI/180, c = Math.cos(angle), s = Math.sin(angle);
  if (kind === 'OVAL') {
    const r = Math.min(rx,ry);
    return {x,y,u:c*(rx-r)-s*(ry-r),v:s*(rx-r)+c*(ry-r),r};
  }
  const r = p.cr ?? 0;
  return {x,y,kind,rx:rx-r,ry:ry-r,c,s,r};
}

function support({x,y,u,v,kind,c,s,rx,ry,edges},dx,dy) {
  if (kind === 'NGON') return edges.reduce((best,{start}) =>
    (start[0]-best[0])*dx+(start[1]-best[1])*dy > 0 ? start : best,edges[0].start);
  if (!kind) {
    if (!u && !v) return [x,y];
    const sign = Math.sign(u*dx+v*dy);
    return [x+sign*u,y+sign*v];
  }
  const a = rx*(c*dx+s*dy), b = ry*(c*dy-s*dx);
  const scale = kind === 'ELLIPSE' ? Math.hypot(a,b) : 0;
  const h = rx*(scale ? a/scale : Math.sign(a)), k = ry*(scale ? b/scale : Math.sign(b));
  return [x+c*h-s*k,y+s*h+c*k];
}

const cross = (a,b) => a[0]*b[1]-a[1]*b[0];
const norm = p => Math.hypot(p[0],p[1]);
function closest(a,b) {
  const x = b[0]-a[0], y = b[1]-a[1];
  const t = Math.max(0,Math.min(1,-(x*a[0]+y*a[1])/(x*x+y*y || 1)));
  return [a[0]+t*x,a[1]+t*y];
}

// GJK distance. A supporting line bounds the remaining error. For intersecting
// cores only the sign matters, including at a configured zero clearance.
function gap(a,b) {
  if (a.kind === 'POLYGON') {
    // Boundary distances also handle holes and containment by the other shape.
    const d = a.edges.reduce((min,e) => Math.min(min,gap(shape(e),b)),Infinity);
    const point = b.edges ? b.edges[0].start : [b.x,b.y];
    return d > 0 && pointInComplexPolygon(point,a.edges) ? -d : d;
  }
  if (b.kind === 'POLYGON') return gap(b,a);
  const radius = a.r+b.r;
  function extreme(x,y) {
    const p = support(a,x,y), q = support(b,-x,-y);
    return [p[0]-q[0],p[1]-q[1]];
  }
  let p = extreme(1,0), q = p, nearest = p;
  for (let i = 0; i < 96; i++) {
    const d = norm(nearest);
    if (d < 1e-14) {
      if (radius) return -radius;
      if (p === q) return 0;
      const x = p[1]-q[1], y = q[0]-p[0];
      const depth = (x,y) => { const [u,v] = extreme(x,y); return (x*u+y*v)/Math.hypot(x,y); };
      return -Math.min(depth(x,y),depth(-x,-y));
    }
    const r = extreme(-nearest[0],-nearest[1]);
    const lower = (nearest[0]*r[0]+nearest[1]*r[1])/d;
    if (d-lower <= 1e-15) return d-radius;
    const sides = [cross(p,q),cross(q,r),cross(r,p)];
    if (sides.every(n => n > 0) || sides.every(n => n < 0))
      return -radius-Math.min(Math.abs(sides[0])/distance(p,q),Math.abs(sides[1])/distance(q,r),
        Math.abs(sides[2])/distance(r,p));
    const pr = closest(p,r), qr = closest(q,r);
    if (norm(pr) <= norm(qr)) nearest = pr;
    else { p = q; nearest = qr; }
    q = r;
  }
  return norm(nearest)-radius;
}

function drill(p) {
  if (p.drill !== undefined) return p.drill;
  const [type,w,h] = p.holeRawMil ?? [];
  if (!positive(w)) return 0;
  return .0254*(type === 'ROUND' ? w : positive(h) ? Math.max(w,h) : 0);
}

function inspectPairs(lines,pads,vias,opts,record,unknown) {
  const grid = new Map(), large = [], all = [], contacts = new Set();
  const {copper,multiLayerId,tol,minClearanceMm,gaps} = opts;
  const pairMargin = [...opts.pairs.values()].reduce((a,b) => Math.max(a,b),0);
  const drillMargin = Math.max(opts.minDrillClearanceMm,opts.sameNetMinDrillClearanceMm);
  function inspect(a,b) {
    const p = a.p, q = b.p, sameNet = Boolean(p.net && p.net === q.net);
    const shared = !b.via || (a.via ? a.layers.some(id => b.layers.includes(id)) :
      a.layer == null ? b.active : b.layers.includes(a.layer));
    if (shared && p.start && !q.start && p.net === q.net && b.active && (!b.layer || b.layer === p.layer)) {
      for (const point of [p.start,p.end]) {
        const [x,y] = point;
        if (b.via ? Math.hypot(q.x-x,q.y-y) <= q.diameter/2+tol : q.contains(x,y,tol)) contacts.add(point);
      }
    }
    if (a.drill && b.drill) {
      const required = sameNet ? opts.sameNetMinDrillClearanceMm : opts.minDrillClearanceMm;
      const centerDistanceMm = Math.hypot(p.x-q.x,p.y-q.y);
      const holeGapMm = centerDistanceMm-(a.drill+b.drill)/2;
      if (above(required,holeGapMm)) record(5,p.net || q.net || null,null,[p.id,q.id],[[p.x,p.y],[q.x,q.y]],
        {holeGapMm,centerDistanceMm,requiredGapMm:required,sameNet,overlapping:holeGapMm < 0},
        ((a.via && opts.vias.has(p.id)) || (b.via && opts.vias.has(q.id))) && 'EXEMPT_VIA');
    }
    if (a.smd && b.via && (shared || !b.active && opts.legacy)) {
      const complex = p.area === null;
      if (p.contains(q.x,q.y,tol+(complex ? q.diameter/2 : 0))) {
        const reason = opts.pads.has(p.id) ? 'THERMAL_PAD_EXEMPTION' : opts.vias.has(q.id) && 'EXEMPT_VIA';
        const extra = [...(unknown.get(p.net) ?? [])];
        if (complex) extra.push('COMPLEX_PAD_SHAPE');
        record(3,q.net || p.net || null,p.layer,[p.id,q.id],[[p.x,p.y],[q.x,q.y]],
          {viaId:q.id,padId:p.id,padLayer:p.layer,padShapeKind:p.kind,drillMm:q.drill,
            viaDiameterMm:q.diameter,padAreaMm2:p.area},reason,extra,complex ? 'low' : 'high');
      }
    }
    if (!shared || sameNet || !a.active || !b.active || (a.layer && b.layer && a.layer !== b.layer)) return;
    const pair = opts.pairs.size && opts.pairs.get(JSON.stringify([p.net,q.net].sort()));
    const required = Math.max(a.clearance,b.clearance,pair ?? 0);
    const actual = gap(shape(p),shape(q));
    if (!above(required,actual)) return;
    const nets = (p.id < q.id ? [p.net,q.net] : [q.net,p.net]).map(n => n ?? null);
    const complex = p.area === null || q.area === null;
    record(6,nets.filter(Boolean).sort()[0] ?? null,a.layer ?? b.layer,[p.id,q.id],
      [p,q].flatMap(l => l.start ? [l.start,l.end] : [[l.x,l.y]]),
      {actualClearanceMm:actual,requiredClearanceMm:required,nets},false,
      complex ? ['COMPLEX_PAD_SHAPE'] : [],complex ? 'low' : 'high');
  }
  function add(p,via = false) {
    const hole = drill(p), layer = via || p.layer === multiLayerId || hole ? null : p.layer;
    const layers = via && viaCopperLayers(p,opts.ordered,opts.spans);
    const active = via ? layers.length > 0 : layer === null || copper.has(layer);
    if (!active && !hole && !via) return;
    const smd = active && p.holeRawMil === null && layer !== null;
    const clearance = Math.max(minClearanceMm,gaps.get(p.net) ?? 0);
    const padRadius = p.extent ?? (p.area ? Math.hypot(p.shapeRawMil[1],p.shapeRawMil[2] ?? 0)*.0127 : 0);
    const searchGap = Math.max(clearance,pairMargin);
    const margin = Math.max((p.width ?? p.diameter ?? 0)/2+searchGap,padRadius+searchGap,
      p.start ? 0 : Math.max(padRadius,(p.diameter ?? 0)/2)+tol,hole ? hole/2+drillMargin : 0);
    const x = p.start?.[0] ?? p.x, y = p.start?.[1] ?? p.y;
    const u = p.end?.[0] ?? x, v = p.end?.[1] ?? y;
    const left = Math.floor((Math.min(x,u)-margin)/2), right = Math.floor((Math.max(x,u)+margin)/2);
    const bottom = Math.floor((Math.min(y,v)-margin)/2), top = Math.floor((Math.max(y,v)+margin)/2);
    const b = {p,via,smd,active,layer,layers,drill:hole,clearance,left,bottom};
    // Emit at the first common cell only. Bound memory for oversized boxes.
    if ((right-left+1)*(top-bottom+1) > 4096 || ![left,right,bottom,top].every(Number.isSafeInteger)) {
      for (const a of all) inspect(a,b);
      large.push(b);
    } else {
      for (const a of large) inspect(a,b);
      for (let i = left; i <= right; i++) {
        let col = grid.get(i);
        if (!col) grid.set(i,col = new Map());
        for (let j = bottom; j <= top; j++) {
          let bucket = col.get(j);
          if (!bucket) col.set(j,bucket = []);
          for (const a of bucket)
            if (i === Math.max(left,a.left) && j === Math.max(bottom,a.bottom)) inspect(a,b);
          bucket.push(b);
        }
      }
    }
    all.push(b);
  }
  for (const l of lines) add(l);
  for (const p of pads) add(p);
  for (const v of vias) add(v,true);
  return contacts;
}

export function evaluateRules(model,options = {}) {
  if (options?.topologyResult !== undefined && (model?.schema !== 'lceda.board/v1' ||
      !Array.isArray(model.pads) || !Array.isArray(model.lines) || !Array.isArray(model.vias)))
    throw Error('INVALID_BOARD_MODEL');
  const opts = settings(model,options);
  const {topology,copper,tol} = opts;
  const unknown = new Map(topology.nets.map(n => [n.name,n.unknownReasons]));
  const findings = [], exempted = [];
  function record(index,net,layer,ids,points,evidence,reason,extra = [],confidence = 'high') {
    const {ruleId,category,defaultSeverity:severity} = catalog[index];
    const key = {ruleId,net,layer,primitiveIds:ids.sort()};
    if (reason) exempted.push({...key,reason});
    else findings.push({...key,category,severity,locationMm:location(points),evidence,confidence,
      uncoveredReasons:[...new Set([...(unknown.get(net) ?? []),...extra])].sort()});
  }
  const pads = model.pads.map(p => ({...p,...padGeometry(p)})).sort((a,b) => compare(a.id,b.id));
  const lines = model.lines.filter(l => copper.has(l.layer)).sort((a,b) => compare(a.id,b.id));
  const vias = model.vias.toSorted((a,b) => compare(a.id,b.id));
  const contacts = inspectPairs(lines,pads,vias,opts,record,unknown);
  for (const [net,group] of Map.groupBy(lines,l => l.net)) {
    for (const [layer,rows] of Map.groupBy(group,l => l.layer)) {
      if (!opts.widths.has(net) && straightRun(rows,tol)) continue;
      const report = (index,parts,evidence) => record(index,net || null,layer,parts.map(p => p.id),
        parts.flatMap(p => [p.a,p.b]),evidence,index !== 7 && opts.nets.has(net) && 'EXEMPT_NET');
      const g = graph(rows.filter(l => l.start[0] !== l.end[0] || l.start[1] !== l.end[1]),tol);
      for (const chain of chains(g,contacts)) style(chain,opts,report);
      engineering(g,net,opts,report);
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
