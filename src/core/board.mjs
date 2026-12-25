import { z } from 'zod';
import { geometry } from './geometry.mjs';

const id = z.string().min(1);
const number = z.number().finite();
const layer = number.int().positive();
const primitive = z.object({ primitiveId: id });
const component = primitive.extend({
  designator: z.string(), layer, xMm: number, yMm: number, rotation: number,
  locked: z.boolean(), pinsRawMil: z.array(primitive),
});
const pad = primitive.extend({
  net: z.string().nullable(), layer, x: number, y: number, padNumber: z.string(),
  rotation: number, primitiveLock: z.boolean(), pad: z.array(z.unknown()).min(1),
  hole: z.array(z.unknown()).nullable().optional(),
});
const opaque = z.array(primitive.passthrough());
const snapshot = z.object({
  documentUuid: id, nets: z.array(z.string()), components: z.array(component),
  board: geometry.extend({
    componentValues:z.record(z.string(),z.string()).optional(),
    attributes:opaque.optional(),silkscreen:z.array(z.object({id}).passthrough()).optional(),
    stackup:z.object({unit:z.enum(['mil','mm','um']),layers:z.array(z.object({
      layerId:layer,zIndex:number,kind:z.string(),
    }).passthrough())}).passthrough().nullish(),
    designRules:z.unknown(),designRulesRaw:z.unknown(),
    copperLayerIds:z.array(layer).min(1).optional(),
    lines: z.array(geometry.shape.lines.element.merge(primitive).extend({layer})),
    vias: z.array(geometry.shape.vias.element.merge(primitive)),
    pads: z.array(pad), arcs: opaque, polylines: opaque,
    poured:z.array(primitive.extend({pourPrimitiveId:id,layer,fills:z.array(z.unknown())})).optional(),
    pours: opaque, fills: opaque, regions: opaque,
  }),
});
const mm = value => number.parse(value * 0.0254);
const sortIds = rows => rows.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const fields = p => ({id:p.primitiveId, net:p.net, locked:p.primitiveLock});

const factor = unit => unit === 'mil' ? .0254 : unit === 'um' ? .001 : 1;
const positive = n => Number.isFinite(n) && n > 0;
const sorted = o => Object.fromEntries(Object.keys(o).sort().map(k => [k,o[k]]));

function normalizeStack(stack) {
  const scale = factor(stack.unit);
  const layers = stack.layers.map(l => ({
    layerId:l.layerId,layerName:l.layerName ?? null,layerType:l.layerType ?? null,kind:l.kind,
    material:l.material ?? null,thicknessMm:number.parse(l.thicknessMm ?? (l.thickness ?? 0)*scale),
    permittivity:l.permittivity ?? null,lossTangent:l.lossTangent ?? null,zIndex:l.zIndex,
  })).sort((a,b) => a.zIndex-b.zIndex || a.layerId-b.layerId);
  const totalThicknessMm = stack.totalThicknessMm ?? (stack.totalThickness == null ?
    layers.reduce((sum,l) => sum+Math.max(0,l.thicknessMm),0) : stack.totalThickness*scale);
  return {unit:'mm',totalThicknessMm:number.parse(totalThicknessMm),layers};
}

function normalizeRules(raw) {
  const config = raw.ruleConfig ?? raw;
  const {Spacing = {},Physics = {}} = config.config ?? {};
  const safe = Spacing['Safe Spacing'], tracks = Physics.Track, vias = Physics['Via Size'];
  const defaults = group => Object.keys(group ?? {}).sort().map(k => group[k]).find(r => r?.isSetDefault);
  const value = (r,n) => positive(n) ? n*factor(r?.unit ?? config.unit) : null;
  function gap(r) {
    const matrix = r?.tables?.[1]?.content ?? [];
    const first = matrix[0]?.[0];
    return value(r,positive(first) ? first : matrix.slice(0,4).flat().filter(positive).sort((a,b) => a-b)[0]);
  }
  function width(r) {
    const t = r?.form?.data?.[1];
    return t ? {min:value(r,t.minValue),preferred:value(r,t.defaultValue),max:value(r,t.maxValue)} : null;
  }
  function size(r) {
    if (!r?.form) return null;
    const result = {};
    for (const suffix of ['Min','Default','Max']) {
      result['drill'+suffix] = value(r,r.form['viaInnerdiameter'+suffix]);
      result['diameter'+suffix] = value(r,r.form['viaOuterdiameter'+suffix]);
    }
    return result;
  }
  const other = defaults(Spacing['Other Spacing']);
  const defaultClearanceMm = positive(raw.defaultClearanceMm) ? raw.defaultClearanceMm : gap(defaults(safe));
  const defaultTrackWidthMm = raw.defaultTrackWidthMm ?? width(defaults(tracks));
  const gaps = Object.assign(Object.create(null),raw.netClearancesMm);
  const widths = Object.assign(Object.create(null),raw.netTrackWidthsMm);
  const spans = Object.create(null), pairs = Object.create(null), bindings = Object.assign(Object.create(null),raw.netViaRules);
  function span(name,a,b) {
    if (typeof name === 'string' && name && [a,b].every(n => Number.isSafeInteger(n) && n > 0) && a !== b) spans[name] = [a,b];
  }
  for (const [name,pair] of Object.entries(raw.blindViaSpans ?? {}))
    if (Array.isArray(pair) && pair.length === 2) span(name,...pair);
  for (const rule of Object.values(sorted(Physics['Blind/Buried Via'] ?? {}))) {
    for (const row of Object.values(rule.table?.content ?? rule.table ?? {}))
      span(row.name ?? row.ruleName,row.startLayer ?? row.startLayerId ?? row.beginLayer,row.endLayer ?? row.endLayerId);
  }
  const fields = {SAFE:'Safe Spacing',TRACK:'Track',RADIUS:'Via Size',BLIND:'Blind/Buried Via'};
  function selection(row,key) {
    const name = row?.[fields[key]] ?? row?.[key];
    return typeof name === 'string' && name && name !== 'default' ? name : undefined;
  }
  const members = new Map();
  for (const group of raw.netRules ?? []) if (group.type === 'netClass')
    for (const item of group.sub ?? []) {
      const net = typeof item === 'string' ? {name:item} : item;
      members.set(net.name,{...net,inherited:group});
    }
  for (const net of raw.netRules ?? []) if (net.type === 'net') {
    const prev = members.get(net.name);
    members.set(net.name,{...net,inherited:prev ?? net.inherited});
  }
  for (const [net,row] of members) {
    if (!net) continue;
    const pick = key => selection(row,key) ?? selection(row.inherited,key) ?? selection(row.inherited?.inherited,key);
    const clearance = gap(safe?.[pick('SAFE')]), track = width(tracks?.[pick('TRACK')]);
    if (clearance && clearance !== defaultClearanceMm) gaps[net] = clearance;
    if (track) widths[net] = track;
    const via = size(vias?.[pick('RADIUS')]), blind = pick('BLIND');
    if (via || blind) bindings[net] = {...(via && {viaMm:via}),...(blind && {blindRule:blind})};
  }
  for (const [key,row] of Object.entries(raw.netByNetRules?.['Safe Spacing'] ?? raw.netPairClearancesMm ?? {})) {
    let nets = row?.nets ?? [row?.netA ?? row?.net1,row?.netB ?? row?.net2];
    if (key.startsWith('[')) {
      try { nets = JSON.parse(key); } catch { continue; }
    }
    const rule = row?.ruleName ?? row?.['Safe Spacing'] ?? row?.name ?? row;
    const n = row?.clearanceMm ?? (positive(rule) ? rule : gap(safe?.[rule]));
    if (positive(n) && Array.isArray(nets) && nets.length === 2 && nets.every(s => typeof s === 'string' && s))
      pairs[JSON.stringify(nets.toSorted())] = n;
  }
  return {name:config.name ?? null,defaultClearanceMm,
    defaultDrillClearanceMm:positive(raw.defaultDrillClearanceMm) ? raw.defaultDrillClearanceMm : value(other,other?.form?.hole2Hole),
    defaultTrackWidthMm,defaultViaMm:raw.defaultViaMm ?? size(defaults(vias)),
    netClearancesMm:sorted(gaps),netTrackWidthsMm:sorted(widths),blindViaSpans:sorted(spans),
    ...(Object.keys(pairs).length && {netPairClearancesMm:sorted(pairs)}),
    ...(Object.keys(bindings).length && {netViaRules:sorted(bindings)})};
}

export function boardModel(input) {
  const { documentUuid, nets, components, board } = snapshot.parse(input);
  const valueMap = new Map(Object.entries(board.componentValues ?? {}));
  const designators = new Map(components.map(c => [c.primitiveId,c.designator]));
  const owners = new Map();
  const ids = new Set();
  const check = (obj,seen = ids) => {
    if (seen.has(obj.primitiveId)) throw Error('DUPLICATE_PRIMITIVE_ID');
    seen.add(obj.primitiveId);
  };
  const parts = components.map(c => {
    check(c);
    const padIds = c.pinsRawMil.map(p => {
      if (owners.has(p.primitiveId)) throw Error('MULTIPLE_PAD_OWNERS');
      owners.set(p.primitiveId, c.primitiveId);
      return p.primitiveId;
    }).sort();
    // Extension component positions are already in mm.
    return { id:c.primitiveId, designator:c.designator, layer:c.layer, locked:c.locked,
      x:c.xMm, y:c.yMm, rotationDeg:c.rotation, padIds };
  });
  const pads = board.pads.map(p => {
    check(p);
    const componentId = owners.get(p.primitiveId) ?? null;
    owners.delete(p.primitiveId);
    return { ...fields(p), layer:p.layer, componentId, number:p.padNumber,
      x:mm(p.x), y:mm(p.y), rotationDeg:p.rotation, shapeRawMil:p.pad, holeRawMil:p.hole ?? null };
  });
  if (owners.size) throw Error('MISSING_COMPONENT_PAD');
  const lines = board.lines.map(l => {
    check(l);
    return { ...fields(l), layer:l.layer, width:mm(l.lineWidth),
      start:[mm(l.startX),mm(l.startY)], end:[mm(l.endX),mm(l.endY)] };
  });
  const vias = board.vias.map(v => {
    check(v);
    return { ...fields(v), x:mm(v.x), y:mm(v.y), diameter:mm(v.diameter),
      drill:mm(v.holeDiameter), viaType:v.viaType, blindRule:v.designRuleBlindViaName ?? null };
  });
  const labels = new Map();
  for (const p of board.attributes ?? []) {
    if (p.key === 'Value' && typeof p.value === 'string' && p.value.trim()) {
      const ref = designators.get(p.parentPrimitiveId);
      if (ref?.trim() && !valueMap.has(ref)) valueMap.set(ref,p.value);
    }
    const a = {id:p.primitiveId,componentId:p.parentPrimitiveId ?? null,layer:p.layer ?? null,
      key:p.key,text:String(p.value ?? ''),visible:p.valueVisible === true,x:mm(p.x ?? 0),y:mm(p.y ?? 0),
      fontSizeMm:mm(p.fontSize ?? 32),lineWidthMm:mm(p.lineWidth ?? 5),alignMode:p.alignMode ?? 3,
      rotationDeg:p.rotation ?? 0,mirror:p.mirror === true,locked:p.primitiveLock === true};
    if (!labels.has(a.id) || !a.visible) labels.set(a.id,a);
  }
  const values = [...valueMap].filter(([,v]) => v.trim()).sort(([a],[b]) => a<b ? -1 : 1);
  for (const a of board.silkscreen ?? []) if (!labels.has(a.id)) labels.set(a.id,a);
  const rawMil = {};
  for (const key of ['arcs','polylines','pours','fills','regions']) {
    board[key].forEach(obj => check(obj));
    rawMil[key] = board[key].sort((a,b) => a.primitiveId < b.primitiveId ? -1 : 1);
  }
  const pouredIds = new Set();
  board.poured?.forEach(obj => check(obj,pouredIds));
  board.poured?.sort((a,b) => a.primitiveId < b.primitiveId ? -1 : 1);
  const declared = new Set(nets.filter(Boolean));
  const observed = new Set([...lines,...vias,...pads,...Object.values(rawMil).flat()]
    .map(o => o.net).filter(n => typeof n === 'string' && n));
  return {
    schema:'lceda.board/v1', units:'mm', documentUuid, copperLayers:board.copperLayers,
    ...(values.length && {componentValues:Object.fromEntries(values)}),
    ...(board.copperLayerIds && {copperLayerIds:[...new Set(board.copperLayerIds)].sort((a,b) => a-b)}),
    ...(board.stackup && {stackup:normalizeStack(board.stackup)}),
    ...((board.designRules ?? board.designRulesRaw) && {designRules:normalizeRules(board.designRules ?? board.designRulesRaw)}),
    ...(board.poured && {pouredMil:board.poured}),
    nets:[...new Set([...declared,...observed])].sort(),
    undeclaredNets:[...observed].filter(net => !declared.has(net)).sort(),
    ...((board.attributes || board.silkscreen) && {silkscreen:sortIds([...labels.values()])}),
    components:sortIds(parts), pads:sortIds(pads), lines:sortIds(lines), vias:sortIds(vias), rawMil,
  };
}

export const sections = ['components','pads','lines','vias','nets','arcs','polylines','pours','fills','regions'];
export function modelPage(model, { section = 'summary', offset = 0, limit = 20 } = {}) {
  z.enum(['summary',...sections]).parse(section);
  z.number().int().nonnegative().parse(offset);
  z.number().int().min(1).max(100).parse(limit);
  const {schema, units, documentUuid, copperLayers, undeclaredNets} = model;
  const rows = key => model[key] ?? model.rawMil[key];
  const counts = Object.fromEntries(sections.map(key => [key, rows(key).length]));
  const summary = {schema, units, documentUuid, copperLayers, counts, undeclaredNets};
  if (section === 'summary') return summary;
  const items = rows(section).slice(offset, offset + limit);
  return { ...summary, section, sectionUnits: model.rawMil[section] ? 'mil' : units,
    offset, items, next:offset + items.length < counts[section] ? offset + items.length : null };
}
