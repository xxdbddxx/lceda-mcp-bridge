const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const unique = values => [...new Set(values)].sort();
const numeric = values => [...new Set(values)].sort((a,b) => a-b);
const positive = n => Number.isFinite(n) && n > 0;
const layerId = n => Number.isInteger(n) && n > 0;
const layerTable = ids => Array.isArray(ids) && ids.length && [...ids].every(layerId);
const rawKeys = ['arcs','polylines','pours','fills'];
const byId = rows => rows.toSorted((a,b) => compare(a.id,b.id));

const sub = (a,b) => [a[0]-b[0],a[1]-b[1]];
const dot = (a,b) => a[0]*b[0]+a[1]*b[1];
const cross = (a,b) => a[0]*b[1]-a[1]*b[0];
const length = p => Math.hypot(...p);

// Closest point to the origin on [a,b], including zero-length segments.
function closest(a,b) {
  const d = sub(b,a);
  const t = Math.max(0,Math.min(1,-dot(a,d)/(dot(d,d) || 1)));
  return [a[0]+t*d[0],a[1]+t*d[1]];
}

function linesTouch({start:a,end:b,width:w},{start:c,end:d,width:h},tol) {
  const ab = sub(b,a), cd = sub(d,c);
  const ac = sub(c,a), ad = sub(d,a), bc = sub(c,b), bd = sub(d,b);
  if (cross(ab,ac)*cross(ab,ad) < 0 && cross(cd,ac)*cross(cd,bc) < 0) return true;
  return Math.min(length(closest(ac,ad)),length(closest(bc,bd)),
    length(closest(ac,bc)),length(closest(ad,bd))) <= (w+h)/2+tol;
}

function pathNode(paths,filled,width) {
  const edges = [], vertices = [];
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
  for (const points of paths) {
    if (!points?.length) return null;
    const before = edges.length;
    vertices.push(points[0]);
    let start = filled ? points.at(-1) : points[0];
    for (const end of points) {
      const [x,y] = end;
      left = Math.min(left,x); bottom = Math.min(bottom,y);
      right = Math.max(right,x); top = Math.max(top,y);
      if (start[0] !== x || start[1] !== y) edges.push({start,end,width});
      start = end;
    }
    if (edges.length === before) return null;
  }
  const r = width/2;
  return {edges,vertices,filled,box:[left-r,bottom-r,right+r,top+r]};
}

const strokePoints = source => Array.isArray(source) &&
  pathPointsMil(source)?.map(([x,y]) => [x*.0254,y*.0254]);

export function arcPoints({startX,startY,endX,endY,arcAngle}) {
  if (![startX,startY,endX,endY,arcAngle].every(Number.isFinite)) return null;
  return strokePoints([startX,startY,'ARC',arcAngle,endX,endY]);
}

export function padShape(p) {
  const [kind,w,h,round = 0] = p.shapeRawMil;
  const angle = p.rotationDeg*Math.PI/180, c = Math.cos(angle), s = Math.sin(angle);
  const world = ([x,y]) => [p.x+c*x-s*y,p.y+s*x+c*y];
  if (kind === 'POLYGON') {
    if (!Array.isArray(w) || !w.length) return null;
    const rings = (Array.isArray(w[0]) ? w : [w]).map(parseRing);
    if (rings.some(r => !r)) return null;
    let area = 0;
    for (const ring of rings) {
      const origin = ring[0];
      const signed = ring.reduce((sum,q,i) => sum+cross(sub(ring.at(i-1),origin),sub(q,origin)),0)/2;
      if (!signed) return null;
      area += signed;
    }
    return {kind,area:Math.abs(area),...pathNode(rings.map(r => r.map(world)),true,0)};
  }
  if (!positive(w)) return null;
  const rx = w*.0127, ry = h*.0127;
  if (kind === 'CIRCLE') return {radius:rx};
  if (kind === 'NGON' && Number.isInteger(h) && h >= 3 && h <= 64) {
    const step = 2*Math.PI/h;
    const points = Array.from({length:h},(_,i) => world([rx*Math.cos(i*step),rx*Math.sin(i*step)]));
    return {kind,area:h*rx*rx*Math.sin(step)/2,...pathNode([points],true,0)};
  }
  if (!positive(h) || !['RECT','ELLIPSE','OVAL'].includes(kind)) return null;
  if (kind === 'RECT' && (!Number.isFinite(round) || round < 0 || round > 100)) return null;
  return {kind,rx,ry,c,s,cr:kind === 'RECT' ? Math.min(rx,ry)*(round/100) : 0};
}

// Extreme point in direction d. Rotate the direction into pad coordinates,
// then rotate the local contact point back into board coordinates.
function support(p,d) {
  if (p.start) {
    const [x,y] = dot(p.start,d) > dot(p.end,d) ? p.start : p.end;
    const k = p.width/2/length(d);
    return [x+k*d[0],y+k*d[1]];
  }
  const {x,y,c,s,rx,ry,kind,radius} = p;
  if (!kind) {
    const k = radius/length(d);
    return [x+k*d[0],y+k*d[1]];
  }
  const u = c*d[0]+s*d[1], v = c*d[1]-s*d[0];
  let a = rx*Math.sign(u), b = ry*Math.sign(v);
  if (kind === 'OVAL' || p.cr) {
    const r = p.cr || Math.min(rx,ry), n = Math.hypot(u,v);
    if (!n) return [x,y];
    a = (rx-r)*Math.sign(u)+r*u/n;
    b = (ry-r)*Math.sign(v)+r*v/n;
  } else if (kind === 'ELLIPSE') {
    const scale = Math.hypot(rx*u,ry*v);
    a = rx*rx*u/scale;
    b = ry*ry*v/scale;
  }
  return [x+c*a-s*b,y+s*a+c*b];
}

// GJK distance on the Minkowski difference. Each iteration bounds the
// gap between a supporting line and the nearest point of the simplex.
function shapesTouch(a,b,tol) {
  const extreme = d => sub(support(a,d),support(b,[-d[0],-d[1]]));
  let p = extreme([1,0]), q = p, nearest = p;
  for (let i = 0; i < 96; i++) {
    const distance = length(nearest);
    if (distance <= tol) return true;
    const r = extreme([-nearest[0],-nearest[1]]);
    if (dot(nearest,r) > tol*distance) return false;
    const sides = [cross(p,q),cross(q,r),cross(r,p)];
    if (sides.every(n => n >= 0) || sides.every(n => n <= 0)) {
      if (sides.some(n => n !== 0)) return true;
    }
    const pr = closest(p,r), qr = closest(q,r);
    if (length(pr) <= length(qr)) nearest = pr;
    else { p = q; nearest = qr; }
    q = r;
  }
  return false;
}

function appendArc(points,deg,x1,y1) {
  if (!points.length || ![deg,x1,y1].every(Number.isFinite) || !deg || Math.abs(deg) >= 360) return false;
  const [x0,y0] = points.at(-1);
  const dx = x1-x0, dy = y1-y0;
  if (!(Math.hypot(dx,dy) > 0)) return false;
  const theta = deg*Math.PI/180, half = theta/2;
  const cot = Math.abs(deg) === 180 ? 0 : Math.cos(half)/Math.sin(half);
  const cx = (x0+x1)/2-dy*cot/2, cy = (y0+y1)/2+dx*cot/2;
  const r = Math.hypot(x0-cx,y0-cy), a0 = Math.atan2(y0-cy,x0-cx);
  if (!Number.isFinite(r)) return false;
  const steps = Math.max(2,Math.ceil(Math.abs(deg)/15));
  for (let k = 1; k < steps; k++) {
    const a = a0+theta*k/steps;
    const x = cx+r*Math.cos(a), y = cy+r*Math.sin(a);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    points.push([x,y]);
  }
  points.push([x1,y1]);
  return true;
}

export function pathPointsMil(source) {
  const points = [];
  const end = source.length-(source.at(-1) === 'Z' ? 1 : 0);
  for (let i = source[0] === 'M' ? 1 : 0; i < end;) {
    if (source[i] === 'ARC') {
      if (!appendArc(points,source[i+1],source[i+2],source[i+3])) return null;
      i += 4;
      continue;
    }
    if (source[i] === 'L') i++;
    const x = source[i++], y = source[i++];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    points.push([x,y]);
  }
  return points;
}

function parseRing(source) {
  if (!Array.isArray(source)) return null;
  let points;
  if (source[0] === 'R') {
    const [,x,y,w,h,...extra] = source;
    if (![x,y,w,h,x+w,y-h].every(Number.isFinite) || !w || !h || extra.some(v => v !== 0)) return null;
    points = [[x,y],[x+w,y],[x+w,y-h],[x,y-h]];
  } else {
    points = pathPointsMil(source);
    if (!points) return null;
    const axis = points.find(([x,y]) => x !== points[0][0] || y !== points[0][1]);
    if (!axis || !points.some(p => cross(sub(axis,points[0]),sub(p,points[0])) !== 0)) return null;
  }
  return points.map(([x,y]) => [x*0.0254,y*0.0254]);
}

function pourNodes(parts,copper) {
  if (!parts?.length) return null;
  const nodes = [];
  for (const {primitiveId,layer,fills} of parts) {
    if (!copper.has(layer) || !Array.isArray(fills) || !fills.length) return null;
    for (const [i,f] of fills.entries()) {
      if (typeof f?.fill !== 'boolean' || !Array.isArray(f.rings) || !f.rings.length ||
          !Number.isFinite(f.lineWidth ?? 0) || (!f.fill && !positive(f.lineWidth))) return null;
      const width = Math.max(0,f.lineWidth ?? 0)*.0254;
      const node = pathNode(f.rings.map(f.fill ? parseRing : strokePoints),f.fill,width);
      if (!node) return null;
      nodes.push({id:primitiveId+'#'+(f.id || i),layers:[layer],...node});
    }
  }
  return byId(nodes);
}

// Sum signed crossings across all rings so opposite windings cancel in holes.
export function pointInComplexPolygon([x,y],edges) {
  let winding = 0;
  for (const {start:[a,b],end:[c,d]} of edges) {
    if ((b > y) === (d > y)) continue;
    const side = (c-a)*(y-b)-(d-b)*(x-a);
    if (d > b && side > 0) winding++;
    if (d < b && side < 0) winding--;
  }
  return winding !== 0;
}

function overlaps([a,b,c,d],[x,y,u,v],tol) {
  return x <= c+tol && y <= d+tol && a <= u+tol && b <= v+tol;
}

function touches(a,b,tol) {
  if (!a.edges && !b.edges) return a.start && b.start ? linesTouch(a,b,tol) : shapesTouch(a,b,tol);
  if (!a.edges) return touches(b,a,tol);
  if (b.edges) {
    if (b.filled && a.vertices.some(p => pointInComplexPolygon(p,b.edges)) ||
        a.filled && b.vertices.some(p => pointInComplexPolygon(p,a.edges))) return true;
    return a.edges.some(e => {
      const box = bounds(e);
      return overlaps(box,b.box,tol) && b.edges.some(f => overlaps(box,bounds(f),tol) && linesTouch(e,f,tol));
    });
  }
  const box = bounds(b);
  return a.filled && pointInComplexPolygon(b.start ?? [b.x,b.y],a.edges) ||
    a.edges.some(e => overlaps(bounds(e),box,tol) && touches(e,b,tol));
}

function bounds(p) {
  if (p.box) return p.box;
  if (p.start) {
    const [x,y] = p.start, [u,v] = p.end;
    const r = p.width/2;
    return [Math.min(x,u)-r,Math.min(y,v)-r,Math.max(x,u)+r,Math.max(y,v)+r];
  }
  const r = p.radius ?? Math.hypot(p.rx,p.ry);
  return [p.x-r,p.y-r,p.x+r,p.y+r];
}

function components(nodes,tolerance) {
  const parent = nodes.map((_,i) => i);
  function root(i) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  const boxes = nodes.map(bounds);
  for (const [i,a] of nodes.entries()) {
    for (let j = 0; j < i; j++) {
      if (!overlaps(boxes[i],boxes[j],tolerance)) continue;
      const b = nodes[j];
      if (!a.layers.some(layer => b.layers.includes(layer)) || root(i) === root(j)) continue;
      if (touches(a,b,tolerance)) {
        parent[root(i)] = root(j);
      }
    }
  }
  const groups = Map.groupBy(nodes,(_,i) => root(i));
  return [...groups.values()].map(group => ({
    nodeIds:group.map(p => p.id).sort(), layers:numeric(group.flatMap(p => p.layers)),
  })).sort((a,b) => compare(a.nodeIds[0],b.nodeIds[0]))
    .map((group,i) => ({id:'cc-'+(i+1),...group}));
}

function validate(model) {
  const point = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
  const position = p => Number.isFinite(p.x) && Number.isFinite(p.y);
  const hasId = p => typeof p?.id === 'string' && p.id.length > 0;
  if (model?.schema !== 'lceda.board/v1' || !layerId(model.copperLayers) ||
      (model.copperLayerIds !== undefined && !layerTable(model.copperLayerIds)) ||
      !['nets','undeclaredNets'].every(k => Array.isArray(model[k]) && model[k].every(n => typeof n === 'string')) ||
      !['components','pads','lines','vias'].every(k => Array.isArray(model[k]) && model[k].every(hasId)) ||
      ![...rawKeys,'regions'].every(k => Array.isArray(model.rawMil?.[k]) &&
        model.rawMil[k].every(p => typeof p?.primitiveId === 'string')) ||
      !model.components.every(c => typeof c.designator === 'string') ||
      !model.pads.every(p => position(p) && layerId(p.layer) && Number.isFinite(p.rotationDeg) &&
        Array.isArray(p.shapeRawMil) && 'componentId' in p) ||
      !model.lines.every(l => layerId(l.layer) && positive(l.width) && point(l.start) && point(l.end)) ||
      !model.vias.every(v => position(v) && positive(v.diameter) && 'viaType' in v && 'blindRule' in v)) {
    throw Error('INVALID_BOARD_MODEL');
  }
  const names = new Set(model.nets);
  for (const rows of [model.pads,model.lines,model.vias]) {
    if (rows.some(p => p.net !== null && p.net !== '' && !names.has(p.net))) throw Error('INVALID_BOARD_MODEL');
  }
}

export function orderedCopperLayers(model,ids) {
  const physical = model.stackup?.layers.filter(l => l.kind === 'copper')
    .toSorted((a,b) => a.zIndex-b.zIndex || a.layerId-b.layerId).map(l => l.layerId);
  if (physical) return physical.filter(id => ids.includes(id));
  return numeric(ids).sort((a,b) => (a === 2)-(b === 2));
}

export function viaCopperLayers(via,ordered,spans) {
  if (via.viaType !== 1 && !via.blindRule) return ordered;
  const pair = via.blindRule && spans?.[via.blindRule];
  if (!Array.isArray(pair) || pair.length !== 2) return [];
  const [a,b] = pair.map(id => ordered.indexOf(id));
  return a < 0 || b < 0 || a === b ? [] : ordered.slice(Math.min(a,b),Math.max(a,b)+1);
}

export function analyzeTopology(model, options = {}) {
  validate(model);
  const stackIds = model.stackup?.layers.filter(l => l.kind === 'copper').map(l => l.layerId);
  const {copperLayerIds:ids = model.copperLayerIds ?? (stackIds?.length ? stackIds : undefined),multiLayerId = 12,toleranceMm = 1e-4} = options;
  const native = ids !== undefined;
  if ((native && !layerTable(ids)) ||
      !layerId(multiLayerId) || !Number.isFinite(toleranceMm) || toleranceMm < 0) {
    throw new Error('INVALID_TOPOLOGY_OPTIONS');
  }
  const copperLayerIds = native ? numeric(ids) :
    Array.from({length:model.copperLayers},(_,i) => i < 2 ? i+1 : i+13);
  const layerSource = native ? 'native-layer-table' : 'inferred-from-copperLayers';
  const copper = new Set(copperLayerIds);
  const ordered = orderedCopperLayers(model,copperLayerIds);
  const undeclared = new Set(model.undeclaredNets);
  const index = new Map([...model.nets].sort().map(name => [name,{
    name, declared:!undeclared.has(name), componentIds:[], padIds:[], standalonePadIds:[],
    lineIds:[], viaIds:[], opaqueIds:{arcs:[],polylines:[],pours:[],fills:[],pads:[],vias:[]},
    unknownReasons:[], nodes:[],
  }]));
  const anomalies = {duplicateDesignators:[],standalonePadIds:[],unassignedPads:[],
    unassignedVias:[],unassignedLines:[],nonCopperLines:[],nonCopperPads:[]};
  const parts = Map.groupBy(model.components,c => c.designator);
  for (const designator of [...parts.keys()].sort()) {
    const group = parts.get(designator);
    if (designator && group.length > 1) {
      anomalies.duplicateDesignators.push({designator,componentIds:group.map(c => c.id).sort()});
    }
  }
  const opaquePrimitives = [];
  function opaque(kind,id,net,layer,reason) {
    opaquePrimitives.push({kind,id,net,layer,reason});
    const row = index.get(net);
    if (row) {
      row.opaqueIds[kind+'s'].push(id);
      row.unknownReasons.push(reason);
    }
  }
  for (const p of byId(model.pads)) {
    const {id,net,layer,componentId} = p;
    if (!copper.has(layer) && layer !== multiLayerId) {
      anomalies.nonCopperPads.push({id,layer,net});
      continue;
    }
    const row = index.get(net);
    if (!net) anomalies.unassignedPads.push(id);
    row?.padIds.push(id);
    if (componentId === null) {
      anomalies.standalonePadIds.push(id);
      row?.standalonePadIds.push(id);
    } else row?.componentIds.push(componentId);
    const shape = padShape(p);
    if (!shape) opaque('pad',id,net,layer,'COMPLEX_PAD_SHAPE');
    row?.nodes.push({id,x:p.x,y:p.y,...(shape ?? {radius:0}),
      layers:layer === multiLayerId ? copperLayerIds : [layer]});
  }
  for (const v of byId(model.vias)) {
    const {id,net} = v;
    if (!net) anomalies.unassignedVias.push(id);
    const row = index.get(net);
    row?.viaIds.push(id);
    const layers = viaCopperLayers(v,ordered,model.designRules?.blindViaSpans);
    if (!layers.length) opaque('via',id,net,null,model.designRules || model.stackup ?
      'BLIND_OR_BURIED_VIA_SPAN_UNKNOWN' : 'BLIND_VIA_SPAN_UNKNOWN');
    row?.nodes.push({id,x:v.x,y:v.y,radius:v.diameter/2,layers});
  }
  for (const line of byId(model.lines)) {
    const {id,net,layer} = line;
    if (!copper.has(layer)) anomalies.nonCopperLines.push({id,layer,net});
    else if (!net) anomalies.unassignedLines.push(id);
    else {
      const row = index.get(net);
      row.lineIds.push(id);
      row.nodes.push({...line,layers:[layer]});
    }
  }
  const poured = Map.groupBy(model.pouredMil ?? [],p => p.pourPrimitiveId);
  for (const key of rawKeys) {
    for (const p of model.rawMil[key].toSorted((a,b) => compare(a.primitiveId,b.primitiveId))) {
      const layer = Number.isInteger(p.layer) ? p.layer : null;
      if ((key === 'polylines' || key === 'arcs') && layer !== null && !copper.has(layer)) continue;
      const net = typeof p.net === 'string' && p.net ? p.net : null;
      if (key === 'arcs' && copper.has(layer) && net?.trim() && index.has(net) && positive(p.lineWidth)) {
        const points = arcPoints(p);
        if (points) {
          index.get(net).nodes.push({id:p.primitiveId,layers:[layer],...pathNode([points],false,p.lineWidth*.0254)});
          continue;
        }
      }
      if (key === 'pours' && net?.trim() && index.has(net)) {
        const nodes = pourNodes(poured.get(p.primitiveId),copper);
        if (nodes) {
          for (const node of nodes) index.get(net).nodes.push(node);
          continue;
        }
      }
      opaque(key.slice(0,-1),p.primitiveId,net,layer,'UNPARSED_'+key.toUpperCase());
    }
  }
  opaquePrimitives.sort((a,b) => compare(a.kind,b.kind) || compare(a.id,b.id));
  const reasons = opaquePrimitives.map(p => p.reason);
  if (!native) reasons.push('INFERRED_COPPER_LAYERS');
  if (anomalies.nonCopperLines.length) reasons.push('NON_COPPER_LINES_EXCLUDED');
  if (anomalies.nonCopperPads.length) reasons.push('NON_COPPER_PADS_EXCLUDED');
  const coverage = {opaquePrimitives,unknownReasons:unique(reasons),complete:!reasons.length};

  const nets = [...index.values()].map(({nodes,...row}) => {
    row.componentIds = unique(row.componentIds);
    row.unknownReasons = unique(row.unknownReasons);
    const connectedComponents = components(nodes,toleranceMm);
    const knownGeometryConnected = nodes.length < 2 ? null : connectedComponents.length === 1;
    const status = row.unknownReasons.length ? 'unknown' : !nodes.length ? 'empty' :
      nodes.length === 1 ? 'single_node' : knownGeometryConnected ? 'connected' : 'disconnected';
    return {...row,connectedComponents,knownGeometryConnected,status};
  });
  const count = status => nets.filter(n => n.status === status).length;
  const summary = {netCount:nets.length,connectedNets:count('connected'),
    disconnectedNets:count('disconnected'),unknownNets:count('unknown'),
    emptyNets:count('empty'),singleNodeNets:count('single_node')};
  summary.canClaimFullyConnected = coverage.complete && !summary.disconnectedNets && !summary.unknownNets;
  return {schema:'lceda.topology/v1',documentUuid:model.documentUuid,units:'mm',
    copperLayerIds,layerSource,anomalies,coverage,nets,summary};
}
