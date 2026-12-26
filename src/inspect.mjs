#!/usr/bin/env node
// MIT-NC (Non-Commercial). Use, copy, modify and distribute for non-commercial purposes with this notice. No warranty.
import { readFile, lstat, writeFile } from 'node:fs/promises';
import { renderBoardSvg, renderDiffSvg } from './core/svg-render.mjs';
import { auditCircuitSemantics } from './core/circuit.mjs';
import { officialCli } from './adapters/official-cli.mjs';
import { boardModel, modelPage } from './core/board.mjs';
import { analyzeTopology } from './core/topology.mjs';
import { analyzePhysics } from './core/physics.mjs';
import { evaluateRules } from './core/rules.mjs';
import { inspectEprj3Project, loadEprj3Project, parseEpcb2ToBoard } from './core/eprj3-parser.mjs';

const cli = officialCli();
async function svgModel(file) {
  if (/\.eprj3$/i.test(file) || (await lstat(file)).isDirectory()) return (await loadEprj3Project(file)).model;
  const source = (await readFile(file,'utf8')).replace(/^\uFEFF/,'');
  if (/\.epcb2$/i.test(file)) return parseEpcb2ToBoard(source).model;
  const snapshot = JSON.parse(source);
  const data = snapshot.model ?? snapshot.raw ?? snapshot;
  return data.schema === 'lceda.board/v1' ? data : boardModel(data);
}
async function inspect([action, ...args]) {
  if ((action === 'svg' && [1,2].includes(args.length)) || (action === 'svg-diff' && [2,3].includes(args.length))) {
    const first = await svgModel(args[0]), diff = action === 'svg-diff';
    const svg = diff ? renderDiffSvg(first,await svgModel(args[1])) : renderBoardSvg(first);
    const path = args[diff ? 2 : 1];
    if (!path) return svg;
    await writeFile(path,svg,'utf8');
    return {ok:true,path,bytes:Buffer.byteLength(svg)};
  }
  if (action === 'doctor' && !args.length) return cli.doctor();
  if (action === 'sessions' && !args.length) return cli.sessions();
  if (action === 'drc' && args.length === 2) return cli.drc(...args);
  if (action === 'document' && args.length === 1) return cli.document(args[0]);
  if (['summary','model','snapshot'].includes(action) && args.length === 2) {
    const raw = await cli.snapshot(...args);
    const model = boardModel(raw);
    if (action === 'snapshot') return raw;
    return action === 'summary' ? modelPage(model) : model;
  }
  if (action === 'eprj3-list' && args.length === 1) return inspectEprj3Project(args[0]);
  if (action === 'circuit' && [1,2].includes(args.length)) {
    const [target,documentUuid] = args;
    const stat = await lstat(target).catch(e => {
      if (e.code !== 'ENOENT' || !documentUuid || /[\\/]|\.(json|eprj3)$/i.test(target)) throw e;
    });
    if (!stat) return auditCircuitSemantics(boardModel(await cli.snapshot(...args)));
    if (stat.isDirectory() || /\.eprj3$/i.test(target)) {
      const {model,schematic} = await loadEprj3Project(target,{documentUuid});
      return auditCircuitSemantics(model,{schematic});
    }
    const raw = JSON.parse((await readFile(target,'utf8')).replace(/^\uFEFF/,''));
    const model = raw.schema === 'lceda.board/v1' ? raw : boardModel(raw);
    if (documentUuid && model.documentUuid !== documentUuid) throw Error('PCB_DOCUMENT_NOT_FOUND');
    return auditCircuitSemantics(model);
  }
  if (action === 'eprj3' && [1,2].includes(args.length)) {
    const [target,documentUuid] = args;
    const {projectName,declaredPcbs,logFiles,stats,model,schematic} = await loadEprj3Project(target,documentUuid ? {documentUuid} : {});
    const topology = analyzeTopology(model);
    return {project:{projectName,declaredPcbs,logFiles,stats},board:modelPage(model),topology,
      ...(schematic && {schematic:{schema:schematic.schema,sheets:schematic.sheets,componentCount:schematic.components.length,
        netCount:schematic.nets.length},circuit:auditCircuitSemantics(model,{schematic})}),
      rules:evaluateRules(model,{topologyResult:topology})};
  }
  if (action === 'epcb2' && args.length === 1) {
    const {stats,model} = parseEpcb2ToBoard(await readFile(args[0],'utf8'));
    const topology = analyzeTopology(model);
    return {stats,board:modelPage(model),topology,rules:evaluateRules(model,{topologyResult:topology})};
  }
  if ((action === 'offline' && args.length === 1) || (['analyze','physics'].includes(action) && [1,2].includes(args.length))) {
    const raw = args.length === 2 ? await cli.snapshot(...args) :
      JSON.parse((await readFile(args[0],'utf8')).replace(/^\uFEFF/,''));
    const model = boardModel(raw);
    if (action === 'offline') return modelPage(model);
    if (action === 'physics') return analyzePhysics(model);
    const topology = analyzeTopology(model);
    return {board:modelPage(model),topology,rules:evaluateRules(model,{topologyResult:topology})};
  }
  throw Error('Usage: node src/inspect.mjs svg SNAPSHOT.json|PROJECT.eprj3|FILE.epcb2 [OUT.svg] | svg-diff BEFORE.json AFTER.json [OUT.svg] | doctor | sessions | document SID | drc SID UUID | summary|model|snapshot SID UUID | epcb2 FILE.epcb2 | eprj3 PROJECT_DIR_OR_FILE.eprj3 [PCB_UUID] | eprj3-list PROJECT_DIR_OR_FILE.eprj3 | offline SNAPSHOT.json | analyze SNAPSHOT.json | analyze SID UUID | physics SNAPSHOT.json | physics SID UUID | circuit SNAPSHOT_OR_EPRJ3 [PCB_UUID] | circuit SID UUID');
}

try {
  const result = await inspect(process.argv.slice(2));
  if (typeof result === 'string' && ['svg','svg-diff'].includes(process.argv[2])) process.stdout.write(result);
  else console.log(JSON.stringify(result,null,2));
} catch (e) {
  console.error(e instanceof SyntaxError ? 'INVALID_JSON' : e.message);
  process.exitCode = 1;
}
