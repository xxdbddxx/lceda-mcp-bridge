// Compare straight segments and vias in pcb_board_geometry snapshots.
// Endpoint events cancel only on the same axis, layer, width and net.
import { z } from 'zod';

const n = z.number().finite();
const primitive = { net: z.string(), primitiveLock: z.boolean() };
const line = z.object({
  ...primitive, layer: n.int(), lineWidth: n.positive(),
  startX: n, startY: n, endX: n, endY: n,
});
const via = z.object({
  ...primitive, x: n, y: n, holeDiameter: n.positive(), diameter: n.positive(),
  viaType: n.int(), designRuleBlindViaName: z.string().optional(),
});
const geometry = z.object({
  rawUnits: z.literal('mil'), copperLayers: n.int().positive(),
  lines: z.array(line), vias: z.array(via),
});

function add(counts, item, delta) {
  const key = JSON.stringify(item);
  const value = (counts.get(key) ?? 0) + delta;
  if (value) counts.set(key, value);
  else counts.delete(key);
}

function index(input) {
  const board = geometry.parse(input);
  const groups = new Map();
  function group(net, locked) {
    const key = JSON.stringify([net, locked]);
    if (!groups.has(key)) groups.set(key, { net, locked, events: new Map(), length: 0, vias: 0 });
    return groups.get(key);
  }
  for (const l of board.lines) {
    const g = group(l.net, l.primitiveLock);
    let a = [l.startX, l.startY], b = [l.endX, l.endY];
    if (a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])) [a, b] = [b, a];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    if (!dx && !dy) throw Error('Zero-length line');
    g.length += Math.hypot(dx, dy) * 0.0254;
    const axis = !dx ? 'V' : !dy ? 'H' : dx === Math.abs(dy) ? Math.sign(dy) : null;
    const tag = ['line', l.layer, l.lineWidth, axis];
    if (axis === null) add(g.events, [...tag, a, b], 1);
    else {
      add(g.events, [...tag, a], 1);
      add(g.events, [...tag, b], -1);
    }
  }
  for (const v of board.vias) {
    const g = group(v.net, v.primitiveLock);
    g.vias++;
    add(g.events, ['via', v.x, v.y, v.holeDiameter, v.diameter, v.viaType, v.designRuleBlindViaName], 1);
  }
  return { layers: board.copperLayers, groups };
}

export function review(before, after, allowedNets = []) {
  const allowed = new Set(z.array(z.string().trim().min(1)).parse(allowedNets));
  const a = index(before), b = index(after);
  const changes = [];
  for (const key of [...new Set([...a.groups.keys(), ...b.groups.keys()])].sort()) {
    const old = a.groups.get(key), current = b.groups.get(key);
    const { net, locked } = old ?? current;
    const delta = new Map(current?.events);
    for (const [k, count] of old?.events ?? []) add(delta, JSON.parse(k), -count);
    if (!delta.size) continue;
    changes.push({
      net, locked, permitted: !locked && allowed.has(net),
      lengthDeltaMm: +((current?.length ?? 0) - (old?.length ?? 0)).toFixed(6),
      viaDelta: (current?.vias ?? 0) - (old?.vias ?? 0),
      changedEvents: delta.size,
      sampleMil: [...delta.keys()].sort().slice(0, 4).map(k => JSON.parse(k)),
    });
  }
  const layersChanged = a.layers !== b.layers;
  return { scope: 'line-and-via-geometry', layersChanged, changes,
    verdict: layersChanged || changes.some(c => !c.permitted) ? 'BLOCK' : 'IN_SCOPE' };
}
