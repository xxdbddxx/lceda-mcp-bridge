// Optional integration check. Only use with an idle board you are allowed to read.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { officialCli } from './adapters/official-cli.mjs';
import { boardModel, modelPage, sections } from './core/board.mjs';

const [sessionId,documentUuid] = process.argv.slice(2);
if (!sessionId || !documentUuid) throw Error('Usage: node src/verify-live.mjs SESSION_ID PCB_UUID');
const client = new Client({ name:'local-model-check',version:'1.0' });
async function call(name,args = {}) {
  const result = await client.callTool({name,arguments:args});
  if (result.isError) throw Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}
try {
  const server = fileURLToPath(new URL('./mcp.mjs',import.meta.url));
  await client.connect(new StdioClientTransport({command:process.execPath,args:[server]}));
  const status = await call('eda_cli_status');
  assert(status.sessions.some(s => s.sessionId === sessionId), 'Session is not alive');
  const active = await call('eda_cli_document',{sessionId});
  assert(active?.documentType === 3 && active.uuid === documentUuid, 'Activate the requested PCB first');
  const expected = boardModel(await officialCli().snapshot(sessionId,documentUuid));
  const {handle,counts} = await call('pcb_model_capture',{sessionId,source:'cli',documentUuid});
  let pages = 0;
  for (const section of sections) {
    let offset = 0;
    do {
      const args = {section,limit:20,offset};
      const actual = await call('pcb_model_page',{handle,documentUuid,...args});
      // Never print full failing diffs containing private geometry.
      assert(isDeepStrictEqual(actual,modelPage(expected,args)), 'Data changed or mismatched: '+section);
      pages++;
      offset = actual.next;
    } while (offset !== null);
  }
  console.log(JSON.stringify({version:status.bridgeVersion,tools:(await client.listTools()).tools.length,
    sectionsMatched:sections.length,pages,counts}));
} finally {
  await client.close();
}
