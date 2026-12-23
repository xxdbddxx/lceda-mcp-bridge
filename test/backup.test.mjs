import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir,mkdtemp,readdir,readFile,rm,symlink,writeFile } from 'node:fs/promises';
import { createBackupCopy,hashDirectory,restoreBackupCopy,verifyBackupCopy } from '../src/core/backup.mjs';
import { createEditPlan,verifyEditOutcome } from '../src/core/edit-guard.mjs';

function scenario(title,run) {
  test(title,async t => {
    const root = await mkdtemp(join(tmpdir(),'lceda-backup-'));
    try {
      const src = join(root,'project'), dst = join(root,'backup');
      await mkdir(join(src,'a','empty'),{recursive:true});
      await writeFile(join(src,'a','board'),Buffer.from([0,255]));
      await writeFile(join(src,'a.txt'),'old');
      await run(src,dst,t);
    } finally { await rm(root,{recursive:true,force:true}); }
  });
}

scenario('sorted binary manifest and independent backup feed the edit guard',async (src,dst) => {
  const original = await hashDirectory(src), copy = await createBackupCopy(src,dst);
  assert.deepEqual(copy,{backupPath:dst,backupSha256:original.manifestSha256,fileCount:2,totalBytes:5,files:original.files});
  assert.match(copy.backupSha256,/^[a-f0-9]{64}$/);
  assert.deepEqual(copy.files.map(f => f.path),['a.txt','a/board']);
  const model = {schema:'lceda.board/v1',units:'mm',documentUuid:'pcb',copperLayers:2,copperLayerIds:[1,2],
    nets:['A'],undeclaredNets:[],components:[],pads:[],lines:[],vias:[],
    rawMil:{arcs:[],polylines:[],pours:[],fills:[],regions:[]}};
  const plan = createEditPlan(model,{allowedNets:['A'],...copy});
  const outcome = verifyEditOutcome(plan,{...model,copperLayers:3,copperLayerIds:[1,2,15]});
  assert.equal(outcome.verdict,'ROLLBACK_REQUIRED');
  assert.equal(outcome.rollbackTarget,dst);
  await writeFile(join(src,'a.txt'),'new');
  assert.equal(await readFile(join(dst,'a.txt'),'utf8'),'old');
  await restoreBackupCopy(outcome.rollbackTarget,src,plan.backup.sha256);
  assert.deepEqual(await hashDirectory(src),original);
});

scenario('invalid roots, overlaps, existing targets and invalid digests fail closed',async (src,dst) => {
  for (const dir of [dst,join(src,'a.txt')]) await assert.rejects(hashDirectory(dir),/INVALID_DIRECTORY/);
  for (const dir of [src,join(src,'new','child')])
    await assert.rejects(createBackupCopy(src,dir),/INVALID_BACKUP_TARGET/);
  await assert.rejects(verifyBackupCopy(dst,'bad'),/INVALID_BACKUP_SHA256/);
  const {backupSha256:sha} = await createBackupCopy(src,dst);
  await assert.rejects(createBackupCopy(src,dst),/BACKUP_TARGET_EXISTS/);
  for (const dir of [dst,join(dst,'a'),join(dst,'..'),join(src,'missing'),join(src,'a.txt')])
    await assert.rejects(restoreBackupCopy(dst,dir,sha),/INVALID_RESTORE_TARGET/);
});

scenario('tampering blocks restore before any removal',async (src,dst) => {
  const {backupSha256:sha} = await createBackupCopy(src,dst);
  await writeFile(join(dst,'a.txt'),'bad');
  const before = await hashDirectory(src);
  assert.equal((await verifyBackupCopy(dst,sha)).ok,false);
  await assert.rejects(restoreBackupCopy(dst,src,sha),/BACKUP_INTEGRITY_FAILED/);
  assert.deepEqual(await hashDirectory(src),before);
});

scenario('restore replaces edits, missing files and stale directories and preserves backup',async (src,dst) => {
  const {backupSha256:sha} = await createBackupCopy(src,dst), before = await hashDirectory(dst);
  await writeFile(join(src,'a.txt'),'changed');
  await rm(join(src,'a','board'));
  await mkdir(join(src,'junk','empty'),{recursive:true});
  await writeFile(join(src,'junk','extra'),'x');
  assert.deepEqual(await verifyBackupCopy(dst,sha.toUpperCase()),{ok:true,expectedSha256:sha,actualSha256:sha,fileCount:2});
  assert.deepEqual(await restoreBackupCopy(dst,src,sha.toUpperCase()),{restored:true,targetDir:src,manifestSha256:sha,fileCount:2});
  assert.deepEqual(await hashDirectory(src),{...before,root:src});
  assert.deepEqual(await hashDirectory(dst),before);
  assert.deepEqual((await readdir(src)).sort(),['a','a.txt']);
  assert.deepEqual((await readdir(join(src,'a'))).sort(),['board','empty']);
});

scenario('links and junctions block traversal and restore before cleanup',async (src,dst,t) => {
  const {backupSha256:sha} = await createBackupCopy(src,dst), alias = join(src,'a','link');
  try { await symlink(dst,alias,process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM','EACCES'].includes(error.code)) return t.skip(error.code);
    throw error;
  }
  await assert.rejects(hashDirectory(alias),/INVALID_DIRECTORY/);
  await assert.rejects(hashDirectory(src),/SYMLINK_NOT_ALLOWED/);
  await assert.rejects(createBackupCopy(src,dst+'2'),/SYMLINK_NOT_ALLOWED/);
  await assert.rejects(createBackupCopy(dst,join(alias,'nested')),/INVALID_BACKUP_TARGET/);
  await assert.rejects(restoreBackupCopy(dst,src,sha),/SYMLINK_NOT_ALLOWED/);
  assert.equal(await readFile(join(src,'a.txt'),'utf8'),'old');
  assert.equal((await verifyBackupCopy(dst,sha)).ok,true);
});
