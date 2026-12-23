import { analyzeTopology } from './topology.mjs';
import { evaluateRules } from './rules.mjs';

const dist = ([x,y],[u,v]) => Math.hypot(x-u,y-v);
const length = lines => lines.reduce((s,l) => s+dist(l.start,l.end),0);
const plain = v => v && typeof v === 'object' && [null,Object.prototype].includes(Object.getPrototypeOf(v));
const invalid = () => { throw Error('INVALID_REPAIR_OPTIONS'); };

function endpoints(lines,tol) {
  const pts = lines.flatMap(l => [l.start,l.end]);
  const mates = pts.map(p => pts.flatMap((q,i) => dist(p,q) <= tol ? [i] : []));
  const ends = mates.flatMap((m,i) => m.length === 1 ? [i] : []);
  if (ends.length !== 2 || mates.some(m => m.length > 2)) return;
  let [i,j] = ends;
  const seen = new Set();
  while (!seen.has(i >> 1)) {
    seen.add(i >> 1);
    i ^= 1;
    if (i === j) return seen.size === lines.length ? ends.map(k => pts[k].slice()) : undefined;
    i = mates[i].find(k => k !== i);
    if (i === undefined) return;
  }
}

function paths([a,b],chamfer,tol) {
  const [x,y] = a, [u,v] = b;
  const dx = Math.abs(u-x), dy = Math.abs(v-y);
  if (Math.min(dx,dy) <= tol) return [[a,b]];
  const c = Math.min(dx,dy,chamfer/Math.SQRT2);
  if (c <= tol) return [[a,[u,y],b],[a,[x,v],b]];
  const h = Math.sign(u-x)*c, k = Math.sign(v-y)*c;
  return [[a,[u-h,y],[u,y+k],b],[a,[x,v-k],[x+h,v],b]]
    .map(p => p.filter((q,i) => !i || i === 3 || (dist(q,a) > tol && dist(q,b) > tol)));
}

function pointDistance([x,y],{start:[a,b],end:[u,v]}) {
  const dx = u-a, dy = v-b;
  const t = Math.max(0,Math.min(1,((x-a)*dx+(y-b)*dy)/(dx*dx+dy*dy) || 0));
  return Math.hypot(x-a-t*dx,y-b-t*dy);
}
function segmentDistance(a,b) {
  function straddles({start:[x,y],end:[u,v]},l) {
    const cross = ([i,j]) => (u-x)*(j-y)-(v-y)*(i-x);
    return cross(l.start)*cross(l.end) < 0;
  }
  if (straddles(a,b) && straddles(b,a)) return 0;
  return Math.min(pointDistance(a.start,b),pointDistance(a.end,b),
    pointDistance(b.start,a),pointDistance(b.end,a));
}
function radius({shapeRawMil:[kind,w,h]}) {
  if (!(w > 0)) return Infinity;
  if (kind === 'CIRCLE') return w*0.0127;
  if (!(h > 0)) return Infinity;
  if (kind === 'RECT') return Math.hypot(w,h)*0.0127;
  return ['ELLIPSE','OVAL'].includes(kind) ? Math.max(w,h)*0.0127 : Infinity;
}
function clear(line,model,gap,multi) {
  const {layer,net,width} = line, min = gap+width/2;
  return model.lines.every(l => l.net === net || l.layer !== layer ||
      segmentDistance(line,l) >= min+l.width/2) &&
    model.vias.every(v => v.net === net || pointDistance([v.x,v.y],line) >= min+v.diameter/2) &&
    model.pads.every(p => p.net === net || (p.layer !== layer && p.layer !== multi) ||
      pointDistance([p.x,p.y],line) >= min+radius(p));
}

export function planTrackRepairs(model,options = {}) {
  if (model?.schema !== 'lceda.board/v1') throw Error('INVALID_BOARD_MODEL');
  if (!plain(options)) invalid();
  const {allowedNets,clearanceMm = 0.2,chamferMm = 0.3,ruleOptions = {}} = options;
  if (!plain(ruleOptions) || !Number.isFinite(clearanceMm) || clearanceMm <= 0 ||
      !Number.isFinite(chamferMm) || chamferMm < 0 || chamferMm > (ruleOptions.maxChamferMm ?? 0.4) ||
      (allowedNets !== undefined && (!Array.isArray(allowedNets) ||
        [...allowedNets].some(n => typeof n !== 'string' || !n.trim())))) invalid();
  const {multiLayerId = 12,toleranceMm:tol = 1e-4} = ruleOptions;
  let topology, rules;
  try {
    topology = analyzeTopology(model,ruleOptions);
    rules = evaluateRules(model,{...ruleOptions,topologyResult:topology});
  } catch (e) {
    if (['INVALID_RULE_OPTIONS','INVALID_TOPOLOGY_OPTIONS'].includes(e.message)) invalid();
    throw e;
  }
  const targets = rules.findings.filter(f => f.category === 'style' && (!allowedNets || allowedNets.includes(f.net)));
  const byId = new Map(model.lines.map(l => [l.id,l]));
  const proposals = [], skipped = [], deleted = new Set();
  let current = model, currentTopology = topology, next = 0;
  for (const {ruleId:findingRuleId,net,layer,primitiveIds} of targets) {
    const key = {findingRuleId,net,layer};
    const skip = reason => skipped.push({...key,primitiveIds,reason});
    const orig = primitiveIds.map(id => byId.get(id));
    const {width} = orig[0];
    if (orig.some(l => l.locked)) { skip('LOCKED_LINE'); continue; }
    if (!net || !Number.isFinite(width) || width <= 0 ||
        orig.some(l => l.net !== net || l.layer !== layer || l.width !== width)) {
      skip('HETEROGENEOUS_SEGMENTS'); continue;
    }
    if (primitiveIds.some(id => deleted.has(id))) { skip('OVERLAPPING_PROPOSAL'); continue; }
    const ends = endpoints(orig,tol);
    if (!ends) { skip('NON_SIMPLE_CHAIN'); continue; }
    const remaining = current.lines.filter(l => !primitiveIds.includes(l.id));
    const count = t => t.nets.find(n => n.name === net).connectedComponents.length;
    let best, reason = 'CLEARANCE_CONFLICT';
    const candidates = [...paths(ends,chamferMm,tol).entries()];
    for (const [i,path] of candidates) {
      const addLines = path.slice(1).map((end,j) => ({net,layer,width,start:path[j],end}));
      const afterLengthMm = length(addLines);
      if (best && afterLengthMm >= best.afterLengthMm-1e-12) continue;
      if (!addLines.every(l => clear(l,current,clearanceMm,multiLayerId))) continue;
      const added = addLines.map(l => {
        let id;
        do { id = 'repair:'+next++; } while (byId.has(id));
        return {...l,id,locked:false};
      });
      const trial = {...current,lines:remaining.concat(added)};
      const t = analyzeTopology(trial,ruleOptions);
      if (count(t) > count(currentTopology)) { reason = 'NON_SIMPLE_CHAIN'; continue; }
      const check = evaluateRules(trial,{...ruleOptions,topologyResult:t});
      if (check.findings.some(f => f.category === 'style' && f.primitiveIds.some(id => added.some(l => l.id === id)))) {
        // Three short runs including a chamfer can themselves form a staircase.
        if (path.length === 4) candidates.push([i,paths(ends,0,tol)[i]]);
        reason = 'STYLE_CONFLICT'; continue;
      }
      best = {trial,t,addLines,afterLengthMm,candidateIndex:i+1};
    }
    if (!best) { skip(reason); continue; }
    current = best.trial;
    currentTopology = best.t;
    const {addLines,afterLengthMm,candidateIndex} = best, beforeLengthMm = length(orig);
    proposals.push({...key,deleteLineIds:primitiveIds,addLines,beforeLengthMm,afterLengthMm,
      lengthDeltaMm:afterLengthMm-beforeLengthMm,candidateIndex});
    for (const id of primitiveIds) deleted.add(id);
  }
  return {schema:'lceda.repair-plan/v1',documentUuid:model.documentUuid,units:'mm',clearanceMm,chamferMm,
    coverageComplete:topology.coverage.complete,proposals,skipped,
    combinedPatch:{deleteLineIds:[...deleted].sort(),addLines:proposals.flatMap(p => p.addLines)},
    summary:{totalTargetFindings:targets.length,repairableCount:proposals.length,skippedCount:skipped.length,
      totalLengthDeltaMm:proposals.reduce((s,p) => s+p.lengthDeltaMm,0)}};
}
