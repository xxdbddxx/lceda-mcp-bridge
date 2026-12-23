import { spawn } from 'node:child_process';
import path from 'node:path';
import { config,root } from './config.mjs';
const cfg=config();
export async function rpc(route,body){
  const res=await fetch(`http://127.0.0.1:${cfg.port}${route}`,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${cfg.token}`,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(25000)});
  const value=await res.json();if(!res.ok||value.error)throw Error(value.error||`HTTP ${res.status}`);return value;
}
export async function ensureBroker(){
  try {const s=await rpc('/status');if(s.service!=='lceda-mcp-bridge')throw Error('Unexpected server');return s;}catch(e){if(!e.cause?.code)throw e;}
  const child=spawn(process.execPath,[path.join(root,'src/broker.mjs')],{detached:true,stdio:'ignore',windowsHide:true});child.unref();
  for(let i=0;i<30;i++){await new Promise(r=>setTimeout(r,100));try{return await rpc('/status');}catch{}}
  throw Error('本机桥接服务启动失败，请检查端口 32179。');
}
