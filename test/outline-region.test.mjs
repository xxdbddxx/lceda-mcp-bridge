import test from 'node:test';
import assert from 'node:assert/strict';
import {execute} from '../extension/operations.js';
const req=(method,args)=>({method,args:{documentUuid:'p',...args},deadline:Date.now()+10000});
const primitive=(id,layer,lock=false)=>({primitiveId:id,layer,primitiveLock:lock,getState_PrimitiveId:()=>id,getState_Layer:()=>layer});
test('板框替换后getAll残留旧ID，不能据缓存删除旧框',async()=>{
 let list=[primitive('old',11,true)];const eda={dmt_SelectControl:{getCurrentDocumentInfo:async()=>({uuid:'p',documentType:3})},pcb_MathPolygon:{createPolygon:polygon=>({polygon})},pcb_PrimitivePolyline:{get:async()=>list[0],getAll:async()=>list,modify:async()=>{const p=primitive('new',11,true);list.push(p);return p;},delete:async id=>{list=list.filter(p=>p.primitiveId!==id);return true;}}};
 const r=await execute(eda,req('resize_outline',{primitiveId:'old',xMm:0,topYMm:0,widthMm:80,heightMm:80,radiusMm:3,apply:true}),true);
 assert.equal(r.primitiveId,'new');assert.equal(r.needsNativeVerification,true);assert.deepEqual(list.map(p=>p.primitiveId),['old','new']);
});
test('清理规则区核对图层/规则/锁定状态，get缓存不影响删除验证',async()=>{
 const p={...primitive('region',12),ruleType:[7]};let list=[p],writes=0;
 const eda={dmt_SelectControl:{getCurrentDocumentInfo:async()=>({uuid:'p',documentType:3})},pcb_PrimitiveRegion:{getAll:async()=>list,delete:async()=>{writes++;list=[];return true;}}};
 const a={primitiveId:'region',expectedLayer:12,expectedRuleTypes:[7]};
 assert.equal((await execute(eda,req('delete_region',a),false)).preview,true);
 await assert.rejects(execute(eda,req('delete_region',{...a,expectedRuleTypes:[5],apply:true}),true),/规则不符/);
 await assert.rejects(execute(eda,req('delete_region',{...a,expectedLayer:1,apply:true}),true),/图层/);
 p.primitiveLock=true;await assert.rejects(execute(eda,req('delete_region',{...a,apply:true}),true),/锁定/);
 await execute(eda,req('delete_region',{...a,allowLocked:true,apply:true}),true);assert.equal(writes,1);
});
test('安装孔通过ID modify写入，不接受setState缓存冒充画布',async()=>{
 let stored={primitiveId:'h',net:'',holeDiameter:118,x:100,y:100},calls=0;
 const h={toJSON:()=>({...stored}),setState_X:()=>{throw Error('do not stage');},done:async()=>{throw Error('do not call done');}};
 const eda={dmt_SelectControl:{getCurrentDocumentInfo:async()=>({uuid:'p',documentType:3})},pcb_PrimitiveVia:{get:async()=>h,modify:async(id,property)=>{calls++;stored={...stored,...property};return {getState_PrimitiveId:()=>id};},getAll:async()=>[{...stored,getState_PrimitiveId:()=> 'h'}]}};
 const r=await execute(eda,req('move_mounting_hole',{primitiveId:'h',xMm:4,yMm:-4,apply:true}),true);
 assert.equal(r.applied,true);assert.equal(calls,1);assert.equal(r.after.net,'');
});
