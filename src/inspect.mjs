import { readFile } from 'node:fs/promises';
import { officialCli } from './adapters/official-cli.mjs';
import { boardModel, modelPage } from './core/board.mjs';
import { analyzeTopology } from './core/topology.mjs';
import { evaluateRules } from './core/rules.mjs';
import { parseEpcb2ToBoard } from './core/eprj3-parser.mjs';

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
  if (action === 'epcb2' && args.length === 1) {
    const {stats,model} = parseEpcb2ToBoard(await readFile(args[0],'utf8'));
    const topology = analyzeTopology(model);
    return {stats,board:modelPage(model),topology,rules:evaluateRules(model,{topologyResult:topology})};
  }
  if ((action === 'offline' && args.length === 1) || (action === 'analyze' && [1,2].includes(args.length))) {
    const raw = args.length === 2 ? await cli.snapshot(...args) :
      JSON.parse((await readFile(args[0],'utf8')).replace(/^\uFEFF/,''));
    const model = boardModel(raw);
    if (action === 'offline') return modelPage(model);
    const topology = analyzeTopology(model);
    return {board:modelPage(model),topology,rules:evaluateRules(model,{topologyResult:topology})};
  }
  throw Error('Usage: node src/inspect.mjs doctor | sessions | document SID | drc SID UUID | summary|model|snapshot SID UUID | epcb2 FILE.epcb2 | offline SNAPSHOT.json | analyze SNAPSHOT.json | analyze SID UUID');
}

try {
  console.log(JSON.stringify(await inspect(process.argv.slice(2)),null,2));
} catch (e) {
  console.error(e instanceof SyntaxError ? 'INVALID_JSON' : e.message);
  process.exitCode = 1;
}
