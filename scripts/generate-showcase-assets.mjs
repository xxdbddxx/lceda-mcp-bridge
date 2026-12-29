// MIT-NC (Non-Commercial). Use, copy, modify and distribute for non-commercial purposes with this notice. No warranty.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadEprj3Project } from '../src/core/eprj3-parser.mjs';
import { planTrackRepairs } from '../src/core/repair.mjs';
import { planSilkscreenPlacement } from '../src/core/silkscreen.mjs';
import { renderDiffSvg } from '../src/core/svg-render.mjs';

const maxBytes = 140 * 1024;
const fixtureDir = fileURLToPath(new URL('../test/fixtures/reference-4layer-mcu/', import.meta.url));
const outDir = new URL('../docs/assets/', import.meta.url);

function applyTrackPatch(model, patch) {
  const delLines = new Set(patch.deleteLineIds ?? []);
  const delVias = new Set(patch.deleteViaIds ?? []);
  const addLines = (patch.addLines ?? []).map((l, i) => ({ ...l, id: `repair:line:${i}`, locked: false }));
  const addVias = (patch.addVias ?? []).map((v, i) => ({ ...v, id: `repair:via:${i}`, blindRule: null, locked: false }));
  return {
    ...model,
    lines: model.lines.filter(l => !delLines.has(l.id)).concat(addLines),
    vias: model.vias.filter(v => !delVias.has(v.id)).concat(addVias),
  };
}

function applySilkscreenPlan(model, plan) {
  const moves = new Map(plan.proposals.map(p => [p.id, p.after]));
  return { ...model, silkscreen: model.silkscreen.map(a => moves.get(a.id) ?? a) };
}

function innerGroundFills(model) {
  return model.rawMil.pours.filter(p => p.net === 'GND' && p.layer === 15).map(p => {
    const [kind, x, y, w, h] = p.path[0];
    assert.equal(kind, 'R');
    return { pourPrimitiveId: p.primitiveId, layer: p.layer, fills: [
      { fill: true, rings: [[x, y, x + w, y, x + w, y - h, x, y - h]] },
    ] };
  });
}

function verifySvg(name, svg) {
  const bytes = Buffer.byteLength(svg, 'utf8');
  assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'), `${name}: malformed SVG`);
  assert.ok(!/\b(?:NaN|Infinity)\b/.test(svg), `${name}: non-finite coordinate`);
  assert.ok(bytes < maxBytes, `${name}: ${bytes} bytes exceeds ${maxBytes}`);
  return bytes;
}

const { model } = await loadEprj3Project(fixtureDir);
const routingPlan = planTrackRepairs(model, { repairNeckdowns: true, relocateViaInPad: true, allowLayerJump: true });
const afterRoutingModel = applyTrackPatch(model, routingPlan.combinedPatch);
const silkPlan = planSilkscreenPlacement(afterRoutingModel);
const afterFullModel = applySilkscreenPlan(afterRoutingModel, silkPlan);
const pouredMil = innerGroundFills(model);

const routingSvg = renderDiffSvg(model, afterRoutingModel, {
  layout: 'split',
  viewportMm: [1, 2, 75, 20],
  title: '4-Layer Reference Board — Guarded Track & Via Auto-Repair',
  subtitle: 'Diagonal / Staircase / U-Detour / Loop Pruning / VBUS Neckdown / 2-Layer Via Jump',
});
const silkscreenSvg = renderDiffSvg(
  { ...afterRoutingModel, pouredMil },
  { ...afterFullModel, pouredMil },
  {
    layout: 'split',
    title: '4-Layer 120-Component Reference Board — Full Layout & Designator Governance',
    subtitle: '120 Components / 300 Pads / Inner1 Split GND Plane / 16 Silkscreen Violations -> 0',
  },
);

const routingBytes = verifySvg('reference-4layer-routing-diff.svg', routingSvg);
const silkscreenBytes = verifySvg('reference-4layer-silkscreen-diff.svg', silkscreenSvg);

await mkdir(outDir, { recursive: true });
await writeFile(new URL('reference-4layer-routing-diff.svg', outDir), routingSvg, 'utf8');
await writeFile(new URL('reference-4layer-silkscreen-diff.svg', outDir), silkscreenSvg, 'utf8');

console.log(JSON.stringify({
  ok: true,
  assets: [
    { file: 'docs/assets/reference-4layer-routing-diff.svg', bytes: routingBytes },
    { file: 'docs/assets/reference-4layer-silkscreen-diff.svg', bytes: silkscreenBytes },
  ],
}, null, 2));
