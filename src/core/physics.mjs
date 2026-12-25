import { z } from 'zod';
import { pathPointsMil, pointInComplexPolygon } from './topology.mjs';

const name = z.string().regex(/\S/);
const names = z.array(name);
const positive = z.number().finite().positive();
export const physicsOptions = z.object({
  nets:names.optional(),referenceNets:names.default(['GND']),powerNets:names.optional(),
  differentialPairs:z.array(z.object({posNet:name,negNet:name,targetOhms:positive.optional()})
    .refine(p => p.posNet !== p.negNet)).default([]),
  tempRiseC:positive.default(10),maxSplitCrossingMm:positive.default(1),
  maxReturnViaDistanceMm:positive.default(2.5),maxDecouplingLoopMm:positive.default(8),
});

const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const byId = (a,b) => cmp(a.id,b.id);
const dist = (a,b) => Math.hypot(a.x-b.x,a.y-b.y);
const valid = x => Number.isFinite(x) && x > 0;

function stack(model) {
  const layers = Array.isArray(model.stackup?.layers) ? model.stackup.layers
    .filter(l => ['copper','dielectric'].includes(l?.kind)).sort((a,b) => a.zIndex-b.zIndex) : [];
  const copper = layers.filter(l => l.kind === 'copper');
  const ids = copper.map(l => l.layerId);
  const inferred = Array.from({length:model.copperLayers ?? 2},(_,i) => i < 2 ? i+1 : i+13);
  const fallback = [...new Set(model.copperLayerIds ?? inferred)].sort((a,b) => (a === 2)-(b === 2) || a-b);
  const ordered = ids.length >= 2 && ids.every(Number.isInteger) && new Set(ids).size === ids.length &&
    layers.every((l,i) => Number.isFinite(l.zIndex) && (!i || l.zIndex > layers[i-1].zIndex)) &&
    (!model.copperLayers || ids.length === model.copperLayers) && model.copperLayerIds?.every(id => ids.includes(id)) !== false;
  if (!ordered) return {order:fallback};
  const order = ids, gaps = [];
  if (!copper.every(l => valid(l.thicknessMm))) return {order};
  for (let i = 1; i < copper.length; i++) {
    const gap = layers.slice(layers.indexOf(copper[i-1])+1,layers.indexOf(copper[i]));
    if (!gap.length || gap.some(l => !valid(l.thicknessMm) || !Number.isFinite(l.permittivity) || l.permittivity <= 1))
      return {order};
    gaps.push({h:gap.reduce((s,l) => s+l.thicknessMm,0),
      weighted:gap.reduce((s,l) => s+l.thicknessMm*l.permittivity,0)});
  }
  const profiles = new Map(copper.map(({layerId,thicknessMm:t},i) => {
    const sides = [gaps[i-1],gaps[i]].filter(Boolean);
    const h = sides.reduce((s,g) => s+g.h,0);
    const er = sides.reduce((s,g) => s+g.weighted,0)/h;
    return [layerId,{t,h,er,b:h+t,model:sides.length === 1 ? 'microstrip' : 'stripline'}];
  }));
  return {order,profiles,gaps};
}

function impedance({model,er,t,h,b},w) {
  if (model === 'stripline') {
    // Symmetric stripline approximation with thickness-weighted dielectric.
    const u = w/b;
    return 30*Math.PI/Math.sqrt(er)/(u-Math.max(0,.35-u)**2+2*Math.log(2)/Math.PI);
  }
  const ratio = w/h;
  const du = t/(Math.PI*h)*Math.log1p(4*Math.E*h/t*Math.tanh(Math.sqrt(6.517*ratio))**2);
  const u = ratio+du*(1+1/Math.cosh(Math.sqrt(er-1)))/2;
  const eff = (er+1)/2+(er-1)/2/Math.sqrt(1+12/u);
  return (u <= 1 ? 60*Math.log(8/u+u/4) : 120*Math.PI/(u+1.393+.667*Math.log(u+1.444)))/Math.sqrt(eff);
}

function coupling(pos,neg) {
  let length = 0, spacing = 0, width = 0;
  for (const a of pos) for (const b of neg) {
    const dot = a.ux*b.ux+a.uy*b.uy;
    if (Math.abs(dot) < Math.cos(Math.PI/36)) continue;
    const dx = b.start[0]-a.start[0], dy = b.start[1]-a.start[1];
    const p = dx*a.ux+dy*a.uy, q = p+b.len*dot;
    const lo = Math.max(0,Math.min(p,q)), hi = Math.min(a.len,Math.max(p,q));
    if (hi <= lo) continue;
    const w = (a.width+b.width)/2;
    const offset = dy*a.ux-dx*a.uy, slope = (a.ux*b.uy-a.uy*b.ux)/dot;
    const s = Math.abs(offset+((lo+hi)/2-p)*slope)-w;
    if (s <= 0 || s > 5*w) continue;
    length += hi-lo;
    spacing += s*(hi-lo);
    width += w*(hi-lo);
  }
  if (length) return {coupledLengthMm:length,spacingMm:spacing/length,widthMm:width/length};
}

function electrical(out,profiles,groups,{tempRiseC,differentialPairs}) {
  for (const [net,layers] of groups) for (const [layer,lines] of layers) {
    const profile = profiles.get(layer);
    const lengths = new Map();
    for (const {width,len} of lines) lengths.set(width,(lengths.get(width) ?? 0)+len);
    const widths = [...lengths.keys()].sort((a,b) => a-b);
    const minWidthMm = widths[0];
    const trunkWidthMm = widths.reduce((a,b) => lengths.get(b) > lengths.get(a) ? b : a);
    out.singleEnded.push({net,layer,minWidthMm,trunkWidthMm,model:profile.model,z0Ohms:impedance(profile,trunkWidthMm)});
    const areaMil2 = minWidthMm/.0254*(profile.t/.0254);
    const k = profile.model === 'microstrip' ? .048 : .024;
    out.currentCapacity.push({net,layer,minWidthMm,areaMil2,tempRiseC,currentA:k*tempRiseC**.44*areaMil2**.725});
  }
  for (const {posNet,negNet,targetOhms} of differentialPairs) {
    for (const [layer,pos] of groups.get(posNet) ?? []) {
      const neg = groups.get(negNet)?.get(layer);
      const match = neg && coupling(pos,neg);
      if (!match) continue;
      const profile = profiles.get(layer);
      const {model,h,b} = profile, s = match.spacingMm;
      const factor = model === 'microstrip' ? .48*Math.exp(-.96*s/h) : .347*Math.exp(-2.9*s/b);
      const zDiffOhms = 2*impedance(profile,match.widthMm)*(1-factor);
      const deltaOhms = zDiffOhms-targetOhms;
      out.differentialPairs.push({posNet,negNet,layer,model,...match,zDiffOhms,
        ...(targetOhms && {targetOhms,deltaOhms,deltaPercent:100*deltaOhms/targetOhms})});
    }
  }
  out.differentialPairs.sort((a,b) => cmp(a.posNet,b.posNet) || cmp(a.negNet,b.negNet) ||
    a.layer-b.layer || (a.targetOhms ?? 0)-(b.targetOhms ?? 0));
}

function ringEdges(ring) {
  if (!Array.isArray(ring)) return null;
  const [type,x,y,w,h,...extra] = ring;
  const points = type === 'R' ? (!extra.some(v => v !== 0) && w && h &&
    [[x,y],[x+w,y],[x+w,y-h],[x,y-h]]) : pathPointsMil(ring);
  if (!points || points.length < 3 || !points.every(p => p.every(Number.isFinite))) return null;
  const mm = points.map(([x,y]) => [x*.0254,y*.0254]);
  return mm.map((end,i) => ({start:mm.at(i-1),end}));
}

function planes(model,refs) {
  const ids = new Set((model.rawMil?.pours ?? []).filter(p => refs.has(p.net)).map(p => p.primitiveId));
  const result = new Map();
  for (const {pourPrimitiveId,layer,fills} of model.pouredMil ?? []) {
    if (!ids.has(pourPrimitiveId)) continue;
    for (const f of fills) {
      if (f?.fill !== true || !Array.isArray(f.rings) || !f.rings.length) continue;
      const rings = f.rings.map(ringEdges);
      if (!rings.every(Boolean)) continue;
      if (!result.has(layer)) result.set(layer,[]);
      result.get(layer).push(rings.flat());
    }
  }
  return result;
}

// Winding is constant between successive boundary intersections.
function longestGap({start:[x,y],ux,uy,len},polygons) {
  const cuts = [0,len];
  for (const edges of polygons) for (const {start:[a,b],end:[c,d]} of edges) {
    const ex = c-a, ey = d-b, det = ux*ey-uy*ex;
    if (!det) continue;
    const u = ((a-x)*uy-(b-y)*ux)/det;
    const t = ((a-x)*ey-(b-y)*ex)/det;
    if (u >= 0 && u <= 1 && t > 0 && t < len) cuts.push(t);
  }
  cuts.sort((a,b) => a-b);
  let from = 0, uncoveredSpanMm = 0, location;
  const at = t => [x+t*ux,y+t*uy];
  for (let i = 1; i < cuts.length; i++) {
    const end = cuts[i];
    if (end === cuts[i-1]) continue;
    const mid = at((cuts[i-1]+end)/2);
    if (polygons.some(edges => pointInComplexPolygon(mid,edges))) from = end;
    else if (end-from > uncoveredSpanMm) {
      uncoveredSpanMm = end-from;
      location = at((from+end)/2);
    }
  }
  return {uncoveredSpanMm,location};
}

function touches({x,y,diameter},{start:[a,b],ux,uy,len,width}) {
  const t = Math.max(0,Math.min(len,(x-a)*ux+(y-b)*uy));
  return Math.hypot(x-a-t*ux,y-b-t*uy) <= (diameter+width)/2+1e-9;
}

function returns(findings,model,groups,{order,gaps},refs,options) {
  const ruleId = 'RETURN_PATH_DISCONTINUITY';
  const copper = planes(model,refs);
  for (const [net,layers] of groups) for (const [layer,lines] of layers) {
    const i = order.indexOf(layer);
    const adjacent = [order[i-1],order[i+1]];
    if (gaps?.[i]?.h < gaps?.[i-1]?.h) adjacent.reverse();
    const referenceLayer = adjacent.find(id => copper.has(id));
    if (referenceLayer === undefined) continue;
    for (const line of lines) {
      const gap = longestGap(line,copper.get(referenceLayer));
      if (gap.uncoveredSpanMm > options.maxSplitCrossingMm+1e-9)
        findings.push({ruleId,subtype:'SPLIT_PLANE_CROSSING',net,layer,referenceLayer,primitiveId:line.id,...gap});
    }
  }
  const through = (model.vias ?? []).filter(v => v.viaType !== 1 && !v.blindRule);
  const ground = through.filter(v => refs.has(v.net));
  for (const via of through) {
    const layers = groups.get(via.net);
    if (!layers || [...layers.values()].filter(lines => lines.some(l => touches(via,l))).length < 2) continue;
    const nearest = ground.reduce((d,v) => Math.min(d,dist(via,v)),Infinity);
    if (nearest > options.maxReturnViaDistanceMm) findings.push({ruleId,subtype:'MISSING_RETURN_VIA',
      net:via.net,viaId:via.id,nearestReturnViaMm:ground.length ? nearest : null,location:[via.x,via.y]});
  }
}

function decoupling(findings,model,refs,selected,{powerNets,maxDecouplingLoopMm}) {
  const pads = new Map((model.pads ?? []).map(p => [p.id,p]));
  const parts = (model.components ?? []).toSorted(byId);
  const pins = c => c.padIds.map(id => pads.get(id)).filter(Boolean).sort(byId);
  const caps = [];
  for (const c of parts) {
    if (c.padIds.length !== 2 || !/^C\d/i.test(c.designator)) continue;
    const pair = pins(c);
    const p = pair.find(p => selected(p.net)), g = pair.find(p => refs.has(p.net));
    if (p && g) caps.push({p,g,designator:c.designator});
  }
  const power = new Set(powerNets ?? caps.map(c => c.p.net));
  for (const c of parts) {
    if (c.padIds.length < 4) continue;
    const all = pins(c), grounds = all.filter(p => refs.has(p.net));
    if (!grounds.length) continue;
    for (const p of all) {
      if (!selected(p.net) || !power.has(p.net)) continue;
      const g = grounds.reduce((a,b) => dist(p,a) <= dist(p,b) ? a : b);
      let best = Infinity, nearestCapacitor = null;
      for (const cap of caps) {
        if (cap.p.net !== p.net || cap.g.net !== g.net) continue;
        const length = dist(p,cap.p)+dist(cap.p,cap.g)+dist(cap.g,g);
        if (length < best) {
          best = length;
          nearestCapacitor = cap.designator;
        }
      }
      if (best > maxDecouplingLoopMm) findings.push({ruleId:'DECOUPLING_LOOP_EXCESS',componentId:c.id,
        designator:c.designator,powerNet:p.net,padId:p.id,nearestCapacitor,
        loopLengthMm:Number.isFinite(best) ? best : null,maxDecouplingLoopMm});
    }
  }
}

export function analyzePhysics(model,options = {}) {
  if (model?.schema !== 'lceda.board/v1') throw Error('INVALID_BOARD_MODEL');
  const parsed = options && [Object.prototype,null].includes(Object.getPrototypeOf(options)) &&
    physicsOptions.safeParse(options);
  if (!parsed?.success) throw Error('INVALID_PHYSICS_OPTIONS');
  const opts = parsed.data, refs = new Set(opts.referenceNets);
  const selected = net => net && !refs.has(net) && (!opts.nets || opts.nets.includes(net));
  const physical = stack(model), {order,profiles} = physical;
  const lines = [];
  for (const line of model.lines ?? []) {
    if (!selected(line.net) || !order.includes(line.layer) || !valid(line.width)) continue;
    const dx = line.end[0]-line.start[0], dy = line.end[1]-line.start[1], len = Math.hypot(dx,dy);
    if (len) lines.push({...line,len,ux:dx/len,uy:dy/len});
  }
  lines.sort((a,b) => cmp(a.net,b.net) || a.layer-b.layer || byId(a,b));
  const groups = Map.groupBy(lines,l => l.net);
  for (const [net,tracks] of groups) groups.set(net,Map.groupBy(tracks,l => l.layer));
  const out = {schema:'lceda.physics/v1',stackupValid:!!profiles,impedanceStatus:profiles ? 'OK' : 'STACKUP_INCOMPLETE',
    singleEnded:[],differentialPairs:[],currentCapacity:[],findings:[]};
  if (profiles) electrical(out,profiles,groups,opts);
  returns(out.findings,model,groups,physical,refs,opts);
  decoupling(out.findings,model,refs,selected,opts);
  out.findings.sort((a,b) => cmp(a.ruleId,b.ruleId) || cmp(a.subtype,b.subtype) ||
    cmp(a.net ?? a.powerNet,b.net ?? b.powerNet) || cmp(a.layer,b.layer) ||
    cmp(a.primitiveId ?? a.viaId ?? a.padId,b.primitiveId ?? b.viaId ?? b.padId));
  return out;
}
