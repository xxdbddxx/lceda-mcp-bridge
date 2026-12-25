import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { boardModel } from './board.mjs';

const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const string = s => typeof s === 'string' && s.length > 0;

function mergeLog(docs,text) {
  let current, client;
  const lines = text.replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/);
  // The official PCB1 sample omits the final terminator on its last tombstone.
  if (lines.at(-1).endsWith('}||')) lines[lines.length-1] += '|';
  for (const [i,line] of lines.entries()) {
    if (!line.trim()) continue;
    const invalid = () => { throw Error('INVALID_EPRJ3_LINE '+(i+1)); };
    // A quoted id or payload may itself contain ||.
    const match = line.match(/^(\{(?:[^"\\]|\\.|"(?:[^"\\]|\\.)*")*?\})\|\|(.*)\|$/);
    if (!match) invalid();
    let header, payload;
    try {
      header = JSON.parse(match[1]);
      payload = match[2] === '' ? null : JSON.parse(match[2]);
    } catch { invalid(); }
    const {type,id,ticket} = header;
    if (!string(type) || (match[2] && (!payload || typeof payload !== 'object' || Array.isArray(payload)))) invalid();
    if (type === 'DOCHEAD') {
      const {uuid,docType} = payload ?? {};
      client = payload?.client ?? '';
      if (!string(uuid) || !string(docType) || typeof client !== 'string') invalid();
      current = docs.get(uuid) ?? {uuid,docType,records:new Map()};
      if (current.docType !== docType) invalid();
      docs.set(uuid,current);
    } else if (type === 'DELETE_DOC') {
      const uuid = payload?.uuid ?? current?.uuid;
      if (!string(uuid)) invalid();
      docs.delete(uuid);
      if (current?.uuid === uuid) current = undefined;
    } else {
      if (!current || !string(id) || !Number.isSafeInteger(ticket)) invalid();
      const key = JSON.stringify([type,id]);
      const old = current.records.get(key);
      if (!old || ticket > old.ticket || (ticket === old.ticket && client >= old.client))
        current.records.set(key,{type,id,ticket,client,payload});
    }
  }
}

export function parseEprj3Log(input) {
  const docs = new Map();
  for (const text of Array.isArray(input) ? input : [input]) mergeLog(docs,text);
  const documents = [...docs.values()].sort((a,b) => cmp(a.docType,b.docType) || cmp(a.uuid,b.uuid))
    .map(({uuid,docType,records}) => {
      const live = [...records.values()].filter(r => r.payload)
        .sort((a,b) => cmp(a.type,b.type) || cmp(a.id,b.id));
      return {docType,uuid,liveCount:live.length,deletedCount:records.size-live.length,
        recordsByType:Object.groupBy(live,r => r.type)};
    });
  return {schema:'lceda.eprj3-log/v1',documents};
}

const tuple = id => id.startsWith('[') ? JSON.parse(id) : [];
const netOf = p => p.netName ?? p.net ?? '';
const base = (primitiveId,p) => ({primitiveId,net:netOf(p),layer:p.layerId,primitiveLock:p.locked ?? false});
const tenth = n => Math.round(n*10)/10;

function pad(id,p,precision) {
  const {defaultPad:s,hole:h} = p;
  const shape = [s.padType,precision(s.width),precision(s.height)];
  if (s.padType === 'RECT') shape.push(s.radius ?? 0);
  return {...base(id,p),net:netOf(p) || null,padNumber:String(p.num ?? ''),
    x:precision(p.centerX),y:precision(p.centerY),rotation:p.padAngle ?? 0,pad:shape,
    hole:!h ? null : h.holeType === 'ROUND' ? ['ROUND',h.width] : [h.holeType,h.width,h.height]};
}

function placements(rows,documents,precision) {
  const footprints = new Map(documents.filter(d => d.docType === 'FOOTPRINT').map(d => [d.uuid,d.recordsByType.PAD ?? []]));
  const attrs = new Map(), bindings = new Map(), owners = new Map();
  for (const {payload:p} of rows.ATTR ?? []) {
    if (!attrs.has(p.parentId)) attrs.set(p.parentId,new Map());
    attrs.get(p.parentId).set(p.key,p.value);
  }
  for (const {id,payload} of rows.PAD_NET ?? []) {
    const [,owner,,local] = tuple(id);
    bindings.set(owner+local,payload.padNet);
  }
  const components = (rows.COMPONENT ?? []).map(({id,payload:p}) => {
    const pinsRawMil = [];
    owners.set(id,pinsRawMil);
    return {primitiveId:id,designator:attrs.get(id)?.get('Designator') ?? '',layer:p.layerId,
      xMm:p.x*0.0254,yMm:p.y*0.0254,rotation:p.angle ?? 0,locked:p.locked ?? false,pinsRawMil};
  });
  const pads = (rows.PAD ?? []).map(({id,payload:p}) => {
    const owner = p.componentId || p.parentId;
    if (owner) {
      if (!owners.has(owner)) throw Error('MISSING_PAD_OWNER');
      owners.get(owner).push({primitiveId:id});
    }
    return pad(id,p,precision);
  });
  const explicit = new Set(pads.map(p => p.primitiveId));
  // Instantiate only pads of an explicitly referenced footprint, in board coordinates.
  for (const {id,payload:c} of rows.COMPONENT ?? []) {
    const ref = attrs.get(id)?.get('Footprint');
    if (!ref) continue;
    if (!footprints.has(ref)) throw Error('MISSING_FOOTPRINT');
    const angle = c.angle ?? 0, rad = angle*Math.PI/180, bottom = c.layerId === 2;
    for (const {id:local,payload:p} of footprints.get(ref)) {
      const key = id+local;
      if (explicit.has(key)) continue;
      const x = bottom ? -p.centerX : p.centerX, y = p.centerY;
      pads.push(pad(key,{...p,netName:bindings.get(key) ?? '',
        layerId:bottom && [1,2].includes(p.layerId) ? 3-p.layerId : p.layerId,
        centerX:c.x+x*Math.cos(rad)-y*Math.sin(rad),centerY:c.y+x*Math.sin(rad)+y*Math.cos(rad),
        padAngle:(angle+(bottom ? -1 : 1)*(p.padAngle ?? 0)+360)%360},precision));
      owners.get(id).push({primitiveId:key});
    }
  }
  return {components,pads};
}

function padPrecision({sdkPadQuantization = true}) {
  if (typeof sdkPadQuantization !== 'boolean') throw Error('INVALID_EPRJ3_OPTIONS');
  return sdkPadQuantization ? tenth : n => n;
}

export function parseEpcb2ToBoard(text,options = {}) {
  const precision = padPrecision(options);
  return buildBoard(parseEprj3Log(text).documents,options.documentUuid,precision);
}

// Project rules store mil even when the editor displays mm. Convert radii to diameters here.
function offlineRules(r) {
  const Spacing = {}, Physics = {};
  for (const {id,payload:{ruleContext:c,ruleState}} of r.RULE) {
    const [,type,name] = tuple(id);
    if (!c || !name) continue;
    const put = (group,key,data) => {
      group[key] ??= Object.create(null);
      group[key][name] = {isSetDefault:ruleState === 'DEFAULT',unit:'mil',...data};
    };
    if (type === 'SAFE') put(Spacing,'Safe Spacing',{tables:{1:c.safeSpacing?.[0]}});
    if (type === 'OTHER') put(Spacing,'Other Spacing',{form:{hole2Hole:c.holeClearance}});
    if (type === 'TRACK') {
      const t = c.track?.content?.[0];
      put(Physics,'Track',{form:{data:{1:{minValue:t?.stroMin,defaultValue:t?.stroDef,maxValue:t?.stroMax}}}});
    }
    if (type === 'RADIUS') {
      const form = {};
      for (const [suffix,prefix] of [['Min','min'],['Default','def'],['Max','max']]) {
        form['viaInnerdiameter'+suffix] = 2*c[prefix+'Inner'];
        form['viaOuterdiameter'+suffix] = 2*c[prefix+'Radius'];
      }
      put(Physics,'Via Size',{form});
    }
    if (type === 'BLIND') put(Physics,'Blind/Buried Via',{table:c.blinds?.content});
  }
  const classes = new Map(), netRules = [];
  for (const {id,payload:p} of r.RULE_SELECTOR ?? []) {
    const [type,name] = tuple(id)[1] ?? [];
    if (!name) continue;
    const rules = p.ruleKeyValue ?? {};
    if (type === 'NET') netRules.push({...rules,type:'net',name,parent:p.parent});
    if (type === 'NET_CLASS' || type === 'NETCLASS') classes.set(name,rules);
  }
  for (const net of netRules) {
    const parent = Array.isArray(net.parent) ? net.parent.at(-1) : net.parent;
    net.inherited = classes.get(parent);
  }
  return {ruleConfig:{name:r.RULE_TEMPLATE?.[0]?.payload.name,config:{Spacing,Physics}},netRules};
}

function buildBoard(documents,documentUuid,precision) {
  const boards = documents.filter(d => d.docType === 'PCB' && (documentUuid === undefined || d.uuid === documentUuid));
  if (!boards.length) throw Error('PCB_DOCUMENT_NOT_FOUND');
  if (boards.length > 1) throw Error('MULTIPLE_PCB_DOCUMENTS');
  const {uuid,recordsByType:r,liveCount,deletedCount} = boards[0];
  const copperLayerIds = [...new Set((r.LAYER ?? []).map(row => row.payload)
    .filter(p => p.use === true && /^(TOP|BOTTOM|SIGNAL|PLANE|COPPER|INNER(?:_.*)?)$/.test(p.layerType))
    .map(p => p.layerId))].sort((a,b) => a-b);
  if (!copperLayerIds.length) throw Error('NO_ACTIVE_COPPER_LAYERS');
  const {components,pads} = placements(r,documents,precision);
  const lines = (r.LINE ?? []).map(({id,payload:p}) => ({...p,...base(id,p),lineWidth:p.width}));
  const vias = (r.VIA ?? []).map(({id,payload:p}) => ({...base(id,p),x:p.centerX,y:p.centerY,
    diameter:p.viaDiameter,holeDiameter:p.holeDiameter,designRuleBlindViaName:p.ruleName || undefined,
    viaType:({NORMAL:0,VIA:0,BLIND:1,SUTURE:2})[p.viaType] ?? p.viaType}));
  const board = {rawUnits:'mil',copperLayers:copperLayerIds.length,copperLayerIds,lines,vias,pads};
  const origins = ['LEFT','CENTER','RIGHT'].flatMap(x => ['TOP','CENTER','BOTTOM'].map(y => x+'_'+y));
  if (r.ATTR) board.attributes = r.ATTR.filter(({payload:p}) => p.key === 'Designator' || [3,4].includes(p.layerId))
    .map(({id,payload:p}) => ({primitiveId:id,parentPrimitiveId:p.parentId,layer:p.layerId,x:p.x,y:p.y,
      key:p.key,value:p.value,keyVisible:p.keyVisible,valueVisible:p.valueVisible,fontSize:p.fontSize,
      lineWidth:p.strokeWidth,alignMode:Number.isInteger(p.origin) ? p.origin : (origins.indexOf(p.origin)+1 || 3),
      rotation:p.angle,mirror:p.mirror,primitiveLock:p.locked}));
  if (r.LAYER_PHYS) {
    const names = new Map(r.LAYER.map(({payload:p}) => [p.layerId,p]));
    const layers = r.LAYER_PHYS.map(({id,payload}) => {
      const layerId = tuple(id)[1], {layerName,layerType} = names.get(layerId) ?? {};
      const kind = copperLayerIds.includes(layerId) ? 'copper' :
        ['SUBSTRATE','PREPREG','CORE'].includes(layerType) ? 'dielectric' : 'other';
      return {...payload,layerId,layerName,layerType,kind};
    }).sort((a,b) => a.zIndex-b.zIndex || a.layerId-b.layerId);
    board.stackup = {unit:'mil',layers,totalThickness:layers.reduce((s,l) => s+Math.max(0,l.thickness ?? 0),0)};
  }
  if (r.RULE) board.designRulesRaw = offlineRules(r);
  for (const [type,key] of Object.entries({ARC:'arcs',POLY:'polylines',POUR:'pours',FILL:'fills',REGION:'regions'})) {
    board[key] = (r[type] ?? []).map(({id,payload:p}) => ({...p,...base(id,p),net:netOf(p) || null,
      ...(p.width != null && {lineWidth:p.width}),
      ...(type === 'POLY' && {polygon:{polygon:p.path}}),
      ...(type === 'POUR' && {complexPolygon:{polygon:p.path.length === 1 ? p.path[0] : p.path},
        pourName:p.name,pourPriority:p.order,preserveSilos:p.keepIsland,pourFillMethod:p.pourType?.pourType?.toLowerCase()})}));
  }
  const nets = (r.NET ?? []).map(({id,payload:p}) => tuple(id)[1] ?? netOf(p));
  return {schema:'lceda.eprj3-board/v1',source:'eprj3-offline-log',documentUuid:uuid,
    stats:{totalDocuments:documents.length,liveRecords:liveCount,deletedRecords:deletedCount},
    model:boardModel({documentUuid:uuid,nets,components,board})};
}

const logs = new Set(['.epcb2','.efoo2','.elib2','.esym2','.esch2','.epan2']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalidProject = () => { throw Error('INVALID_EPRJ3_PROJECT'); };

async function checkedStat(file) {
  const stat = await lstat(file).catch(error => {
    if (['ENOENT','ENOTDIR'].includes(error.code)) invalidProject();
    throw error;
  });
  if (stat.isSymbolicLink()) throw Error('SYMLINK_NOT_ALLOWED');
  return stat;
}

async function readProject(projectPath) {
  if (!string(projectPath)) invalidProject();
  const target = path.resolve(projectPath);
  const stat = await checkedStat(target);
  const root = stat.isDirectory() ? target : path.dirname(target);
  if (stat.isFile()) await checkedStat(root);
  if (!stat.isDirectory() && (!stat.isFile() || path.extname(target).toLowerCase() !== '.eprj3')) invalidProject();
  const manifests = [], logFiles = [];
  async function scan(prefix) {
    for (const name of (await readdir(path.join(root,prefix))).sort()) {
      const relative = prefix+name, entry = await checkedStat(path.join(root,relative));
      if (entry.isDirectory()) await scan(relative+'/');
      if (!entry.isFile()) continue;
      const ext = path.extname(name).toLowerCase();
      if (!prefix && ext === '.eprj3') manifests.push(name);
      if (logs.has(ext)) logFiles.push(relative);
    }
  }
  await scan('');
  if (!manifests.length) invalidProject();
  if (manifests.length > 1) throw Error('MULTIPLE_EPRJ3_MANIFESTS');
  const manifestPath = path.join(root,manifests[0]);
  const json = await readFile(manifestPath,'utf8');
  let manifest;
  try { manifest = JSON.parse(json.replace(/^\uFEFF/,'')); } catch { invalidProject(); }
  if (!object(manifest)) invalidProject();
  if ('format' in manifest && manifest.format !== 'folder') throw Error('UNSUPPORTED_EPRJ3_FORMAT');
  const {profile = {}} = manifest;
  if (!object(profile)) invalidProject();
  const {pcbs = {}} = profile;
  if (!object(pcbs) && !Array.isArray(pcbs)) invalidProject();
  const declaredPcbs = Object.entries(pcbs).map(([key,p]) => {
    if (!object(p)) invalidProject();
    const {uuid = Array.isArray(pcbs) ? undefined : key,title = '',board} = p;
    if (!string(uuid) || typeof title !== 'string' || (board != null && typeof board !== 'string')) invalidProject();
    return {uuid,title,boardUuid:board || null};
  }).sort((a,b) => cmp(a.uuid,b.uuid));
  const streams = [];
  for (const file of logFiles.sort()) streams.push(await readFile(path.join(root,file),'utf8'));
  const {documents} = parseEprj3Log(streams);
  return {projectName:String(manifest.name ?? ''),manifestPath,logFiles,declaredPcbs,documents};
}

export async function inspectEprj3Project(projectPath) {
  const {documents,...project} = await readProject(projectPath);
  const pcbDocuments = documents.filter(d => d.docType === 'PCB')
    .map(({uuid,liveCount,deletedCount}) => ({uuid,liveCount,deletedCount}));
  return {schema:'lceda.eprj3-index/v1',...project,pcbDocuments};
}

export async function loadEprj3Project(projectPath,options = {}) {
  const precision = padPrecision(options);
  const {documents,...project} = await readProject(projectPath);
  let {documentUuid,pcbTitle} = options;
  if (pcbTitle !== undefined) {
    const matches = project.declaredPcbs.filter(p => p.title === pcbTitle);
    if (matches.length > 1) throw Error('MULTIPLE_PCB_DOCUMENTS');
    if (!matches.length || (documentUuid !== undefined && documentUuid !== matches[0].uuid))
      throw Error('PCB_DOCUMENT_NOT_FOUND');
    documentUuid = matches[0].uuid;
  }
  const board = buildBoard(documents,documentUuid,precision);
  return {schema:'lceda.eprj3-project/v1',source:'eprj3-project-folder',...project,
    documentUuid:board.documentUuid,stats:{logFileCount:project.logFiles.length,...board.stats},model:board.model};
}
