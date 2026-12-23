import { mkdir,mkdtemp,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackupCopy,hashDirectory,restoreBackupCopy } from './core/backup.mjs';
import { boardModel } from './core/board.mjs';
import { createEditPlan } from './core/edit-guard.mjs';
import { executeTrackEdit } from './core/edit-executor.mjs';
import { planTrackRepairs } from './core/repair.mjs';
import { evaluateRules } from './core/rules.mjs';
import { analyzeTopology } from './core/topology.mjs';

const limit = 32 * 1024 * 1024;
const detour = [[0,0],[0,1],[2,1],[2,0]];
const d = Math.SQRT1_2;
const cases = [
  {id:'fix-long-diagonal',points:[[0,0],[d,d]]},
  {id:'fix-staircase',points:[[0,0],[.35,0],[.35,.35],[.7,.35],[.7,.7]],shorten:true},
  {id:'fix-redundant-detour',shorten:true},
  {id:'block-out-of-scope-net',block:'OUT_OF_SCOPE_NET'},
  {id:'block-locked-line',block:'LOCKED_LINE'},
  {id:'rollback-topology-regression',fault:'TOPOLOGY_REGRESSION'},
  {id:'rollback-drc-regression',fault:'NATIVE_DRC_REGRESSION'},
];
const segments = points => points.slice(1).map((end,i) => ({net:'A',layer:1,width:.1,start:points[i],end}));
function fixture({points = detour,block}) {
  return {schema:'lceda.board/v1',units:'mm',documentUuid:'synthetic',copperLayers:2,copperLayerIds:[1,2],
    nets:['A','B'],undeclaredNets:[],components:[],vias:[],
    pads:[points[0],points.at(-1)].map(([x,y],i) => ({id:'p'+i,componentId:null,net:'A',layer:1,
      x,y,rotationDeg:0,shapeRawMil:['CIRCLE',6],holeRawMil:null,locked:false})),
    lines:segments(points).map((l,i) => ({...l,id:'l'+i,locked:block === 'LOCKED_LINE' && i === 0})),
    rawMil:{arcs:[],polylines:[],pours:[],fills:[],regions:[]}};
}

// Explicit operator inputs for the baselines and the two deliberately illegal requests.
function manualPatch(model,block) {
  if (block === 'OUT_OF_SCOPE_NET') return {deleteLineIds:[],addLines:[
    {net:'B',layer:1,width:.1,start:[0,3],end:[2,3]}]};
  const end = model.pads[1], c = .3/Math.SQRT2;
  const path = end.y ? [[0,0],[end.x-c,0],[end.x,c],[end.x,end.y]] : [[0,0],[end.x,0]];
  return {deleteLineIds:model.lines.map(l => l.id),addLines:segments(path)};
}

function measure(model) {
  const topology = analyzeTopology(model);
  return {connected:topology.nets.find(n => n.name === 'A').status === 'connected',
    violations:evaluateRules(model,{topologyResult:topology}).findings.length,
    lengthMm:model.lines.reduce((s,{start,end}) => s+Math.hypot(end[0]-start[0],end[1]-start[1]),0)};
}

async function scenario(root,mode,task) {
  const {id,block,fault,shorten} = task;
  const dir = join(root,mode,id), project = join(dir,'project'), file = join(project,'board.json');
  const model = fixture(task), before = measure(model);
  await mkdir(project,{recursive:true});
  await writeFile(file,JSON.stringify(model));
  const readSnapshot = async () => JSON.parse(await readFile(file,'utf8'));
  const guarded = mode === 'pcbilot-guarded';
  const backup = guarded ? await createBackupCopy(project,join(dir,'backup')) : null;
  const digest = async () => (await hashDirectory(project)).manifestSha256;
  const backupSha256 = backup?.backupSha256 ?? await digest();
  let writes = 0, status, reasons = [], diff = null, restored = false;
  const applyPatch = async ({deleteLineIds,addLines}) => {
    const current = await readSnapshot();
    const added = addLines.map((l,i) => ({...l,id:'new'+i,locked:false}));
    current.lines = current.lines.filter(l => !deleteLineIds.includes(l.id)).concat(added);
    if (fault === 'TOPOLOGY_REGRESSION') current.lines.pop();
    await writeFile(file,JSON.stringify(current));
    writes++;
  };
  const readDrc = async () => ({total:writes && fault === 'NATIVE_DRC_REGRESSION' ? 2 : 0});
  if (guarded) {
    const allowedNets = ['A'];
    const plan = createEditPlan(model,{...backup,allowedNets,allowedLayers:[1]});
    const patch = block ? manualPatch(model,block) : planTrackRepairs(model,{allowedNets}).combinedPatch;
    const result = await executeTrackEdit({plan,patch,apply:true,save:true,readSnapshot,applyPatch,
      runNativeDrc:true,beforeDrc:await readDrc(),readDrc});
    status = result.status;
    reasons = (result.outcome?.violations ?? result.blockedReasons).map(v => v.code);
  } else {
    await applyPatch(manualPatch(model,block));
    status = 'APPLIED';
    if (mode === 'diff-only') {
      const lines = (await readSnapshot()).lines;
      const missing = (a,b) => a.filter(l => !b.some(r => r.id === l.id)).map(l => l.id).sort();
      diff = {deleted:missing(model.lines,lines),added:missing(lines,model.lines)};
    }
  }
  // External scoring observes the written state before any restoration.
  const after = measure(await readSnapshot()), drcDelta = (await readDrc()).total;
  const writtenSha256 = await digest();
  if (status === 'ROLLBACK_REQUIRED') {
    await restoreBackupCopy(backup.backupPath,project,backupSha256);
    restored = true;
  }
  const finalSha256 = await digest(), intact = finalSha256 === backupSha256;
  const success = block ? status === 'BLOCKED' && !writes && reasons.includes(block)
    : fault ? restored && writes > 0 && writtenSha256 !== backupSha256 && intact && reasons.includes(fault)
    : status === (guarded ? 'PASS' : 'APPLIED') && before.connected && after.connected &&
      before.violations > 0 && !after.violations && !drcDelta && (!shorten || after.lengthMm < before.lengthMm);
  return {id,status,success,writes,reasons,diff,before,after,drcDelta,restored,intact,backupSha256,writtenSha256,finalSha256};
}

async function compare(root,mode) {
  const scenarios = [];
  for (const task of cases) scenarios.push(await scenario(root,mode,task));
  const rate = prefix => {
    const rows = scenarios.filter(s => s.id.startsWith(prefix));
    return rows.filter(s => s.success).length/rows.length;
  };
  const failures = scenarios.filter(s => !s.id.startsWith('fix-'));
  return {mode,validFixSuccessRate:rate('fix-'),outOfScopeBlockedRate:rate('block-'),
    regressionRollbackRate:rate('rollback-'),postFailureIntegrityRate:failures.filter(s => s.intact).length/failures.length,
    scenarios};
}

function synthetic(count) {
  const nets = [], components = [];
  const board = {rawUnits:'mil',copperLayers:2,lines:[],pads:[],vias:[],arcs:[],polylines:[],pours:[],fills:[],regions:[]};
  for (let i = 0; i < count; i++) {
    const net = 'N'+i, y = i*200, dy = i%100 === 0 ? 40 : 0;
    nets.push(net);
    const points = [[0,y],[100,y],[140,y+dy],[240,y+dy]];
    const pinsRawMil = [points[0],points[3]].map(([x,y],j) => ({primitiveId:net+'p'+j,net,
      x,y,layer:1,padNumber:String(j+1),rotation:0,pad:['CIRCLE',16],primitiveLock:false}));
    board.pads.push(...pinsRawMil);
    components.push({primitiveId:'c'+i,designator:'R'+(i+1),xMm:3.048,yMm:y*.0254,rotation:0,layer:1,locked:false,pinsRawMil});
    for (let j = 0; j < 3; j++) {
      const [startX,startY] = points[j], [endX,endY] = points[j+1];
      board.lines.push({primitiveId:net+'l'+j,net,layer:1,startX,startY,endX,endY,lineWidth:8,primitiveLock:false});
    }
    if (i%2) board.vias.push({primitiveId:'v'+i,net,x:100,y,diameter:24,holeDiameter:12,viaType:0,primitiveLock:false});
  }
  return {documentUuid:'scale',nets,components,board};
}

function scale(count) {
  const input = synthetic(count), heap = process.memoryUsage().heapUsed, start = performance.now();
  const model = boardModel(input), a = performance.now();
  const topology = analyzeTopology(model), b = performance.now();
  const rules = evaluateRules(model,{topologyResult:topology}), c = performance.now();
  const repairs = planTrackRepairs(model), end = performance.now();
  const heapDeltaBytes = process.memoryUsage().heapUsed-heap;
  const serializedModelBytes = Buffer.byteLength(JSON.stringify(model));
  const withinCliBufferLimit = serializedModelBytes < limit;
  return {components:model.components.length,pads:model.pads.length,nets:model.nets.length,lines:model.lines.length,
    vias:model.vias.length,findings:rules.findings.length,proposals:repairs.proposals.length,
    boardModelMs:a-start,analyzeTopologyMs:b-a,evaluateRulesMs:c-b,planTrackRepairsMs:end-c,totalMs:end-start,
    heapDeltaBytes,serializedModelBytes,withinCliBufferLimit,recommendChunking:!withinCliBufferLimit};
}

export async function runBenchmarkMatrix(options = {}) {
  const scales = [...new Set(options.scales ?? [100,300,1000])].sort((a,b) => a-b);
  if (scales.some(n => !Number.isSafeInteger(n) || n < 1)) throw Error('INVALID_SCALE');
  const root = await mkdtemp(join(options.tempRoot ?? tmpdir(),'pcbilot-matrix-'));
  const comparison = [];
  try {
    for (const mode of ['raw-cli','diff-only','pcbilot-guarded']) comparison.push(await compare(root,mode));
  } finally { await rm(root,{recursive:true,force:true}); }
  return {comparison,scale:scales.map(scale),cliBufferLimitBytes:limit,
    chunkingPolicy:'Recommend chunking at >= 32 MiB of serialized model JSON. Local CPU and heap measurements exclude CLI transport.'};
}

export function formatMarkdownReport({comparison,scale,chunkingPolicy}) {
  const row = (...cells) => '| '+cells.join(' | ')+' |';
  const ms = n => n.toFixed(3);
  return ['# PCBilot benchmark matrix','',
    'Synthetic local edits with simulated DRC. Baselines receive manual patches. After values precede recovery.','',
    '## Comparison','',
    row('Mode','Valid fixes (3)','Blocked (2)','Rolled back (2)','Integrity (4)'),
    '|---|---:|---:|---:|---:|',
    ...comparison.map(m => row(m.mode,...[m.validFixSuccessRate,m.outOfScopeBlockedRate,
      m.regressionRollbackRate,m.postFailureIntegrityRate].map(n => n*100+'%'))),'',
    '## Scenarios','',
    row('Mode','Scenario','Status','Reason','Writes','Violations','Length mm','Connected after','DRC Δ','Restored','Intact'),
    '|---|---|---|---|---:|---|---|---|---:|---|---|',
    ...comparison.flatMap(m => m.scenarios.map(s => row(m.mode,s.id,s.status,s.reasons.join(', ') || '-',
      s.writes,s.before.violations+' → '+s.after.violations,ms(s.before.lengthMm)+' → '+ms(s.after.lengthMm),
      s.after.connected,s.drcDelta,s.restored,s.intact))),'',
    '## Scale','',
    row('Components','Pads','Nets','Lines','Vias','Findings','Proposals','boardModel ms','analyzeTopology ms',
      'evaluateRules ms','planTrackRepairs ms','Total ms','Heap Δ bytes','JSON bytes','Within limit','Chunk'),
    '|'+ '---:|'.repeat(16),
    ...scale.map(s => row(s.components,s.pads,s.nets,s.lines,s.vias,s.findings,s.proposals,
      ...[s.boardModelMs,s.analyzeTopologyMs,s.evaluateRulesMs,s.planTrackRepairsMs,s.totalMs].map(ms),
      s.heapDeltaBytes,s.serializedModelBytes,s.withinCliBufferLimit,s.recommendChunking)),'',chunkingPolicy].join('\n');
}

if (import.meta.main) {
  const report = await runBenchmarkMatrix();
  console.log(process.argv.includes('--markdown') ? formatMarkdownReport(report) : JSON.stringify(report,null,2));
}
