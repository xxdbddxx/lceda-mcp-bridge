import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
export const root = fileURLToPath(new URL('../', import.meta.url));
export function config() {
  fs.mkdirSync(path.join(root, '.local'), { recursive: true });
  const file = path.join(root, '.local/config.json');
  if (!fs.existsSync(file)) {
    try { fs.writeFileSync(file, JSON.stringify({port:32179, token:randomBytes(32).toString('hex')}), {flag:'wx', mode:0o600}); }
    catch(e) { if(e.code !== 'EEXIST') throw e; }
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
