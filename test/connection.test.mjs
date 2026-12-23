import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import JSZip from 'jszip';
import {root} from '../src/config.mjs';

async function fixture(mode='ready'){
 const zip=await JSZip.loadAsync(await fs.readFile(path.join(root,'outputs/lceda-mcp-bridge-0.6.2.eext')));
 const config={},messages=[],ids=[],closed=[];let timeout;
 const eda={sys_Storage:{getExtensionUserConfig:k=>config[k],setExtensionUserConfig:async(k,v)=>{config[k]=v;return true;}},sys_Dialog:{showInformationMessage:s=>messages.push(s)},sys_WebSocket:{close:id=>closed.push(id),send:()=>{},register:(id,url,receive,open)=>{
  ids.push(id);if(mode==='permission')throw Error('外部交互权限未开启');
  if(mode==='ready')queueMicrotask(()=>{open();receive({data:JSON.stringify({type:'ready'})});});
 }}};
 const context=vm.createContext({eda,setTimeout:f=>{timeout=f;return 1;},clearTimeout:()=>{timeout=undefined;}});
 vm.runInContext(await zip.file('dist/index.js').async('string'),context);
 return {api:context.edaEsbuildExportName,config,messages,ids,closed,expire:()=>timeout()};
}
test('重复连接关闭旧ID、使用新ID并重置写入；断开有反馈',async()=>{
 const f=await fixture();await f.api.connect();await f.api.enableWrites();await f.api.connect();
 assert.notEqual(f.ids[0],f.ids[1]);assert.ok(f.closed.includes(f.ids[0]));assert.equal(f.config.bridgeWriteEnabledUntil,0);
 assert.equal(f.messages.filter(s=>s.includes('已连接')).length,2);
 await f.api.disconnect();assert.ok(f.closed.includes(f.ids[1]));assert.equal(f.config.bridgeSocketId,'');
});
test('异步连接或鉴权无响应会关闭连接并显示启动入口',async()=>{
 const f=await fixture('silent');const connecting=f.api.connect();await new Promise(r=>setImmediate(r));
 f.expire();await connecting;assert.equal(f.closed.length,1);assert.match(f.messages[0],/7 秒/);assert.match(f.messages[0],/启动本机服务/);
});
test('外部交互权限错误立即反馈',async()=>{
 const f=await fixture('permission');await f.api.connect();assert.match(f.messages[0],/外部交互权限未开启/);
});
