#!/usr/bin/env node
import { readFile, lstat } from 'node:fs/promises';
import { auditCircuitSemantics } from './core/circuit.mjs';
import { officialCli } from './adapters/official-cli.mjs';
import { boardModel, modelPage } from './core/board.mjs';
import { analyzeTopology } from './core/topology.mjs';
import { analyzePhysics } from './core/physics.mjs';
import { evaluateRules } from './core/rules.mjs';
import { inspectEprj3Project, loadEprj3Project, parseEpcb2ToBoard } from './core/eprj3-parser.mjs';

const cli = officialCli();
async function inspect([action, ...args]) {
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
  throw Error('Usage: node src/inspect.mjs doctor | sessions | document SID | drc SID UUID | summary|model|snapshot SID UUID | epcb2 FILE.epcb2 | eprj3 PROJECT_DIR_OR_FILE.eprj3 [PCB_UUID] | eprj3-list PROJECT_DIR_OR_FILE.eprj3 | offline SNAPSHOT.json | analyze SNAPSHOT.json | analyze SID UUID | physics SNAPSHOT.json | physics SID UUID | circuit SNAPSHOT_OR_EPRJ3 [PCB_UUID] | circuit SID UUID');
}

try {
  console.log(JSON.stringify(await inspect(process.argv.slice(2)),null,2));
} catch (e) {
  console.error(e instanceof SyntaxError ? 'INVALID_JSON' : e.message);
  process.exitCode = 1;
}
