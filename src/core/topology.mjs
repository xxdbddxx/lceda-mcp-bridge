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

function linesTouch({start:a,end:b},{start:c,end:d},tol) {
  const ab = sub(b,a), cd = sub(d,c);
  const ac = sub(c,a), ad = sub(d,a), bc = sub(c,b), bd = sub(d,b);
  if (cross(ab,ac)*cross(ab,ad) < 0 && cross(cd,ac)*cross(cd,bc) < 0) return true;
  return Math.min(length(closest(ac,ad)),length(closest(bc,bd)),
    length(closest(ac,bc)),length(closest(ad,bd))) <= tol;
}

function padShape(p) {
  const [kind,w,h] = p.shapeRawMil;
  if (!positive(w)) return null;
  if (kind === 'CIRCLE') return {radius:w*0.0254/2};
  if (!positive(h) || !['RECT','ELLIPSE','OVAL'].includes(kind)) return null;
  const angle = p.rotationDeg*Math.PI/180;
  return {kind,rx:w*0.0254/2,ry:h*0.0254/2,c:Math.cos(angle),s:Math.sin(angle)};
}

// Extreme point in direction d. Rotate the direction into pad coordinates,
// then rotate the local contact point back into board coordinates.
function support(p,d) {
  if (p.start) return dot(p.start,d) > dot(p.end,d) ? p.start : p.end;
  const {x,y,c,s,rx,ry,kind,radius} = p;
  if (!kind) {
    const k = radius/length(d);
    return [x+k*d[0],y+k*d[1]];
  }
  const u = c*d[0]+s*d[1], v = c*d[1]-s*d[0];
  let a = rx*Math.sign(u), b = ry*Math.sign(v);
  if (kind !== 'RECT') {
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

function bounds(p) {
  if (p.start) {
    const [x,y] = p.start, [u,v] = p.end;
    return [Math.min(x,u),Math.min(y,v),Math.max(x,u),Math.max(y,v)];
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
    const [left,bottom,right,top] = boxes[i];
    for (let j = 0; j < i; j++) {
      const [x,y,u,v] = boxes[j];
      if (x > right+tolerance || y > top+tolerance || left > u+tolerance || bottom > v+tolerance) continue;
      const b = nodes[j];
      if (!a.layers.some(layer => b.layers.includes(layer)) || root(i) === root(j)) continue;
      if (a.start && b.start ? linesTouch(a,b,tolerance) : shapesTouch(a,b,tolerance)) {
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
      !model.lines.every(l => layerId(l.layer) && point(l.start) && point(l.end)) ||
      !model.vias.every(v => position(v) && positive(v.diameter) && 'viaType' in v && 'blindRule' in v)) {
    throw Error('INVALID_BOARD_MODEL');
  }
  const names = new Set(model.nets);
  for (const rows of [model.pads,model.lines,model.vias]) {
    if (rows.some(p => p.net !== null && p.net !== '' && !names.has(p.net))) throw Error('INVALID_BOARD_MODEL');
  }
}

export function analyzeTopology(model, options = {}) {
  validate(model);
  const {copperLayerIds:ids = model.copperLayerIds,multiLayerId = 12,toleranceMm = 1e-4} = options;
  const native = ids !== undefined;
  if ((native && !layerTable(ids)) ||
      !layerId(multiLayerId) || !Number.isFinite(toleranceMm) || toleranceMm < 0) {
    throw new Error('INVALID_TOPOLOGY_OPTIONS');
  }
  const copperLayerIds = native ? numeric(ids) :
    Array.from({length:model.copperLayers},(_,i) => i < 2 ? i+1 : i+13);
  const layerSource = native ? 'native-layer-table' : 'inferred-from-copperLayers';
  const copper = new Set(copperLayerIds);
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
    const through = v.viaType === 0 && v.blindRule === null;
    if (!through) opaque('via',id,net,null,'BLIND_VIA_SPAN_UNKNOWN');
    row?.nodes.push({id,x:v.x,y:v.y,radius:v.diameter/2,layers:through ? copperLayerIds : []});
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
  for (const key of rawKeys) {
    for (const p of model.rawMil[key].toSorted((a,b) => compare(a.primitiveId,b.primitiveId))) {
      const layer = Number.isInteger(p.layer) ? p.layer : null;
      if (key === 'polylines' && layer !== null && !copper.has(layer)) continue;
      const net = typeof p.net === 'string' && p.net ? p.net : null;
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
