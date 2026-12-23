import { readFileSync } from 'node:fs';
import { review } from './review.mjs';

try {
  const [before, after, ...nets] = process.argv.slice(2);
  if (!after) throw Error('Usage: node src/review-cli.mjs before.json after.json [allowedNet ...]');
  const read = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const result = review(read(before), read(after), nets);
  console.log(JSON.stringify(result, null, 2));
  if (result.verdict === 'BLOCK') process.exitCode = 2;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
