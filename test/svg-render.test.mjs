// MIT-NC (Non-Commercial)
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile,readFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadEprj3Project} from '../src/core/eprj3-parser.mjs';
import {planTrackRepairs} from '../src/core/repair.mjs';
import {renderBoardSvg,renderDiffSvg} from '../src/core/svg-render.mjs';

const board = {schema:'lceda.board/v1',copperLayers:4};
const via = (x,y) => ({x,y,diameter:.6,drill:.3,net:'V'});
const label = (x,y,text='R1') => ({x,y,text,layer:3,visible:true,key:'Designator'});

// Check the renderer's XML subset (quoted attributes, named entities, nested elements).
function checked(render) {
  const svg = render();
  assert.equal(render(),svg);
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" ') && svg.endsWith('</svg>'));
  assert.doesNotMatch(svg,/NaN|Infinity|-0(?![\d.])|&(?!(?:amp|lt|gt|quot|apos);)/);
  const stack = [];
  const token = /<\/?([\w-]+)((?: [\w:-]+="[^"<]*")*)\/?>|[^<]+/y;
  for (let i=0;i<svg.length;i=token.lastIndex) {
    const match = token.exec(svg);
    assert.ok(match,'Malformed XML at '+i);
    const [part,name,attrs] = match;
    if (i) assert.ok(stack.length);
    if (!name) continue;
    if (part.startsWith('</')) {
      assert.equal(part,'</'+stack.pop()+'>');
      continue;
    }
    const keys = Array.from(attrs.matchAll(/ ([\w:-]+)="[^"]*"/g),m=>m[1]);
    assert.equal(new Set(keys).size,keys.length);
    if (!part.endsWith('/>')) stack.push(name);
  }
  assert.deepEqual(stack,[]);
  return svg;
}

const rings = [[0,0,100,0,100,100,0,100,'Z'],[20,20,20,80,80,80,80,20,'Z']];
test('six pad shapes, opposite winding polygon hole, round and slotted drills',()=>{
  const pads = [['CIRCLE',100],['RECT',100,80,50],['OVAL',100,50],['ELLIPSE',80,40],
    ['NGON',100,6],['POLYGON',rings]].map((shapeRawMil,i)=>({
      shapeRawMil,x:i*4,y:0,layer:i<2?12:1,net:shapeRawMil[0]
    }));
  pads[0].holeRawMil = ['ROUND',20];
  pads[1].holeRawMil = ['SLOT',40,20];
  pads[1].rotationDeg = 90;
  const svg = checked(()=>renderBoardSvg({...board,pads}));
  assert.match(svg,/<circle data-net="CIRCLE" cx="0" cy="0" r="1.27"\/><g fill="#0b1220"><circle cx="0" cy="0" r="0.254"/);
  assert.match(svg,/<rect data-net="RECT" [^>]*rx="0\.508" transform="rotate\(-90 4,0\)"/);
  assert.match(svg,/<g fill="#0b1220"><rect [^>]*width="1.016" height="0.508" rx="0.254" transform="rotate\(-90 4,0\)"/);
  assert.match(svg,/<rect data-net="OVAL" [^>]*width="2.54" height="1.27" rx="0.635"/);
  assert.match(svg,/<ellipse data-net="ELLIPSE" cx="12" cy="0" rx="1.016" ry="0.508"/);
  assert.match(svg,/<path data-net="NGON" d="M[-.\d,]+(?: [-.\d,]+){5}Z"/);
  assert.ok(svg.includes('<path data-net="POLYGON" d="M20,0 22.54,0 22.54,-2.54 20,-2.54ZM20.508,-0.508 20.508,-2.032 22.032,-2.032 22.032,-0.508Z"'));
});

test('nonzero pour cutout, open thermal spokes and only unbuilt pour dashed',()=>{
  const pours = ['built','pending'].map(net=>({net,primitiveId:net,layer:1,path:rings[0]}));
  const model = {...board,rawMil:{pours},pouredMil:[{layer:1,pourPrimitiveId:'built',fills:[
    {fill:true,rings},{fill:false,lineWidth:10,rings:[[0,50,20,50],[80,50,100,50]]}
  ]}]};
  const svg = checked(()=>renderBoardSvg(model));
  assert.match(svg,/fill-rule="nonzero" [^>]*d="M0,0 2.54,0 2.54,-2.54 0,-2.54ZM0.508,-0.508 0.508,-2.032 2.032,-2.032 2.032,-0.508Z"/);
  assert.deepEqual(Array.from(svg.matchAll(/<polyline fill="none" [^>]*stroke-width="0.254" points="([^"]+)"/g),m=>m[1]),
    ['0,-1.27 0.508,-1.27','2.032,-1.27 2.54,-1.27']);
  assert.match(svg,/data-net="pending" [^>]*stroke-dasharray=".5 .3"/);
  assert.doesNotMatch(svg,/data-net="built"/);
  assert.doesNotMatch(renderBoardSvg(model,{showPours:false}),/nonzero|polyline|pending/);
});

test('inner copper arc, blind and buried spans, escaped visible designator and net',()=>{
  const text = "A&B<1>\"'";
  const model = {...board,designRules:{blindViaSpans:{blind:[1,15],buried:[15,16]}},
    vias:['blind','buried'].map((blindRule,i)=>({...via(i,2),net:blindRule,viaType:1,blindRule})),
    rawMil:{arcs:[{layer:15,net:text,startX:0,startY:0,endX:100,endY:100,arcAngle:90,lineWidth:10}]},
    silkscreen:[label(0,1,text),{...label(1,1,'hiddenLabel'),visible:false}]};
  const svg = checked(()=>renderBoardSvg(model));
  assert.match(svg,/data-layer="15"[^>]*><path data-net="A&amp;B&lt;1&gt;&quot;&apos;" stroke-width="0.254" d="M0,0 [^"]+ 2.54,-2.54"/);
  assert.match(svg,/>A&amp;B&lt;1&gt;&quot;&apos;<\/text>/);
  assert.doesNotMatch(svg,/hiddenLabel/);
  assert.equal(svg.match(/stroke-dasharray=".09 .06"/g).length,2);
  for (const [layer,nets] of [[1,['blind']],[15,['blind','buried']],[16,['buried']],[2,[]]]) {
    const view = renderBoardSvg(model,{layers:[layer]});
    assert.deepEqual(Array.from(view.matchAll(/data-net="(blind|buried)"/g),m=>m[1]),nets);
  }
});

const line = (start,end) => ({start,end,net:'V',layer:1,width:.2});
const before = {...board,lines:[line([1,2],[3,2]),line([7,1],[8,1])],vias:[via(3,2),via(7,1)],silkscreen:[label(1,3)]};
const after = {...board,lines:[line([1,2],[4,2]),line([8,1],[7,1])],vias:[via(4,2),via(6,5),via(7,1)],silkscreen:[label(3,4)]};
for (const layout of ['split','overlay']) test(layout+' highlights only changed geometry',()=>{
  const svg = checked(()=>renderDiffSvg(before,after,{layout}));
  assert.match(svg,/Removed\/Replaced Tracks: 1 +Added Tracks: 1 +Removed\/Added Vias: 1\/2 +Repositioned Designators: 1/);
  const panes = svg.match(/<svg x=".*?<\/svg>/g);
  assert.equal(panes.length,layout==='split'?2:1);
  assert.match(panes[0],/stroke="#fb7185" stroke-dasharray=".45 .28"><path stroke-width="0.44" d="M1,-2 3,-2"\/><circle cx="3" cy="-2" r="0.39" stroke-width=".15"\/><\/g>/);
  assert.match(panes.at(-1),/stroke="#4ade80" opacity=".65"><path stroke-width="0.44" d="M1,-2 4,-2"\/><circle cx="4" cy="-2" r="0.39" stroke-width=".15"\/><circle cx="6" cy="-5" r="0.39" stroke-width=".15"\/><\/g>/);
  assert.match(panes.at(-1),/marker-end="url\(#arrow\)" d="M1,-3 3,-4"/);
});

test('four-layer reference board repair comparison stays below 150 KiB',async t=>{
  const {model} = await loadEprj3Project(fileURLToPath(new URL('./fixtures/reference-4layer-mcu/',import.meta.url)));
  assert.equal(model.components.length,120);
  assert.deepEqual(model.copperLayerIds,[1,2,15,16]);
  const {combinedPatch:p} = planTrackRepairs(model,{repairNeckdowns:true,relocateViaInPad:true,allowLayerJump:true});
  assert.ok(p.deleteLineIds.length && p.addLines.length && p.deleteViaIds.length && p.addVias.length);
  const repaired = {...model,lines:model.lines.filter(l=>!p.deleteLineIds.includes(l.id)).concat(p.addLines),
    vias:model.vias.filter(v=>!p.deleteViaIds.includes(v.id)).concat(p.addVias)};
  const svg = checked(()=>renderDiffSvg(model,repaired));
  assert.match(svg,/Removed\/Replaced Tracks: [1-9]\d* +Added Tracks: [1-9]/);
  const bytes = Buffer.byteLength(svg);
  t.diagnostic(bytes+' bytes');
  assert.ok(bytes<150*1024);
});

test('viewport clips each panel in board millimetres with inverted Y',()=>{
  const options = {viewportMm:[1,2,5,4]};
  for (const [svg,count] of [[renderBoardSvg(before,options),1],[renderDiffSvg(before,after,options),2]]) {
    const panes = svg.match(/<svg x="[^>]+>/g);
    assert.equal(panes.length,count);
    for (const pane of panes) assert.match(pane,/viewBox="1 -4 4 2" overflow="hidden"/);
  }
});

test('invalid models and SVG options are rejected',()=>{
  for (const options of [null,{unknown:1},{widthPx:0},{layers:[-1]},{viewportMm:[1,2,1,4]},
    {viewportMm:[0,0,1,Infinity]},{showPours:1},{annotations:[{x:0,y:0,label:'x',color:'url(#x)'}]}])
    assert.throws(()=>renderBoardSvg(board,options),{message:'INVALID_SVG_OPTIONS'});
  assert.throws(()=>renderDiffSvg(before,after,{layout:'side'}),{message:'INVALID_SVG_OPTIONS'});
  assert.throws(()=>renderBoardSvg(null),{message:'INVALID_BOARD_MODEL'});
  assert.throws(()=>renderDiffSvg(before,{}),{message:'INVALID_BOARD_MODEL'});
});

test('inspect svg and svg-diff emit identical UTF-8 to stdout and files',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'svg-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const a = join(dir,'before.json'), b = join(dir,'after.json');
  await writeFile(a,JSON.stringify({model:before}));
  await writeFile(b,JSON.stringify(after));
  const cli = fileURLToPath(new URL('../src/inspect.mjs',import.meta.url));
  for (const [action,args,expected] of [['svg',[a],renderBoardSvg(before)],['svg-diff',[a,b],renderDiffSvg(before,after)]]) {
    const run = (...extra)=>execFileSync(process.execPath,[cli,action,...args,...extra]);
    const path = join(dir,action+'.svg');
    assert.deepEqual(run(),Buffer.from(expected));
    assert.deepEqual(JSON.parse(run(path)),{ok:true,path,bytes:Buffer.byteLength(expected)});
    assert.deepEqual(await readFile(path),Buffer.from(expected));
  }
});
