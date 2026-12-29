import { z } from 'zod';
import { boardFingerprint } from './edit-guard.mjs';
import { arcPoints, padShape, pathPointsMil, pointInComplexPolygon } from './topology.mjs';

const eps = 1e-9;
const pos = z.number().finite().positive();
const nonneg = z.number().finite().nonnegative();
const silkscreenOptions = z.object({
  allowedAttributeIds:z.array(z.string()).optional(),
  allowedComponentIds:z.array(z.string()).optional(),
  targetFontSizeMm:pos.optional(),
  targetLineWidthMm:pos.optional(),
  padClearanceMm:nonneg.default(.15),
  drillClearanceMm:nonneg.default(.15),
  edgeClearanceMm:nonneg.default(.2),
  textClearanceMm:nonneg.default(.15),
  maxAdjacencyMm:pos.default(1.5),
  ambiguityMarginMm:nonneg.default(.05),
}).strict();
function assertModel(m) {
  if (m?.schema !== 'lceda.board/v1' || typeof m.documentUuid !== 'string' ||
      !Array.isArray(m.components) || !Array.isArray(m.pads) || !Array.isArray(m.vias))
    throw Error('INVALID_BOARD_MODEL');
}
const byId = (a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const visible = a => a.visible === true && [3,4].includes(a.layer);
const rad = d => (d ?? 0)*Math.PI/180;
const edges = points => points.map((end,i) => ({start:points.at(i-1),end}));
function bounds(points) {
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)];
}
function rectangle(x,y,w,h,rotation,dx = 0,dy = 0) {
  const c = Math.cos(rad(rotation)), s = Math.sin(rad(rotation));
  x += c*dx-s*dy;
  y += s*dx+c*dy;
  const points = [[-w,-h],[w,-h],[w,h],[-w,h]].map(([u,v]) => [x+(c*u-s*v)/2,y+(s*u+c*v)/2]);
  return {x,y,points,edges:edges(points),box:bounds(points)};
}
function label(a) {
  const h = a.fontSizeMm+a.lineWidthMm, w = Math.max(.65*h,a.text.length*a.fontSizeMm*.68+a.lineWidthMm);
  const i = (a.alignMode ?? 3)-1;
  return rectangle(a.x,a.y,w,h,a.rotationDeg,(1-Math.floor(i/3))*w/2*(a.mirror ? -1 : 1),(i%3-1)*h/2);
}
function pointGap([x,y],{start:[a,b],end:[c,d]}) {
  const u = c-a, v = d-b;
  const t = Math.max(0,Math.min(1,((x-a)*u+(y-b)*v)/(u*u+v*v || 1)));
  return Math.hypot(x-a-t*u,y-b-t*v);
}
function nearEdge(a,b,gap) {
  const side = ({start:[x,y],end:[u,v]},[p,q]) => (u-x)*(q-y)-(v-y)*(p-x);
  if (side(a,b.start)*side(a,b.end) < 0 && side(b,a.start)*side(b,a.end) < 0) return true;
  return Math.min(pointGap(a.start,b),pointGap(a.end,b),pointGap(b.start,a),pointGap(b.end,a)) < gap-eps;
}
function clashes(t,p,gap) {
  const [l,b,r,u] = t.box, [L,B,R,U] = p.box;
  if (l>R+gap || b>U+gap || r<L-gap || u<B-gap) return false;
  if (p.radius != null) {
    const center = [p.x,p.y];
    return pointInComplexPolygon(center,t.edges) || t.edges.some(e => pointGap(center,e)<gap+p.radius-eps);
  }
  return pointInComplexPolygon(t.points[0],p.edges) || pointInComplexPolygon(p.edges[0].start,t.edges) ||
    t.edges.some(e => p.edges.some(f => nearEdge(e,f,gap)));
}
const circle = ({x,y},radius) => ({x,y,radius,box:[x-radius,y-radius,x+radius,y+radius]});
function padBody(p) {
  const shape = p.shapeRawMil && padShape({...p,rotationDeg:p.rotationDeg ?? 0});
  if (shape?.edges) return shape;
  if (shape?.radius) return circle(p,shape.radius);
  const w = shape ? 2*shape.rx : p.widthMm ?? p.width ?? 1;
  const h = shape ? 2*shape.ry : p.heightMm ?? p.height ?? w;
  return rectangle(p.x,p.y,w,h,p.rotationDeg);
}
function outline(m) {
  const result = [];
  const add = pts => { if (pts?.length) result.push(...edges(pts).slice(1)); };
  for (const l of m.lines ?? []) if (l.layer === 11) result.push(l);
  for (const a of m.rawMil?.arcs ?? []) if (a.layer === 11) add(arcPoints(a));
  for (const p of m.rawMil?.polylines ?? []) {
    if (p.layer !== 11) continue;
    const path = p.polygon?.polygon ?? p.path ?? p.points ?? [];
    if (path[0] === 'CIRCLE') {
      const [x,y,r] = path.slice(1,4).map(n => n*.0254);
      result.push(...edges(Array.from({length:128},(_,i) =>
        [x+r*Math.cos(i*Math.PI/64),y+r*Math.sin(i*Math.PI/64)])));
    } else if (path[0] === 'R') {
      const [x,y,w,h] = path.slice(1,5).map(n => n*.0254);
      result.push(...rectangle(x+w/2,y-h/2,w,h,path[5]).edges);
    } else {
      const pts = pathPointsMil(path.flat())?.map(([x,y]) => [x*.0254,y*.0254]);
      if (pts?.length && path.at(-1) === 'Z') pts.push(pts[0]);
      add(pts);
    }
  }
  return result;
}
// Board segments may arrive in arbitrary direction. Use crossing parity for cutouts.
function inside([x,y],border) {
  let odd = false;
  for (const {start:[a,b],end:[c,d]} of border)
    if ((b > y) !== (d > y) && x < a+(y-b)*(c-a)/(d-b)) odd = !odd;
  return odd;
}
function context(m,options = {}) {
  assertModel(m);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw Error('INVALID_SILKSCREEN_OPTIONS');
  const parsed = silkscreenOptions.safeParse(options);
  if (!parsed.success) throw Error('INVALID_SILKSCREEN_OPTIONS');
  const o = parsed.data, border = outline(m);
  const drills = m.vias.map(v => circle(v,v.drill/2)), boxes = new Map();
  const pads = m.pads.map(p => {
    const body = padBody(p), [l,b,r,t] = body.box;
    if (!boxes.has(p.componentId)) boxes.set(p.componentId,[]);
    boxes.get(p.componentId).push([l,b],[r,t]);
    const [,w,h] = p.holeRawMil ?? [];
    if (w > 0) drills.push(circle(p,Math.max(w,h ?? 0)*.0127));
    return {body,layer:w > 0 || p.layer === 12 ? null : p.layer};
  });
  const parts = new Map(m.components.map(({id,x,y,layer}) => [id,{id,layer,
    box:boxes.has(id) ? bounds(boxes.get(id)) : [x-.5,y-.5,x+.5,y+.5]}]));
  const texts = (m.silkscreen ?? []).filter(visible).toSorted(byId);
  const occupied = new Map(texts.map(a => [a.id,{layer:a.layer,body:label(a)}]));
  function inspect(a) {
    const body = label(a), {x,y} = body, layer = a.layer-2, issues = [];
    const dist = ({box:[l,b,r,t]}) => Math.hypot(Math.max(l-x,x-r,0),Math.max(b-y,y-t,0));
    const owner = parts.get(a.componentId);
    const ownDist = owner?.layer === layer ? dist(owner) : Infinity;
    let nearestOtherDist = Infinity;
    for (const p of parts.values()) if (p !== owner && p.layer === layer)
      nearestOtherDist = Math.min(nearestOtherDist,dist(p));
    if (ownDist > o.maxAdjacencyMm || ownDist >= nearestOtherDist-o.ambiguityMarginMm)
      issues.push('SILKSCREEN_DESIGNATOR_AMBIGUOUS');
    if (pads.some(p => (!p.layer || p.layer === layer) && clashes(body,p.body,o.padClearanceMm)))
      issues.push('SILKSCREEN_ON_PAD');
    if (drills.some(d => clashes(body,d,o.drillClearanceMm))) issues.push('SILKSCREEN_ON_DRILL');
    if (border.length && (body.points.some(point => !inside(point,border)) ||
        border.some(e => body.edges.some(f => nearEdge(e,f,o.edgeClearanceMm)))))
      issues.push('SILKSCREEN_OUTSIDE_OUTLINE');
    for (const [id,p] of occupied) if (id !== a.id && p.layer === a.layer && clashes(body,p.body,o.textClearanceMm)) {
      issues.push('SILKSCREEN_TEXT_OVERLAP');
      break;
    }
    return {body,ownDist,nearestOtherDist,issues:issues.sort()};
  }
  return {o,parts,occupied,inspect,targets:texts.filter(a => a.key === 'Designator')};
}

export function auditSilkscreen(model,options = {}) {
  const {targets,inspect} = context(model,options);
  const violations = targets.flatMap(a => {
    const {issues,ownDist,nearestOtherDist} = inspect(a);
    return issues.map(ruleId => ({ruleId,attributeId:a.id,componentId:a.componentId,layer:a.layer,
      ownDist:Number.isFinite(ownDist) ? ownDist : null,nearestOtherDist:Number.isFinite(nearestOtherDist) ? nearestOtherDist : null}));
  });
  return {schema:'lceda.silkscreen-audit/v1',documentUuid:model.documentUuid,violations,
    summary:{checked:targets.length,violations:violations.length}};
}

function* candidates(a,[l,b,r,t],o) {
  const fontSizeMm = o.targetFontSizeMm ?? a.fontSizeMm, lineWidthMm = o.targetLineWidthMm ?? a.lineWidthMm;
  for (let ring=0;ring<3;ring++) {
    const d = o.padClearanceMm+(fontSizeMm+lineWidthMm)/2+ring*.25;
    for (const f of [.5,.25,.75]) {
      const u = l+(r-l)*f, v = b+(t-b)*f;
      for (const [x,y] of [[u,t+d],[u,b-d],[l-d,v],[r+d,v]]) for (const rotationDeg of [0,90])
        yield {...a,x,y,fontSizeMm,lineWidthMm,rotationDeg,alignMode:5};
    }
  }
}
const close = (x,y) => x === y || Math.abs(x-y)<eps;
function better(a,b) {
  if (!b || !close(a.ownDist,b.ownDist)) return !b || a.ownDist < b.ownDist;
  const margin = p => p.nearestOtherDist-p.ownDist;
  if (!close(margin(a),margin(b))) return margin(a)>margin(b);
  return a.next.rotationDeg < b.next.rotationDeg;
}
export function planSilkscreenPlacement(model,options = {}) {
  const auditBefore = auditSilkscreen(model,options);
  const {o,parts,targets,occupied,inspect} = context(model,options);
  const proposals = [], skipped = [], updates = [];
  for (const a of targets) {
    const {id,componentId} = a, owner = parts.get(componentId);
    if ((o.allowedComponentIds && !o.allowedComponentIds.includes(componentId)) ||
        (o.allowedAttributeIds && !o.allowedAttributeIds.includes(id))) continue;
    const skip = reason => skipped.push({id,componentId,reason});
    if (a.locked) { skip('LOCKED_ATTRIBUTE'); continue; }
    if (!owner) { skip('ORPHAN_ATTRIBUTE'); continue; }
    // Reserve original positions until replacement succeeds, including later skipped labels.
    let best;
    for (const next of candidates(a,owner.box,o)) {
      const candidate = {...inspect(next),next};
      if (!candidate.issues.length && better(candidate,best)) best = candidate;
    }
    if (!best) { skip('CLEARANCE_OR_AMBIGUITY_CONFLICT'); continue; }
    const {next,body,ownDist,nearestOtherDist} = best;
    if (['x','y','alignMode','rotationDeg','fontSizeMm','lineWidthMm'].every(k => close(a[k],next[k]))) continue;
    occupied.set(id,{layer:a.layer,body});
    proposals.push({id,componentId,before:a,after:next,ownDist,nearestOtherDist:Number.isFinite(nearestOtherDist) ? nearestOtherDist : null});
    updates.push({id,x:next.x,y:next.y,rotation:next.rotationDeg,alignMode:5,
      ...(o.targetFontSizeMm != null && {fontSize:next.fontSizeMm}),
      ...(o.targetLineWidthMm != null && {lineWidth:next.lineWidthMm})});
  }
  return {schema:'lceda.silkscreen-plan/v1',documentUuid:model.documentUuid,auditBefore,proposals,skipped,
    patch:{allowedAttributeIds:updates.map(u => u.id),updates},
    summary:{checked:targets.length,proposed:updates.length,skipped:skipped.length}};
}

const hash = m => boardFingerprint(m).value;
function matches(expected,actual) {
  const labels = new Map(expected.silkscreen.map(a => [a.id,a]));
  const silkscreen = actual.silkscreen.map(a => {
    const b = labels.get(a.id), item = {...a};
    for (const k of ['x','y','fontSizeMm','lineWidthMm']) if (b && close(a[k],b[k])) item[k] = b[k];
    return item;
  });
  return hash({...actual,silkscreen}) === hash(expected);
}
export async function executeSilkscreenEdit({model,plan,apply = false,save = false,autoRollback = true,
  readSnapshot,applyPatch,rollbackPatch,saveDocument,beforeDrc,readDrc,runNativeDrc = false} = {}) {
  assertModel(model);
  if (plan?.schema !== 'lceda.silkscreen-plan/v1' || typeof plan.documentUuid !== 'string' ||
      !Array.isArray(plan.proposals) || !Array.isArray(plan.patch?.allowedAttributeIds) ||
      !Array.isArray(plan.patch?.updates)) throw Error('INVALID_SILKSCREEN_PLAN');
  if (![apply,save,autoRollback,runNativeDrc].every(v => typeof v === 'boolean')) throw Error('INVALID_EDIT_OPTIONS');
  const {documentUuid,patch} = plan;
  if (model.documentUuid !== documentUuid) throw Error('PCB_MISMATCH');
  const result = {schema:'lceda.silkscreen-execution/v1',documentUuid,applied:false,saved:false,preview:patch};
  if (apply !== true) return {...result,status:'PREVIEW_READY'};
  if (typeof readSnapshot !== 'function' ||
      (patch.updates.length > 0 && typeof applyPatch !== 'function') ||
      (runNativeDrc && (!beforeDrc || patch.updates.length > 0) && typeof readDrc !== 'function') ||
      (save && typeof saveDocument !== 'function')) throw Error('INVALID_EDIT_CALLBACKS');
  const baseline = hash(model);
  const current = await readSnapshot();
  if (current?.documentUuid !== documentUuid || hash(current) !== baseline)
    return {...result,status:'BLOCKED',blockedReasons:[{code:'BASELINE_DRIFT'}]};
  if (runNativeDrc) {
    beforeDrc ??= await readDrc();
    if (!Number.isInteger(beforeDrc?.total) || beforeDrc.total < 0) throw Error('DRC_BASELINE_REQUIRED');
  }
  result.status = 'NO_OP';
  if (patch.updates.length) {
    const changes = new Map(plan.proposals.map(p => [p.id,p.after]));
    const expected = {...model,silkscreen:model.silkscreen.map(a => changes.get(a.id) ?? a)};
    result.patchResult = await applyPatch({...patch,save:false});
    result.applied = true;
    try {
      if (!matches(expected,await readSnapshot())) throw Error('SILKSCREEN_READBACK_MISMATCH');
      if (runNativeDrc) {
        const after = await readDrc();
        if (!Number.isInteger(after?.total) || after.total < 0 || after.total > beforeDrc.total)
          throw Error('NATIVE_DRC_REGRESSION');
      }
      result.status = 'PASS';
    } catch (err) {
      result.error = err.message;
      if (!autoRollback || !rollbackPatch) return {...result,status:'ROLLBACK_REQUIRED'};
      try {
        const rollbackInfo = await rollbackPatch(result.patchResult);
        const restored = await readSnapshot();
        if (restored?.documentUuid !== documentUuid || hash(restored) !== baseline)
          throw Error('ROLLBACK_FINGERPRINT_MISMATCH');
        return {...result,status:'ROLLED_BACK',rolledBack:true,rollbackVerified:true,rollbackInfo};
      } catch (failure) {
        return {...result,status:'DISK_RESTORE_REQUIRED',rolledBack:false,rollbackVerified:false,rollbackError:failure.message};
      }
    }
  }
  if (save && result.applied && result.status === 'PASS') {
    if (await saveDocument() === false) throw Error('SAVE_FAILED');
    result.saved = true;
  }
  return result;
}
