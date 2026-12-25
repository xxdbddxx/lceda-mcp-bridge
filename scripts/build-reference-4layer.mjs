// MIT-NC (Non-Commercial). Original reference design and generator.
// Permission to use, copy, modify and distribute for non-commercial purposes
// with this notice. Provided as is, without warranty. Diagnostic fixture only.
import { mkdir, writeFile } from 'node:fs/promises';

const notice = 'MIT-NC (Non-Commercial). Use, copy, modify and distribute for non-commercial purposes with this notice. No warranty. Diagnostic fixture only.';
const name = 'reference-4layer-mcu';
const root = new URL('../test/fixtures/'+name+'/',import.meta.url);
const pcb = '4400120044001200', board = 'b400120044001200';
const schematic = 'c400120044001200', sheet = 'd400120044001200';
const updateTime = 1798156800000, revision = {source:'',version:String(updateTime),updateTime};
const date = '2026-12-25 00:00:00';
const manifest = {
  name,content:notice,owner_uuid:'',creator_uuid:'',modifier_uuid:'',created_at:date,updated_at:date,
  archive:false,cbb_project:0,thumb:'',ticket:1,g_ticket:1,boards:[],block_symbol_attrs_groups:{},
  default_sheet:sheet,branch_uuid:'',pcb_count:1,format:'folder',
  profile:{
    boards:{[board]:{uuid:board,title:'Board1',zIndex:1}},
    schematics:{[schematic]:{uuid:schematic,name:'Schematic1',board,...revision}},
    sheets:{[sheet]:{uuid:sheet,title:'P1',schematic_uuid:schematic,zIndex:1,...revision}},
    pcbs:{[pcb]:{uuid:pcb,title:'PCB1',board,parent_uuid:'',...revision}},
    panels:{},blockSymbols:{},owner:{},simSchematics:{},simulations:{},
  },config:{defaultSheet:sheet,settings:{}},
};

let serial = 0;
const id = () => 'a'+(++serial).toString(16).padStart(15,'0');
const client = id();
function log() {
  const rows = [];
  const emit = (header,data) => rows.push(JSON.stringify(header)+'||'+JSON.stringify(data)+'|');
  function put(type,data,key = id()) {
    emit({type,ticket:rows.length+1,id:Array.isArray(key) ? JSON.stringify([type,...key]) : key},data);
    return key;
  }
  function doc(docType,uuid,title,extra = {}) {
    emit({type:'DOCHEAD'},{docType,client,uuid,updateTime,version:String(updateTime),editVersion:'2.3.0',user:{}});
    put('META',{title,description:notice,source:'',...extra},'META');
    if (docType === 'DEVICE') return;
    const canvas = {originX:0,originY:0};
    if (docType === 'FOOTPRINT' || docType === 'PCB') {
      Object.assign(canvas,{unit:'mil',gridXSize:5,gridYSize:5,snapXSize:5,snapYSize:5,
        altSnapXSize:1,altSnapYSize:1,gridType:'GRID',multiGridType:'NONE',multiGridRatio:5,
        highlightValue:0.5,layerBrightness:'NORMAL'});
    }
    put('CANVAS',canvas,'CANVAS');
  }
  return {doc,put,text:() => rows.join('\n')+'\n'};
}
const {doc,put,text} = log(), sch = log(), pcbLibrary = log();
const layers = {
  1:'TOP',2:'BOTTOM',3:'TOP_SILK',4:'BOT_SILK',5:'TOP_SOLDER_MASK',6:'BOT_SOLDER_MASK',
  7:'TOP_PASTE_MASK',8:'BOT_PASTE_MASK',11:'OUTLINE',12:'MULTI',15:'SIGNAL',16:'SIGNAL',
  361:'SUBSTRATE',362:'SUBSTRATE',363:'SUBSTRATE',
};
function layerTable(outerOnly = false) {
  for (const [key,layerType] of Object.entries(layers)) {
    const n = Number(key);
    if (outerOnly && n > 12) continue;
    const layerName = n >= 361 ? 'Dielectric'+(n-360) : n >= 15 ? 'INNER_'+(n-14) : layerType;
    put('LAYER',{layerId:n,layerType,layerName,use:true,show:true,locked:false,
      activeColor:({1:'#FF0000',2:'#0000FF',15:'#A040B0',16:'#00A060'})[n] ?? '#CCCC66',
      activateTransparency:1,inactiveColor:'#777777',inactiveTransparency:1},[n]);
  }
  put('ACTIVE_LAYER',{layerId:1},'ACTIVE_LAYER');
}

const range = n => Array.from({length:n},(_,i) => i);
const packages = new Map();
const suffix = {Device:'e0',Footprint:'e100',Designator:'e101',Value:'e102'};
function pcbAttr(parentId,key,value,x=null,y=null) {
  const visible = x !== null;
  put('ATTR',{groupID:0,parentId,layerId:3,x,y,key,value,keyVisible:false,valueVisible:visible,
    fontFamily:'default',fontSize:26,strokeWidth:4,bold:0,italic:0,
    origin:visible ? 'CENTER_MIDDLE' : 'LEFT_BOTTOM',angle:0,reverse:false,expansion:0,mirror:false,
    locked:false,zIndex:parentId ? 1 : Number(suffix[key].slice(1)),
    ...(parentId ? {partitionId:'',specialColor:null} : {})},parentId+suffix[key]);
}
function footprint(title,coords) {
  const fp = id(), symbol = id(), device = id(), partId = id();
  doc('FOOTPRINT',fp,title,{docType:4,tags:[]});
  layerTable(true);
  const pads = coords.map(([centerX,centerY,width,height],i) => put('PAD',{
    groupId:0,netName:'',layerId:1,num:String(i+1),centerX,centerY,padAngle:0,hole:null,
    defaultPad:{padType:'RECT',width,height,radius:0},specialPad:[],padOffsetX:0,padOffsetY:0,
    relativeAngle:0,plated:true,padType:'NORMAL',topSolderExpansion:2,bottomSolderExpansion:2,
    topPasteExpansion:0,bottomPasteExpansion:0,locked:false,zIndex:i+1,connectMode:null,
    spokeSpace:null,spokeWidth:null,spokeAngle:null,padLen:0,
  },'e'+(i+1)));
  pcbAttr('','Footprint',title);
  pcbAttr('','Designator','U?');
  pcbAttr('','Value','');
  packages.set(title,{fp,symbol,device,partId,pads,coords});
}
footprint('QFP-48',range(12).map(i => [-170,110-i*20,56,11])
  .concat(range(12).map(i => [i*20-110,-170,11,56]),range(12).map(i => [170,i*20-110,56,11]),
    range(12).map(i => [110-i*20,170,11,56])));
footprint('SOIC-8',range(4).map(i => [-100,75-i*50,60,24]).concat(range(4).map(i => [100,i*50-75,60,24])));
footprint('USB-4P',range(4).map(i => [0,30-i*20,55,12]));
footprint('0603',[[-31,0,34,36],[31,0,34,36]]);

doc('PCB',pcb,'PCB1',{board,parent:'',zIndex:null});
layerTable();
for (const [n,zIndex,dielectric] of [[1,1000],[361,1001,7.874],[15,2000],[362,2001,41.732],
  [16,3000],[363,3001,7.874],[2,9000]]) {
  put('LAYER_PHYS',{material:dielectric ? 'FR4' : 'Copper',thickness:dielectric ?? 1.378,
    permittivity:dielectric ? 4.5 : null,lossTangent:dielectric ? .02 : null,isKeepIsland:true,zIndex},[n]);
}
const rule = (type,key,context) => put('RULE',{ruleState:'DEFAULT',ruleContext:{unit:'mm',...context}},[type,key]);
const content = range(13).map(i => range(i+1).map(j => i === 9 && j === 8 ? 11.811 : 6));
rule('SAFE','copperThickness1oz',{isForAll:'ALL',safeSpacing:[{layerId:1,isOpen:true,content,columnNames:[]}]});
rule('OTHER','otherClearance',{deviceClearance:0,thru2SmdClearance:0,holeClearance:11.811});
rule('TRACK','copperThickness1oz',{track:{isOpen:true,content:[{layerId:1,stroMin:5,stroDef:10,stroMax:100}]}});
rule('RADIUS','viaSize',{minRadius:10,defRadius:12,maxRadius:196,minInner:5.9,defInner:6,maxInner:124});

const base = {partitionId:'',groupId:0,locked:false,zIndex:-1};
put('POLY',{...base,netName:'',layerId:11,width:6,path:['R',0,2400,3200,2400,0,0],polyType:'BOARD_OUTLINE'});
const nets = new Set();
for (const [order,[layerId,netName,left,right]] of [[15,'GND',100,1780],[15,'GND',1880,3100],[16,'+3V3',100,3100]].entries()) {
  nets.add(netName);
  put('POUR',{...base,layerId,netName,width:.2,name:'Plane'+order,order,path:[['R',left,2300,right-left,2200,0,0]],
    pourType:{pourType:'SOLID',fineness:8},keepIsland:true});
}

// Place the functional groups below a 19-column passive bank. Coordinates in mil.
const parts = [];
function place(ref,title,x,y,value,pins,label) {
  const pkg = packages.get(title);
  const bindings = pkg.pads.map((_,i) => pins[i] ?? 'GPIO_'+ref+'_'+(i+1));
  parts.push({ref,pkg,value,bindings});
  const parentId = put('COMPONENT',{...base,layerId:1,x,y,angle:0,attrs:{'Unique ID':ref},
    pinSwap:false,pinSwapInfo:{},footprintPrimitives:true});
  pkg.pads.forEach((pad,i) => {
    nets.add(bindings[i]);
    put('PAD_NET',{partitionId:'',padNet:bindings[i],padLen:null,propagationDelay:null,attrsMap:{}},
      [parentId,String(i+1),pad]);
  });
  const [tx,ty] = label ?? [x,y+Math.max(...pkg.coords.map(([,cy,,h]) => cy+h/2))+28];
  pcbAttr(parentId,'Device',pkg.device);
  pcbAttr(parentId,'Footprint',pkg.fp);
  pcbAttr(parentId,'Designator',ref,tx,ty);
  pcbAttr(parentId,'Value',value);
}
const mcu = ['ADC_FILT','GND','+3V3','RESET','UART_TX','USB_DM','USB_DP','UART_RX'];
mcu[30] = 'CLK_FAST';
place('U1','QFP-48',1050,900,'MCU48',mcu);
place('J1','USB-4P',180,900,'USB',['VBUS','USB_DM','USB_DP','GND']);
place('U2','SOIC-8',2760,990,'Buck',['VBUS','EN','GND','FB','SW','BOOT','GND','VBUS']);
place('L1','0603',3030,915,'4u7',['SW','+3V3']);
place('U3','SOIC-8',1920,675,'Sense',['SHUNT_IN','GND','ADC_RAW','+3V3','GND','REF','EN','VBUS']);
place('R1','0603',1671,800,'10mR',['VBUS','SHUNT_IN']);
place('R2','0603',460,1010,'1k',['ADC_RAW','ADC_FILT']);
place('C1','0603',681,1167.5,'10nF',['ADC_FILT','GND']);
// Paired pull resistors provide actual terminals for the routing exercises.
const terminals = [
  ['UART_TX',150,180,370,340],['UART_RX',500,180,720,340],
  ['RESET',840,180,924,252],['GPIO_U1_9',1100,180,1350,180],
  ['GPIO_U1_10',1510,180,1650,320],['VBUS',1880,180,2370,180],
  ['GPIO_U1_11',2520,400,2780,486.6667],
];
for (const [i,[net,x,y,u,v]] of terminals.entries()) {
  place('R'+(4+i*2),'0603',x-31,y,'100k',['GND',net]);
  place('R'+(5+i*2),'0603',u+31,v,'100k',[net,'GND']);
}
place('C55','0603',2181,800,'1nF',['SHUNT_IN','VBUS']);
place('R19','0603',2231,910,'10k',['CLK_FAST','GND']);
for (let i=0; i<112; i++) {
  if (i===53 || (i>=55 && i<=68) || i===70) continue;
  const x = 150+i%19*160, y = 1400+Math.floor(i/19)*170;
  const cap = i<54, ref = cap ? 'C'+(i+2) : 'R'+(i-51);
  let label;
  if (i<4) label = [x-31,y];                         // ink on copper
  else if (i<12) label = [x+(i%2 ? -68 : 68),y+46]; // four overlapping pairs
  else if (i>=19 && i<23) label = [x+160,y-46];     // neighboring owner
  const pins = cap ? [i===0 ? 'VBUS' : '+3V3','GND'] :
    [i===54 ? 'VIA_TEST' : mcu[8+(i-55)%40] ?? 'GPIO_U1_'+(9+(i-55)%40),'+3V3'];
  place(ref,'0603',x,y,cap ? '100nF' : '10k',pins,label);
}

function route(netName,points,width=8,layerId=1) {
  nets.add(netName);
  for (let i=1; i<points.length; i++) {
    const [startX,startY] = points[i-1], [endX,endY] = points[i];
    put('LINE',{...base,netName,layerId,startX,startY,endX,endY,width});
  }
}
route('USB_DM',[[180,910],[880,910]]);
route('USB_DP',[[180,890],[880,890]]);
route('CLK_FAST',[[1220,910],[2200,910]]);
route('ADC_FILT',[[491,1010],[880,1010]]);
route('ADC_FILT',[[650,1010],[650,1167.5]]);
route('SHUNT_IN',[[1702,800],[2150,800]],1/.0254);
route('SHUNT_IN',[[1820,800],[1820,750]]);
route('SW',[[2860,915],[2999,915]],24);
route('UART_TX',[[150,180],[370,340]]);
route('UART_RX',[[500,180],[720,340]]);
route('RESET',range(14).map(i => [840+12*Math.ceil(i/2),180+12*Math.floor(i/2)]));
route('GPIO_U1_9',[[1100,180],[1100,320],[1350,320],[1350,180]]);
route('GPIO_U1_10',[[1510,180],[1650,180],[1650,320],[1510,180]]);
const endNeck = 2070+3/.0254;
route('VBUS',[[1880,180],[2070,180]],1/.0254);
route('VBUS',[[2070,180],[endNeck,180]],.25/.0254);
route('VBUS',[[endNeck,180],[2370,180]],1/.0254);

// The 31 mil aperture lies between adjacent 0.2 mm search rows.
// At slope 1/3 the original trace clears both round ends by >6 mil.
route('GND',[[2650,160],[2650,427.8]]);
route('GND',[[2650,458.8],[2650,700]]);
route('GPIO_U1_11',[[2520,400],[2780,486.6667]]);
const viaX = 150+16*160-31;
put('VIA',{...base,netName:'VIA_TEST',centerX:viaX,centerY:1740,viaType:'NORMAL',
  viaDiameter:24,holeDiameter:12,ruleName:'',topSolderExpansion:null,bottomSolderExpansion:null});
route('VIA_TEST',[[viaX,1740],[viaX,1610]],8,2);
for (const net of nets) put('NET',{netType:null,specialColor:null,retLine:true,differentialName:null,
  isPositiveNet:false,equalLengthGroupName:null},[net]);

// Schematic pins and net-label stubs share the PCB pin-number table.
const graphic = {groupId:'',locked:false,zIndex:1};
function attr(parentId,key,value,partId='',x=null,y=null) {
  sch.put('ATTR',{...graphic,partId,parentId,key,value,keyVisible:false,valueVisible:x!==null,x,y,
    rotation:0,color:null,fillColor:null,fontFamily:null,fontSize:8,strikeout:false,underline:false,
    italic:false,fontWeight:false,align:'LEFT_BOTTOM',version:'2.0'});
}
for (const [title,pkg] of packages) {
  const {symbol,device,partId,fp,pads} = pkg;
  const half = pads.length/2, h = half*6;
  // Share document UUIDs, but keep primitive IDs unique across the project.
  for (const file of [sch,pcbLibrary]) file.doc('SYMBOL',symbol,title,{docType:2,tags:[]});
  sch.put('PART',{BBOX:[-30,-h,30,h],title:''},partId);
  sch.put('RECT',{...graphic,partId,dotX1:-20,dotY1:-h,dotX2:20,dotY2:h,radiusX:0,radiusY:0,
    rotation:0,strokeColor:null,strokeStyle:'SOLID',fillColor:null,strokeWidth:1,fillStyle:'NONE'});
  pkg.terminals = pads.map((_,i) => {
    const x = i<half ? -30 : 30, y = h-6-12*(i%half);
    const pin = sch.put('PIN',{...graphic,partId,display:true,x,y,length:10,rotation:x<0 ? 0 : 180,color:null,pinShape:'NONE'});
    for (const key of ['Pin Name','Pin Number']) attr(pin,key,String(i+1),partId);
    return [x,y];
  });
  for (const file of [sch,pcbLibrary]) {
    file.doc('DEVICE',device,title,{tags:[],images:[],attributes:{Symbol:symbol,Footprint:fp,'Convert to PCB':'yes'}});
  }
}
sch.doc('SCH_PAGE',sheet,'P1',{schematic,parent:schematic,schematic_uuid:schematic,zIndex:1});
for (const [i,{ref,pkg,value,bindings}] of parts.entries()) {
  const x = 150+i%10*240, y = -190-(i ? 220 : 0)-Math.floor(i/10)*110;
  const owner = sch.put('COMPONENT',{...graphic,x,y,partId:pkg.partId,rotation:0,isMirror:false,attrs:{'Unique ID':ref}});
  attr(owner,'Symbol',pkg.symbol);
  attr(owner,'Device',pkg.device);
  attr(owner,'Designator',ref,'',x-20,y+pkg.pads.length*3+4);
  attr(owner,'Value',value,'',x-20,y-pkg.pads.length*3-14);
  pkg.terminals.forEach(([dx,dy],j) => {
    const lineGroup = sch.put('WIRE',{...graphic}), startX = x+dx, startY = y+dy;
    sch.put('LINE',{...graphic,lineGroup,startX,startY,endX:startX+Math.sign(dx)*20,endY:startY,
      strokeColor:null,strokeWidth:1,strokeStyle:'SOLID',fillColor:null,fillStyle:null});
    attr(lineGroup,'NET',bindings[j]);
  });
}
for (const [file,data] of [[name+'.eprj3',JSON.stringify(manifest,null,2)+'\n'],
  ['pcb/PCB1.epcb2',pcbLibrary.text()+text()],['sch/Schematic1/P1.esch2',sch.text()]]) {
  const target = new URL(file,root);
  await mkdir(new URL('.',target),{recursive:true});
  await writeFile(target,data);
}
