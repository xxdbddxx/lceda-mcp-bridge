import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readdir,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBenchmarkMatrix,formatMarkdownReport } from '../src/benchmark-matrix.mjs';

test('public matrix distinguishes preflight, recovery and baseline edits without leaving copies',async t => {
  const tempRoot = await mkdtemp(join(tmpdir(),'matrix-test-'));
  t.after(() => rm(tempRoot,{recursive:true,force:true}));
  const report = await runBenchmarkMatrix({scales:[100,300],tempRoot});
  assert.deepEqual(await readdir(tempRoot),[]);
  const [raw,diff,guard] = report.comparison;
  assert.deepEqual(report.comparison.map(m => m.mode),['raw-cli','diff-only','pcbilot-guarded']);
  for (const m of report.comparison) {
    assert.equal(m.validFixSuccessRate,1);
    assert.equal(m.scenarios.length,7);
    for (const s of m.scenarios.slice(0,3)) {
      assert.equal(s.after.violations,0);
      assert.ok(s.before.connected && s.after.connected);
    }
    for (const s of m.scenarios.slice(1,3)) assert.ok(s.after.lengthMm < s.before.lengthMm);
  }
  for (const m of [raw,diff]) {
    assert.equal(m.outOfScopeBlockedRate,0);
    assert.equal(m.regressionRollbackRate,0);
    assert.ok(m.postFailureIntegrityRate < 1);
    assert.ok(m.scenarios.every(s => s.writes === 1 && !s.restored));
  }
  assert.deepEqual(diff.scenarios[3].diff,{deleted:[],added:['new0']});
  assert.equal(guard.outOfScopeBlockedRate,1);
  assert.equal(guard.regressionRollbackRate,1);
  assert.equal(guard.postFailureIntegrityRate,1);
  assert.deepEqual(guard.scenarios.map(s => s.status),['PASS','PASS','PASS','BLOCKED','BLOCKED',
    'ROLLBACK_REQUIRED','ROLLBACK_REQUIRED']);
  for (const s of guard.scenarios.slice(3,5)) assert.equal(s.writes,0);
  for (const s of guard.scenarios.slice(5)) {
    assert.notEqual(s.writtenSha256,s.backupSha256);
    assert.equal(s.finalSha256,s.backupSha256);
    assert.ok(s.restored);
  }
  assert.equal(guard.scenarios[5].after.connected,false);
  assert.equal(guard.scenarios[6].drcDelta,2);
  assert.deepEqual(report.scale.map(s => s.components),[100,300]);
  for (const s of report.scale) {
    const n = s.components;
    assert.deepEqual([s.nets,s.pads,s.lines,s.vias,s.findings,s.proposals],[n,2*n,3*n,n/2,n/100,n/100]);
    assert.equal(s.withinCliBufferLimit,true);
    assert.equal(s.recommendChunking,false);
    assert.ok(s.serializedModelBytes > 0 && s.serializedModelBytes < 32*1024*1024);
    assert.ok(Number.isInteger(s.heapDeltaBytes));
    for (const ms of [s.boardModelMs,s.analyzeTopologyMs,s.evaluateRulesMs,s.planTrackRepairsMs,s.totalMs])
      assert.ok(Number.isFinite(ms) && ms >= 0);
  }
  assert.deepEqual(report.denseBoard,{
    initialFindingsByRule:{LONG_DIAGONAL_TRUNK:4,SHORT_SEGMENT_STAIRCASE:1,REDUNDANT_DETOUR:1,
      VIA_IN_SMD_PAD:1,SAME_NET_REDUNDANT_LOOP:1,CLOSE_DRILL_HOLES:1,NET_CLEARANCE_VIOLATION:1,
      EXCESSIVE_NECKDOWN_LENGTH:1},
    automaticRepairs:6,gndPourConnected:true,aStarRoutes:3,connectivityPreserved:true,repairedStyleViolations:0,remainingManufacturing:4
  });
  const md = formatMarkdownReport(report);
  for (const value of ['## Dense Board','6 automatic repairs','## Comparison','## Scenarios','## Scale','| pcbilot-guarded | 100% | 100% | 100% | 100% |',
    '| raw-cli |','rollback-drc-regression | ROLLBACK_REQUIRED','| 100 | 200 |','| 300 | 600 |']) assert.ok(md.includes(value));
});
