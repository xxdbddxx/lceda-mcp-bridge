import { test } from 'node:test';
import assert from 'node:assert/strict';
import { review } from '../src/review.mjs';

const track = { net: 'SIG', primitiveLock: false, layer: 1, lineWidth: 8,
  startX: 0, startY: 0, endX: 100, endY: 0 };
const via = { net: 'SIG', primitiveLock: false, x: 0, y: 0,
  holeDiameter: 10, diameter: 20, viaType: 0 };
const board = (lines = [track], vias = []) => ({ rawUnits: 'mil', copperLayers: 2, lines, vias });

test('ID changes, direction reversal and collinear resegmentation are neutral', () => {
  for (const [x, y] of [[100,0],[0,100],[100,100],[100,-100]]) {
    const l = { ...track, endX: x, endY: y };
    const halves = [{ ...l, startX: x/2, startY: y/2, primitiveId: 'new' },
      { ...l, startX: x/2, startY: y/2, endX: 0, endY: 0 }];
    assert.deepEqual(review(board([l]), board(halves)).changes, []);
  }
});
test('only the requested net may change, with signed length in mm', () => {
  const after = board([{ ...track, endX: 50 }]);
  const result = review(board(), after, ['SIG']);
  assert.equal(result.verdict, 'IN_SCOPE');
  assert.equal(result.changes[0].lengthDeltaMm, -1.27);
  assert.equal(review(board(), after, ['GND']).verdict, 'BLOCK');
});
test('equal length detours, widths, layer moves, duplicates and gaps are visible', () => {
  for (const lines of [[{...track, startY: 1, endY: 1}], [{...track, lineWidth: 6}],
    [{...track, layer: 2}], [track, track], [{...track,endX:49},{...track,startX:50}]]) {
    assert.equal(review(board(), board(lines)).verdict, 'BLOCK');
  }
});
test('locks, anonymous holes and layer count override net scope', () => {
  for (const input of [board([{...track,primitiveLock:true}]), board([], [{...via,net:''}]),
    {...board(), copperLayers:4}]) assert.equal(review(input, board(), ['SIG']).verdict, 'BLOCK');
});
test('same via count can hide a moved or resized drill', () => {
  for (const patch of [{x:1}, {holeDiameter:12}, {viaType:1}]) {
    const diff = review(board([], [via]), board([], [{...via,...patch}]));
    assert.equal(diff.verdict, 'BLOCK');
    assert.equal(diff.changes[0].viaDelta, 0);
  }
});
test('incomplete geometry, invalid dimensions and wrong units fail closed', () => {
  for (const bad of [{}, {...board(),rawUnits:'mm'}, board([{...track,endX:0}]),
    board([{...track, lineWidth:-1}])]) assert.throws(() => review(board(), bad));
});
