import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { boardModel, modelPage, sections } from './core/board.mjs';
import { bridgeSnapshot } from './adapters/bridge.mjs';
import { officialCli } from './adapters/official-cli.mjs';

export function registerModelTools(server, bridgeCall, cli = officialCli()) {
  let saved;
  const sessionId = z.string().min(1);
  function register(name, description, inputSchema, fn, idempotentHint = true) {
    server.registerTool(name, { description, inputSchema,
      annotations:{ readOnlyHint:true, destructiveHint:false, idempotentHint, openWorldHint:false } },
    async args => {
      try {
        return { content:[{type:'text', text:JSON.stringify(await fn(args))}] };
      } catch (e) {
        const message = e instanceof z.ZodError ? 'INVALID_SNAPSHOT_OR_ARGUMENT: ' +
          e.issues.slice(0,3).map(i => i.path.join('.')).join(', ') : e.message;
        return {isError:true,content:[{type:'text',text:message}]};
      }
    });
  }
  register('eda_cli_status','检查官方桌面 CLI 和活动会话，不展示标题或工程路径。',{},async () => {
    const health = await cli.doctor();
    return { ...health, sessions:health.connected ? await cli.sessions() : [] };
  });
  register('eda_cli_document','读取指定官方会话的当前文档标识，未打开文档返回 null。',
    {sessionId}, args => cli.document(args.sessionId));
  register('pcb_model_capture','从指定数据源采集当前 PCB 的只读快照并返回摘要。替换本进程上次模型，不会保存或打开工程。',
    {source:z.enum(['cli','bridge']), sessionId:sessionId.optional(), documentUuid:z.string().min(1)},
    async args => {
      if ((args.source === 'cli') !== (args.sessionId !== undefined)) throw Error('SESSION_SOURCE_MISMATCH');
      const raw = args.source === 'cli'
        ? await cli.snapshot(args.sessionId,args.documentUuid)
        : await bridgeSnapshot(bridgeCall,args.documentUuid);
      const model = boardModel(raw);
      const handle = randomUUID();
      saved = {handle, model};
      return {handle, source:args.source, ...modelPage(model)};
    }, false);
  register('pcb_model_page','按句柄和文档 UUID 分页读取冻结的模型，不会自动刷新。注意原始几何单位 mil。',
    {handle:z.string().uuid(), documentUuid:z.string().min(1), section:z.enum(sections),
      offset:z.number().int().nonnegative().default(0),limit:z.number().int().min(1).max(100).default(20)},
    args => {
      if (!saved || saved.handle !== args.handle || saved.model.documentUuid !== args.documentUuid)
        throw Error('STALE_OR_MISMATCHED_MODEL');
      return modelPage(saved.model,args);
    });
}
