import test from 'node:test';
import assert from 'node:assert/strict';
import {execute} from '../extension/operations.js';
import {createBroker} from '../src/broker.mjs';
import WebSocket from 'ws';
import {once} from 'node:events';
const req=(method,args={})=>({method,args:{documentUuid:'pcb',...args},deadline:Date.now()+10000});
function mock(){
  let writes=0,call;
  const via={getState_PrimitiveId:()=> 'via',primitiveId:'via',net:'GND',holeDiameter:12,primitiveLock:false};
  const pour={primitiveId:'pour',net:'GND',layer:2,primitiveLock:false,getState_PrimitiveId:()=> 'pour',rebuildCopperRegion:async()=>{writes++;return {primitiveId:'filled',pourPrimitiveId:'pour'};}};
  let hasVia=true,hasPour=true;
  const eda={dmt_SelectControl:{getCurrentDocumentInfo:async()=>({uuid:'pcb',documentType:3})},pcb_Layer:{getTheNumberOfCopperLayers:async()=>2},pcb_Net:{getAllNetsName:async()=>['GND']},pcb_MathPolygon:{createPolygon:p=>({polygon:p})},pcb_PrimitiveVia:{get:async()=>via,getAll:async()=>hasVia?[via]:[],delete:async()=>{writes++;hasVia=false;return true;}},pcb_PrimitivePour:{get:async()=>pour,getAll:async()=>hasPour?[pour]:[],create:async(...a)=>{writes++;call=a;return pour;},modify:async(id,p)=>{writes++;call=p;return pour;},delete:async()=>{writes++;hasPour=false;return true;}}};
  return {eda,via,pour,get writes(){return writes;},get call(){return call;}};
}
test('删除过孔默认预览，拒绝错网、锁定孔、安装孔和关闭写入',async()=>{
  const m=mock(),a={primitiveId:'via',expectedNet:'GND'};
  assert.equal((await execute(m.eda,req('delete_via',a),false)).preview,true);
  await assert.rejects(execute(m.eda,req('delete_via',{...a,apply:true}),false),/开启写入/);
  await assert.rejects(execute(m.eda,req('delete_via',{...a,expectedNet:'SIG',apply:true}),true),/预期/);
  m.via.primitiveLock=true;await assert.rejects(execute(m.eda,req('delete_via',{...a,apply:true}),true),/锁定/);
  m.via.primitiveLock=false;m.via.holeDiameter=118;await assert.rejects(execute(m.eda,req('delete_via',{...a,apply:true}),true),/安装孔/);
  assert.equal(m.writes,0);m.via.holeDiameter=12;
  const r=await execute(m.eda,req('delete_via',{...a,apply:true}),true);assert.equal(r.after,null);assert.equal(r.before.primitiveId,'via');assert.equal(m.writes,1);
});
const rect={net:'GND',layer:2,xMm:2.54,topYMm:5.08,widthMm:25.4,heightMm:12.7,radiusMm:0,fillMethod:'solid'};
test('创建铺铜验证网络、层和尺寸，准确转换单位，创建不会隐式重建',async()=>{
  const m=mock();assert.equal((await execute(m.eda,req('add_pour',rect),false)).preview,true);
  for(const extra of [{layer:15},{net:'missing'},{widthMm:0},{radiusMm:10},{fillMethod:'invalid'}])await assert.rejects(execute(m.eda,req('add_pour',{...rect,...extra,apply:true}),true));
  await assert.rejects(execute(m.eda,req('add_pour',{...rect,apply:true}),false),/开启写入/);assert.equal(m.writes,0);
  const r=await execute(m.eda,req('add_pour',{...rect,apply:true}),true);assert.equal(r.needsRebuild,true);assert.equal(m.writes,1);
  assert.deepEqual(m.call,['GND',2,{polygon:['R',100,200,1000,500,0,0]},'solid',false,'MCP pour',0,10,false]);
});
test('铺铜修改、重建和删除均验证目标并保存 before',async()=>{
  for(const method of ['modify_pour','rebuild_pour','delete_pour']){
    const m=mock(),a={...rect,primitiveId:'pour',expectedNet:'GND',expectedLayer:2};
    assert.equal((await execute(m.eda,req(method,a),false)).preview,true);
    await assert.rejects(execute(m.eda,req(method,{...a,expectedNet:'SIG',apply:true}),true),/预期/);
    await assert.rejects(execute(m.eda,req(method,{...a,expectedLayer:1,apply:true}),true),/预期/);
    m.pour.primitiveLock=true;await assert.rejects(execute(m.eda,req(method,{...a,apply:true}),true),/锁定/);m.pour.primitiveLock=false;
    await assert.rejects(execute(m.eda,req(method,{...a,apply:true}),false),/开启写入/);assert.equal(m.writes,0);
    const r=await execute(m.eda,req(method,{...a,apply:true}),true);assert.equal(r.before.primitiveId,'pour');assert.equal(m.writes,1);
    if(method==='rebuild_pour')assert.equal(r.poured.primitiveId,'filled');
    if(method==='delete_pour')assert.equal(r.after,null);
  }
});
test('请求过期或读取目标后切换 PCB，阻止新写入',async()=>{
  for(const method of ['delete_via','add_pour','modify_pour','delete_pour','rebuild_pour']){
    const m=mock(),a={...rect,primitiveId:method==='delete_via'?'via':'pour',expectedNet:'GND',expectedLayer:2,apply:true};
    await assert.rejects(execute(m.eda,{...req(method,a),deadline:0},true),/过期/);
    let n=0;m.eda.dmt_SelectControl.getCurrentDocumentInfo=async()=>({uuid:++n===1?'pcb':'other',documentType:3});
    await assert.rejects(execute(m.eda,req(method,a),true),/不一致/);assert.equal(m.writes,0);
  }
});
test('原生重建返回空结果不会宣称成功或自动重试',async()=>{
  const m=mock();let n=0;m.pour.rebuildCopperRegion=async()=>{n++;return undefined;};
  await assert.rejects(execute(m.eda,req('rebuild_pour',{primitiveId:'pour',expectedNet:'GND',expectedLayer:2,apply:true}),true),/未返回覆铜填充/);assert.equal(n,1);
});
test('HTTP/WS 桥接允许转发全部五种新方法，并保持只读预览',async t=>{
  const broker=createBroker({port:0,token:'test-token'});await broker.listen();t.after(()=>broker.close());
  const url=`http://127.0.0.1:${broker.server.address().port}`;
  const ws=new WebSocket(url.replace('http:','ws:')+'/eda');await once(ws,'open');
  const ready=once(ws,'message');ws.send(JSON.stringify({type:'hello',token:'test-token'}));await ready;
  const m=mock();ws.on('message',async raw=>{const r=JSON.parse(raw);if(!r.id)return;try{ws.send(JSON.stringify({id:r.id,result:await execute(m.eda,r,false)}));}catch(e){ws.send(JSON.stringify({id:r.id,error:e.message}));}});
  for(const method of ['delete_via','add_pour','modify_pour','delete_pour','rebuild_pour']){
    const args={...rect,documentUuid:'pcb',primitiveId:method==='delete_via'?'via':'pour',expectedNet:'GND',expectedLayer:2};
    const res=await fetch(url+'/rpc',{method:'POST',headers:{Authorization:'Bearer test-token','Content-Type':'application/json'},body:JSON.stringify({method,args})});
    assert.equal(res.status,200);assert.equal((await res.json()).result.preview,true);
  }
  assert.equal(m.writes,0);
});
