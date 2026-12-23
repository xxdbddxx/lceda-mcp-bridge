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

export function boardModel(input) {
  const { documentUuid, nets, components, board } = snapshot.parse(input);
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
    ...(board.copperLayerIds && {copperLayerIds:[...new Set(board.copperLayerIds)].sort((a,b) => a-b)}),
    ...(board.poured && {pouredMil:board.poured}),
    nets:[...new Set([...declared,...observed])].sort(),
    undeclaredNets:[...observed].filter(net => !declared.has(net)).sort(),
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
