import fs from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import JSZip from 'jszip';
import { deflateSync } from 'node:zlib';
import { config,root } from '../src/config.mjs';
import pkg from '../package.json' with { type: 'json' };
export async function packageExtension(cfg) {
const items=[['connect','连接本机服务（只读）'],['enableWrites','允许写入'],['disableWrites','切换只读'],['disconnect','断开连接']].map(([registerFn,title])=>({id:registerFn,title,registerFn}));
const manifest={name:'lceda-mcp-bridge',uuid:'5bd7789e58a64a7388ab93f8f29d2a91',displayName:'本机 MCP 桥接',description:'通过本机 MCP 读取和编辑 PCB',version:'0.1.0',publisher:'Local',engines:{eda:'^3.2.0'},license:'MIT',categories:'Other',activationEvents:{},entry:'./dist/index',headerMenus:Object.fromEntries(['home','pcb','sch'].map(key=>[key,[{id:'local-mcp',title:'MCP 桥接',menuItems:items}]]))};
// Keep the complete official metadata shape for extension-manager detail views.
Object.assign(manifest,{version:pkg.version,repository:{type:'git',url:''},keywords:['PCB','MCP','Local'],images:{logo:'./images/logo.png'},homepage:'',bugs:'',dependentExtensions:{}});
const result=await build({entryPoints:[path.join(root,'extension/index.js')],bundle:true,write:false,format:'iife',globalName:'edaEsbuildExportName',platform:'browser',minify:false,define:{BRIDGE_URL:JSON.stringify(`ws://127.0.0.1:${cfg.port}/eda`),BRIDGE_TOKEN:JSON.stringify(cfg.token)}});
const zip=new JSZip();zip.file('extension.json',JSON.stringify(manifest,null,2));zip.file('dist/index.js',result.outputFiles[0].contents);
zip.file('README.md',await fs.readFile(path.join(root,'extension/README.md')));
zip.file('CHANGELOG.md','## 0.7.0\n增加官方 CLI 只读接入和 PCB 模型分页。扩展原有读写权限保持不变。\n\n## 0.6.3\n新增 add_region：创建顶/底层矩形规则区域（如铺铜禁止区），默认预览、需开启写入并回读。\n\n## 0.6.2\n安装孔按ID原生修改；板框与安装孔须用保存工程核实，避免缓存假象；增加失效规则区和旧板框清理。\n');
// Small native PNG icon: blue tile with a white bridge. No external asset needed.
const crc32=b=>{let c=0xffffffff;for(const n of b){c^=n;for(let k=0;k<8;k++)c=(c>>>1)^((c&1)?0xedb88320:0);}return (c^0xffffffff)>>>0;};
const chunk=(type,data)=>{const t=Buffer.from(type),len=Buffer.alloc(4),crc=Buffer.alloc(4);len.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([t,data])));return Buffer.concat([len,t,data,crc]);};
const size=512,raw=Buffer.alloc(size*(1+size*3));
for(let y=0;y<size;y++)for(let x=0;x<size;x++){const white=(y>=210&&y<250&&x>=85&&x<427)||((x>=105&&x<145||x>=367&&x<407)&&y>=160&&y<370);const i=y*(1+size*3)+1+x*3;raw[i]=white?255:30;raw[i+1]=white?255:100;raw[i+2]=white?255:180;}
const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(size,0);ihdr.writeUInt32BE(size,4);ihdr[8]=8;ihdr[9]=2;
zip.file('images/logo.png',Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]));
return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'});
}

if (import.meta.main) {
  const bytes = await packageExtension(config());
  await fs.mkdir(path.join(root,'outputs'),{recursive:true});
  const file = path.join(root, `outputs/lceda-mcp-bridge-${pkg.version}.eext`);
  await fs.writeFile(file, bytes);
  console.log(file);
}
