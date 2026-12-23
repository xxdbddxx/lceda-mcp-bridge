import { constants,copyFile,lstat,mkdir,readFile,readdir,realpath,rm } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const digest = data => createHash('sha256').update(data).digest('hex');
const stat = file => lstat(file).catch(error => {
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
});

async function directory(dir,error = 'INVALID_DIRECTORY') {
  if (typeof dir !== 'string' || !dir || dir.includes('\0')) throw Error(error);
  const root = path.resolve(dir);
  if (!(await stat(root))?.isDirectory()) throw Error(error);
  return root;
}

function contains(parent,child) {
  const rel = path.relative(parent,child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

// Resolve aliases in the existing prefix before creating any missing parents.
async function destination(dir) {
  const tail = [];
  while (!(await stat(dir))) {
    if (path.dirname(dir) === dir) throw Error('INVALID_BACKUP_TARGET');
    tail.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  return path.join(await realpath(dir),...tail);
}

async function walk(root,visit,relative = '') {
  for (const name of (await readdir(path.join(root,relative))).sort()) {
    const rel = relative ? relative + '/' + name : name;
    const file = path.join(root,rel), info = await lstat(file);
    if (info.isSymbolicLink()) throw Error('SYMLINK_NOT_ALLOWED');
    if (info.isDirectory()) {
      await visit?.(file,rel,true);
      await walk(root,visit,rel);
    } else if (info.isFile()) await visit?.(file,rel,false);
  }
}

export async function hashDirectory(dirPath) {
  const root = await directory(dirPath), files = [];
  let totalBytes = 0;
  await walk(root,async (file,rel,isDir) => {
    if (isDir) return;
    const data = await readFile(file);
    files.push({path:rel,bytes:data.length,sha256:digest(data)});
    totalBytes += data.length;
  });
  files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return {schema:'lceda.backup-manifest/v1',root,fileCount:files.length,totalBytes,
    manifestSha256:digest(JSON.stringify(files)),files};
}

async function copyTree(source,target,expected,error) {
  await walk(source,(file,rel,isDir) => {
    const dest = path.join(target,rel);
    return isDir ? mkdir(dest) : copyFile(file,dest,constants.COPYFILE_EXCL);
  });
  const result = await hashDirectory(target);
  if (result.manifestSha256 !== expected) throw Error(error);
  return result;
}

export async function createBackupCopy(sourceDir,backupDir) {
  const source = await directory(sourceDir);
  if (typeof backupDir !== 'string' || !backupDir || backupDir.includes('\0')) throw Error('INVALID_BACKUP_TARGET');
  const backupPath = path.resolve(backupDir);
  if (contains(source,backupPath)) throw Error('INVALID_BACKUP_TARGET');
  if (await stat(backupPath)) throw Error('BACKUP_TARGET_EXISTS');
  if (contains(await realpath(source),await destination(backupPath))) throw Error('INVALID_BACKUP_TARGET');
  const original = await hashDirectory(source);
  await mkdir(path.dirname(backupPath),{recursive:true});
  await mkdir(backupPath).catch(error => {
    if (error.code === 'EEXIST') throw Error('BACKUP_TARGET_EXISTS');
    throw error;
  });
  const {manifestSha256,fileCount,totalBytes,files} = await copyTree(source,backupPath,
    original.manifestSha256,'BACKUP_VERIFICATION_FAILED');
  return {backupPath,backupSha256:manifestSha256,fileCount,totalBytes,files};
}

export async function verifyBackupCopy(backupDir,expectedSha256) {
  if (typeof expectedSha256 !== 'string' || !/^[a-f\d]{64}$/i.test(expectedSha256)) throw Error('INVALID_BACKUP_SHA256');
  expectedSha256 = expectedSha256.toLowerCase();
  const {manifestSha256:actualSha256,fileCount} = await hashDirectory(backupDir);
  return {ok:actualSha256 === expectedSha256,expectedSha256,actualSha256,fileCount};
}

export async function restoreBackupCopy(backupDir,targetDir,expectedSha256) {
  const verified = await verifyBackupCopy(backupDir,expectedSha256);
  if (!verified.ok) throw Error('BACKUP_INTEGRITY_FAILED');
  const target = await directory(targetDir,'INVALID_RESTORE_TARGET'), backup = path.resolve(backupDir);
  const a = await realpath(backup), b = await realpath(target);
  if (contains(a,b) || contains(b,a) || contains(backup,target) || contains(target,backup) ||
      path.dirname(b) === b) throw Error('INVALID_RESTORE_TARGET');
  await walk(target);
  // Remove old entries before copying so a hard link cannot overwrite backup bytes.
  for (const name of (await readdir(target)).sort()) await rm(path.join(target,name),{recursive:true});
  const {manifestSha256,fileCount} = await copyTree(backup,target,verified.expectedSha256,'RESTORE_VERIFICATION_FAILED');
  return {restored:true,targetDir:target,manifestSha256,fileCount};
}
