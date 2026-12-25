import {spawnSync} from 'node:child_process';
import pkg from '../package.json' with { type: 'json' };
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import WebSocket from 'ws';
import {createBroker} from '../src/broker.mjs';
import {execute} from '../extension/operations.js';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {root} from '../src/config.mjs';
import path from 'node:path';
import { packageExtension } from '../scripts/build.mjs';
import vm from 'node:vm';
import JSZip from 'jszip';
function mock(){
 let writes=0,property;
 const c={getState_PrimitiveId:()=> 'p1',getState_Designator:()=> 'U4',getState_Name:()=> 'IRS2008',getState_X:()=>100,getState_Y:()=>200,getState_Rotation:()=>0,getState_Layer:()=>1,getState_PrimitiveLock:()=>false,getState_Pads:()=>[]};
 const eda={dmt_SelectControl:{getCurrentDocumentInfo:async()=>({uuid:'pcb1',documentType:3})},pcb_PrimitiveComponent:{getAll:async()=>[c],get:async()=>c,modify:async(id,p)=>{writes++;property=p;return c;}},pcb_Net:{getAllNetsName:async()=>['GND']}};
 return {eda,get writes(){return writes;},get property(){return property;}};
}
const req=(method,args)=>({method,args,deadline:Date.now()+10000});
test('毫米转换、预览无写入、写入开关和文档检查',async()=>{
 const m=mock();const a={documentUuid:'pcb1',primitiveId:'p1',xMm:2.54,yMm:5.08,rotation:90};
 const list=await execute(m.eda,req('components',{documentUuid:'pcb1'}),false);assert.equal(list[0].xMm,2.54);
 assert.equal((await execute(m.eda,req('move_component',a),false)).preview,true);assert.equal(m.writes,0);
 await assert.rejects(execute(m.eda,req('move_component',{...a,apply:true}),false),/开启写入/);
 await assert.rejects(execute(m.eda,req('move_component',{...a,apply:true,documentUuid:'other'}),true),/不一致/);
 await execute(m.eda,req('move_component',{...a,apply:true}),true);assert.equal(m.writes,1);assert.equal(m.property.x,100);assert.equal(m.property.y,200);
});
test('过期请求、未知方法、无效过孔不写入',async()=>{
 const m=mock();await assert.rejects(execute(m.eda,{...req('move_component',{}),deadline:0},true),/过期/);
 await assert.rejects(execute(m.eda,req('eval',{documentUuid:'pcb1'}),true),/不支持/);
 await assert.rejects(execute(m.eda,req('add_via',{documentUuid:'pcb1',net:'GND',xMm:0,yMm:0,holeMm:0.3,diameterMm:0.2,apply:true}),true),/外径/);assert.equal(m.writes,0);
});
test('读取期间切换文档，最后一次检查阻止写入',async()=>{
 const m=mock();let count=0;m.eda.dmt_SelectControl.getCurrentDocumentInfo=async()=>({uuid:++count===1?'pcb1':'other',documentType:3});
 await assert.rejects(execute(m.eda,req('move_component',{documentUuid:'pcb1',primitiveId:'p1',xMm:1,yMm:2,apply:true}),true),/不一致/);assert.equal(m.writes,0);
});
test('四层设置默认预览，关闭写入时不能执行',async()=>{
 const m=mock();let layers=2;
 m.eda.pcb_Layer={getTheNumberOfCopperLayers:async()=>layers,setTheNumberOfCopperLayers:async n=>{layers=n;return true;}};
 const a={documentUuid:'pcb1',layers:4};
 assert.equal((await execute(m.eda,req('set_copper_layers',a),false)).preview,true);assert.equal(layers,2);
 await assert.rejects(execute(m.eda,req('set_copper_layers',{...a,apply:true}),false),/开启写入/);
 await execute(m.eda,req('set_copper_layers',{...a,apply:true}),true);assert.equal(layers,4);
});
test('板框只允许板框层，尺寸转换准确且预览不写入',async()=>{
 const m=mock();let written,layer=11;
 m.eda.pcb_PrimitivePolyline={get:async()=>({getState_Layer:()=>layer}),modify:async(id,p)=>{written=p;return {getState_PrimitiveId:()=>id};},getAll:async()=>[{getState_PrimitiveId:()=>"outline"}] };
 m.eda.pcb_MathPolygon={createPolygon:p=>({polygon:p})};
 const a={documentUuid:'pcb1',primitiveId:'outline',xMm:2.54,topYMm:5.08,widthMm:25.4,heightMm:12.7,radiusMm:2.54};
 await execute(m.eda,req('resize_outline',a),false);assert.equal(written,undefined);
 await execute(m.eda,req('resize_outline',{...a,apply:true}),true);assert.deepEqual(written.polygon.polygon,['R',100,200,1000,500,0,100]);
 layer=1;await assert.rejects(execute(m.eda,req('resize_outline',{...a,apply:true}),true),/不是板框/);
});
test('安装孔接口拒绝信号过孔，保存失败会报告错误',async()=>{
 const m=mock();m.eda.pcb_PrimitiveVia={get:async()=>({net:'GND',holeDiameter:118})};
 await assert.rejects(execute(m.eda,req('move_mounting_hole',{documentUuid:'pcb1',primitiveId:'via',xMm:1,yMm:1,apply:true}),true),/安装孔/);
 m.eda.pcb_Document={save:async()=>false};await assert.rejects(execute(m.eda,req('save_document',{documentUuid:'pcb1'}),true),/保存失败/);
});
test('写入开关跨独立菜单运行时共享，连接重置为只读',async()=>{
 const zip=await JSZip.loadAsync(await packageExtension({port:32179, token:'fixture-only'}));
 const source=await zip.file('dist/index.js').async('string');const configs={};let receive;const sent=[];
 const eda={...mock().eda,sys_Storage:{getExtensionUserConfig:k=>configs[k],setExtensionUserConfig:async(k,v)=>{configs[k]=v;return true;}},sys_Dialog:{showInformationMessage:()=>{}},sys_WebSocket:{register:(id,url,cb)=>{receive=cb;queueMicrotask(()=>cb({data:JSON.stringify({type:"ready"})}));},close:()=>{},send:(id,s)=>sent.push(JSON.parse(s))}};
 const context=()=>{const c=vm.createContext({eda,setTimeout,clearTimeout});vm.runInContext(source,c);return c.edaEsbuildExportName;};
 await context().connect();await context().enableWrites();
 await receive({data:JSON.stringify({...req('document',{}),id:'a'})});assert.equal(sent.at(-1).result.writeEnabled,true);
 await context().disableWrites();await receive({data:JSON.stringify({...req('document',{}),id:'b'})});assert.equal(sent.at(-1).result.writeEnabled,false);
});
test('走线和通孔正确传递网络、铜层及毫米换算',async()=>{
 const m=mock();let call;
 const result={getState_PrimitiveId:()=> 'new1'};
 m.eda.pcb_PrimitiveLine={create:async(...args)=>{call=args;return result;}};
 m.eda.pcb_PrimitiveVia={create:async(...args)=>{call=args;return result;}};
 await execute(m.eda,req('add_track',{documentUuid:'pcb1',net:'GND',layer:2,x1Mm:0,y1Mm:0,x2Mm:2.54,y2Mm:5.08,widthMm:0.254,apply:true}),true);
 assert.deepEqual(call,['GND',2,0,0,100,200,10]);
 await execute(m.eda,req('add_via',{documentUuid:'pcb1',net:'GND',xMm:2.54,yMm:5.08,holeMm:0.254,diameterMm:0.508,apply:true}),true);
 assert.deepEqual(call,['GND',100,200,10,20]);
});
test('实际 eext 包含有效 manifest 和可调用菜单导出',async()=>{
 const zip=await JSZip.loadAsync(await packageExtension({port:32179, token:'fixture-only'}));
 assert.deepEqual(Object.keys(zip.files).filter(k=>!zip.files[k].dir).sort(),['CHANGELOG.md','README.md','dist/index.js','extension.json','images/logo.png']);
 const manifest=JSON.parse(await zip.file('extension.json').async('string'));
 assert.equal(manifest.version,pkg.version);assert.ok(Array.isArray(manifest.keywords));assert.equal(typeof manifest.repository.type,'string');assert.ok(zip.file(manifest.images.logo.replace(/^\.\//,'')));assert.deepEqual(manifest.dependentExtensions,{});
 const ctx=vm.createContext({});vm.runInContext(await zip.file('dist/index.js').async('string'),ctx);
 for(const menu of manifest.headerMenus.pcb[0].menuItems)assert.equal(typeof ctx.edaEsbuildExportName[menu.registerFn],'function');
});
test('HTTP/WS 鉴权、串行限制和实际协议往返',async t=>{
 const b=createBroker({port:0,token:'test-token',timeout:100});await b.listen();t.after(()=>b.close());
 const url=`http://127.0.0.1:${b.server.address().port}`;
 assert.equal((await fetch(url+'/status')).status,403);
 const headers={Authorization:'Bearer test-token'};
 assert.equal((await fetch(url+'/status',{headers:{...headers,Origin:'http://evil'}})).status,403);
 const bad=new WebSocket(url.replace('http:','ws:')+'/eda');await once(bad,'open');bad.send(JSON.stringify({type:'hello',token:'wrong'}));await once(bad,'close');assert.equal(b.status().connected,false);
 const ws=new WebSocket(url.replace('http:','ws:')+'/eda');await once(ws,'open');const ready=once(ws,'message');ws.send(JSON.stringify({type:'hello',token:'test-token'}));await ready;
 const m=mock();ws.on('message',async raw=>{const r=JSON.parse(raw);if(!r.id)return;ws.send(JSON.stringify({id:r.id,result:await execute(m.eda,r,false)}));});
 let response=await fetch(url+'/rpc',{method:'POST',headers,body:JSON.stringify({method:'components',args:{documentUuid:'pcb1'}})});assert.equal((await response.json()).result[0].designator,'U4');
 ws.removeAllListeners('message');
 response=await fetch(url+'/rpc',{method:'POST',headers,body:JSON.stringify({method:'document',args:{}})});assert.match((await response.json()).error,/超时/);assert.equal(b.status().busy,true);
 response=await fetch(url+'/rpc',{method:'POST',headers,body:JSON.stringify({method:'document',args:{}})});assert.match((await response.json()).error,/正在执行/);
 ws.close();await once(ws,'close');
});
test('真实 MCP stdio 初始化和工具 schema',async()=>{
 const transport=new StdioClientTransport({command:process.execPath,args:[path.join(root,'src/mcp.mjs')],stderr:'pipe'});
 const client=new Client({name:'bridge-test',version:'1.0'});try{await client.connect(transport);const {tools}=await client.listTools();assert.equal(tools.length,42);for(const name of ['pcb_review_capture','pcb_review_compare','eda_cli_status','eda_cli_document','pcb_model_capture','pcb_model_page','pcb_model_topology','pcb_model_rules','pcb_model_physics','pcb_model_circuit','pcb_edit_plan_create','pcb_edit_plan_verify','pcb_repair_plan'])assert.equal(tools.find(t=>t.name===name).annotations.readOnlyHint,true);assert.equal(tools.find(t=>t.name==='pcb_track_edit_apply').annotations.readOnlyHint,false);assert.ok(tools.some(t=>t.name==='pcb_move_component'));assert.ok(tools.some(t=>t.name==='pcb_add_region'));const result=await client.callTool({name:'pcb_add_via',arguments:{documentUuid:'x',net:'GND',xMm:0,yMm:0,holeMm:-1,diameterMm:0.6,apply:true}});assert.equal(result.isError,true);}finally{await client.close();}
});

test('CLI stdio isolates the model tools and refuses bridge capture',async () => {
  const script = path.join(root,'src/mcp.mjs');
  for (const [args,mode] of [[['--mode','cli'],'all'],[['--mode=cli'],'all'],[[],'cli']]) {
    const transport = new StdioClientTransport({command:process.execPath,args:[script,...args],
      env:{LCEDA_MCP_MODE:mode},stderr:'pipe'});
    const client = new Client({name:'cli-test',version:'1'});
    try {
      await client.connect(transport);
      const {tools} = await client.listTools();
      assert.equal(tools.length,14);
      assert.deepEqual(tools.map(t => t.name).sort(),['eda_cli_status','eda_cli_document','pcb_model_capture',
        'pcb_model_page','pcb_model_topology','pcb_model_rules','pcb_model_physics','pcb_model_circuit','pcb_edit_plan_create','pcb_edit_plan_verify',
        'pcb_repair_plan','pcb_track_edit_apply','pcb_silkscreen_plan','pcb_silkscreen_apply'].sort());
      const result = await client.callTool({name:'pcb_model_capture',arguments:{source:'bridge',documentUuid:'x'}});
      assert.equal(result.isError,true);
      assert.equal(result.content[0].text,'BRIDGE_DISABLED_IN_CLI_MODE');
    } finally { await client.close(); }
  }
});

test('invalid MCP mode fails before stdio startup',() => {
  for (const args of [['--mode','foo'],['--mode'],['--mode='],[]]) {
    const r = spawnSync(process.execPath,[path.join(root,'src/mcp.mjs'),...args],
      {encoding:'utf8',env:{...process.env,LCEDA_MCP_MODE:args.length ? 'all' : 'bad'}});
    assert.equal(r.status,1);
    assert.match(r.stderr,/INVALID_MCP_MODE/);
  }
});
