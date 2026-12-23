import test from 'node:test';
import assert from 'node:assert/strict';
import {execute} from '../extension/operations.js';
const req=(method,args={})=>({method,args:{documentUuid:'pcb',...args},deadline:Date.now()+10000});
function mock(){
  let writes=0,call;const regions=[];
  const eda={dmt_SelectControl:{getCurrentDocumentInfo:async()=>({uuid:'pcb',documentType:3})},pcb_MathPolygon:{createPolygon:p=>({polygon:p})},
    pcb_PrimitiveRegion:{getAll:async()=>regions,create:async(...args)=>{writes++;call=args;const r={id:'r'+regions.length,getState_PrimitiveId(){return this.id;}};regions.push(r);return r;}}};
  return {eda,get writes(){return writes;},get call(){return call;}};
}
const box={layer:1,xMm:2.54,topYMm:-5.08,widthMm:25.4,heightMm:12.7,ruleTypes:[7],name:'KO'};
test('创建规则区域默认预览，校验层、规则和写入开关，单位换算正确',async()=>{
  const m=mock();
  assert.equal((await execute(m.eda,req('add_region',box),false)).preview,true);
  for(const extra of [{layer:15},{ruleTypes:[]},{ruleTypes:[1]},{ruleTypes:[7,7]},{widthMm:0}])await assert.rejects(execute(m.eda,req('add_region',{...box,...extra,apply:true}),true));
  await assert.rejects(execute(m.eda,req('add_region',{...box,apply:true}),false),/开启写入/);assert.equal(m.writes,0);
  const r=await execute(m.eda,req('add_region',{...box,apply:true}),true);
  assert.equal(r.applied,true);assert.equal(r.needsRebuild,true);assert.equal(m.writes,1);
  assert.equal(m.call[0],1);assert.deepEqual(m.call[1].polygon,['R',100,-200,1000,500,0,0]);assert.deepEqual(m.call[2],[7]);
});
