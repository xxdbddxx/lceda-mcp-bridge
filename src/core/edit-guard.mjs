import { createHash } from 'node:crypto';
import { analyzeTopology } from './topology.mjs';
import { evaluateRules } from './rules.mjs';

const plain = o => o !== null && typeof o === 'object' && [null,Object.prototype].includes(Object.getPrototypeOf(o));
const list = (a,valid) => Array.isArray(a) && a.length && [...a].every(valid);
const name = s => typeof s === 'string' && s.trim().length > 0;
const numeric = ids => [...new Set(ids)].sort((a,b) => a-b);
const layers = m => m.copperLayerIds == null ? null : numeric(m.copperLayerIds);
const stable = value => JSON.stringify(value,(_,v) => plain(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v);
const rows = items => items.map(stable).sort();
const pouredRow = p => ({...p,fills:Array.isArray(p.fills)
  ? rows(p.fills.map(({fill,lineWidth,rings}) => ({fill,lineWidth,rings}))) : p.fills});

// Sort primitive collections only. Polygon vertices and shape parameters are ordered.
function fixed(m,allowed = []) {
  const silk = m.silkscreen?.map(a => {
    if (!allowed.includes(a.id) || a.locked || !a.visible || a.key !== 'Designator') return a;
    const {x,y,rotationDeg,alignMode,fontSizeMm,lineWidthMm,mirror,...identity} = a;
    return identity;
  });
  return {...(m.stackup && {stackup:m.stackup}),...(m.designRules && {designRules:m.designRules}),
    ...(silk && {silkscreen:rows(silk)}),components:rows(m.components.map(c => ({...c,padIds:c.padIds?.toSorted()}))),pads:rows(m.pads),
    pouredMil:m.pouredMil ? rows(m.pouredMil.map(pouredRow)) : null,
    rawMil:Object.fromEntries(Object.entries(m.rawMil).map(([k,v]) => [k,Array.isArray(v) ? rows(v) : v]))};
}

export function boardFingerprint(model) {
  if (model?.schema !== 'lceda.board/v1') throw Error('INVALID_BOARD_MODEL');
  const {documentUuid,copperLayers,nets,lines,vias} = model;
  const data = {documentUuid,copperLayers,copperLayerIds:layers(model),nets:nets.toSorted(),
    ...fixed(model),lines:rows(lines),vias:rows(vias)};
  return {algorithm:'sha256',value:createHash('sha256').update(stable(data)).digest('hex'),documentUuid};
}

function freeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    Object.values(o).forEach(freeze);
  }
  return o;
}

function rulesSummary(model,topologyResult,options = {}) {
  if (!plain(options) || 'topologyResult' in options) throw Error('INVALID_EDIT_PLAN_OPTIONS');
  try {
    return evaluateRules(model,{...options,topologyResult}).summary;
  } catch (error) {
    if (error.message === 'INVALID_RULE_OPTIONS') throw Error('INVALID_EDIT_PLAN_OPTIONS');
    throw error;
  }
}

export function createEditPlan(beforeModel,options) {
  if (!plain(options)) throw Error('INVALID_EDIT_PLAN_OPTIONS');
  const {allowedNets,allowedLayers,allowViaChanges = false,requireBackup = true,
    backupPath,backupSha256,ruleOptions} = options;
  if (!list(allowedNets,name) || (allowedLayers !== undefined && !list(allowedLayers,n => Number.isInteger(n) && n > 0)) ||
      typeof allowViaChanges !== 'boolean' || typeof requireBackup !== 'boolean' ||
      (!requireBackup && backupPath !== undefined && typeof backupPath !== 'string') ||
      (backupSha256 !== undefined && (typeof backupSha256 !== 'string' || !/^[a-f\d]{64}$/i.test(backupSha256))))
    throw Error('INVALID_EDIT_PLAN_OPTIONS');
  if (requireBackup && !name(backupPath)) throw Error('BACKUP_REQUIRED');
  const topology = analyzeTopology(beforeModel);
  return freeze({schema:'lceda.edit-plan/v1',documentUuid:beforeModel.documentUuid,
    beforeFingerprint:boardFingerprint(beforeModel).value,
    backup:{required:requireBackup,path:backupPath ?? null,sha256:backupSha256 ?? null},
    scope:{allowedNets:[...new Set(allowedNets)].sort(),allowedLayers:allowedLayers ? numeric(allowedLayers) : null,
      allowViaChanges},
    baseline:{model:structuredClone(beforeModel),topologySummary:topology.summary,topologyCoverage:topology.coverage,
      rulesSummary:rulesSummary(beforeModel,topology,ruleOptions)}});
}

// Like review(), cancel opposing endpoints within each lock/net/layer/width group.
// Keep multiplicity so overlapping duplicate copper cannot disappear from the diff.
function changes(before,after) {
  const events = new Map();
  function add(event,n) {
    const key = JSON.stringify(event);
    const count = (events.get(key) ?? 0)+n;
    if (count) events.set(key,count);
    else events.delete(key);
  }
  function index(model,n) {
    for (const {net,locked,layer,width,start,end} of model.lines) {
      const dx = end[0]-start[0], dy = end[1]-start[1];
      // A mil-to-mm conversion can round the two coordinate differences differently.
      // Only normalize direction, never endpoint coordinates or widths.
      const angle = Math.atan2(dx < 0 ? -dy : dy,Math.abs(dx));
      const tag = [net,locked,layer,width,dx ? Math.round(angle*1e12) : 'vertical'];
      if (!dx && !dy) add([...tag,'point',start],n);
      else {
        const sign = (dx || dy) > 0 ? n : -n;
        add([...tag,start],sign);
        add([...tag,end],-sign);
      }
    }
    for (const v of model.vias)
      add([v.net,v.locked,null,v.x,v.y,v.drill,v.diameter,v.viaType,v.blindRule],n);
  }
  index(before,-1);
  index(after,1);
  const groups = new Set([...events.keys()].map(k => JSON.stringify(JSON.parse(k).slice(0,3))));
  return [...groups].sort().map(k => {
    const [net,locked,layer] = JSON.parse(k);
    return {net,locked,layer};
  });
}

const drc = d => plain(d) && Number.isInteger(d.total) && d.total >= 0 &&
  (d.items === undefined || (Array.isArray(d.items) && [...d.items].every(s => typeof s === 'string')));

export function verifyEditOutcome(plan,afterModel,options = {}) {
  if (plan?.schema !== 'lceda.edit-plan/v1') throw Error('INVALID_EDIT_PLAN');
  if (afterModel?.schema !== 'lceda.board/v1') throw Error('INVALID_BOARD_MODEL');
  if (!plain(options)) throw Error('INVALID_DRC_INPUT');
  const {beforeDrc,afterDrc,ruleOptions,allowPouredLayers = []} = options;
  if (!Array.isArray(allowPouredLayers) || ![...allowPouredLayers].every(n => Number.isInteger(n) && n > 0))
    throw Error('INVALID_DRC_INPUT');
  if ((beforeDrc !== undefined || afterDrc !== undefined) && !(drc(beforeDrc) && drc(afterDrc)))
    throw Error('INVALID_DRC_INPUT');
  const {baseline,documentUuid,beforeFingerprint,scope} = plan;
  const before = baseline.model, topology = analyzeTopology(afterModel);
  const violations = [];
  const report = (code,detail) => violations.push({code,detail});
  if (afterModel.documentUuid !== documentUuid) report('DOCUMENT_MISMATCH',afterModel.documentUuid);
  if (before.copperLayers !== afterModel.copperLayers || stable(layers(before)) !== stable(layers(afterModel)))
    report('COPPER_LAYERS_CHANGED',{count:afterModel.copperLayers,ids:layers(afterModel)});
  const allowSet = new Set(allowPouredLayers);
  if (scope.allowedLayers) {
    const outside = [...allowSet].filter(layer => !scope.allowedLayers.includes(layer));
    if (outside.length) report('OUT_OF_SCOPE_LAYER_CHANGE',outside);
  }
  const a = fixed(before,options.allowSilkscreenIds), b = fixed(afterModel,options.allowSilkscreenIds);
  const fields = Object.keys({...a,...b}).filter(k => {
    if (k !== 'pouredMil' || !allowSet.size) return stable(a[k]) !== stable(b[k]);
    const old = before.pouredMil, next = afterModel.pouredMil;
    if (!Array.isArray(old) || !Array.isArray(next)) return Array.isArray(old) !== Array.isArray(next);
    const untouched = p => !allowSet.has(p.layer);
    return stable(rows(old.filter(untouched).map(pouredRow))) !== stable(rows(next.filter(untouched).map(pouredRow))) ||
      next.some(p => allowSet.has(p.layer) && (!name(p.pourPrimitiveId) ||
        !before.rawMil.pours.some(q => q.layer === p.layer && q.primitiveId === p.pourPrimitiveId)));
  });
  if (fields.length) report('UNEXPECTED_COMPONENT_OR_PAD_CHANGE',fields);
  const delta = changes(before,afterModel);
  function check(code,predicate) {
    const matches = delta.filter(predicate);
    if (matches.length) report(code,matches);
  }
  check('LOCKED_PRIMITIVE_CHANGED',p => p.locked);
  check('OUT_OF_SCOPE_NET_CHANGE',p => !scope.allowedNets.includes(p.net));
  if (scope.allowedLayers)
    check('OUT_OF_SCOPE_LAYER_CHANGE',p => p.layer !== null && !scope.allowedLayers.includes(p.layer));
  if (scope.allowViaChanges !== true) check('VIA_CHANGE_NOT_ALLOWED',p => p.layer === null);

  const disconnected = new Set(topology.nets.filter(n => n.status === 'disconnected').map(n => n.name));
  const lost = disconnected.size ? analyzeTopology(before).nets
    .filter(n => n.status === 'connected' && disconnected.has(n.name)).map(n => n.name).sort() : [];
  if (lost.length || topology.summary.disconnectedNets > baseline.topologySummary.disconnectedNets)
    report('TOPOLOGY_REGRESSION',{lost,disconnectedNets:topology.summary.disconnectedNets});
  const totals = beforeDrc ? {beforeTotal:beforeDrc.total,afterTotal:afterDrc.total,
    delta:afterDrc.total-beforeDrc.total} : null;
  if (totals?.delta > 0) report('NATIVE_DRC_REGRESSION',totals);
  const afterFingerprint = boardFingerprint(afterModel).value;
  const changed = beforeFingerprint !== afterFingerprint;
  const verdict = violations.length ? 'ROLLBACK_REQUIRED' : changed ? 'PASS' : 'NO_OP';
  return {schema:'lceda.edit-outcome/v1',documentUuid,verdict,changed,beforeFingerprint,afterFingerprint,
    rollbackTarget:violations.length ? plan.backup.path : null,violations,
    deltas:{topology:{before:baseline.topologySummary,after:topology.summary},
      rules:{before:baseline.rulesSummary,after:rulesSummary(afterModel,topology,ruleOptions)},drc:totals}};
}
