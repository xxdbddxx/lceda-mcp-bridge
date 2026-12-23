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
export const geometry = z.object({
  rawUnits: z.literal('mil'), copperLayers: n.int().positive(),
  lines: z.array(line), vias: z.array(via),
});
