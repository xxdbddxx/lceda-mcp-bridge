import { z } from 'zod';
import { boardFingerprint,verifyEditOutcome } from './edit-guard.mjs';

const layers = z.array(z.number().int().positive()).min(1);
const scopeSchema = z.object({allowedNets:z.array(z.string().trim().min(1)).min(1),
  allowedLayers:layers.nullish(),allowViaChanges:z.boolean()});
const point = z.tuple([z.number().finite(),z.number().finite()]);
const geometry = z.object({start:point,end:point,width:z.number().finite().positive()})
  .refine(({start,end}) => start[0] !== end[0] || start[1] !== end[1]);
export const throughVia = z.object({net:z.string().min(1),x:z.number().finite(),y:z.number().finite(),
  drill:z.number().finite().positive(),diameter:z.number().finite().positive(),viaType:z.literal(0).default(0)})
  .strict().refine(v => v.diameter > v.drill);
const length = l => Math.hypot(l.end[0]-l.start[0],l.end[1]-l.start[1]);

function validatePlan(plan) {
  const model = plan?.baseline?.model;
  try {
    if (plan?.schema === 'lceda.edit-plan/v1' && model?.documentUuid === plan.documentUuid &&
        typeof plan.documentUuid === 'string' && scopeSchema.safeParse(plan.scope).success &&
        typeof plan.backup?.required === 'boolean' && (!plan.backup.required || plan.backup.path?.trim()) &&
        Number.isInteger(plan.baseline.topologySummary?.disconnectedNets) && plan.baseline.rulesSummary &&
        boardFingerprint(model).value === plan.beforeFingerprint) return model;
  } catch { /* malformed baseline */ }
  throw Error('INVALID_EDIT_PLAN');
}

export async function executeTrackEdit({plan,patch = {},apply = false,save = false,runNativeDrc = false,
  rebuildPours = false,autoRollback = true,rollbackPatch,saveDocument,beforeDrc,readSnapshot,applyPatch,readDrc,ruleOptions} = {}) {
  const model = validatePlan(plan);
  if (![apply,save,runNativeDrc,autoRollback,rebuildPours].every(v => typeof v === 'boolean')) throw Error('INVALID_EDIT_OPTIONS');
  const {allowedNets,allowedLayers} = plan.scope;
  const effectiveLayers = allowedLayers ?? model.copperLayerIds ??
    Array.from({length:model.copperLayers},(_,i) => i < 2 ? i+1 : i+13);
  const {deleteLineIds:ids = [],addLines:lines = [],deleteViaIds:viaIds = [],addVias:vias = []} = patch ?? {};
  if (!patch || ![ids,lines,viaIds,vias].every(Array.isArray)) throw Error('INVALID_PATCH');
  const deleteLineIds = [...new Set(ids)].sort();
  const addLines = structuredClone(lines);
  const byId = new Map(model.lines.map(l => [l.id,l]));
  const blockedReasons = [], nets = new Set(), affected = new Set();
  const block = (code,detail) => blockedReasons.push({code,detail});
  function checkScope(line,detail) {
    if (!allowedNets.includes(line?.net)) block('OUT_OF_SCOPE_NET',detail);
    if (!effectiveLayers.includes(line?.layer)) block('OUT_OF_SCOPE_LAYER',detail);
    if (typeof line?.net === 'string') nets.add(line.net);
    if (Number.isInteger(line?.layer)) affected.add(line.layer);
  }
  const deleteViaIds = [...new Set(viaIds)].sort(), addVias = [];
  const viaChanges = deleteViaIds.length || vias.length;
  if (viaChanges) {
    if (plan.scope.allowViaChanges !== true) block('VIA_CHANGE_NOT_ALLOWED',viaChanges);
    for (const layer of effectiveLayers) affected.add(layer);
    const byVia = new Map(model.vias.map(v => [v.id,v]));
    function checkNet(v,detail) {
      if (!allowedNets.includes(v?.net)) block('OUT_OF_SCOPE_NET',detail);
      if (typeof v?.net === 'string') nets.add(v.net);
    }
    for (const id of deleteViaIds) {
      const via = byVia.get(id);
      if (!via) { block('UNKNOWN_VIA_ID',id); continue; }
      if (via.locked) block('LOCKED_VIA',id);
      checkNet(via,id);
    }
    for (const [i,v] of vias.entries()) {
      checkNet(v,i);
      const parsed = throughVia.safeParse(v);
      if (!parsed.success) block('INVALID_VIA_GEOMETRY',i);
      else addVias.push(parsed.data);
    }
  }
  let deletedLengthMm = 0, addedLengthMm = 0;
  for (const id of deleteLineIds) {
    const line = byId.get(id);
    if (!line) { block('UNKNOWN_LINE_ID',id); continue; }
    if (line.locked) block('LOCKED_LINE',id);
    checkScope(line,id);
    deletedLengthMm += length(line);
  }
  for (const [i,line] of addLines.entries()) {
    checkScope(line,i);
    if (!geometry.safeParse(line).success) block('INVALID_LINE_GEOMETRY',i);
    else addedLengthMm += length(line);
  }
  if (!viaChanges && !deleteLineIds.length && !addLines.length) blockedReasons.push({code:'EMPTY_PATCH'});
  const preview = {deleteCount:deleteLineIds.length,addCount:addLines.length,affectedNets:[...nets].sort(),
    affectedLayers:[...affected].sort((a,b) => a-b),deletedLengthMm,addedLengthMm,
    lengthDeltaMm:addedLengthMm-deletedLengthMm};
  if (viaChanges) Object.assign(preview,{deleteViaCount:deleteViaIds.length,addViaCount:vias.length});
  if (rebuildPours) {
    preview.rebuildPours = true;
    preview.pourRebuildLayers = preview.affectedLayers.filter(layer => model.rawMil.pours?.some(p => p.layer === layer));
  }
  const result = {schema:'lceda.edit-execution/v1',documentUuid:plan.documentUuid,mode:apply ? 'apply' : 'preview',
    status:'BLOCKED',applied:false,blockedReasons,preview,outcome:null};
  if (blockedReasons.length) return result;
  if (!apply) return {...result,status:'PREVIEW_READY'};
  if (runNativeDrc && !beforeDrc) throw Error('DRC_BASELINE_REQUIRED');
  if (runNativeDrc) z.object({total:z.number().int().nonnegative(),items:z.array(z.string()).optional()}).parse(beforeDrc);
  if (typeof readSnapshot !== 'function' || typeof applyPatch !== 'function' ||
      (runNativeDrc && typeof readDrc !== 'function')) throw Error('INVALID_EDIT_CALLBACKS');

  const current = await readSnapshot();
  const fingerprint = boardFingerprint(current).value;
  if (current.documentUuid !== plan.documentUuid || fingerprint !== plan.beforeFingerprint) {
    block('BASELINE_DRIFT',fingerprint);
    return result;
  }
  const deferred = typeof saveDocument === 'function';
  const patchResult = await applyPatch({allowedNets,allowedLayers:effectiveLayers,deleteLineIds,addLines,
    ...(viaChanges ? {allowViaChanges:true,deleteViaIds,addVias} : {}),
    save:deferred ? false : save,...(rebuildPours ? {rebuildPours} : {})});
  const after = await readSnapshot();
  const afterDrc = runNativeDrc ? await readDrc() : undefined;
  const outcome = verifyEditOutcome(plan,after,{...(runNativeDrc ? {beforeDrc,afterDrc} : {}),ruleOptions,
    ...(rebuildPours ? {allowPouredLayers:preview.affectedLayers} : {})});
  const execution = {...result,status:outcome.verdict,applied:true,patchResult,outcome};
  if (deferred) {
    execution.saved = false;
    if (save && ['PASS','NO_OP'].includes(outcome.verdict)) {
      await saveDocument();
      execution.saved = true;
    }
  }
  if (outcome.verdict !== 'ROLLBACK_REQUIRED' || !autoRollback || typeof rollbackPatch !== 'function')
    return execution;
  try {
    const rollbackInfo = await rollbackPatch(patchResult);
    const restored = await readSnapshot();
    if (restored.documentUuid !== plan.documentUuid) throw Error('ROLLBACK_DOCUMENT_MISMATCH');
    if (boardFingerprint(restored).value !== plan.beforeFingerprint) throw Error('ROLLBACK_FINGERPRINT_MISMATCH');
    return {...execution,status:'ROLLED_BACK',rolledBack:true,rollbackVerified:true,saved:false,rollbackInfo};
  } catch (err) {
    return {...execution,status:'DISK_RESTORE_REQUIRED',rolledBack:false,rollbackVerified:false,saved:false,
      rollbackError:String(err?.message ?? err)};
  }
}
