import { z } from 'zod';
import { orderedCopperLayers, padShape, pointInComplexPolygon, viaCopperLayers } from './topology.mjs';

const ref = z.string().trim().min(1);
const limit = z.number().finite().nonnegative();
export const circuitOptions = z.object({
  schematic:z.object({schema:z.literal('lceda.schematic/v1'),components:z.array(z.object({
    designator:ref,value:z.string(),pins:z.array(z.object({number:ref,net:ref})),
  }))}).nullish(),
  referenceNets:z.array(ref).default(['GND']),
  maxFilterStubMm:limit.default(1.5),maxKelvinTapOffsetMm:limit.default(.3),
  rcFilters:z.array(z.object({resistor:ref,capacitor:ref,receiverComponent:ref.optional()}).strict()).optional(),
  kelvinShunts:z.array(z.object({shunt:ref,senseComponents:z.array(ref).optional()}).strict()).optional(),
});

const round = n => Math.round(n*1e6)/1e6;
const distance = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1]);
const center = p => [p.x,p.y];
const location = ([x,y]) => ({x:round(x),y:round(y)});
const eps = 1e-6;
function segPointDist([px,py],[ax,ay],[bx,by]) {
  const dx=bx-ax, dy=by-ay;
  const t=Math.max(0,Math.min(1,((px-ax)*dx+(py-ay)*dy)/(dx*dx+dy*dy || 1)));
  return Math.hypot(px-ax-t*dx,py-ay-t*dy);
}
function radii(p) {
  const [kind,w,h] = p.shapeRawMil ?? [];
  const x = Number.isFinite(w) ? w*.0127 : 0;
  return [x,kind === 'CIRCLE' || !Number.isFinite(h) ? x : h*.0127];
}
function minPadRadius(p) {
  const shape = Array.isArray(p.shapeRawMil) ? padShape({...p,rotationDeg:p.rotationDeg ?? 0}) : null;
  if (shape?.edges) {
    const c = center(p);
    return pointInComplexPolygon(c,shape.edges) ? Math.min(...shape.edges.map(e => segPointDist(c,e.start,e.end))) : 0;
  }
  if (shape?.radius != null) return shape.radius;
  if (shape) return Math.min(shape.rx,shape.ry);
  return Math.min(...radii(p));
}
function touches(p,q,width) {
  const shape = Array.isArray(p.shapeRawMil) ? padShape({...p,rotationDeg:p.rotationDeg ?? 0}) : null;
  if (shape?.edges)
    return pointInComplexPolygon(q,shape.edges) || shape.edges.some(e => segPointDist(q,e.start,e.end) <= width/2+eps);
  if (shape?.radius != null) return distance(center(p),q) <= shape.radius+width/2+eps;
  if (!shape) return distance(center(p),q) <= width/2+eps;
  const {rx,ry,kind,cr} = shape, angle = (p.rotationDeg ?? 0)*Math.PI/180;
  const dx=q[0]-p.x, dy=q[1]-p.y;
  const x=Math.abs(dx*Math.cos(angle)+dy*Math.sin(angle)), y=Math.abs(dy*Math.cos(angle)-dx*Math.sin(angle));
  const r = ['OVAL','ELLIPSE'].includes(kind) ? Math.min(rx,ry) : (cr || 0);
  return Math.hypot(Math.max(0,x-rx+r),Math.max(0,y-ry+r)) <= r+width/2+eps;
}

function copperGraph(model,lines,pads,vias) {
  const nodes = new Map(), terminals = new Map();
  const vertex = xy => ({xy,edges:[]});
  function node(layer,xy) {
    const key = [layer,...xy.map(round)].join(',');
    if (!nodes.has(key)) nodes.set(key,vertex(xy));
    return nodes.get(key);
  }
  function link(a,b,width=0,length=0) {
    if (a === b) return;
    a.edges.push({to:b,width,length});
    b.edges.push({to:a,width,length});
  }
  const layers = orderedCopperLayers(model,model.copperLayerIds ??
    Array.from({length:model.copperLayers ?? 2},(_,i) => i<2 ? i+1 : i+13));
  const contacts = [...pads,...vias].map(p => {
    const via = p.diameter != null, v = vertex(center(p));
    terminals.set(p,v);
    return {p,v,via,span:via ? viaCopperLayers(p,layers,model.designRules?.blindViaSpans) :
      p.layer === 12 ? layers : [p.layer]};
  });
  const tracks = lines.map(({start:a,end:b,width,layer}) => {
    const dx=b[0]-a[0],dy=b[1]-a[1], cuts=new Set();
    function cut(q) {
      const v=node(layer,q);
      cuts.add(v);
      return v;
    }
    cut(a); cut(b);
    function project(q) {
      const t=Math.max(0,Math.min(1,((q[0]-a[0])*dx+(q[1]-a[1])*dy)/(dx*dx+dy*dy || 1)));
      return [a[0]+dx*t,a[1]+dy*t];
    }
    for (const {p,v,via,span} of contacts) {
      if (!span.includes(layer)) continue;
      const q=project(v.xy);
      if (via ? distance(v.xy,q)<=(p.diameter+width)/2+eps : touches(p,q,width)) link(v,cut(q));
    }
    return {a,b,dx,dy,width,layer,cuts,cut,project};
  });
  for (const [i,t] of tracks.entries()) {
    for (let j=i+1;j<tracks.length;j++) {
      const u=tracks[j];
      if (t.layer !== u.layer) continue;
      const det=t.dx*u.dy-t.dy*u.dx;
      const x=u.a[0]-t.a[0], y=u.a[1]-t.a[1];
      const s=(x*u.dy-y*u.dx)/det, r=(x*t.dy-y*t.dx)/det;
      if (det && s>=0 && s<=1 && r>=0 && r<=1) {
        const q=[t.a[0]+s*t.dx,t.a[1]+s*t.dy];
        t.cut(q); u.cut(q);
      } else {
        for (const [a,b] of [[t,u],[u,t]]) for (const q of [a.a,a.b]) {
          const p=b.project(q);
          if (distance(p,q)<=eps) link(a.cut(q),b.cut(p));
        }
      }
    }
    const sorted=[...t.cuts].sort((a,b) => distance(t.a,a.xy)-distance(t.a,b.xy));
    for (let k=1;k<sorted.length;k++) {
      const a=sorted[k-1], b=sorted[k];
      link(a,b,t.width,distance(a.xy,b.xy));
    }
  }
  return terminals;
}

// Dijkstra with zero-length terminal edges. Retain widths for the reverse sense walk.
function shortest(start,targets) {
  const queue=[{v:start,d:0}], best=new Map([[start,0]]), prev=new Map();
  while (queue.length) {
    const {v,d}=queue.pop();
    if (d!==best.get(v)) continue;
    if (targets.has(v)) {
      const path=[];
      for (let u=v;prev.has(u);) {
        const step=prev.get(u);
        path.push(step);
        u=step.from;
      }
      return {d,path:path.reverse()};
    }
    for (const {to,width,length} of v.edges) {
      const next=d+length;
      if (next >= (best.get(to) ?? Infinity)) continue;
      best.set(to,next);
      prev.set(to,{from:v,to,width});
      let i=queue.length;
      while (i && queue[i-1].d<next) i--;
      queue.splice(i,0,{v:to,d:next});
    }
  }
}

function tapOnPath(path,auto,powerNodes) {
  const traces=path.filter(e => e.width);
  const sense=traces[0]?.width;
  if (!sense || (auto && sense>.35)) return;
  for (const {from,width} of traces.slice(1)) {
    const branch=from.edges.filter(e => e.width);
    const power=Math.max(width,...branch.map(e => e.width));
    if (auto && power<.6) continue;
    if (width>1.5*sense || (branch.length>=3 && power>1.5*sense) || powerNodes.has(from)) return from.xy;
  }
}

export function auditCircuitSemantics(model,options={}) {
  if (model?.schema !== 'lceda.board/v1') throw Error('INVALID_BOARD_MODEL');
  const parsed=circuitOptions.strict().safeParse(options);
  if (!parsed.success) throw Error('INVALID_CIRCUIT_OPTIONS');
  const {schematic,referenceNets,maxFilterStubMm,maxKelvinTapOffsetMm,rcFilters,kelvinShunts}=parsed.data;
  const refs=new Set(referenceNets), findings=[], graphs=new Map();
  const sch=new Map(schematic?.components.map(c => [c.designator,c]));
  const owners=new Map(model.components.map(c => [c.id,c.designator]));
  const pads=model.pads.map(p => {
    const ref=owners.get(p.componentId), pin=sch.get(ref)?.pins.find(pin => pin.number===p.number);
    return {...p,ref,net:p.net || pin?.net};
  });
  const parts=Map.groupBy(pads,p => p.ref), byNet=Map.groupBy(pads,p => p.net);
  const lines=Map.groupBy(model.lines,l => l.net), vias=Map.groupBy(model.vias,v => v.net);
  function graph(net) {
    if (!graphs.has(net)) {
      const tracks=(lines.get(net) ?? []).toSorted((a,b) => a.id<b.id ? -1 : a.id>b.id ? 1 : 0);
      graphs.set(net,copperGraph(model,tracks,byNet.get(net),vias.get(net) ?? []));
    }
    return graphs.get(net);
  }
  const resistors=[...parts].filter(([name,ps]) => /^R/i.test(name) && ps.length===2).map(([name]) => name);
  const filters=rcFilters ?? resistors.map(resistor => ({resistor}));
  for (const {resistor,capacitor,receiverComponent} of filters) {
    const rp=parts.get(resistor);
    if (rp?.length!==2 || rp[0].net===rp[1].net) continue;
    for (const r of rp) {
      const {net}=r;
      if (!net || refs.has(net)) continue;
      const peers=byNet.get(net);
      const caps=peers.filter(c => (capacitor ? c.ref===capacitor : /^C/i.test(c.ref)) &&
        parts.get(c.ref).length===2 && parts.get(c.ref).some(p => refs.has(p.net)));
      if (!caps.length) continue;
      for (const rx of peers.filter(p => receiverComponent ? p.ref===receiverComponent : /^[UJ]/i.test(p.ref ?? ''))) {
        const g=graph(net), main=shortest(g.get(r),new Set([g.get(rx)]));
        if (!main) continue;
        const targets=new Set([g.get(rx),...main.path.map(e => e.from)]);
        for (const c of caps) {
          const stub=shortest(g.get(c),targets);
          if (stub && stub.d>maxFilterStubMm+1e-9) findings.push({code:'SERIES_PASSIVE_BYPASSED',net,
            resistor,capacitor:c.ref,receiver:rx.ref,capacitorStubMm:round(stub.d),maxFilterStubMm,location:location(center(c))});
        }
      }
    }
  }
  for (const {shunt,senseComponents} of kelvinShunts ?? resistors.map(shunt => ({shunt}))) {
    const ps=parts.get(shunt);
    if (ps?.length!==2) continue;
    const value=model.componentValues?.[shunt] || sch.get(shunt)?.value || '';
    const auto=!kelvinShunts && !/^(?:0\.0\d+|\d+(?:\.\d+)?\s*m)(?:r|ohm|Ω)?$/i.test(value.trim());
    for (const s of ps) {
      const {net}=s;
      if (!net || (auto && !lines.get(net)?.some(l => l.width>=.6))) continue;
      const peers=byNet.get(net);
      const receivers=peers.filter(p => senseComponents ? senseComponents.includes(p.ref) : /^U/i.test(p.ref ?? ''));
      if (!receivers.length) continue;
      const g=graph(net), target=new Set([g.get(s)]), powerNodes=new Set();
      // A known shunt may feed a connector or MOSFET through a constant-width neck.
      if (!auto) for (const load of peers) {
        if (!/^[JQ]/i.test(load.ref) || receivers.includes(load)) continue;
        const power=shortest(g.get(load),target);
        for (const e of power?.path ?? []) powerNodes.add(e.from);
      }
      for (const rx of receivers) {
        const route=shortest(g.get(rx),target);
        if (!route) continue;
        const tap=tapOnPath(route.path,auto,powerNodes);
        if (!tap) continue;
        const shared=distance(tap,center(s))-minPadRadius(s);
        if (shared>maxKelvinTapOffsetMm+1e-9) findings.push({code:'KELVIN_SENSE_SHARED_POWER_PATH',net,
          shunt,padNumber:s.number,senseReceiver:rx.ref,sharedPowerLengthMm:round(shared),maxKelvinTapOffsetMm,tapLocation:location(tap)});
      }
    }
  }
  findings.sort((a,b) => {
    const x=JSON.stringify(a),y=JSON.stringify(b);
    return x<y ? -1 : x>y ? 1 : 0;
  });
  return {schema:'lceda.circuit/v1',documentUuid:model.documentUuid,findings:findings.map(f => ({ruleId:f.code,...f}))};
}
