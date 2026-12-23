import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { pathToFileURL } from 'node:url';
import { config } from './config.mjs';
export function createBroker({port,token,timeout=20000}) {
  let peer, busy=false;
  const pending = new Map();
  const equal = value => typeof value==='string' && Buffer.byteLength(value)===Buffer.byteLength(token) && timingSafeEqual(Buffer.from(value),Buffer.from(token));
  const status = () => ({service:'lceda-mcp-bridge',version:1,connected:peer?.readyState===1,busy});
  function request(method,args) {
    if (!status().connected) return Promise.reject(Error('EDA 未连接：导入扩展，开启外部交互权限，然后点“连接本机服务”。'));
    if (busy) return Promise.reject(Error('EDA 正在执行请求，请等待完成；超时的修改应先检查实际结果。'));
    busy=true;
    const id=randomUUID();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        // Do not unlock an operation whose execution outcome is unknown.
        reject(Error('EDA 响应超时，结果未知。请检查 EDA；不要自动重试修改。必要时在 EDA 断开重连。'));
      },timeout);
      pending.set(id,{resolve,reject,timer});
      peer.send(JSON.stringify({id,method,args,deadline:Date.now()+timeout}));
    });
  }
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');
    const send=(code,data)=>{res.writeHead(code);res.end(JSON.stringify(data));};
    if(req.headers.origin || !equal(req.headers.authorization?.replace(/^Bearer /,''))) return send(403,{error:'Forbidden'});
    if(req.method==='GET' && req.url==='/status') return send(200,status());
    if(req.method!=='POST' || req.url!=='/rpc') return send(404,{error:'Not found'});
    try {
      let body=''; for await (const chunk of req) {body+=chunk; if(body.length>65536) throw Error('Request too large');}
      const {method,args}=JSON.parse(body);
      if(!['document','components','nets','drc','move_component','add_track','add_via','layout_geometry','board_geometry','set_copper_layers','resize_outline','move_mounting_hole','save_document','silkscreen','move_silkscreen','routing_geometry','project_backup','modify_track','delete_track','delete_via','add_pour','modify_pour','delete_pour','rebuild_pour','delete_outline','delete_region','add_region'].includes(method)) throw Error('Unknown method');
      send(200,{result:await request(method,args)});
    } catch(e) {send(400,{error:e.message});}
  });
  const wss=new WebSocketServer({noServer:true,maxPayload:8*1024*1024});
  server.on('upgrade',(req,socket,head)=>{
    if(req.url!=='/eda' || peer?.readyState===1) return socket.destroy();
    // Pair using the first message, never expose the token in a URL or log.
    wss.handleUpgrade(req,socket,head,ws=>{
      const authTimer=setTimeout(()=>ws.close(1008,'Auth timeout'),3000);
      let authenticated=false;
      ws.on('message',raw=>{
        try {
          const m=JSON.parse(raw.toString());
          if(!authenticated){
            if(m.type!=='hello'||!equal(m.token)||peer?.readyState===1) return ws.close(1008,'Unauthorized');
            clearTimeout(authTimer);authenticated=true;peer=ws;ws.send(JSON.stringify({type:'ready'}));return;
          }
          const p=pending.get(m.id);if(!p)return;
          clearTimeout(p.timer);pending.delete(m.id);busy=false;
          if(m.error)p.reject(Error(m.error));else p.resolve(m.result);
        }catch{ws.close(1008,'Invalid message');}
      });
      ws.on('error',()=>{});
      ws.on('close',()=>{clearTimeout(authTimer);if(peer!==ws)return;peer=undefined;busy=false;
        for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('EDA 连接中断，正在执行的修改结果未知。'));}pending.clear();});
    });
  });
  return {server,wss,status,listen:()=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);}),close:()=>{for(const s of wss.clients)s.terminate();wss.close();server.close();}};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const b=createBroker(config());
  b.listen().catch(e=>{if(e.code!=='EADDRINUSE')console.error(e);process.exit(e.code==='EADDRINUSE'?0:1);});
}
