import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readdir,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBenchmarkMatrix,formatMarkdownReport } from '../src/benchmark-matrix.mjs';

test('default matrix needs no EDA and live metrics render only when supplied',async t => {
  const previous = process.env.LCEDA_CLI;
  process.env.LCEDA_CLI = join(tmpdir(),'missing-pcbilot-cli','unavailable');
  t.after(() => {
    if (previous === undefined) delete process.env.LCEDA_CLI;
    else process.env.LCEDA_CLI = previous;
  });
  const report = await runBenchmarkMatrix();
  assert.equal(Object.hasOwn(report,'live'),false);
  const offline = formatMarkdownReport(report);
  assert.doesNotMatch(offline,/Hardware-in-the-Loop/);
  const {viaAndLayerJump:v,physicsAudit:p,silkscreenAdjacency:s} = report.v1Capabilities;
  assert.equal(v.viaInPadBefore,1);
  assert.equal(v.viaInPadAfter,0);
  assert.ok(v.layerJumpViasAdded >= 2);
  assert.equal(v.styleAfter,0);
  assert.equal(v.connectivityPreserved,true);
  assert.equal(p.impedanceStatus,'OK');
  assert.ok(p.singleEndedCount >= 1);
  assert.ok(p.differentialPairsMatched >= 1);
  assert.ok(p.splitPlaneFindings >= 1);
  assert.ok(p.decouplingFindings >= 1);
  assert.ok(s.findingsBefore >= 3);
  assert.equal(s.findingsAfter,0);
  assert.ok(s.repositionedCount >= 1);
  assert.match(offline,/## 1\.0\.0 Capabilities/);
  assert.match(offline,/## Reference 4-Layer MCU Board \(120 Components\)/);
  const ref4 = report.reference4Layer;
  assert.deepEqual([ref4.copperLayers,ref4.components,ref4.pads,ref4.schematicComponents],[4,120,300,120]);
  assert.deepEqual([ref4.rulesAfter,ref4.viaInPadRelocated,ref4.layerJumpViasAdded,ref4.silkscreenBefore,ref4.silkscreenAfter],
    [0,1,2,16,0]);
  assert.equal(ref4.usbDiffPairMatched,1);
  assert.ok(ref4.splitPlaneCrossings >= 1 && ref4.decouplingFindings >= 1);
  assert.equal(ref4.circuitFindings,2);
  assert.ok(ref4.diffSvgBytes > 0 && ref4.diffSvgBytes < 140 * 1024);
  for (const name of Object.keys(report.v1Capabilities)) assert.ok(offline.includes('| '+name+' |'));
  const live = {
    baseline:{coverageComplete:true,unknownReasons:[],pouredCount:2,thermalSpokeCount:7,drcTotal:3,
      snapshotMs:10,drcMs:20,totalMs:35},
    repairAndRebuild:{status:'PASS',saved:true,rebuiltPourLayers:[1],drcDelta:-1,styleViolations:0,
      coverageComplete:true,totalMs:40},
    drcRollback:{status:'ROLLED_BACK',rolledBack:true,rollbackVerified:true,saved:false,diskUntouched:true,
      drcDelta:2,totalMs:50},
  };
  const md = formatMarkdownReport({...report,live});
  assert.ok(md.startsWith(offline+'\n\n## Live Hardware-in-the-Loop'));
  for (const value of ['baseline | 35.000 | Total 3','thermal spokes: 7','snapshot: 10.000 ms','DRC: 20.000 ms',
    'repairAndRebuild | 40.000 | Δ -1 | PASS','rebuilt layers: 1','style violations: 0',
    'drcRollback | 50.000 | Δ 2 | ROLLED_BACK','verified: true, saved: false, disk untouched: true'])
    assert.ok(md.includes(value),value);
  assert.doesNotMatch(md,/viaAndSilkscreen|undefined/);
  Object.assign(live.baseline,{stackupValid:true,defaultClearanceMm:.127,silkscreenCount:12});
  live.viaAndSilkscreen = {status:'PASS',createdViaIds:['v'],rebuiltPourLayers:[1,2],drcDelta:0,
    silkscreenStatus:'PASS',silkscreenDrcDelta:-1,totalMs:45};
  const extended = formatMarkdownReport({...report,live});
  assert.match(extended,/stackup valid: true, default clearance: 0\.127 mm, silkscreen: 12/);
  assert.match(extended,/viaAndSilkscreen \| 45\.000 \| Δ 0 \| PASS, vias: 1, rebuilt layers: 1, 2, silkscreen: PASS, DRC Δ -1/);
  assert.doesNotMatch(extended,/reference4LayerLive/);
  live.reference4LayerLive = {snapshotMs:1200,coverageComplete:true,usbDiffPairMatched:1,splitPlaneCrossings:1,
    circuitFindings:2,trackStatus:'PASS',rulesAfter:0,trackDrcDelta:0,silkStatus:'PASS',silkBefore:16,
    silkAfter:0,silkDrcDelta:0,totalMs:5000};
  const withRef4 = formatMarkdownReport({...report,live});
  assert.match(withRef4,/reference4LayerLive \| 5000\.000 \| Δ 0 \/ 0 \| snapshot: 1200\.000 ms, coverage complete: true, tracks: PASS \(rules after: 0\), silkscreen: PASS \(16 → 0\), USB diff: 1, split crossings: 1, circuit findings: 2/);
});

test('generated showcase SVG assets exist, are well-formed and stay under 140 KB',async () => {
  for (const name of ['reference-4layer-routing-diff.svg','reference-4layer-silkscreen-diff.svg']) {
    const svg = await readFile(new URL('../docs/assets/'+name,import.meta.url),'utf8');
    assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'),name);
    assert.ok(!/\b(?:NaN|Infinity)\b/.test(svg),name);
    assert.ok(Buffer.byteLength(svg,'utf8') < 140 * 1024,name);
  }
});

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
