import test from 'node:test';
import assert from 'node:assert/strict';
import {execute} from '../extension/operations.js';
test('安装孔必须提交后重新读取，而不是只改变临时图元状态',async()=>{
 let stored={net:'',holeDiameter:118,x:100,y:200},staged={...stored},commits=0;
 const hole={toJSON:()=>staged,setState_X:x=>{staged.x=x;},setState_Y:y=>{staged.y=y;},done:async()=>{stored={...staged};commits++;return hole;},reset:async()=>{staged={...stored};return hole;}};
 const eda={dmt_SelectControl:{getCurrentDocumentInfo:async()=>({uuid:'p',documentType:3})},pcb_PrimitiveVia:{get:async()=>hole,modify:async(id,p)=>{stored={...stored,...p};commits++;return {getState_PrimitiveId:()=>id};},getAll:async()=>[{...stored,getState_PrimitiveId:()=>"h"}]}};
 const a={documentUuid:'p',primitiveId:'h',xMm:7.62,yMm:10.16};
 await execute(eda,{method:'move_mounting_hole',args:a,deadline:Date.now()+10000},true);
 assert.equal(commits,0);assert.equal(stored.x,100);
 const result=await execute(eda,{method:'move_mounting_hole',args:{...a,apply:true},deadline:Date.now()+10000},true);
 assert.equal(commits,1);assert.equal(stored.x,300);assert.equal(stored.y,400);assert.equal(result.after.x,300);
});
