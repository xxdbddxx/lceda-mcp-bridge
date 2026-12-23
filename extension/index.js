import { execute } from './operations.js';
const socketKey='bridgeSocketId';
const writeKey='bridgeWriteEnabledUntil';
const writes=()=>Number(eda.sys_Storage.getExtensionUserConfig(writeKey))>Date.now();
let running=false;
export async function connect(){
  await eda.sys_Storage.setExtensionUserConfig(writeKey,0);
  const previous=eda.sys_Storage.getExtensionUserConfig(socketKey);
  if(previous){try{eda.sys_WebSocket.close(previous);}catch{}}
  // The EDA API reuses active IDs without replacing callbacks. A fresh ID also
  // allows a newly imported extension to replace an older menu runtime.
  const socketId='lceda-mcp-'+Date.now()+'-'+Math.random().toString(36).slice(2);
  await eda.sys_Storage.setExtensionUserConfig(socketKey,socketId);
  try{
    await new Promise((resolve,reject)=>{
    let settled=false;
    const timer=setTimeout(()=>{
      if(settled)return;settled=true;
      try{eda.sys_WebSocket.close(socketId);}catch{}
      reject(Error('7 秒内未完成连接或配对。请先运行 npm run status 启动本机服务，再连接；若服务已启动，请检查外部交互权限及扩展是否为本机最新包。'));
    },7000);
    const finish=()=>{if(settled)return false;settled=true;clearTimeout(timer);resolve();return true;};
    const fail=e=>{if(settled)return;settled=true;clearTimeout(timer);reject(e);};
    try{
    eda.sys_WebSocket.register(socketId,BRIDGE_URL,async event=>{
      let request;
      try{
        request=JSON.parse(event.data);
        if(request.type==='ready'){if(finish())eda.sys_Dialog.showInformationMessage('已连接本机 MCP 服务，当前为只读模式。','MCP 桥接');return;}
        if(!request.id)return;
        if(running)throw Error('已有请求执行中');
        running=true;
        try{const result=await execute(eda,request,writes());eda.sys_WebSocket.send(socketId,JSON.stringify({id:request.id,result}));}finally{running=false;}
      }catch(e){if(request?.id)eda.sys_WebSocket.send(socketId,JSON.stringify({id:request.id,error:String(e.message||e)}));}
    },()=>{try{eda.sys_WebSocket.send(socketId,JSON.stringify({type:'hello',token:BRIDGE_TOKEN}));}catch(e){fail(e);}});
    }catch(e){fail(e);}
    });
  }catch(e){eda.sys_Dialog.showInformationMessage('连接失败：'+String(e)+'\n请开启扩展的外部交互权限，并启动本机服务。','MCP 桥接');}
}
export async function enableWrites(){if(!await eda.sys_Storage.setExtensionUserConfig(writeKey,Date.now()+4*60*60*1000))throw Error('写入开关保存失败');eda.sys_Dialog.showInformationMessage('已允许写入，有效期 4 小时。重新连接或切换只读会关闭写入。','MCP 桥接');}
export async function disableWrites(){await eda.sys_Storage.setExtensionUserConfig(writeKey,0);eda.sys_Dialog.showInformationMessage('已切换为只读模式。','MCP 桥接');}
export async function disconnect(){await eda.sys_Storage.setExtensionUserConfig(writeKey,0);const socketId=eda.sys_Storage.getExtensionUserConfig(socketKey);if(socketId)eda.sys_WebSocket.close(socketId);await eda.sys_Storage.setExtensionUserConfig(socketKey,'');eda.sys_Dialog.showInformationMessage('已断开本机服务。','MCP 桥接');}
export function activate(){}
