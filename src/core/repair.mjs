import { analyzeTopology, orderedCopperLayers, viaCopperLayers, pathPointsMil, padShape, pointInComplexPolygon, arcPoints } from './topology.mjs';
import { evaluateRules } from './rules.mjs';

const dist = ([x,y],[u,v]) => Math.hypot(x-u,y-v);
const length = lines => lines.reduce((s,l) => s+dist(l.start,l.end),0);
const plain = v => v && typeof v === 'object' && [null,Object.prototype].includes(Object.getPrototypeOf(v));
const invalid = () => { throw Error('INVALID_REPAIR_OPTIONS'); };

function endpoints(lines,tol) {
  const pts = lines.flatMap(l => [l.start,l.end]);
  const mates = pts.map(p => pts.flatMap((q,i) => dist(p,q) <= tol ? [i] : []));
  const ends = mates.flatMap((m,i) => m.length === 1 ? [i] : []);
  if (ends.length !== 2 || mates.some(m => m.length > 2)) return;
  let [i,j] = ends;
  const seen = new Set();
  while (!seen.has(i >> 1)) {
    seen.add(i >> 1);
    i ^= 1;
    if (i === j) return seen.size === lines.length ? ends.map(k => pts[k].slice()) : undefined;
    i = mates[i].find(k => k !== i);
    if (i === undefined) return;
  }
}

function paths([a,b],chamfer,tol) {
  const [x,y] = a, [u,v] = b;
  const dx = Math.abs(u-x), dy = Math.abs(v-y);
  if (Math.min(dx,dy) <= tol) return [[a,b]];
  const c = Math.min(dx,dy,chamfer/Math.SQRT2);
  if (c <= tol) return [[a,[u,y],b],[a,[x,v],b]];
  const h = Math.sign(u-x)*c, k = Math.sign(v-y)*c;
  return [[a,[u-h,y],[u,y+k],b],[a,[x,v-k],[x+h,v],b]]
    .map(p => p.filter((q,i) => !i || i === 3 || (dist(q,a) > tol && dist(q,b) > tol)));
}

function closestPoint([x,y],{start:[a,b],end:[u,v]}) {
  const dx = u-a, dy = v-b;
  const t = Math.max(0,Math.min(1,((x-a)*dx+(y-b)*dy)/(dx*dx+dy*dy) || 0));
  return [a+t*dx,b+t*dy];
}
const pointDistance = (p,l) => dist(p,closestPoint(p,l));
function segmentDistance(a,b) {
  function straddles({start:[x,y],end:[u,v]},l) {
    const cross = ([i,j]) => (u-x)*(j-y)-(v-y)*(i-x);
    return cross(l.start)*cross(l.end) < 0;
  }
  if (straddles(a,b) && straddles(b,a)) return 0;
  return Math.min(pointDistance(a.start,b),pointDistance(a.end,b),
    pointDistance(b.start,a),pointDistance(b.end,a));
}
const positive = n => Number.isFinite(n) && n > 0;
const edges = points => points.slice(1).map((end,i) => ({start:points[i],end}));
const box = ([x,y],[u,v],r) => [Math.min(x,u)-r,Math.min(y,v)-r,Math.max(x,u)+r,Math.max(y,v)+r];

function polygonDistance(points) {
  const boundary = edges([...points,points[0]]);
  return line => {
    const [x,y] = line.start;
    let inside = false, d = Number.MAX_VALUE;
    for (const edge of boundary) {
      const {start:[a,b],end:[u,v]} = edge;
      if ((b > y) !== (v > y) && x < a+(y-b)*(u-a)/(v-b)) inside = !inside;
      d = Math.min(d,segmentDistance(line,edge));
    }
    return inside ? 0 : d;
  };
}

// The closest pair uses a segment endpoint or the ellipse support normal to the segment.
function ellipseDistance({start,end},a,b) {
  const aa = a*a, bb = b*b;
  function endpoint([x,y]) {
    if (x*x/aa+y*y/bb <= 1) return 0;
    let lo = 0, hi = Math.hypot(a*x,b*y);
    for (let i = 0; i < 60; i++) {
      const t = (lo+hi)/2;
      if ((a*x/(aa+t))**2+(b*y/(bb+t))**2 > 1) lo = t;
      else hi = t;
    }
    return Math.hypot(x*lo/(aa+lo),y*lo/(bb+lo));
  }
  const [x,y] = start, dx = end[0]-x, dy = end[1]-y;
  if (!dx && !dy) return endpoint(start);
  if (pointDistance([0,0],{start:[x/a,y/b],end:[end[0]/a,end[1]/b]}) <= 1) return 0;
  const cross = x*dy-y*dx, h = Math.hypot(a*dy,b*dx), k = Math.sign(cross)/h;
  const dot = (aa*dy*k-x)*dx+(-bb*dx*k-y)*dy;
  if (dot >= 0 && dot <= dx*dx+dy*dy && Math.abs(cross) >= h)
    return (Math.abs(cross)-h)/Math.hypot(dx,dy);
  return Math.min(endpoint(start),endpoint(end));
}

function padObstacle(p) {
  const {x,y,rotationDeg,shapeRawMil:[kind,w,h]} = p;
  const geometry = padShape(p);
  if (geometry?.edges) {
    const {box:bounds,edges} = geometry;
    return {bounds,distance:l => pointInComplexPolygon(l.start,edges) ? 0 :
      edges.reduce((d,e) => Math.min(d,segmentDistance(l,e)),Infinity)};
  }
  const disk = r => ({bounds:box([x,y],[x,y],r),distance:l => pointDistance([x,y],l)-r});
  if (kind === 'CIRCLE' && positive(w)) return disk(w*0.0127);
  if (!positive(w) || !positive(h)) return disk(0.5);
  const a = w*0.0127, b = h*0.0127;
  const angle = rotationDeg*Math.PI/180, c = Math.cos(angle), s = Math.sin(angle);
  const local = ([u,v]) => [(u-x)*c+(v-y)*s,(v-y)*c-(u-x)*s];
  let measure;
  if (kind === 'RECT') {
    const r = geometry?.cr ?? 0, h = a-r, k = b-r;
    const core = polygonDistance([[-h,-k],[h,-k],[h,k],[-h,k]]);
    measure = l => core(l)-r;
  }
  else if (kind === 'OVAL') {
    const r = Math.min(a,b), axis = {start:[r-a,r-b],end:[a-r,b-r]};
    measure = l => segmentDistance(l,axis)-r;
  } else if (kind === 'ELLIPSE') measure = l => ellipseDistance(l,a,b);
  else return disk(Math.hypot(a,b));
  const u = Math.abs(c)*a+Math.abs(s)*b, v = Math.abs(s)*a+Math.abs(c)*b;
  return {bounds:[x-u,y-v,x+u,y+v],distance:l => measure({start:local(l.start),end:local(l.end)})};
}

const mm = n => n*0.0254;
function rawPoints(p) {
  for (const path of [p.polygon?.polygon,p.complexPolygon?.polygon,p.path,p.points,
    [p.startX,p.startY,p.endX,p.endY]]) {
    if (!Array.isArray(path)) continue;
    if (path[0] === 'R' && path.length >= 5 && path.slice(1,5).every(Number.isFinite)) {
      const [x,y,w,h] = path.slice(1,5).map(mm);
      return [[x,y],[x+w,y],[x+w,y-h],[x,y-h],[x,y]];
    }
    if (path.includes('ARC')) {
      const points = pathPointsMil(path);
      if (!points) return [];
      if (path.at(-1) === 'Z') points.push(points[0]);
      return points.map(([x,y]) => [mm(x),mm(y)]);
    }
    const nums = path.flatMap(q => Number.isFinite(q) ? [q] :
      Number.isFinite(q?.x) && Number.isFinite(q?.y) ? [q.x,q.y] : []);
    const points = [];
    for (let i = 1; i < nums.length; i += 2) points.push([mm(nums[i-1]),mm(nums[i])]);
    if (points.length >= 2) {
      if (path.includes('Z')) points.push(points[0]);
      return points;
    }
  }
  return [];
}

function obstacleIndex(model,multi,deleted,ordered) {
  const buckets = new Map(), large = [];
  function cells([x,y,u,v],visit) {
    const a = Math.floor(x/2), b = Math.floor(y/2), w = Math.floor(u/2)-a, h = Math.floor(v/2)-b;
    if (!((w+1)*(h+1) <= 4096)) return false;
    for (let i = 0; i <= w; i++) for (let j = 0; j <= h; j++) visit((a+i)+','+(b+j));
    return true;
  }
  const all = [];
  function insert(layer,net,{bounds,distance},id) {
    const item = {layer,net,bounds,distance,id};
    all.push(item);
    if (!cells(bounds,key => {
      const k = layer+':'+key;
      if (!buckets.has(k)) buckets.set(k,[]);
      buckets.get(k).push(item);
    })) large.push(item);
  }
  function stroke(l,r,layer,net,id) {
    insert(layer,net,{bounds:box(l.start,l.end,r),distance:q => segmentDistance(q,l)-r},id);
  }
  const addLine = l => stroke(l,l.width/2,l.layer,l.net,l.id);
  for (const l of model.lines) addLine(l);
  for (const p of model.pads) insert(p.layer === multi ? null : p.layer,p.net,padObstacle(p));
  const removedVias = new Set();
  function addVia(v) {
    const center = [v.x,v.y], r = v.diameter/2;
    const layers = viaCopperLayers(v,ordered,model.designRules?.blindViaSpans);
    const obstacle = {bounds:box(center,center,r),distance:l => pointDistance(center,l)-r};
    // Unresolved spans remain obstacles on every layer.
    for (const layer of layers.length && layers !== ordered ? layers : [null]) insert(layer,v.net,obstacle,v.id);
  }
  for (const v of model.vias) addVia(v);
  for (const kind of ['polylines','regions','fills','arcs']) for (const p of model.rawMil[kind]) {
    const region = kind === 'regions', outline = kind === 'polylines' && p.layer === 11;
    if (region && Array.isArray(p.ruleTypes) && !p.ruleTypes.some(t => [1,5].includes(Number(t)))) continue;
    const layer = outline || (region && (!p.layer || p.layer === multi)) ? null : p.layer;
    const net = region || outline ? null : p.net;
    const width = p.lineWidth ?? p.width;
    const r = positive(width) && !outline && !region ? mm(width)/2 : 0;
    const arc = kind === 'arcs' && arcPoints(p);
    if (arc) {
      for (const edge of edges(arc)) stroke(edge,r,layer,net);
      continue;
    }
    const points = rawPoints(p);
    if (!points.length) continue;
    if (kind === 'arcs') {
      const rx = p.referenceX ?? p.referencePoint?.x ?? p.referencePointX ?? p.midX;
      const ry = p.referenceY ?? p.referencePoint?.y ?? p.referencePointY ?? p.midY;
      if (Number.isFinite(rx) && Number.isFinite(ry)) points.push([mm(rx),mm(ry)]);
      // A minor arc fits the chord disk. A major arc needs its circumcircle.
      const [a,b,q] = points;
      let center = a.map((n,i) => (n+b[i])/2);
      if (q && dist(center,q) > dist(center,a)) {
        const dx = b[0]-a[0], dy = b[1]-a[1];
        const cross = dx*(q[1]-a[1])-dy*(q[0]-a[0]);
        if (cross) {
          const k = (dist(center,q)**2-dist(center,a)**2)/(2*cross);
          center = [center[0]-dy*k,center[1]+dx*k];
        }
      }
      const radius = points.reduce((d,q) => Math.max(d,dist(center,q)),0)+r;
      insert(layer,net,{bounds:box(center,center,radius),distance:l => pointDistance(center,l)-radius});
    } else if (region || kind === 'fills') {
      const bounds = points.reduce(([x,y,u,v],[i,j]) =>
        [Math.min(x,i-r),Math.min(y,j-r),Math.max(u,i+r),Math.max(v,j+r)],box(points[0],points[0],r));
      const measure = polygonDistance(points);
      insert(layer,net,{bounds,distance:l => measure(l)-r});
    } else for (const edge of edges(points)) stroke(edge,r,layer,net);
  }
  function clear(line,gap) {
    const min = gap+line.width/2, bounds = box(line.start,line.end,min), [x,y,u,v] = bounds;
    const nearby = new Set(large);
    const small = cells(bounds,key => {
      for (const layer of [line.layer,null])
        for (const item of buckets.get(layer+':'+key) ?? []) nearby.add(item);
    });
    for (const item of small ? nearby : all) {
      const {layer,net,id,bounds:[a,b,c,d]} = item;
      if (net === line.net || (layer !== null && layer !== line.layer) || deleted.has(id) || removedVias.has(id) ||
          a > u || c < x || b > v || d < y) continue;
      if (item.distance(line)+1e-12 < min) return false;
    }
    return true;
  }
  function addPouredCopper(ignoreRebuildable = false) {
    const poursById = new Map(model.rawMil.pours.map(p => [p.primitiveId,p]));
    for (const part of model.pouredMil ?? []) {
      const parent = poursById.get(part.pourPrimitiveId);
      if (ignoreRebuildable && parent && !parent.primitiveLock && !parent.locked) continue;
      const net = parent?.net;
      for (const f of part.fills ?? []) {
        const r = mm(f.lineWidth ?? 0)/2;
        const boundary = (f.rings ?? []).flatMap(path => {
          const points = rawPoints({path});
          if (f.fill && points.length && dist(points[0],points.at(-1))) points.push(points[0]);
          return edges(points);
        });
        if (!boundary.length) continue;
        if (!f.fill) {
          for (const edge of boundary) stroke(edge,r,part.layer,net);
          continue;
        }
        const bounds = boundary.reduce(([x,y,u,v],{start:[a,b]}) =>
          [Math.min(x,a-r),Math.min(y,b-r),Math.max(u,a+r),Math.max(v,b+r)],
          [Infinity,Infinity,-Infinity,-Infinity]);
        insert(part.layer,net,{bounds,distance:l => pointInComplexPolygon(l.start,boundary) ? 0 :
          boundary.reduce((d,e) => Math.min(d,segmentDistance(l,e)-r),Infinity)});
      }
    }
  }
  return {clear,addLine,addVia,removedVias,addPouredCopper};
}

function* route([a,b],margin,step,clear,tol) {
  const limit = 6000;
  // Include the exact destination on both axes, even for fractional final steps.
  function axis(x,y) {
    const lo = Math.min(x,y)-margin, hi = Math.max(x,y)+margin;
    const n = Math.ceil((hi-lo)/step);
    if (!(n <= limit)) return;
    const values = [x,y];
    for (let i = -n; i <= n; i++) {
      const t = x+i*step;
      if (t >= lo && t <= hi && Math.min(Math.abs(t-x),Math.abs(t-y)) > tol) values.push(t);
    }
    return [...new Set(values)].sort((u,v) => u-v);
  }
  const xs = axis(a[0],b[0]), ys = axis(a[1],b[1]);
  if (!xs || !ys || !clear(a,a) || !clear(b,b)) return;
  for (const [i,values] of [xs,ys].entries()) {
    const center = (a[i]+b[i])/2;
    if (a[1-i] === b[1-i]) continue;
    for (const t of values.filter(t => (t-a[i])*(t-b[i]) < 0)
      .sort((x,y) => Math.abs(x-center)-Math.abs(y-center))) {
      const p = a.slice(), q = b.slice();
      p[i] = q[i] = t;
      if (clear(a,p) && clear(p,q) && clear(q,b)) yield [a,p,q,b];
    }
  }
  const queue = [], costs = new Map(), turnPenalty = step*2;
  function push(i,j,dir,g,parent) {
    const p = [xs[i],ys[j]], key = (i*ys.length+j)*3+dir;
    if (g >= (costs.get(key) ?? Infinity)-1e-12 || (parent && !clear(parent.p,p))) return;
    costs.set(key,g);
    const f = g+Math.abs(p[0]-b[0])+Math.abs(p[1]-b[1]);
    let lo = 0, hi = queue.length;
    while (lo < hi) {
      const mid = (lo+hi)>>1;
      if (queue[mid].f > f) lo = mid+1;
      else hi = mid;
    }
    queue.splice(lo,0,{i,j,p,key,dir,g,f,parent});
  }
  push(xs.indexOf(a[0]),ys.indexOf(a[1]),0,0,null);
  for (let n = 0; n < limit && queue.length; n++) {
    const node = queue.pop(), {i,j,p,g,dir,key} = node;
    if (costs.get(key) !== g) continue;
    if (p[0] === b[0] && p[1] === b[1]) {
      const path = [p];
      for (let q = node; q.parent; q = q.parent)
        if (q.dir !== q.parent.dir) path.push(q.parent.p);
      yield path.reverse();
      continue;
    }
    for (const [u,v,d] of [[i+1,j,1],[i-1,j,1],[i,j+1,2],[i,j-1,2]]) {
      if (xs[u] === undefined || ys[v] === undefined) continue;
      push(u,v,d,g+dist(p,[xs[u],ys[v]])+(dir && dir !== d ? turnPenalty : 0),node);
    }
  }
}

function chamferPath(path,size,clear,tol) {
  const result = [path[0]];
  for (let i = 1; i < path.length-1; i++) {
    const p = path[i], a = path[i-1], b = path[i+1];
    const c = Math.min(size/Math.SQRT2,dist(a,p)/3,dist(p,b)/3);
    const trim = q => p.map((x,j) => x+Math.sign(q[j]-x)*c);
    const u = trim(a), v = trim(b);
    if (c > tol && clear(u,v)) result.push(u,v);
    else result.push(p);
  }
  return [...result,path.at(-1)];
}

function sliceIndex(model,topology) {
  const group = rows => Map.groupBy(rows,p => p.net);
  const pads = group(model.pads), vias = group(model.vias), lines = group(model.lines);
  const raw = Object.entries(model.rawMil).filter(([,rows]) => Array.isArray(rows))
    .map(([k,rows]) => [k,group(rows)]);
  const counts = new Map(topology.nets.map(n => [n.name,n.connectedComponents.length]));
  const undeclared = new Set(model.undeclaredNets);
  function singleNetSlice(net) {
    return {...model,nets:[net],undeclaredNets:undeclared.has(net) ? [net] : [],components:[],
      lines:lines.get(net) ?? [],pads:pads.get(net) ?? [],vias:vias.get(net) ?? [],
      rawMil:Object.fromEntries(raw.map(([k,groups]) => [k,groups.get(net) ?? []]))};
  }
  return {singleNetSlice,lines,vias,counts};
}

const loopRule = 'SAME_NET_REDUNDANT_LOOP', neckRule = 'EXCESSIVE_NECKDOWN_LENGTH';

function breakLoop(current,orig,cycles,baseCount,opts,tol) {
  const diagonal = ({start:a,end:b}) => Math.abs(a[0]-b[0]) > tol && Math.abs(a[1]-b[1]) > tol;
  const candidates = orig.filter(l => !l.locked).sort((a,b) =>
    diagonal(b)-diagonal(a) || a.width-b.width || dist(b.start,b.end)-dist(a.start,a.end) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const removed = [];
  let trial = current, topology;
  for (let i = 0; i < cycles; i++) {
    const edge = candidates.find(l => {
      if (removed.includes(l)) return false;
      const next = {...trial,lines:trial.lines.filter(e => e.id !== l.id)};
      const t = analyzeTopology(next,opts);
      if (t.nets[0].connectedComponents.length > baseCount) return false;
      trial = next;
      topology = t;
      return true;
    });
    if (!edge) break;
    removed.push(edge);
  }
  if (!removed.length) return;
  const signature = f => JSON.stringify([f.ruleId,f.layer,f.primitiveIds]);
  const before = new Set(evaluateRules(current,opts).findings.map(signature));
  const check = evaluateRules(trial,{...opts,topologyResult:topology});
  if (check.findings.some(f => !before.has(signature(f)) ||
      (f.ruleId === loopRule && f.primitiveIds.some(id => orig.some(l => l.id === id))))) return;
  return {removed,trial,count:topology.nets[0].connectedComponents.length};
}

const center = v => [v.x,v.y];
const directions = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,1],[1,-1],[-1,-1]];
function* sites([x,y],bounds,offset,step,rings) {
  const [left,bottom,right,top] = bounds;
  for (let i = 0; i < rings; i++) for (const [dx,dy] of directions) {
    const extent = Math.max(dx > 0 ? right-x : dx < 0 ? x-left : 0,
      dy > 0 ? top-y : dy < 0 ? y-bottom : 0);
    const r = extent+(offset+i*step)/Math.hypot(dx,dy);
    yield [x+dx*r,y+dy*r];
  }
}

function viaSearch(model,index,layers,gap,opts,rebuildPours = false) {
  index.addPouredCopper(rebuildPours);
  const native = model.designRules?.defaultDrillClearanceMm;
  const different = opts.minDrillClearanceMm ?? (positive(native) ? native : .25);
  const same = opts.sameNetMinDrillClearanceMm ?? .2;
  const holes = model.vias.slice(), pads = model.pads.map(p => {
    const [type,w,h] = p.holeRawMil ?? [];
    if (positive(w)) holes.push({...p,drill:mm(type === 'ROUND' ? w : Math.max(w,h ?? 0))});
    return {...padObstacle(p),net:p.net};
  });
  const drillKeepouts = model.rawMil.regions.filter(r => r.ruleTypes?.some(t => [3,4].includes(Number(t))))
    .map(rawPoints).filter(points => points.length >= 3).map(polygonDistance);
  const outlines = model.rawMil.polylines.filter(p => p.layer === 11).map(rawPoints)
    .filter(p => p.length > 3 && dist(p[0],p.at(-1)) < 1e-6).map(edges);
  const spaced = (a,b) => dist(center(a),center(b))+1e-12 >=
    (a.drill+b.drill)/2+(a.net === b.net ? same : different);
  function safe(v,ignore) {
    const p = center(v), probe = {net:v.net,start:p,end:p,width:v.diameter};
    if (outlines.length && outlines.filter(e => pointInComplexPolygon(p,e)).length%2 !== 1) return false;
    return drillKeepouts.every(distance => distance(probe) >= gap+v.diameter/2) &&
      layers.every(layer => index.clear({...probe,layer},gap)) &&
      pads.every(a => a.net !== v.net || a.distance(probe)+1e-12 >= gap+v.diameter/2) &&
      holes.every(h => h.id === ignore || index.removedVias.has(h.id) || spaced(v,h));
  }
  return {safe,spaced,holes};
}

function* jumps(ends,current,layer,layers,width,size,search,clearLine,step,margin,chamfer,tol) {
  const net = current.nets[0];
  function* links(a,b,on,detour) {
    if (dist(a,b) <= tol) { yield []; return; }
    const clear = (start,end) => clearLine({net,layer:on,start,end,width});
    const lines = path => edges(path).map(e => ({...e,net,layer:on,width}));
    for (const path of paths([a,b],chamfer,tol)) {
      const run = lines(path);
      if (run.every(clearLine)) yield run;
    }
    if (detour) for (const path of route([a,b],margin,step,clear,tol)) {
      yield lines(chamferPath(path,chamfer,clear,tol));
      yield lines(path);
    }
  }
  const existing = current.vias.filter(v => v.viaType === 0 && !v.blindRule);
  function choices(p) {
    const reuse = existing.slice().sort((a,b) => dist(p,center(a))-dist(p,center(b)) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const old = [], fresh = [];
    function trySite(v,list) {
      const run = links(p,center(v),layer,list === old).next().value;
      if (run) list.push({v,run});
    }
    for (const v of reuse.slice(0,12)) {
      trySite(v,old);
    }
    for (const [x,y] of sites(p,box(p,p,0),size.diameter/2+step,step,Math.min(16,Math.ceil(margin/step)))) {
      const v = {net,x,y,drill:size.drill,diameter:size.diameter,viaType:0};
      if (search.safe(v)) trySite(v,fresh);
      if (fresh.length >= 12) break;
    }
    return [old,fresh];
  }
  const [left,right] = ends.map(choices);
  for (const [i,j] of [[0,0],[0,1],[1,0],[1,1]]) for (const alt of layers) {
    if (alt === layer) continue;
    for (const a of left[i]) for (const b of right[j]) {
      if (a.v === b.v || !search.spaced(a.v,b.v)) continue;
      const addVias = [...(i ? [a.v] : []),...(j ? [b.v] : [])];
      for (const middle of links(center(a.v),center(b.v),alt,true)) {
        yield {addVias,addLines:[...a.run,...middle,...b.run.toReversed()
          .map(l => ({...l,start:l.end,end:l.start}))]};
      }
    }
  }
}

export function planTrackRepairs(model,options = {}) {
  if (model?.schema !== 'lceda.board/v1') throw Error('INVALID_BOARD_MODEL');
  if (!plain(options)) invalid();
  const defaults = model.designRules?.defaultViaMm;
  const {relocateViaInPad = false,allowLayerJump = false,viaSizeMm = {
    drill:defaults?.drillDefault ?? .3048,diameter:defaults?.diameterDefault ?? .6096}} = options;
  if (typeof relocateViaInPad !== 'boolean' || typeof allowLayerJump !== 'boolean' ||
      ((allowLayerJump || options.viaSizeMm !== undefined) && (!plain(viaSizeMm) ||
        !positive(viaSizeMm.drill) || !positive(viaSizeMm.diameter) || viaSizeMm.diameter <= viaSizeMm.drill))) invalid();
  const baseline = model.designRules?.defaultClearanceMm;
  const fallback = options.ruleOptions?.minClearanceMm === undefined && positive(baseline) ? baseline : .2;
  const {repairNeckdowns = false,rebuildPours = false,allowedNets,clearanceMm = fallback,chamferMm = 0.3,searchMarginMm = 2.5,gridStepMm = 0.2,ruleOptions = {}} = options;
  if (typeof repairNeckdowns !== 'boolean' || typeof rebuildPours !== 'boolean' || !positive(searchMarginMm) || !positive(gridStepMm) || !plain(ruleOptions) || !Number.isFinite(clearanceMm) || clearanceMm <= 0 ||
      !Number.isFinite(chamferMm) || chamferMm < 0 || chamferMm > (ruleOptions.maxChamferMm ?? 0.4) ||
      (allowedNets !== undefined && (!Array.isArray(allowedNets) ||
        [...allowedNets].some(n => typeof n !== 'string' || !n.trim())))) invalid();
  const {multiLayerId = 12,toleranceMm:tol = 1e-4} = ruleOptions;
  let topology, rules;
  try {
    topology = analyzeTopology(model,ruleOptions);
    rules = evaluateRules(model,{...ruleOptions,topologyResult:topology});
  } catch (e) {
    if (['INVALID_RULE_OPTIONS','INVALID_TOPOLOGY_OPTIONS'].includes(e.message)) invalid();
    throw e;
  }
  const targets = rules.findings.filter(f => (f.category === 'style' ||
    (relocateViaInPad && f.ruleId === 'VIA_IN_SMD_PAD') || (repairNeckdowns && f.ruleId === neckRule)) &&
    (!allowedNets || allowedNets.includes(f.net))).sort((a,b) => (b.ruleId === loopRule)-(a.ruleId === loopRule));
  const byId = new Map(model.lines.map(l => [l.id,l]));
  const proposals = [], skipped = [], deleted = new Set();
  const slices = sliceIndex(model,topology), index = obstacleIndex(model,multiLayerId,deleted,orderedCopperLayers(model,topology.copperLayerIds));
  const layers = topology.copperLayerIds.slice().sort((a,b) => a-b);
  const search = (relocateViaInPad || allowLayerJump) && viaSearch(model,index,layers,clearanceMm,ruleOptions,rebuildPours);
  const reservedIds = new Set([...model.vias,...model.pads].map(v => v.id));
  const pours = new Set(model.rawMil.pours.map(p => p.layer));
  let next = 0;
  function withId(l) {
    let id;
    do { id = 'repair:'+next++; } while (byId.has(id) || reservedIds.has(id));
    return {...l,id,locked:false};
  }
  for (const {ruleId:findingRuleId,net,layer,primitiveIds,evidence} of targets) {
    const key = {findingRuleId,net,layer};
    const skip = reason => skipped.push({...key,primitiveIds,reason});
    const orig = primitiveIds.map(id => byId.get(id));
    if (!net || !slices.counts.has(net)) { skip('HETEROGENEOUS_SEGMENTS'); continue; }
    const current = slices.singleNetSlice(net);
    const overlap = primitiveIds.some(id => deleted.has(id));
    function accept(trial,count,removed,addLines,candidateIndex,addVias,deleteViaIds = []) {
      if (addVias) {
        slices.vias.set(net,trial.vias);
        for (const id of deleteViaIds) index.removedVias.add(id);
        for (const v of trial.vias.slice(trial.vias.length-addVias.length)) {
          index.addVia(v);
          search.holes.push(v);
        }
      }
      slices.lines.set(net,trial.lines);
      slices.counts.set(net,count);
      const deleteLineIds = removed.map(l => l.id).sort();
      for (const id of deleteLineIds) deleted.add(id);
      for (const l of trial.lines.slice(trial.lines.length-addLines.length)) index.addLine(l);
      const beforeLengthMm = length(removed), afterLengthMm = length(addLines);
      proposals.push({...key,deleteLineIds,addLines,beforeLengthMm,afterLengthMm,
        lengthDeltaMm:afterLengthMm-beforeLengthMm,candidateIndex,...(addVias ? {addVias,deleteViaIds} : {}),
        pourRebuildRecommended:addVias?.length ? layers.some(l => pours.has(l)) :
          pours.has(layer) || addLines.some(l => pours.has(l.layer))});
    }
    const clearLine = l => index.clear(l,clearanceMm);
    let previous;
    function tryViaEdit(removed,addLines,addVias,deleteViaIds = []) {
      if (!addLines.every(clearLine)) return false;
      const added = addLines.map(withId), inserted = addVias.map(v => withId({...v,blindRule:null}));
      const trial = {...current,lines:current.lines.filter(l => !removed.includes(l)).concat(added),
        vias:current.vias.filter(v => !deleteViaIds.includes(v.id)).concat(inserted)};
      const t = analyzeTopology(trial,ruleOptions), count = t.nets[0].connectedComponents.length;
      if (count > slices.counts.get(net)) return false;
      const signature = f => JSON.stringify([f.ruleId,f.layer,f.primitiveIds]);
      previous ??= new Set(evaluateRules(current,ruleOptions).findings.map(signature));
      const check = evaluateRules(trial,{...ruleOptions,topologyResult:t});
      if (check.findings.some(f => !previous.has(signature(f)))) return false;
      // Pair-specific clearance rules need the other nets as well.
      const ids = new Set([...added,...inserted].map(p => p.id));
      const all = groups => [...groups].filter(([name]) => name !== net).flatMap(([,rows]) => rows);
      const full = {...model,lines:trial.lines.concat(all(slices.lines)),vias:trial.vias.concat(all(slices.vias))};
      if (evaluateRules(full,ruleOptions).findings.some(f => f.primitiveIds.some(id => ids.has(id)))) return false;
      accept(trial,count,removed,addLines,3,addVias,deleteViaIds);
      return true;
    }
    if (findingRuleId === 'VIA_IN_SMD_PAD') {
      const {padId,viaId} = evidence;
      if (index.removedVias.has(viaId)) { skip('OVERLAPPING_PROPOSAL'); continue; }
      const v = current.vias.find(q => q.id === viaId), pad = current.pads.find(p => p.id === padId);
      if (v?.locked) { skip('LOCKED_VIA'); continue; }
      if (!v || v.viaType !== 0 || v.blindRule || !pad || !layers.includes(layer) || !positive(v.drill) ||
          !(v.diameter > v.drill)) { skip('CLEARANCE_CONFLICT'); continue; }
      const start = center(v), connected = current.lines.filter(l => l.net === net && layers.includes(l.layer) &&
        pointDistance(start,l) <= (v.diameter+l.width)/2+tol);
      const width = connected.length ? Math.min(...connected.map(l => l.width)) :
        model.designRules?.defaultTrackWidthMm?.preferred ?? .254;
      const fan = [...new Set([layer,...connected.map(l => l.layer)])].sort((a,b) => a-b);
      const maxChamfer = ruleOptions?.maxChamferMm ?? .4;
      const bridges = connected.flatMap(l => {
        const q = closestPoint(start,l);
        if (dist(q,start) <= tol) return [];
        if (Math.min(Math.abs(q[0]-start[0]),Math.abs(q[1]-start[1])) > tol && dist(q,start) > maxChamfer) {
          const elbow = [q[0],start[1]];
          return [{net,layer:l.layer,width:l.width,start:q,end:elbow},
            {net,layer:l.layer,width:l.width,start:elbow,end:start}];
        }
        return [{net,layer:l.layer,width:l.width,start:q,end:start}];
      });
      let moved = false;
      for (const end of sites(start,padObstacle(pad).bounds,v.diameter/2+clearanceMm,gridStepMm,2)) {
        const via = {net,x:end[0],y:end[1],drill:v.drill,diameter:v.diameter,viaType:0};
        if (!search.safe(via,v.id)) continue;
        const addLines = [...bridges,...fan.map(layer => ({net,layer,width,start,end}))];
        if (tryViaEdit([],addLines,[via],[v.id])) { moved = true; break; }
      }
      if (!moved) skip('CLEARANCE_CONFLICT');
      continue;
    }
    if (findingRuleId === loopRule) {
      if (overlap) { skip('OVERLAPPING_PROPOSAL'); continue; }
      if (orig.every(l => l.locked)) { skip('LOCKED_LINE'); continue; }
      const result = breakLoop(current,orig,Math.max(1,evidence?.cycleCount ?? 1),slices.counts.get(net),ruleOptions,tol);
      if (result) accept(result.trial,result.count,result.removed,[],1);
      else skip(orig.some(l => l.locked) ? 'LOCKED_LINE' : 'NON_SIMPLE_CHAIN');
      continue;
    }
    const {width} = orig[0];
    if (orig.some(l => l.locked)) { skip('LOCKED_LINE'); continue; }
    if (overlap) { skip('OVERLAPPING_PROPOSAL'); continue; }
    if (findingRuleId === neckRule) {
      const targetWidth = evidence?.referenceTrunkWidthMm;
      if (!positive(targetWidth)) { skip('HETEROGENEOUS_SEGMENTS'); continue; }
      const addLines = orig.map(({start,end}) => ({net,layer,width:targetWidth,start,end}));
      if (!addLines.every(l => index.clear(l,clearanceMm))) { skip('CLEARANCE_CONFLICT'); continue; }
      const added = addLines.map(withId);
      const trial = {...current,lines:current.lines.filter(l => !primitiveIds.includes(l.id))
        .concat(added)};
      const t = analyzeTopology(trial,ruleOptions), count = t.nets[0].connectedComponents.length;
      if (count > slices.counts.get(net)) { skip('NON_SIMPLE_CHAIN'); continue; }
      const check = evaluateRules(trial,{...ruleOptions,topologyResult:t});
      if (check.findings.some(f => f.ruleId === neckRule && f.primitiveIds.some(id => added.some(l => l.id === id)))) {
        skip('STYLE_CONFLICT'); continue;
      }
      accept(trial,count,orig,addLines,1);
      continue;
    }
    if (!positive(width) ||
        orig.some(l => l.net !== net || l.layer !== layer || l.width !== width)) {
      skip('HETEROGENEOUS_SEGMENTS'); continue;
    }
    const ends = endpoints(orig,tol);
    if (!ends) { skip('NON_SIMPLE_CHAIN'); continue; }
    const remaining = current.lines.filter(l => !primitiveIds.includes(l.id));
    const clear = (start,end) => index.clear({net,layer,width,start,end},clearanceMm);
    let best, reason = 'CLEARANCE_CONFLICT', collisionFree = false;
    function* candidates() {
      const simple = paths(ends,chamferMm,tol);
      yield* simple.entries();
      if (reason === 'STYLE_CONFLICT' && !best) yield* paths(ends,0,tol).entries();
      if (collisionFree && (!allowLayerJump || best)) return;
      for (const raw of route(ends,searchMarginMm,gridStepMm,clear,tol)) {
        const shaped = chamferPath(raw,chamferMm,clear,tol);
        if (shaped.length > raw.length) yield [2,shaped];
        if (!best) yield [2,raw];
        if (best) return;
      }
    }
    for (const [i,path] of candidates()) {
      const addLines = path.slice(1).map((end,j) => ({net,layer,width,start:path[j],end}));
      const afterLengthMm = length(addLines);
      if (best && afterLengthMm >= best.afterLengthMm-1e-12) continue;
      if (!addLines.every(l => clear(l.start,l.end))) continue;
      collisionFree = true;
      const added = addLines.map(withId);
      const trial = {...current,lines:remaining.concat(added)};
      const t = analyzeTopology(trial,ruleOptions);
      const count = t.nets[0].connectedComponents.length;
      if (count > slices.counts.get(net)) { reason = 'NON_SIMPLE_CHAIN'; continue; }
      const check = evaluateRules(trial,{...ruleOptions,topologyResult:t});
      if (check.findings.some(f => f.category === 'style' && f.primitiveIds.some(id => added.some(l => l.id === id)))) {
        if (i < 2) reason = 'STYLE_CONFLICT';
        continue;
      }
      best = {trial,count,addLines,afterLengthMm,candidateIndex:i+1};
    }
    if (!best && allowLayerJump && layers.length > 1) {
      for (const {addLines,addVias} of jumps(ends,current,layer,layers,width,viaSizeMm,search,
        clearLine,gridStepMm,searchMarginMm,chamferMm,tol)) {
        if (tryViaEdit(orig,addLines,addVias)) break;
      }
      if (deleted.has(orig[0].id)) continue;
    }
    if (!best) { skip(reason); continue; }
    accept(best.trial,best.count,orig,best.addLines,best.candidateIndex);
  }
  const addVias = proposals.flatMap(p => p.addVias ?? []);
  const viaPatch = addVias.length || index.removedVias.size ?
    {deleteViaIds:[...index.removedVias].sort(),addVias} : {};
  return {schema:'lceda.repair-plan/v1',documentUuid:model.documentUuid,units:'mm',clearanceMm,chamferMm,
    pourRebuildRecommended:proposals.some(p => p.pourRebuildRecommended),
    coverageComplete:topology.coverage.complete,proposals,skipped,
    combinedPatch:{deleteLineIds:[...deleted].sort(),addLines:proposals.flatMap(p => p.addLines),...viaPatch},
    summary:{totalTargetFindings:targets.length,repairableCount:proposals.length,skippedCount:skipped.length,
      totalLengthDeltaMm:proposals.reduce((s,p) => s+p.lengthDeltaMm,0)}};
}
