#!/usr/bin/env node
import pkg from '../package.json' with { type: 'json' };
import { registerModelTools } from './model-tools.mjs';
import { reviewSession } from './review-session.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ensureBroker,rpc } from './client.mjs';
const server=new McpServer({name:'lceda-mcp-bridge',version:pkg.version});
const args = process.argv.slice(2);
let mode;
for (const [i,arg] of args.entries()) {
  if (arg !== '--mode' && !arg.startsWith('--mode=')) continue;
  mode = arg === '--mode' ? args[i+1] ?? '' : arg.slice(7);
  if (!['cli','all'].includes(mode)) break;
}
mode ??= process.env.LCEDA_MCP_MODE ?? 'all';
if (!['cli','all'].includes(mode)) {
  console.error('INVALID_MCP_MODE: expected cli or all');
  process.exit(1);
}
if (mode === 'cli') {
  registerModelTools(server, async () => { throw Error('BRIDGE_DISABLED_IN_CLI_MODE'); });
} else {
  registerAll();
}

function registerAll() {
const doc={documentUuid:z.string().min(1).describe('先读取当前 PCB UUID，所有 PCB 请求绑定此 UUID')};
const mm=z.number().finite().min(-10000).max(10000);
const apply={...doc,apply:z.boolean().default(false).describe('false 返回预览；true 才写入。仅在用户已授权该修改时使用。')};
function tool(name,description,schema,method,write=false){server.registerTool(name,{description,inputSchema:schema,annotations:{readOnlyHint:!write,destructiveHint:write,idempotentHint:!write,openWorldHint:false}},async args=>{
  try {await ensureBroker();const result=method==='status'?await rpc('/status'):(await rpc('/rpc',{method,args})).result;return {content:[{type:'text',text:JSON.stringify(result)}]};}
  catch(e){return {isError:true,content:[{type:'text',text:e.message}]};}
});}
tool('eda_status','检查本机服务和 EDA 连接状态',{},'status');
tool('eda_document','读取当前文档 UUID 和类型',{},'document');
tool('pcb_components','查询当前 PCB 器件、位置(mm)、角度、焊盘网络；可按位号筛选',{...doc,designator:z.string().optional()},'components');
tool('pcb_nets','读取当前 PCB 网络名称',doc,'nets');
tool('pcb_layout_geometry','分页读取器件封装边界(mm)、属性和焊盘几何(raw mil)',{...doc,offset:z.number().int().nonnegative().default(0),limit:z.number().int().min(1).max(20).default(10)},'layout_geometry');
tool('pcb_board_geometry','读取板框和现有图元原始几何(mil)、当前铜层数',doc,'board_geometry');
tool('pcb_resize_outline','更新已存在的圆角矩形板框，需要用户授权尺寸',{...apply,primitiveId:z.string(),xMm:mm,topYMm:mm,widthMm:z.number().positive(),heightMm:z.number().positive(),radiusMm:z.number().nonnegative()},'resize_outline',true);
tool('pcb_delete_outline','删除已授权重做的板框或重复旧框；需核对图层并保留原生备份',{...apply,primitiveId:z.string(),expectedLayer:z.literal(11),allowLocked:z.boolean().default(false)},'delete_outline',true);
tool('pcb_delete_region','删除经确认已失效的旧规则区域；核对图层、规则类型及锁定状态',{...apply,primitiveId:z.string(),expectedLayer:z.number().int(),expectedRuleTypes:z.array(z.number().int()).min(1),allowLocked:z.boolean().default(false)},'delete_region',true);
tool('pcb_move_mounting_hole','移动现有无网络大安装孔，不改变孔径',{...apply,primitiveId:z.string(),xMm:mm,yMm:mm},'move_mounting_hole',true);
tool('pcb_save','保存当前 PCB 文档',doc,'save_document',true);
tool('pcb_set_copper_layers','按用户授权预览或设置 2/4 铜层；不布线、不铺铜',{...apply,layers:z.union([z.literal(2),z.literal(4)])},'set_copper_layers',true);
tool('pcb_drc','运行 EDA 原生 DRC 并返回错误；不是自动修复',doc,'drc');
tool('pcb_move_component','预览或移动/旋转单个器件。不会自动重布已有走线；修改后检查 DRC。allowLocked 仅用于用户已授权调整的固定件。',{...apply,primitiveId:z.string().min(1),xMm:mm,yMm:mm,rotation:z.number().min(-360).max(360).optional(),layer:z.union([z.literal(1),z.literal(2)]).optional(),allowLocked:z.boolean().default(false)},'move_component',true);
tool('pcb_add_track','预览或添加单段铜层走线。须使用已存在网络和已启用铜层；不自动避障、不保证 DRC。',{...apply,net:z.string().min(1),layer:z.number().int().min(1).max(44),x1Mm:mm,y1Mm:mm,x2Mm:mm,y2Mm:mm,widthMm:z.number().positive().max(10)},'add_track',true);
tool('pcb_add_via','预览或添加通孔。检查板级孔径、间距规则后使用；不用于机械安装孔。',{...apply,net:z.string().min(1),xMm:mm,yMm:mm,holeMm:z.number().positive().max(10),diameterMm:z.number().positive().max(20)},'add_via',true);
tool('pcb_routing_geometry','读取实际图层、叠层及覆铜、填充和禁止区域；不能把默认叠层当作板厂已确认叠层',doc,'routing_geometry');
tool('pcb_project_backup','导出当前关联工程的 epro2 数据(base64)，需 EDA 工程下载权限，最大 5MiB；先保存当前工程，结果仅落盘不要打印编码内容',doc,'project_backup');
const targetTrack={...apply,primitiveId:z.string().min(1),expectedNet:z.string(),expectedLayer:z.number().int()};
tool('pcb_modify_track','按图元 ID 和预期网络/层修整单条走线，拒绝锁定图元；操作前保留快照，之后检查 DRC',{...targetTrack,x1Mm:mm.optional(),y1Mm:mm.optional(),x2Mm:mm.optional(),y2Mm:mm.optional(),widthMm:z.number().positive().max(10).optional()},'modify_track',true);
tool('pcb_delete_track','删除指定且已核对网络/层的单条铜线，默认仅预览；必须已授权修整且已有快照',targetTrack,'delete_track',true);
tool('pcb_delete_via','删除已核对网络的单个电气过孔；拒绝锁定孔和大安装孔。先保留快照，之后回读并检查 DRC。',{...apply,primitiveId:z.string().min(1),expectedNet:z.string()},'delete_via',true);
const pourRect={xMm:mm,topYMm:mm,widthMm:z.number().positive().max(10000),heightMm:z.number().positive().max(10000),radiusMm:z.number().nonnegative().max(5000).default(0)};
const pourOptions={fillMethod:z.enum(['solid','45grid','90grid']).default('solid'),preserveSilos:z.boolean().default(false),name:z.string().max(128).default('MCP pour'),priority:z.number().int().min(0).max(100).default(0),lineWidthMm:z.number().positive().max(10).default(0.254)};
tool('pcb_add_pour','创建矩形或圆角矩形覆铜边框(mm)，仅使用已有网络和启用铜层；填充需另调用重建，遵循板级规则。先保留快照。',{...apply,net:z.string().min(1),layer:z.number().int(),...pourRect,...pourOptions},'add_pour',true);
const targetPour={...apply,primitiveId:z.string().min(1),expectedNet:z.string(),expectedLayer:z.number().int()};
tool('pcb_modify_pour','修改匹配网络/层的未锁定覆铜边框为矩形或圆角矩形；先保留快照，修改后重建并检查 DRC。',{...targetPour,...pourRect,...pourOptions},'modify_pour',true);
tool('pcb_delete_pour','删除匹配网络/层的未锁定覆铜边框；先保留快照，之后回读填充和 DRC。',targetPour,'delete_pour',true);
tool('pcb_rebuild_pour','调用 EDA 原生 API 重建单个匹配的未锁定覆铜区域；默认预览，结果未知时不要重试。',targetPour,'rebuild_pour',true);
tool('pcb_add_region','创建顶/底层矩形规则区域(mm)，如铺铜禁止区(ruleTypes:[7])；规则类型 2禁器件 5禁走线 6禁填充 7禁铺铜 8禁内电层 9遵循区域规则。铺铜禁止区需重建铺铜后生效。先保留快照。',{...apply,layer:z.union([z.literal(1),z.literal(2)]),xMm:mm,topYMm:mm,widthMm:z.number().positive().max(10000),heightMm:z.number().positive().max(10000),ruleTypes:z.array(z.number().int()).min(1),name:z.string().max(128).optional()},'add_region',true);
const session = reviewSession(async documentUuid => {
  await ensureBroker();
  return (await rpc('/rpc', { method: 'board_geometry', args: { documentUuid } })).result;
});
for (const [name, description, schema, run] of [
  ['pcb_review_capture', '只读记录当前 PCB 线段与过孔，预先指定允许变更的网络。替换当前进程的旧基线，不能用于恢复工程。',
    { ...doc, allowedNets: z.array(z.string().min(1)).default([]) }, session.capture],
  ['pcb_review_compare', '只读比较已记录范围与实时 PCB。BLOCK 表示发现越界变化，工具不会拦截写入、撤销操作或替代 DRC。',
    { ...doc, handle: z.string().uuid() }, session.compare],
]) {
  server.registerTool(name, { description, inputSchema: schema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: run === session.compare, openWorldHint: false } },
  async args => {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await run(args)) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  });
}

registerModelTools(server, async (method, args) => {
  await ensureBroker();
  return (await rpc('/rpc', { method, args })).result;
});
}

await server.connect(new StdioServerTransport());
