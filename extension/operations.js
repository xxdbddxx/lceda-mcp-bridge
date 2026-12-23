import pkg from '../package.json' with { type: 'json' };
const mm=value=>value*0.0254;
const mil=value=>value/0.0254;
function component(c){return {primitiveId:c.getState_PrimitiveId(),designator:c.getState_Designator(),name:c.getState_Name(),xMm:mm(c.getState_X()),yMm:mm(c.getState_Y()),rotation:c.getState_Rotation(),layer:c.getState_Layer(),locked:c.getState_PrimitiveLock(),pads:c.getState_Pads()};}
export async function execute(eda,request,writeEnabled){
  const {method,args:a={},deadline}=request;
  function fresh(){if(!Number.isFinite(deadline)||Date.now()>deadline)throw Error('请求过期，未执行后续操作');}
  async function guard(){fresh();const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();fresh();if(d?.uuid!==a.documentUuid||d?.documentType!==3)throw Error('当前 PCB 与请求文档不一致');return d;}
  fresh();
  if(method==='document')return {document:await eda.dmt_SelectControl.getCurrentDocumentInfo(),writeEnabled,units:'mm',bridgeVersion:pkg.version};
  await guard();
  if(method==='delete_outline'||method==='delete_region'){
    const api=method==='delete_outline'?eda.pcb_PrimitivePolyline:eda.pcb_PrimitiveRegion;
    const obj=(await api.getAll()).find(p=>p.getState_PrimitiveId()===a.primitiveId);if(!obj)throw Error('目标图元不存在');
    const before=JSON.parse(JSON.stringify(obj));
    if(before.layer!==a.expectedLayer||(method==='delete_outline'&&before.layer!==11)||(before.primitiveLock&&a.allowLocked!==true))throw Error('图层或锁定状态不符');
    if(method==='delete_region'&&JSON.stringify(before.ruleType)!==JSON.stringify(a.expectedRuleTypes))throw Error('区域规则不符');
    if(a.apply!==true)return {preview:true,before};
    if(!writeEnabled)throw Error('请开启写入');await guard();
    if(!await api.delete(a.primitiveId))throw Error('删除失败');
    await guard();if((await api.getAll()).some(p=>p.getState_PrimitiveId()===a.primitiveId))throw Error('图元仍存在，请检查画布，不要重试');
    return {applied:true,before,after:null};
  }
  async function copperLayer(layer){const count=await eda.pcb_Layer.getTheNumberOfCopperLayers();if(!Number.isInteger(layer)||!([1,2].includes(layer)||(layer>=15&&layer<15+count-2)))throw Error('无效或未启用的铜层');}
  if(method==='delete_via'){
    const obj=await eda.pcb_PrimitiveVia.get(a.primitiveId);if(!obj)throw Error('过孔不存在');
    const before=JSON.parse(JSON.stringify(obj));
    if(before.net!==a.expectedNet||before.primitiveLock)throw Error('过孔网络或锁定状态与预期不符');
    if(!Number.isFinite(before.holeDiameter)||before.holeDiameter>=mil(2))throw Error('不允许通过此接口删除大安装孔');
    if(a.apply!==true)return {preview:true,before};
    if(!writeEnabled)throw Error('请开启写入');await guard();
    if(!await eda.pcb_PrimitiveVia.delete(a.primitiveId))throw Error('过孔删除失败');
    await guard();if((await eda.pcb_PrimitiveVia.getAll()).some(p=>p.getState_PrimitiveId()===a.primitiveId))throw Error('删除后过孔仍存在，请检查画布，不要重试');
    return {applied:true,before,after:null};
  }
  if(['add_pour','modify_pour','delete_pour','rebuild_pour'].includes(method)){
    let obj,before;
    if(method!=='add_pour'){
      obj=await eda.pcb_PrimitivePour.get(a.primitiveId);if(!obj)throw Error('覆铜边框不存在');
      before=JSON.parse(JSON.stringify(obj));
      if(before.net!==a.expectedNet||before.layer!==a.expectedLayer||before.primitiveLock)throw Error('覆铜网络、图层或锁定状态与预期不符');
      await copperLayer(before.layer);
    }
    let polygon,property;
    if(method==='add_pour'||method==='modify_pour'){
      const radius=a.radiusMm??0,width=a.lineWidthMm??0.254,priority=a.priority??0;
      if(!['xMm','topYMm','widthMm','heightMm'].every(k=>Number.isFinite(a[k])&&Math.abs(a[k])<=10000)||a.widthMm<=0||a.heightMm<=0||!Number.isFinite(radius)||radius<0||radius>Math.min(a.widthMm,a.heightMm)/2)throw Error('覆铜边框尺寸无效');
      if(!Number.isFinite(width)||width<=0||width>10||!Number.isInteger(priority)||priority<0||priority>100||!['solid','45grid','90grid'].includes(a.fillMethod??'solid')||(a.preserveSilos!==undefined&&typeof a.preserveSilos!=='boolean')||(a.name!==undefined&&(typeof a.name!=='string'||a.name.length>128)))throw Error('覆铜参数无效');
      if(method==='add_pour'){
        await copperLayer(a.layer);if(!(await eda.pcb_Net.getAllNetsName()).includes(a.net))throw Error('网络不存在');
      }
      polygon=eda.pcb_MathPolygon.createPolygon(['R',mil(a.xMm),mil(a.topYMm),mil(a.widthMm),mil(a.heightMm),0,mil(radius)]);
      if(!polygon)throw Error('覆铜多边形创建失败');
      property={complexPolygon:polygon,pourFillMethod:a.fillMethod??'solid',preserveSilos:a.preserveSilos??false,pourName:a.name??'MCP pour',pourPriority:priority,lineWidth:mil(width)};
    }
    if(a.apply!==true)return {preview:true,method,before,proposed:a,units:'mm'};
    if(!writeEnabled)throw Error('请开启写入');await guard();
    if(method==='delete_pour'){
      if(!await eda.pcb_PrimitivePour.delete(a.primitiveId))throw Error('覆铜删除失败');
      await guard();if((await eda.pcb_PrimitivePour.getAll()).some(p=>p.getState_PrimitiveId()===a.primitiveId))throw Error('删除后覆铜边框仍存在，请检查画布，不要重试');
      return {applied:true,before,after:null};
    }
    if(method==='rebuild_pour'){
      const result=await obj.rebuildCopperRegion();
      if(!result)throw Error('未返回覆铜填充，区域可能为空或重建失败；请回读检查，不要重试');
      await guard();return {applied:true,before,poured:JSON.parse(JSON.stringify(result))};
    }
    const result=method==='add_pour'
      ?await eda.pcb_PrimitivePour.create(a.net,a.layer,polygon,property.pourFillMethod,property.preserveSilos,property.pourName,property.pourPriority,property.lineWidth,false)
      :await eda.pcb_PrimitivePour.modify(a.primitiveId,property);
    if(!result)throw Error('覆铜边框操作失败，请回读检查，不要重试');
    await guard();const id=result.getState_PrimitiveId();const after=await eda.pcb_PrimitivePour.get(id);
    if(!after)throw Error('无法回读覆铜边框，请检查画布');
    return {applied:true,primitiveId:id,before,after:JSON.parse(JSON.stringify(after)),needsRebuild:true};
  }
  if(method==='add_region'){
    // Rectangular rule region (e.g. pour keepout under an IC body). Only explicit, known rule types.
    const allowed=[2,5,6,7,8,9],rules=a.ruleTypes;
    if(![1,2].includes(a.layer))throw Error('区域只允许顶层或底层');
    if(!Array.isArray(rules)||!rules.length||!rules.every(r=>allowed.includes(r))||new Set(rules).size!==rules.length)throw Error('区域规则类型无效');
    if(!['xMm','topYMm','widthMm','heightMm'].every(k=>Number.isFinite(a[k])&&Math.abs(a[k])<=10000)||a.widthMm<=0||a.heightMm<=0)throw Error('区域尺寸无效');
    if(a.name!==undefined&&(typeof a.name!=='string'||a.name.length>128))throw Error('区域名称无效');
    const polygon=eda.pcb_MathPolygon.createPolygon(['R',mil(a.xMm),mil(a.topYMm),mil(a.widthMm),mil(a.heightMm),0,0]);
    if(!polygon)throw Error('区域多边形创建失败');
    if(a.apply!==true)return {preview:true,method,proposed:a,units:'mm'};
    if(!writeEnabled)throw Error('请开启写入');await guard();
    const before=(await eda.pcb_PrimitiveRegion.getAll()).map(r=>r.getState_PrimitiveId());
    const result=await eda.pcb_PrimitiveRegion.create(a.layer,polygon,rules,a.name??'MCP region',mil(0.1),false);
    if(!result)throw Error('区域创建失败，请回读检查，不要重试');
    await guard();const id=result.getState_PrimitiveId();
    const after=(await eda.pcb_PrimitiveRegion.getAll()).find(r=>r.getState_PrimitiveId()===id);
    if(!after)throw Error('无法回读区域，请检查画布');
    return {applied:true,primitiveId:id,newId:!before.includes(id),after:JSON.parse(JSON.stringify(after)),needsRebuild:rules.includes(7)};
  }
  if(method==='routing_geometry')return {layers:await eda.pcb_Layer.getAllLayers(),stackingName:typeof eda.pcb_Layer.getCurrentPhysicalStackingConfigurationName==='function'?await eda.pcb_Layer.getCurrentPhysicalStackingConfigurationName():null,stacking:typeof eda.pcb_Layer.getCurrentPhysicalStackingConfiguration==='function'?eda.pcb_Layer.getCurrentPhysicalStackingConfiguration():null,pours:JSON.parse(JSON.stringify(await eda.pcb_PrimitivePour.getAll())),fills:JSON.parse(JSON.stringify(await eda.pcb_PrimitiveFill.getAll())),regions:JSON.parse(JSON.stringify(await eda.pcb_PrimitiveRegion.getAll()))};
  if(method==='project_backup'){
    const d=await guard();if(!d.parentProjectUuid)throw Error('当前 PCB 没有关联工程');
    const file=await eda.sys_FileManager.getProjectFileByProjectUuid(d.parentProjectUuid,'PCB-checkpoint',undefined,'epro2');
    await guard();if(!file)throw Error('原生工程导出失败');if(file.size>5*1024*1024)throw Error('工程超过桥接单次传输限制，请从 EDA 导出原生工程');
    const bytes=new Uint8Array(await file.arrayBuffer());let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
    return {fileName:file.name,size:bytes.length,base64:btoa(binary)};
  }
  if(method==='modify_track'||method==='delete_track'){
    const lines=await eda.pcb_PrimitiveLine.getAll();const obj=lines.find(x=>x.getState_PrimitiveId()===a.primitiveId);if(!obj)throw Error('走线不存在');const before=JSON.parse(JSON.stringify(obj));await copperLayer(before.layer);
    if(before.net!==a.expectedNet||before.layer!==a.expectedLayer||before.primitiveLock)throw Error('走线网络、图层或锁定状态与预期不符');
    const property={};if(method==='modify_track'){
      const keys={x1Mm:'startX',y1Mm:'startY',x2Mm:'endX',y2Mm:'endY',widthMm:'lineWidth'};
      for(const [k,v] of Object.entries(keys))if(a[k]!==undefined){if(!Number.isFinite(a[k])||Math.abs(a[k])>10000||(k==='widthMm'&&(a[k]<=0||a[k]>10)))throw Error('无效走线参数');property[v]=mil(a[k]);}
      if(!Object.keys(property).length)throw Error('没有修改参数');
    }
    if(a.apply!==true)return {preview:true,before,property};if(!writeEnabled)throw Error('请开启写入');await guard();
    const result=method==='delete_track'?await eda.pcb_PrimitiveLine.delete(a.primitiveId):await eda.pcb_PrimitiveLine.modify(a.primitiveId,property);
    if(!result)throw Error('走线操作失败');return {applied:true,before,after:method==='delete_track'?null:JSON.parse(JSON.stringify(result))};
  }
  if(method==='silkscreen'){
    return {attributes:JSON.parse(JSON.stringify(await eda.pcb_PrimitiveAttribute.getAll())),strings:JSON.parse(JSON.stringify(await eda.pcb_PrimitiveString.getAll()))};
  }
  if(method==='move_silkscreen'){
    if(!['attribute','string'].includes(a.kind))throw Error('无效文字类型');
    const api=a.kind==='attribute'?eda.pcb_PrimitiveAttribute:eda.pcb_PrimitiveString;
    const obj=await api.get(a.primitiveId);if(!obj)throw Error('文字不存在');
    const before=JSON.parse(JSON.stringify(obj));
    if(![3,4].includes(before.layer))throw Error('仅允许调整丝印层文字');
    if(!['xMm','yMm','rotation','fontSizeMm','lineWidthMm'].every(k=>Number.isFinite(a[k])))throw Error('文字参数无效');
    if(a.fontSizeMm<.6||a.fontSizeMm>3||a.lineWidthMm<.1||a.lineWidthMm>.4)throw Error('字号或线宽无效');
    if(a.apply!==true)return {preview:true,before,proposed:a};
    if(!writeEnabled)throw Error('请开启写入');await guard();
    const result=await api.modify(a.primitiveId,{x:mil(a.xMm),y:mil(a.yMm),rotation:a.rotation,fontSize:mil(a.fontSizeMm),lineWidth:mil(a.lineWidthMm)});
    if(!result)throw Error('丝印更新失败');return {applied:true,before,after:JSON.parse(JSON.stringify(result))};
  }
  if(method==='resize_outline'){
    if(!['xMm','topYMm','widthMm','heightMm','radiusMm'].every(k=>Number.isFinite(a[k])))throw Error('板框参数无效');
    if(a.widthMm<=0||a.heightMm<=0||a.radiusMm<0||a.radiusMm>Math.min(a.widthMm,a.heightMm)/2)throw Error('板框尺寸无效');
    const outline=await eda.pcb_PrimitivePolyline.get(a.primitiveId);
    if(!outline||outline.getState_Layer()!==11)throw Error('目标不是板框折线');
    const before=JSON.parse(JSON.stringify(outline));
    const polygon=eda.pcb_MathPolygon.createPolygon(['R',mil(a.xMm),mil(a.topYMm),mil(a.widthMm),mil(a.heightMm),0,mil(a.radiusMm)]);
    if(!polygon)throw Error('板框多边形创建失败');
    if(a.apply!==true)return {preview:true,before,proposed:a};
    if(!writeEnabled)throw Error('请开启写入');await guard();
    const result=await eda.pcb_PrimitivePolyline.modify(a.primitiveId,{polygon});if(!result)throw Error('板框更新失败');
    await guard();const id=result.getState_PrimitiveId();
    // getAll can retain the replaced ID. Do not delete what may only be cache:
    // verify the saved native project before deciding there are duplicate frames.
    return {applied:true,before,primitiveId:id,needsNativeVerification:true};
  }
  if(method==='move_mounting_hole'){
    if(!Number.isFinite(a.xMm)||!Number.isFinite(a.yMm))throw Error('孔位置无效');
    const hole=await eda.pcb_PrimitiveVia.get(a.primitiveId);if(!hole)throw Error('孔不存在');
    const before=JSON.parse(JSON.stringify(hole));
    if(before.net||before.holeDiameter<mil(2))throw Error('仅允许移动无网络的大安装孔');
    if(a.apply!==true)return {preview:true,before,proposed:a};
    if(!writeEnabled)throw Error('请开启写入');await guard();
    // setState mutates cached API objects even if done() rejects. Use the native
    // ID-based modifier; the host also verifies saved epro2 coordinates.
    const result=await eda.pcb_PrimitiveVia.modify(a.primitiveId,{x:mil(a.xMm),y:mil(a.yMm)});
    if(!result)throw Error('孔修改未返回结果，请检查画布，不要重试');
    await guard();const id=result.getState_PrimitiveId();const all=await eda.pcb_PrimitiveVia.getAll();
    const after=all.find(p=>p.getState_PrimitiveId()===id);
    if(!after||Math.hypot(after.x-mil(a.xMm),after.y-mil(a.yMm))>.4||after.net!==before.net||after.holeDiameter!==before.holeDiameter)throw Error('孔位置回读不符，请检查画布，不要重试');
    return {applied:true,before,primitiveId:id,after:JSON.parse(JSON.stringify(after)),needsNativeVerification:true};
  }
  if(method==='save_document'){
    if(!writeEnabled)throw Error('请开启写入');await guard();
    const saved=await eda.pcb_Document.save();if(!saved)throw Error('EDA 保存失败');return {saved:true};
  }
  if(method==='layout_geometry'){
    const start=a.offset??0,limit=a.limit??10;
    if(!Number.isInteger(start)||start<0||!Number.isInteger(limit)||limit<1||limit>20)throw Error('无效分页');
    const all=await eda.pcb_PrimitiveComponent.getAll();const rows=[];
    for(const c of all.slice(start,start+limit)){
      await guard();const id=c.getState_PrimitiveId();
      const bbox=await eda.pcb_Primitive.getPrimitivesBBox([id]);
      const pins=await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id);
      rows.push({...component(c),footprint:c.getState_Footprint(),properties:c.getState_OtherProperty(),bboxMm:bbox?Object.fromEntries(Object.entries(bbox).map(([k,v])=>[k,mm(v)])):null,pinsRawMil:JSON.parse(JSON.stringify(pins))});
    }
    return {total:all.length,offset:start,components:rows};
  }
  if(method==='board_geometry'){
    const data={rawUnits:'mil',copperLayers:await eda.pcb_Layer.getTheNumberOfCopperLayers()};
    for(const [key,api] of [['lines',eda.pcb_PrimitiveLine],['arcs',eda.pcb_PrimitiveArc],['polylines',eda.pcb_PrimitivePolyline],['vias',eda.pcb_PrimitiveVia],['pads',eda.pcb_PrimitivePad]]){await guard();data[key]=JSON.parse(JSON.stringify(await api.getAll()));}
    return data;
  }
  if(method==='set_copper_layers'){
    if(![2,4].includes(a.layers))throw Error('仅支持 2 或 4 层');
    const before=await eda.pcb_Layer.getTheNumberOfCopperLayers();
    if(a.apply!==true)return {preview:true,before,after:a.layers};
    if(!writeEnabled)throw Error('请在 EDA 开启写入');await guard();
    if(!await eda.pcb_Layer.setTheNumberOfCopperLayers(a.layers))throw Error('设置层数失败');return {applied:true,before,after:await eda.pcb_Layer.getTheNumberOfCopperLayers()};
  }
  if(method==='components')return (await eda.pcb_PrimitiveComponent.getAll()).map(component).filter(c=>!a.designator||c.designator===a.designator);
  if(method==='nets')return eda.pcb_Net.getAllNetsName();
  if(method==='drc')return eda.pcb_Drc.check(true,false,true);
  if(!['move_component','add_track','add_via'].includes(method))throw Error('不支持的方法');
  const numeric=method==='move_component'?['xMm','yMm']:method==='add_track'?['x1Mm','y1Mm','x2Mm','y2Mm','widthMm']:['xMm','yMm','holeMm','diameterMm'];
  if(numeric.some(k=>!Number.isFinite(a[k])||Math.abs(a[k])>10000))throw Error('无效尺寸或坐标');
  let before;
  if(method==='move_component'){
    const c=await eda.pcb_PrimitiveComponent.get(a.primitiveId);if(!c)throw Error('器件不存在');before=component(c);
    if(before.locked&&a.allowLocked!==true)throw Error('器件已锁定');
    if(a.layer!==undefined&&![1,2].includes(a.layer))throw Error('无效器件层');
    if(a.rotation!==undefined&&(!Number.isFinite(a.rotation)||Math.abs(a.rotation)>360))throw Error('无效角度');
  }else{
    if(!(await eda.pcb_Net.getAllNetsName()).includes(a.net))throw Error('网络不存在');
    if(method==='add_track'){if(a.widthMm<=0||a.widthMm>10)throw Error('无效线宽');if(![1,2].includes(a.layer))await copperLayer(a.layer);}
    if(method==='add_via'&&!(a.diameterMm>a.holeMm&&a.holeMm>0))throw Error('过孔外径必须大于孔径');
  }
  if(a.apply!==true)return {preview:true,method,before,proposed:a,units:'mm'};
  if(!writeEnabled)throw Error('请在 EDA 的 MCP 桥接菜单开启写入。');
  await guard(); // Recheck immediately before the official API mutation.
  let result;
  if(method==='move_component')result=await eda.pcb_PrimitiveComponent.modify(a.primitiveId,{x:mil(a.xMm),y:mil(a.yMm),...(a.rotation===undefined?{}:{rotation:a.rotation}),...(a.layer===undefined?{}:{layer:a.layer})});
  if(method==='add_track')result=await eda.pcb_PrimitiveLine.create(a.net,a.layer,mil(a.x1Mm),mil(a.y1Mm),mil(a.x2Mm),mil(a.y2Mm),mil(a.widthMm));
  if(method==='add_via')result=await eda.pcb_PrimitiveVia.create(a.net,mil(a.xMm),mil(a.yMm),mil(a.holeMm),mil(a.diameterMm));
  if(!result)throw Error('EDA 未返回成功结果，请检查画布再继续');
  return {applied:true,primitiveId:result.getState_PrimitiveId(),before,saveRequested:false};
}
