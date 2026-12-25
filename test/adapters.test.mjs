import test from 'node:test';
import assert from 'node:assert/strict';
import { officialCli } from '../src/adapters/official-cli.mjs';
import { bridgeSnapshot } from '../src/adapters/bridge.mjs';

const healthy = { connected:true, bridgeVersion:'4.1.128', versionMatch:true, resultChannel:true };
const alive = { sessionId:'s', headless:true, origin:'cli', status:'alive', path:'private', title:'private' };
const mock = (invoke, health = healthy) => officialCli(async args => JSON.stringify({ ok:true,
  value: args[0] === 'doctor' ? health : args[0] === 'session'
    ? [alive, {...alive,sessionId:'old',status:'closed'}] : await invoke(args) }));

const track = {net:'A',layer:1,start:[2.54,-1.27],end:[0,5.08],width:0.254};
const patch = {allowedNets:['A'],allowedLayers:[1],deleteLineIds:['a','b'],addLines:[track]};
const original = {net:'A',layer:1,startX:1.25,startY:-2,endX:3,endY:4,lineWidth:8};
function trackEditor(target = {},ok = true,created = {primitiveId:'new'}) {
  const calls = [], line = {primitiveId:'a',...original,primitiveLock:false};
  const doc = {uuid:'d',documentType:3,parentProjectUuid:'p',tabId:'tab'};
  const eda = {dmt_SelectControl:{getCurrentDocumentInfo:async () => ({...doc})},
    pcb_PrimitiveLine:{
      getAll:async () => [line,{...line,primitiveId:'b',...target}],
      delete:async ids => { calls.push(['delete',ids]); return ok; },
      create:async (...args) => { calls.push(['create',...args]); return created; },
    },pcb_Document:{save:async () => calls.push(['save'])}};
  const cli = mock(args => Function('eda','__CLI__',args[args.indexOf('--code')+1])(
    eda,{args:JSON.parse(args[args.indexOf('--args')+1])}));
  return {calls,cli,doc,eda};
}

test('track patch converts mm to mil and saves only on request', async () => {
  for (const save of [undefined,false,true]) {
    const {cli,calls} = trackEditor();
    assert.deepEqual(await cli.applyTrackPatch('s','d',{...patch,save}),
      {documentUuid:'d',deletedCount:2,createdLineIds:['new'],deletedLinesMil:[original,original],
        commandGroupId:null,saved:save ?? false});
    assert.deepEqual(calls,[['delete',['a','b']],['create','A',1,100,-50,0,200,10,false],...(save ? [['save']] : [])]);
  }
});

test('all delete targets must pass before any write', async () => {
  for (const target of [{primitiveLock:true},{net:'B'},{layer:2},{primitiveId:'other'}]) {
    const {cli,calls} = trackEditor(target);
    await assert.rejects(cli.applyTrackPatch('s','d',patch),/DELETE_TARGET_REJECTED/);
    assert.deepEqual(calls,[]);
  }
  const {cli,calls,doc} = trackEditor();
  doc.uuid = 'other';
  await assert.rejects(cli.applyTrackPatch('s','d',patch),/PCB_CHANGED/);
  assert.deepEqual(calls,[]);
});

test('invalid patches never reach the CLI', async () => {
  let commands = 0;
  const cli = officialCli(async () => { commands++; });
  for (const changes of [{allowedLayers:[]},{allowedLayers:undefined},{mode:'other'},{save:1},
    {deleteLineIds:[],addLines:[]},...[{net:'B'},{layer:2},{end:track.start},{width:0},{width:Infinity},
      {start:[NaN,0]},{extra:true}].map(change => ({addLines:[{...track,...change}]}))])
    await assert.rejects(cli.applyTrackPatch('s','d',{...patch,...changes}));
  assert.equal(commands,0);
});

test('failed writes stop without retry or save', async () => {
  for (const ok of [false,true]) {
    const {cli,calls} = trackEditor({},ok,null);
    await assert.rejects(cli.applyTrackPatch('s','d',{...patch,save:true}),ok ? /CREATE_FAILED/ : /DELETE_FAILED/);
    assert.deepEqual(calls.map(c => c[0]),ok ? ['delete','create'] : ['delete']);
  }
});

test('CLI hides project paths, excludes closed sessions and never picks a default', async () => {
  const cli = mock(() => null);
  assert.deepEqual(await cli.sessions(), [{ sessionId:'s', status:'alive', headless:true, origin:'cli' }]);
  assert.equal(await cli.document('s'), null);
  await assert.rejects(cli.document('old'), /SESSION_NOT_ALIVE/);
  await assert.rejects(cli.document('--help;exit'));
  await assert.rejects(cli.snapshot('s', 'x"'));
});
test('doctor success without a ready bridge cannot authorize a read', async () => {
  for (const key of ['connected','versionMatch','resultChannel']) {
    await assert.rejects(mock(assert.fail, {...healthy,[key]:false}).snapshot('s','d'), /CLI_NOT_READY/);
  }
});
test('JSON envelope and business result checked separately', async () => {
  for (const text of ['','not-json','null','{"ok":false,"error":{"code":"FAILED"}}','{"ok":true}'])
    await assert.rejects(officialCli(async () => text).doctor(), /CLI_/);
  await assert.rejects(mock(() => ({documentUuid:'x',board:{}})).snapshot('s','d'), /PCB_MISMATCH/);
});
test('snapshot waits for each batch of 32, preserves pin ownership and checks the final tab', async () => {
  const parts = Array.from({length:70},(_,i) => ({
    getState_PrimitiveId:() => 'c'+i, getState_Designator:() => 'R'+i,
    getState_Layer:() => 1, getState_X:() => i, getState_Y:() => -i,
    getState_Rotation:() => 90, getState_PrimitiveLock:() => !!(i%2),
  }));
  for (const switchTab of [false,true]) {
    let tabId = 't', completed = 0;
    const pending = [], batches = [];
    const eda = {dmt_SelectControl:{getCurrentDocumentInfo:async () => ({uuid:'d',documentType:3,tabId})},
      pcb_Layer:{getTheNumberOfCopperLayers:async () => 2}, pcb_Net:{getAllNetsName:async () => []}};
    for (const name of ['Line','Via','Pad','Arc','Polyline','Pour','Fill','Region'])
      eda['pcb_Primitive'+name] = {getAll:async () => []};
    eda.pcb_PrimitiveComponent = {
      getAll:async () => parts,
      getAllPinsByPrimitiveId:id => new Promise(resolve => {
        if (!pending.length) setImmediate(() => {
          batches.push(pending.length);
          for (const finish of pending.splice(0).reverse()) finish();
        });
        pending.push(() => {
          if (++completed === parts.length && switchTab) tabId = 'other';
          resolve([{getState_PrimitiveId:() => id+'p'}]);
        });
      }),
    };
    const cli = mock(args => Function('eda','__CLI__',args[args.indexOf('--code')+1])(
      eda,{args:JSON.parse(args[args.indexOf('--args')+1])}));
    if (switchTab) await assert.rejects(cli.snapshot('s','d'),/PCB_CHANGED/);
    else assert.deepEqual((await cli.snapshot('s','d')).components,parts.map((_,i) => ({
      primitiveId:'c'+i,designator:'R'+i,layer:1,xMm:i*.0254,yMm:-(i*.0254) || 0,
      rotation:90,locked:!!(i%2),pinsRawMil:[{primitiveId:'c'+i+'p'}],
    })));
    assert.deepEqual(batches,[32,32,6]);
  }
});

test('the fixed editor reader uses separate arguments and catches active-tab changes', async () => {
  let tab = 't';
  const eda = { dmt_SelectControl:{getCurrentDocumentInfo:async () => ({uuid:'d',documentType:3,tabId:tab})},
    pcb_Layer:{getTheNumberOfCopperLayers:async () => 2}, pcb_Net:{getAllNetsName:async () => []} };
  for (const name of ['Line','Via','Pad','Arc','Polyline','Pour','Fill','Region','Component'])
    eda['pcb_Primitive'+name] = { getAll: async () => [] };
  const cli = mock(args => {
    const code = args[args.indexOf('--code')+1];
    const params = JSON.parse(args[args.indexOf('--args')+1]);
    return Function('eda','__CLI__',code)(eda,{args:params});
  });
  assert.equal((await cli.snapshot('s','d')).board.rawUnits, 'mil');
  assert.equal('poured' in (await cli.snapshot('s','d')).board,false);
  const legacy = (await cli.snapshot('s','d')).board;
  assert.ok(!('attributes' in legacy));
  const attribute = {primitiveId:'a',parentPrimitiveId:'c',key:'Designator',value:'R1',valueVisible:true,layer:3,x:50,y:100};
  eda.pcb_PrimitiveAttribute = {getAll:async () => [attribute]};
  assert.deepEqual((await cli.snapshot('s','d')).board.attributes,[attribute]);
  assert.ok(!('stackup' in legacy) && !('designRulesRaw' in legacy));
  const stackup = {unit:'mil',layers:[]}, ruleConfig = {name:'native',config:{}};
  const netRules = [{type:'net',name:'A'}], netByNetRules = {'Safe Spacing':[]};
  eda.pcb_Layer.getStackup = async () => stackup;
  eda.pcb_Drc = {getCurrentRuleConfiguration:async () => ruleConfig};
  assert.deepEqual((await cli.snapshot('s','d')).board.designRulesRaw,{ruleConfig,netRules:[],netByNetRules:null});
  Object.assign(eda.pcb_Drc,{getNetRules:async () => netRules,getNetByNetRules:async () => netByNetRules});
  const current = (await cli.snapshot('s','d')).board;
  assert.deepEqual(current.stackup,stackup);
  assert.deepEqual(current.designRulesRaw,{ruleConfig,netRules,netByNetRules});
  const rings = [['R',1,2,3,4,45,1],['CIRCLE',2,3,4],
    ['M',1,2,'ARC',180,3,4,'CARC',-90,5,6,'L',7,8,'Z']];
  eda.pcb_PrimitivePoured = {getAll:async () => [{
    getState_PrimitiveId:() => 'cu',getState_PourPrimitiveId:() => 'q',getState_Layer:() => 1,
    getState_PourFills:() => [{id:7,fill:true,lineWidth:2,path:{getSourceStrictComplex:() => rings}}],
  },{primitiveId:'b',pourPrimitiveId:'q',layer:2,pourFills:[{fill:false,rings}]}]};
  assert.deepEqual((await cli.snapshot('s','d')).board.poured,[
    {primitiveId:'cu',pourPrimitiveId:'q',layer:1,fills:[{id:'7',fill:true,lineWidth:20,rings:[
      ['R',10,20,30,40,45,10],['CIRCLE',20,30,40],
      ['M',10,20,'ARC',180,30,40,'CARC',-90,50,60,'L',70,80,'Z'],
    ]}]},
    {primitiveId:'b',pourPrimitiveId:'q',layer:2,fills:[{id:'',fill:false,lineWidth:0,rings}]},
  ]);
  const layers = [null,{id:16,type:'SIGNAL',layerStatus:0},{id:3,type:'SILKSCREEN'},
    {id:4,type:'OTHER'},{id:0,type:'SIGNAL'},{id:1.5,type:'PLANE'}];
  eda.pcb_Layer.getAllLayers = async () => layers;
  assert.equal('copperLayerIds' in (await cli.snapshot('s','d')).board,false);
  layers.push({id:15,type:'PLANE',layerStatus:1},{id:1,type:'SIGNAL'},{id:1,type:'SIGNAL'});
  assert.deepEqual((await cli.snapshot('s','d')).board.copperLayerIds,[1,15]);
  await assert.rejects(cli.snapshot('s','other'), /PCB_CHANGED/);
  eda.pcb_Net.getAllNetsName = async () => { tab = 'new'; return []; };
  await assert.rejects(cli.snapshot('s','d'), /PCB_CHANGED/);
});
test('native DRC guards the active PCB, rejects incomplete checks and sorts before truncation', async () => {
  let tabId = 't';
  const eda = {dmt_SelectControl:{getCurrentDocumentInfo:async () => ({uuid:'d',documentType:3,tabId})}};
  const cli = mock(args => Function('eda','__CLI__',args[args.indexOf('--code')+1])(
    eda,{args:JSON.parse(args[args.indexOf('--args')+1])}));
  const read = () => cli.drc('s','d');
  await assert.rejects(read(),/DRC_UNSUPPORTED/);
  const result = {state:'failed',failedItems:0,totalCount:3,groups:[{name:'Z',count:'2'},{name:'A',count:1}],
    violations:[{type:'Z',description:'gap'},'B',{ruleName:'A',message:'hole'}]};
  eda.pcb_Drc = {checkDetailed:async options => {
    assert.deepEqual(options,{includeGroups:true});
    return result;
  }};
  assert.deepEqual(await read(),{documentUuid:'d',state:'failed',total:3,groups:[{name:'A',count:1},{name:'Z',count:2}],
    items:['A: hole','B','Z: gap'],itemsTruncated:false});
  result.violations = [...Array(200).fill('Z'),'A'];
  result.totalCount = 201;
  const capped = await read();
  assert.deepEqual([capped.items.length,capped.items[0],capped.itemsTruncated],[200,'A',true]);
  Object.assign(result,{state:'passed',totalCount:0,groups:null,violations:null});
  assert.deepEqual((await read()).items,[]);
  result.failedItems = 1;
  await assert.rejects(read(),/DRC_INCOMPLETE/);
  result.failedItems = 0;
  for (result.state of ['checking','notChecked','incomplete']) await assert.rejects(read(),/DRC_INCOMPLETE/);
  eda.pcb_Drc.checkDetailed = async () => { tabId = 'other'; return result; };
  await assert.rejects(read(),/PCB_CHANGED/);
  await assert.rejects(mock(() => ({documentUuid:'x'})).drc('s','d'),/PCB_MISMATCH/);
});
function bridge(page, document = () => ({uuid:'d',documentType:3})) {
  return bridgeSnapshot(async (method,args) => {
    assert.equal(args.documentUuid, 'd');
    if (method === 'document') return {document:document()};
    if (method === 'layout_geometry') return page(args.offset);
    if (method === 'routing_geometry') return {pours:[],fills:[],regions:[]};
    if (method === 'board_geometry') return {rawUnits:'mil'};
    if (method === 'nets') return [];
    assert.fail(method);
  },'d');
}
test('extension reads all component pages, including empty boards', async () => {
  for (const total of [0,20,41]) {
    const snapshot = await bridge(offset => ({offset,total,components:Array(Math.min(20,total-offset)).fill({})}));
    assert.equal(snapshot.components.length,total);
  }
});
test('extension rejects stalled pagination, count changes and mismatched projects', async () => {
  await assert.rejects(bridge(() => ({offset:0,total:1,components:[]})), /INVALID_COMPONENT_PAGE/);
  await assert.rejects(bridge(offset => ({offset,total:offset+2,components:[{}]})), /INVALID_COMPONENT_PAGE/);
  let seq = 0;
  await assert.rejects(bridge(() => ({offset:0,total:0,components:[]}),
    () => ({uuid:'d',documentType:3,parentProjectUuid:String(seq++)})), /PCB_CHANGED/);
});

test('track command group commits once or rolls back while preserving the write error', async () => {
  for (const failure of ['none','create','commit','begin']) {
    const {cli,eda,calls} = trackEditor();
    Object.assign(eda.pcb_Document,{
      beginCommandGroup:async name => {
        assert.equal(name,'pcbilot-track-patch');
        calls.push(['begin']);
        return {groupId:failure === 'begin' ? ' ' : 'g'};
      },
      commitCommandGroup:async id => { calls.push(['commit',id]); return failure !== 'commit'; },
      rollbackCommandGroup:async id => { calls.push(['rollback',id]); throw Error('secondary'); },
    });
    const error = Error('second create failed');
    const create = eda.pcb_PrimitiveLine.create;
    let count = 0;
    eda.pcb_PrimitiveLine.create = async (...args) => {
      if (++count === 2 && failure === 'create') throw error;
      return create(...args);
    };
    const write = cli.applyTrackPatch('s','d',{...patch,addLines:[track,track],save:true});
    if (failure === 'none') {
      assert.equal((await write).commandGroupId,'g');
      assert.deepEqual(calls.slice(-2),[['commit','g'],['save']]);
    } else {
      await assert.rejects(write,failure === 'create' ? e => e === error :
        failure === 'begin' ? /COMMAND_GROUP_FAILED/ : /COMMAND_GROUP_COMMIT_FAILED/);
      if (failure === 'begin') assert.deepEqual(calls,[['begin']]);
      else assert.deepEqual(calls.at(-1),['rollback','g']);
      assert.ok(!calls.some(([name]) => name === 'save'));
    }
    assert.equal(calls[0][0],'begin');
  }
});

test('undo prefers native history and otherwise recreates original mil geometry', async () => {
  const {cli,eda,calls} = trackEditor({startX:7});
  const result = await cli.applyTrackPatch('s','d',patch);
  calls.length = 0;
  eda.pcb_Document.undoLastCommandGroup = async () => { calls.push(['undo']); return true; };
  assert.deepEqual(await cli.undoTrackPatch('s','d',result),{documentUuid:'d',method:'undoLastCommandGroup'});
  eda.pcb_Document.undoLastCommandGroup = async () => false;
  await assert.rejects(cli.undoTrackPatch('s','d',result),/UNDO_FAILED/);
  delete eda.pcb_Document.undoLastCommandGroup;
  await assert.rejects(cli.undoTrackPatch('s','d'),/UNDO_UNSUPPORTED/);
  assert.deepEqual(await cli.undoTrackPatch('s','d',result),{documentUuid:'d',method:'inversePatch'});
  assert.deepEqual(calls,[['undo'],['delete',['new']],['create','A',1,1.25,-2,3,4,8,false],
    ['create','A',1,7,-2,3,4,8,false]]);
});

test('save checks active PCB before and after writing', async () => {
  const {cli,eda,calls,doc} = trackEditor();
  assert.deepEqual(await cli.saveDocument('s','d'),{documentUuid:'d',saved:true});
  await assert.rejects(cli.saveDocument('s','other'),/PCB_CHANGED/);
  assert.deepEqual(calls,[['save']]);
  eda.pcb_Document.save = async () => { doc.tabId = 'switched'; };
  await assert.rejects(cli.saveDocument('s','d'),/PCB_CHANGED/);
});

test('native pour rebuild runs again after track undo or commit rollback', async () => {
  for (const layer of [1,2]) {
    const {cli,calls,eda} = trackEditor({layer});
    const input = {...patch,allowedLayers:[1,2],rebuildPours:true};
    Object.assign(eda.pcb_Document,{
      beginCommandGroup:async () => { calls.push(['begin']); return {groupId:'g'}; },
      commitCommandGroup:async id => calls.push(['commit',id]),
      rollbackCommandGroup:async id => calls.push(['rollback',id]),
    });
    await assert.rejects(cli.applyTrackPatch('s','d',input),/POUR_REBUILD_UNSUPPORTED/);
    assert.deepEqual(calls,[]);
    const expected = layer === 1 ? [1] : [1,2];
    eda.pcb_PrimitivePour = {rebuildCopperRegionsByLayer:async layers => {
      calls.push(['rebuild',layers]);
      return [{},{}];
    }};
    const result = await cli.applyTrackPatch('s','d',input);
    assert.deepEqual(result.rebuiltPourLayers,expected);
    assert.equal(result.rebuiltPouredCount,2);
    assert.deepEqual(calls.map(c => c[0]),['begin','delete','create','rebuild','commit']);
    assert.deepEqual(calls.slice(3),[['rebuild',expected],['commit','g']]);
    calls.length = 0;
    await assert.rejects(cli.undoTrackPatch('s','d',result),/UNDO_UNSUPPORTED/);
    assert.deepEqual(calls,[]);
    eda.pcb_Document.undoLastCommandGroup = async () => calls.push(['undo']);
    await cli.undoTrackPatch('s','d',result);
    assert.deepEqual(calls,[['undo'],['rebuild',expected]]);
    calls.length = 0;
    eda.pcb_Document.commitCommandGroup = async () => false;
    await assert.rejects(cli.applyTrackPatch('s','d',input),/COMMAND_GROUP_COMMIT_FAILED/);
    assert.deepEqual(calls.slice(-3),[['rebuild',expected],['rollback','g'],['rebuild',expected]]);
    calls.length = 0;
    delete eda.pcb_PrimitivePour.rebuildCopperRegionsByLayer;
    await assert.rejects(cli.undoTrackPatch('s','d',result),/UNDO_UNSUPPORTED/);
    assert.deepEqual(calls,[]);
    eda.pcb_PrimitivePour.rebuildCopperRegionsByLayer = async () => { throw Error('REBUILD_FAILED'); };
    await assert.rejects(cli.applyTrackPatch('s','d',{...input,save:true}),/REBUILD_FAILED/);
    assert.deepEqual(calls.map(c => c[0]),['begin','delete','create','rollback']);
    assert.deepEqual(calls.at(-1),['rollback','g']);
  }
});

test('compound patch gates via changes, checks targets and restores native drill order', async () => {
  const {cli,eda,calls} = trackEditor();
  const v = {net:'A',x:2.54,y:-1.27,drill:.3048,diameter:.6096};
  const input = {...patch,allowedLayers:[2,1,2],deleteViaIds:['v'],addVias:[v],allowViaChanges:true};
  for (const extra of [{allowViaChanges:false},{addVias:[{...v,net:'B'}]}])
    await assert.rejects(mock(assert.fail).applyTrackPatch('s','d',{...input,...extra}),/PATCH_OUT_OF_SCOPE/);
  const old = {primitiveId:'v',net:'A',x:7,y:8,holeDiameter:10,diameter:22,viaType:0,designRuleBlindViaName:null};
  eda.pcb_PrimitiveVia = {getAll:async () => [old],
    delete:async ids => calls.push(['deleteVia',ids]),
    create:async (...args) => { calls.push(['via',...args]); return {primitiveId:'newVia'}; }};
  Object.assign(eda.pcb_Document,{beginCommandGroup:async () => { calls.push(['begin']); return {groupId:'g'}; },
    commitCommandGroup:async () => calls.push(['commit']),rollbackCommandGroup:async () => calls.push(['rollback'])});
  for (const extra of [{primitiveLock:true},{net:'B'},{primitiveId:'other'}]) {
    eda.pcb_PrimitiveVia.getAll = async () => [{...old,...extra}];
    await assert.rejects(cli.applyTrackPatch('s','d',input),/DELETE_TARGET_REJECTED/);
  }
  assert.deepEqual(calls,[]);
  eda.pcb_PrimitiveVia.getAll = async () => [old];
  eda.pcb_PrimitivePour = {rebuildCopperRegionsByLayer:async layers => { calls.push(['pour',layers]); return []; }};
  const rebuilt = await cli.applyTrackPatch('s','d',{...input,rebuildPours:true});
  assert.deepEqual(rebuilt.rebuiltPourLayers,[1,2]);
  assert.deepEqual(calls.map(c => c[0]),['begin','delete','deleteVia','via','create','pour','commit']);
  assert.deepEqual(calls[3],['via','A',100,-50,.3048/.0254,.6096/.0254,0,null,null,false]);
  const result = await cli.applyTrackPatch('s','d',input);
  assert.equal(result.deletedViaCount,1);
  calls.length = 0;
  await cli.undoTrackPatch('s','d',result);
  assert.deepEqual(calls.slice(0,3),[['delete',['new']],['deleteVia',['newVia']],['via','A',7,8,10,22,0,null,null,false]]);
  eda.pcb_PrimitiveLine.create = async () => null;
  await assert.rejects(cli.applyTrackPatch('s','d',input),/CREATE_FAILED/);
  assert.deepEqual(calls.at(-1),['rollback']);
});

test('silkscreen authorizes the entire group and restores original mil fields',async () => {
  const {cli,eda,calls} = trackEditor();
  const a = {primitiveId:'a',parentPrimitiveId:'c',key:'Designator',layer:3,valueVisible:true,x:10,y:20,rotation:90};
  const b = {...a,primitiveId:'b',primitiveLock:true};
  eda.pcb_PrimitiveAttribute = {getAll:async () => [a,b],modify:async (id,p) => calls.push([id,p])};
  Object.assign(eda.pcb_Document,{beginCommandGroup:async name => { calls.push(name); return {groupId:'g'}; },
    commitCommandGroup:async id => calls.push(id),rollbackCommandGroup:async () => calls.push('rollback')});
  const update = {id:'a',x:2.54,y:-1.27,rotation:0,alignMode:5,fontSize:.508,lineWidth:.127,mirror:false};
  const apply = p => cli.applySilkscreenPatch('s','d',{allowedComponentIds:['c'],updates:[update],...p});
  await assert.rejects(apply({updates:[update,{...update,id:'b'}]}),/DELETE_TARGET_REJECTED/);
  await assert.rejects(apply({allowedAttributeIds:['b']}),/DELETE_TARGET_REJECTED/);
  assert.deepEqual(calls,[]);
  const result = await apply();
  assert.deepEqual(calls,['pcbilot-silkscreen-patch',['a',{x:100,y:-50,rotation:0,alignMode:5,fontSize:20,lineWidth:5,mirror:false}],'g']);
  await cli.undoSilkscreenPatch('s','d',result);
  assert.deepEqual(calls.at(-2),['a',{x:10,y:20,rotation:90}]);
  eda.pcb_Document.undoLastCommandGroup = async () => calls.push('undo');
  await cli.undoSilkscreenPatch('s','d',result);
  assert.equal(calls.at(-1),'undo');
  eda.pcb_PrimitiveAttribute.modify = async () => false;
  await assert.rejects(apply(),/ATTRIBUTE_MODIFY_FAILED/);
  assert.equal(calls.at(-1),'rollback');
});
