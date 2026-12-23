import { boardModel } from './board.mjs';

const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const string = s => typeof s === 'string' && s.length > 0;

export function parseEprj3Log(text) {
  const docs = new Map();
  let current, client;
  const lines = text.replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/);
  // The official PCB1 sample omits the final terminator on its last tombstone.
  if (lines.at(-1).endsWith('}||')) lines[lines.length-1] += '|';
  for (const [i,line] of lines.entries()) {
    if (!line.trim()) continue;
    const invalid = () => { throw Error('INVALID_EPRJ3_LINE '+(i+1)); };
    // A quoted id or payload may itself contain ||.
    const match = line.match(/^(\{(?:[^"\\]|\\.|"(?:[^"\\]|\\.)*")*?\})\|\|(.*)\|$/);
    if (!match) invalid();
    let header, payload;
    try {
      header = JSON.parse(match[1]);
      payload = match[2] === '' ? null : JSON.parse(match[2]);
    } catch { invalid(); }
    const {type,id,ticket} = header;
    if (!string(type) || (match[2] && (!payload || typeof payload !== 'object' || Array.isArray(payload)))) invalid();
    if (type === 'DOCHEAD') {
      const {uuid,docType} = payload ?? {};
      client = payload?.client ?? '';
      if (!string(uuid) || !string(docType) || typeof client !== 'string') invalid();
      current = docs.get(uuid) ?? {uuid,docType,records:new Map()};
      if (current.docType !== docType) invalid();
      docs.set(uuid,current);
    } else if (type === 'DELETE_DOC') {
      const uuid = payload?.uuid ?? current?.uuid;
      if (!string(uuid)) invalid();
      docs.delete(uuid);
      if (current?.uuid === uuid) current = undefined;
    } else {
      if (!current || !string(id) || !Number.isSafeInteger(ticket)) invalid();
      const key = JSON.stringify([type,id]);
      const old = current.records.get(key);
      if (!old || ticket > old.ticket || (ticket === old.ticket && client >= old.client))
        current.records.set(key,{type,id,ticket,client,payload});
    }
  }
  const documents = [...docs.values()].sort((a,b) => cmp(a.docType,b.docType) || cmp(a.uuid,b.uuid))
    .map(({uuid,docType,records}) => {
      const live = [...records.values()].filter(r => r.payload)
        .sort((a,b) => cmp(a.type,b.type) || cmp(a.id,b.id));
      return {docType,uuid,liveCount:live.length,deletedCount:records.size-live.length,
        recordsByType:Object.groupBy(live,r => r.type)};
    });
  return {schema:'lceda.eprj3-log/v1',documents};
}

const tuple = id => id.startsWith('[') ? JSON.parse(id) : [];
const netOf = p => p.netName ?? p.net ?? '';
const base = (primitiveId,p) => ({primitiveId,net:netOf(p),layer:p.layerId,primitiveLock:p.locked ?? false});
const tenth = n => Math.round(n*10)/10;

function pad(id,p) {
  const {defaultPad:s,hole:h} = p;
  const shape = [s.padType,tenth(s.width),tenth(s.height)];
  if (s.padType === 'RECT') shape.push(s.radius ?? 0);
  return {...base(id,p),net:netOf(p) || null,padNumber:String(p.num ?? ''),
    x:tenth(p.centerX),y:tenth(p.centerY),rotation:p.padAngle ?? 0,pad:shape,
    hole:!h ? null : h.holeType === 'ROUND' ? ['ROUND',h.width] : [h.holeType,h.width,h.height]};
}

function placements(rows,documents) {
  const footprints = new Map(documents.filter(d => d.docType === 'FOOTPRINT').map(d => [d.uuid,d.recordsByType.PAD ?? []]));
  const attrs = new Map(), bindings = new Map(), owners = new Map();
  for (const {payload:p} of rows.ATTR ?? []) {
    if (!attrs.has(p.parentId)) attrs.set(p.parentId,new Map());
    attrs.get(p.parentId).set(p.key,p.value);
  }
  for (const {id,payload} of rows.PAD_NET ?? []) {
    const [,owner,,local] = tuple(id);
    bindings.set(owner+local,payload.padNet);
  }
  const components = (rows.COMPONENT ?? []).map(({id,payload:p}) => {
    const pinsRawMil = [];
    owners.set(id,pinsRawMil);
    return {primitiveId:id,designator:attrs.get(id)?.get('Designator') ?? '',layer:p.layerId,
      xMm:p.x*0.0254,yMm:p.y*0.0254,rotation:p.angle ?? 0,locked:p.locked ?? false,pinsRawMil};
  });
  const pads = (rows.PAD ?? []).map(({id,payload:p}) => {
    const owner = p.componentId || p.parentId;
    if (owner) {
      if (!owners.has(owner)) throw Error('MISSING_PAD_OWNER');
      owners.get(owner).push({primitiveId:id});
    }
    return pad(id,p);
  });
  const explicit = new Set(pads.map(p => p.primitiveId));
  // Instantiate only pads of an explicitly referenced footprint, in board coordinates.
  for (const {id,payload:c} of rows.COMPONENT ?? []) {
    const ref = attrs.get(id)?.get('Footprint');
    if (!ref) continue;
    if (!footprints.has(ref)) throw Error('MISSING_FOOTPRINT');
    const angle = c.angle ?? 0, rad = angle*Math.PI/180, bottom = c.layerId === 2;
    for (const {id:local,payload:p} of footprints.get(ref)) {
      const key = id+local;
      if (explicit.has(key)) continue;
      const x = bottom ? -p.centerX : p.centerX, y = p.centerY;
      pads.push(pad(key,{...p,netName:bindings.get(key) ?? '',
        layerId:bottom && [1,2].includes(p.layerId) ? 3-p.layerId : p.layerId,
        centerX:c.x+x*Math.cos(rad)-y*Math.sin(rad),centerY:c.y+x*Math.sin(rad)+y*Math.cos(rad),
        padAngle:(angle+(bottom ? -1 : 1)*(p.padAngle ?? 0)+360)%360}));
      owners.get(id).push({primitiveId:key});
    }
  }
  return {components,pads};
}

export function parseEpcb2ToBoard(text,{documentUuid} = {}) {
  const {documents} = parseEprj3Log(text);
  const boards = documents.filter(d => d.docType === 'PCB' && (documentUuid === undefined || d.uuid === documentUuid));
  if (!boards.length) throw Error('PCB_DOCUMENT_NOT_FOUND');
  if (boards.length > 1) throw Error('MULTIPLE_PCB_DOCUMENTS');
  const {uuid,recordsByType:r,liveCount,deletedCount} = boards[0];
  const copperLayerIds = [...new Set((r.LAYER ?? []).map(row => row.payload)
    .filter(p => p.use === true && /^(TOP|BOTTOM|SIGNAL|PLANE|COPPER|INNER(?:_.*)?)$/.test(p.layerType))
    .map(p => p.layerId))].sort((a,b) => a-b);
  if (!copperLayerIds.length) throw Error('NO_ACTIVE_COPPER_LAYERS');
  const {components,pads} = placements(r,documents);
  const lines = (r.LINE ?? []).map(({id,payload:p}) => ({...p,...base(id,p),lineWidth:p.width}));
  const vias = (r.VIA ?? []).map(({id,payload:p}) => ({...base(id,p),x:p.centerX,y:p.centerY,
    diameter:p.viaDiameter,holeDiameter:p.holeDiameter,designRuleBlindViaName:p.ruleName || undefined,
    viaType:({NORMAL:0,SUTURE:1,BLIND:2})[p.viaType] ?? p.viaType}));
  const board = {rawUnits:'mil',copperLayers:copperLayerIds.length,copperLayerIds,lines,vias,pads};
  for (const [type,key] of Object.entries({ARC:'arcs',POLY:'polylines',POUR:'pours',FILL:'fills',REGION:'regions'})) {
    board[key] = (r[type] ?? []).map(({id,payload:p}) => ({...p,...base(id,p),net:netOf(p) || null,
      ...(p.width != null && {lineWidth:p.width}),
      ...(type === 'POLY' && {polygon:{polygon:p.path}}),
      ...(type === 'POUR' && {complexPolygon:{polygon:p.path.length === 1 ? p.path[0] : p.path},
        pourName:p.name,pourPriority:p.order,preserveSilos:p.keepIsland,pourFillMethod:p.pourType?.pourType?.toLowerCase()})}));
  }
  const nets = (r.NET ?? []).map(({id,payload:p}) => tuple(id)[1] ?? netOf(p));
  return {schema:'lceda.eprj3-board/v1',source:'eprj3-offline-log',documentUuid:uuid,
    stats:{totalDocuments:documents.length,liveRecords:liveCount,deletedRecords:deletedCount},
    model:boardModel({documentUuid:uuid,nets,components,board})};
}
