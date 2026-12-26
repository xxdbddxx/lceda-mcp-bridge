// MIT-NC (Non-Commercial). Use, copy, modify and distribute for non-commercial purposes with this notice. No warranty.
import { arcPoints, orderedCopperLayers, padShape, pathPointsMil, viaCopperLayers } from './topology.mjs';

const bg = '#0b1220', gold = '#eab308', moved = '#38bdf8', removed = '#fb7185', added = '#4ade80';
const color = l => ({1:'#ef4444',2:'#3b82f6',15:'#10b981',16:'#a855f7',3:'#f8fafc',4:'#93c5fd',11:'#f59e0b',12:gold}[l] ?? '#f97316');
const finite = Number.isFinite, positive = v => Number.isSafeInteger(v) && v > 0;
const list = (a,f) => Array.isArray(a) && [...a].every(f);
const str = v => typeof v === 'string';
const xml = s => String(s).toWellFormed().replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g,'�')
  .replace(/[&<>"']/g,c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
const n = x => finite(x) ? +x.toFixed(3) : 0;
const xy = ([x,y]) => `${n(x)},${n(-y)}`;
const path = pts => pts?.length ? 'M'+pts.map(xy).join(' ') : '';
const circle = (x,y,r,attrs='') => `<circle cx="${n(x)}" cy="${n(-y)}" r="${n(r)}"${attrs}/>`;
const rotate = (x,y,a) => a ? ` transform="rotate(${n(-a)} ${xy([x,y])})"` : '';
const rect = (x,y,w,h,r,a) => `<rect x="${n(x-w/2)}" y="${n(-y-h/2)}" width="${n(w)}" height="${n(h)}" rx="${n(r)}"${rotate(x,y,a)}/>`;
const net = p => p.net ? ` data-net="${xml(p.net)}"` : '';
const annotation = a => a && finite(a.x) && finite(a.y) && str(a.label) &&
  (a.color === undefined || (str(a.color) && /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|[a-z]+)$/i.test(a.color)));
function validate(models,o) {
  if (models.some(m => m?.schema !== 'lceda.board/v1')) throw Error('INVALID_BOARD_MODEL');
  const checks = {widthPx:positive,title:str,viewportMm:v => list(v,finite) && v.length === 4 && v[2]>v[0] && v[3]>v[1],
    ...(models.length === 2 ? {layout:v => ['split','overlay'].includes(v),subtitle:str} :
      {layers:v => list(v,positive),showPours:v => typeof v === 'boolean',showSilkscreen:v => typeof v === 'boolean',
        annotations:v => list(v,annotation)})};
  if (!o || Object.getPrototypeOf(o) !== Object.prototype ||
      Object.entries(o).some(([k,v]) => !Object.hasOwn(checks,k) || (v !== undefined && !checks[k](v))))
    throw Error('INVALID_SVG_OPTIONS');
}

function bounds() {
  let l=Infinity,b=Infinity,r=-Infinity,t=-Infinity;
  return {
    add(x,y,w=0,h=w,a=0) {
      const c=Math.abs(Math.cos(a*Math.PI/180)),s=Math.abs(Math.sin(a*Math.PI/180));
      const dx=c*w+s*h,dy=c*h+s*w;
      if (![x,y,dx,dy].every(finite)) return;
      l=Math.min(l,x-dx); r=Math.max(r,x+dx); b=Math.min(b,y-dy); t=Math.max(t,y+dy);
    },
    get:() => l>r ? null : [l,b,r,t]
  };
}

// Native paths are in mil. Keep all subpaths together to preserve winding.
function ring(source,box,close=true,pad=0) {
  if (!Array.isArray(source)) return '';
  const [kind,x,y,w,h,a] = source;
  if (kind === 'CIRCLE') {
    const r=n(w*.0254);
    box.add(x*.0254,y*.0254,r+pad);
    const arc=`a${r} ${r} 0 1 0 `;
    return `M${xy([(x-w)*.0254,y*.0254])}${arc}${n(2*r)} 0${arc}${n(-2*r)} 0Z`;
  }
  let pts;
  if (kind === 'R') {
    const rad=(a || 0)*Math.PI/180,c=Math.cos(rad),s=Math.sin(rad);
    pts=[[-1,1],[1,1],[1,-1],[-1,-1]].map(([u,v]) => [x+(w+c*u*w-s*v*h)/2,y+(-h+s*u*w+c*v*h)/2]);
  } else pts=pathPointsMil(source);
  if (!pts?.length) return '';
  const mm=pts.map(([u,v]) => [u*.0254,v*.0254]);
  for (const p of mm) box.add(...p,pad);
  return path(mm)+(close || source.at(-1)==='Z' ? 'Z' : '');
}
function padSvg(p,box) {
  const {x,y,rotationDeg:a=0,shapeRawMil:shape=[],holeRawMil:hole}=p;
  const g=padShape({...p,rotationDeg:a,shapeRawMil:shape});
  if (!g) return '';
  const {rx,ry,cr,radius,kind}=g;
  let body;
  if (g.edges) {
    for (const {start} of g.edges) box.add(...start);
    const parts=kind==='POLYGON' && Array.isArray(shape[1][0]) ?
      shape[1].map(r=>padShape({...p,rotationDeg:a,shapeRawMil:['POLYGON',r]})) : [g];
    const d=parts.map(part=>path(part.edges.map(e=>e.end))+'Z').join('');
    body=`<path d="${d}"/>`;
  } else if (radius) {
    box.add(x,y,radius);
    body=circle(x,y,radius);
  } else {
    box.add(x,y,rx,ry,a);
    body=kind==='ELLIPSE' ? `<ellipse cx="${n(x)}" cy="${n(-y)}" rx="${n(rx)}" ry="${n(ry)}"${rotate(x,y,a)}/>` :
      rect(x,y,2*rx,2*ry,kind==='OVAL' ? Math.min(rx,ry) : cr,a);
  }
  if (hole?.[1]>0) {
    const w=hole[1]*.0254,h=(hole[2] || hole[1])*.0254;
    body+=`<g fill="${bg}">${w===h ? circle(x,y,w/2) : rect(x,y,w,h,Math.min(w,h)/2,a)}</g>`;
  }
  return body.replace(' ',net(p)+' ');
}
function silkSvg(a,box,highlight=false) {
  const {x,y,text='',rotationDeg:deg=0,fontSizeMm:f=.8,lineWidthMm:l=.1,alignMode:align=3,mirror}=a;
  const h=f+l,w=Math.max(.65*h,text.length*f*.68+l),i=align-1;
  const dx=(1-Math.floor(i/3))*w/2,dy=(i%3-1)*h/2,rad=deg*Math.PI/180;
  const u=mirror ? -dx : dx;
  box.add(x+u*Math.cos(rad)-dy*Math.sin(rad),y+u*Math.sin(rad)+dy*Math.cos(rad),w/2,h/2,deg);
  const transform=`translate(${xy([x,y])})${deg ? ` rotate(${n(-deg)})` : ''}${mirror ? ' scale(-1 1)' : ''}`;
  return `<g transform="${transform}" stroke="${highlight ? moved : color(a.layer)}" stroke-width="${highlight ? .1 : .025}" fill="none" opacity="${highlight ? 1 : .55}">${rect(dx,dy,w,h,0)}</g>`+
    (highlight ? '' : `<text transform="${transform}" x="${n(dx)}" y="${n(-dy+f*.32)}" font-size="${n(f)}">${xml(text)}</text>`);
}
function viaSvg(v,box) {
  const {x,y,diameter:d,drill:h}=v;
  box.add(x,y,d/2);
  return circle(x,y,d/2,net(v))+circle(x,y,h/2,` fill="${bg}"`)+
    (v.viaType===1 || v.blindRule ? circle(x,y,(d+h)/4,` fill="none" stroke="${bg}" stroke-width=".04" stroke-dasharray=".09 .06"`) : '');
}
function scene(m,o,box,outline) {
  const raw=m.rawMil ?? {},ids=m.copperLayerIds ?? Array.from({length:m.copperLayers ?? 2},(_,i)=>i<2 ? i+1 : i+13);
  const copper=orderedCopperLayers(m,ids), enabled=l => !o.layers || o.layers.includes(l);
  const groups=[], tracks=[],vias=[],labels=[];
  function draw(rows,render,stroke=false) {
    for (const [l,items] of Map.groupBy(rows ?? [],p=>p.layer)) {
      if (!enabled(l) && !(l===12 && copper.some(enabled))) continue;
      const body=items.map(render).join('');
      if (body) groups.push(`<g data-layer="${xml(l)}" ${stroke ? 'fill="none" stroke' : 'fill'}="${color(l)}">${body}</g>`);
    }
  }
  if (o.showPours!==false) {
    const built=new Set();
    draw(m.pouredMil,p=>{
      const body=(p.fills ?? []).map(f=>{
        const d=(f.rings ?? []).map(r=>ring(r,box,f.fill,f.fill ? 0 : f.lineWidth*.0127)).filter(Boolean);
        if (!d.length) return '';
        if (f.fill) return `<path fill-rule="nonzero" fill-opacity="0.20" d="${d.join('')}"/>`;
        return f.lineWidth>0 ? d.map(s=>`<polyline fill="none" stroke="${color(p.layer)}" stroke-width="${n(f.lineWidth*.0254)}" points="${s.slice(1).replace(/Z$/,'')}"/>`).join('') : '';
      }).join('');
      if (body && p.pourPrimitiveId!=null) built.add(p.pourPrimitiveId);
      return body;
    });
    draw(raw.pours,p=>built.has(p.primitiveId) ? '' : outlineSvg(p,true),true);
  }
  function outlineSvg(p,pour) {
    const src=p.complexPolygon?.polygon ?? p.polygon?.polygon ?? p.path ?? p.points ?? [];
    const rings=Array.isArray(src[0]) && src[0].length>2 ? src : [src.flat()];
    const w=pour ? .09 : Math.max(.12,(p.lineWidth || 0)*.0254);
    const d=rings.map(r=>ring(r,box,pour,w/2)).join('');
    if (!pour) for (const r of rings) ring(r,outline,false);
    return d ? `<path${net(p)} stroke-width="${n(w)}"${pour ? ' stroke-dasharray=".5 .3"' : ''} d="${d}"/>` : '';
  }
  draw([...(m.lines ?? []),...(raw.arcs ?? []).map(a=>({...a,points:arcPoints(a),width:a.lineWidth*.0254}))].filter(p=>ids.includes(p.layer)),p=>{
    const pts=p.points ?? (p.start && p.end && [p.start,p.end]);
    if (!pts?.length) return '';
    for (const pt of pts) box.add(...pt,p.width/2);
    const d=path(pts);
    tracks.push({p,d,points:pts});
    return `<path${net(p)} stroke-width="${n(p.width)}" d="${d}"/>`;
  },true);
  draw((m.pads ?? []).filter(p=>p.layer===12 || ids.includes(p.layer)),p=>padSvg(p,box));
  for (const v of m.vias ?? []) {
    const span=viaCopperLayers(v,copper,m.designRules?.blindViaSpans);
    if (!o.layers || enabled(12) || span.some(enabled)) vias.push({...v,span});
  }
  if (vias.length) groups.push(`<g data-layer="vias" fill="${gold}">${vias.map(v=>viaSvg(v,box)).join('')}</g>`);
  draw(raw.polylines?.filter(p=>p.layer===11),p=>outlineSvg(p,false),true);
  if (o.showSilkscreen!==false) draw(m.silkscreen?.filter(a=>a.visible===true && [3,4].includes(a.layer)),a=>{
    if (!a.key || a.key==='Designator') labels.push(a);
    return silkSvg(a,box);
  });
  for (const {x,y,label,color:c=moved} of o.annotations ?? []) {
    box.add(x,y,1);
    groups.push(`<g fill="${xml(c)}">${circle(x,y,.85,` stroke="${xml(c)}" stroke-width=".12" fill="none"`)}<text x="${n(x)}" y="${n(-y-1)}" font-size=".85">${xml(label)}</text></g>`);
  }
  return {groups,tracks,vias,labels,copper:copper.filter(enabled)};
}

// Match multisets, including coincident objects and reversed endpoints.
function delta(a,b,key) {
  const pool=Map.groupBy(a,key), fresh=[];
  for (const p of b) if (!pool.get(key(p))?.pop()) fresh.push(p);
  return [[...pool.values()].flat(),fresh];
}
function changes(a,b,box) {
  const tracks=delta(a.tracks,b.tracks,({p,points})=>JSON.stringify([p.layer,p.width,p.net,
    [JSON.stringify(points),JSON.stringify(points.toReversed())].sort()[0]]));
  const vias=delta(a.vias,b.vias,v=>JSON.stringify([v.x,v.y,v.net,v.diameter,v.drill,v.viaType,v.span,v.span.length ? null : v.blindRule]));
  const old=new Map(a.labels.map(p=>[p.text,p]));
  const moves=b.labels.filter(p=>{
    const q=old.get(p.text);
    return q && ['x','y','layer','rotationDeg','alignMode','mirror'].some(k=>p[k]!==q[k]);
  });
  function highlight(i) {
    const lines=tracks[i].map(({p,d})=>`<path stroke-width="${n(p.width+.24)}" d="${d}"/>`);
    const holes=vias[i].map(v=>circle(v.x,v.y,v.diameter/2+.09,' stroke-width=".15"'));
    return `<g fill="none" stroke="${i ? added : removed}" ${i ? 'opacity=".65"' : 'stroke-dasharray=".45 .28"'}>${lines.join('')}${holes.join('')}</g>`;
  }
  const arrows=moves.map(p=>{
    const q=old.get(p.text);
    return `<path stroke="${moved}" stroke-width=".065" marker-end="url(#arrow)" d="M${xy([q.x,q.y])} ${xy([p.x,p.y])}"/>`+silkSvg(p,box,true);
  }).join('');
  return {before:highlight(0),after:highlight(1)+arrows,
    summary:`Removed/Replaced Tracks: ${tracks[0].length}    Added Tracks: ${tracks[1].length}    Removed/Added Vias: ${vias[0].length}/${vias[1].length}    Repositioned Designators: ${moves.length}`};
}

function render(models,o) {
  validate(models,o);
  const diff=models.length===2,split=diff && o.layout!=='overlay',box=bounds(),outline=bounds();
  const [a,b]=models.map(m=>scene(m,o,box,outline)),m=models[0];
  const change=diff && changes(a,b,box);
  const full=box.get() ?? [0,0,10,10], [x,y,u,v]=o.viewportMm ?? full.map((z,i)=>z+(i<2 ? -2 : 2));
  const [l,t,r,s]=outline.get() ?? full;
  const width=o.widthPx ?? (diff ? 1280 : 960), w=diff ? 1280 : 960,panel=split ? w/2 : w;
  const top=diff ? 97 : 86,h=panel*(v-y)/(u-x),height=top+h;
  const title=o.title ?? (diff ? 'PCB geometry comparison' : 'PCB geometry');
  const stats=change?.summary ?? `${n(r-l)} × ${n(s-t)} mm     Components: ${m.components?.length ?? 0}    Pads: ${m.pads?.length ?? 0}    Tracks: ${a.tracks.length}    Vias: ${a.vias.length}`;
  const legend=a.copper.map((id,i)=>`<tspan fill="${color(id)}">● L${id} ${id===1 ? 'Top' : id===2 ? 'Bottom' : 'Inner'+i}　</tspan>`).join('');
  const defs=new Map();
  function content(groups) {
    if (!split) return groups.join('');
    return groups.map(g=>{
      if (!defs.has(g)) defs.set(g,'g'+defs.size);
      return `<use href="#${defs.get(g)}"/>`;
    }).join('');
  }
  const pane=(offset,body)=>`<svg x="${offset}" y="${top}" width="${panel}" height="${n(h)}" viewBox="${n(x)} ${n(-v)} ${n(u-x)} ${n(v-y)}" overflow="hidden" text-anchor="middle" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const panels=split ? pane(0,content(a.groups)+change.before)+pane(panel,content(b.groups)+change.after) :
    pane(0,diff ? change.before+content(b.groups)+change.after : content(a.groups));
  const header=diff ? `<text x="18" y="86" fill="${removed}">${split ? 'Before' : 'Overlay'}</text>${split ? `<text x="658" y="86" fill="${added}">After</text>` : ''}<text x="18" y="34" dx="450" fill="#94a3b8">${xml(o.subtitle ?? '')}</text>` :
    `<text x="18" y="74">${legend}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${n(width*height/w)}" viewBox="0 0 ${w} ${n(height)}" font-family="monospace" fill="#f8fafc">`+
    `<defs>${[...defs].map(([g,id])=>`<g id="${id}">${g}</g>`).join('')}${diff ? `<marker id="arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path fill="${moved}" d="M0 0L6 3 0 6Z"/></marker>` : ''}</defs>`+
    `<rect width="100%" height="100%" fill="${bg}"/><rect width="100%" height="${top}" fill="#162338"/>`+
    `<g font-size="14"><text x="18" y="30" font-size="21" font-weight="bold">${xml(title)}</text><text x="18" y="54" xml:space="preserve">${stats}</text>${header}</g>${panels}`+
    (split ? `<path stroke="#334155" d="M640 65V${n(height)}"/>` : '')+'</svg>';
}

/** Offline board preview. Coordinates and viewport are in millimetres. */
export const renderBoardSvg = (model,options={}) => render([model],options);
/** Compare geometry in one shared physical viewport, independently of native IDs. */
export const renderDiffSvg = (before,after,options={}) => render([before,after],options);
