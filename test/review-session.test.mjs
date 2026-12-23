import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewSession } from '../src/review-session.mjs';

test('scope is bound before edits and cannot be expanded at compare time', async () => {
  const board = { rawUnits:'mil', copperLayers:2, lines:[], vias:[] };
  const session = reviewSession(async () => structuredClone(board));
  const args = { documentUuid:'pcb', allowedNets:['LED'] };
  const first = await session.capture(args);
  board.vias.push({ net:'USB', primitiveLock:false, x:0, y:0, holeDiameter:10, diameter:20, viaType:0 });
  const result = await session.compare({ ...first, allowedNets:['USB'] });
  assert.equal(result.verdict, 'BLOCK');
  await assert.rejects(session.compare({ ...first, documentUuid:'other' }), /mismatched/);
  const second = await session.capture(args);
  await assert.rejects(session.compare(first), /superseded/);
  assert.equal((await session.compare(second)).verdict, 'IN_SCOPE');
});
