import { glob, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { hasPreviews, previewRoot, writePreviews } from '../previews.mjs';

const [type, input, output, wait = '0'] = process.argv.slice(2);
if (!['files', 'archive'].includes(type) || !input || !/^\d+$/.test(wait)) {
  throw new Error('Usage: node scripts/prepare-previews.mjs <files|archive> <input> [preview directory] [delay in ms]');
}
const target = resolve(output || previewRoot);
let source;
async function* originals() {
  if (type === 'archive') {
    source = new DatabaseSync(resolve(input), { readOnly: true });
    const image = source.prepare('SELECT bytes FROM images WHERE owner=? AND record=? AND position=?');
    for (const item of source.prepare(`
      SELECT i.owner, i.record, i.position FROM images i JOIN tasks t USING(owner, record)
      ORDER BY t.created DESC, i.position`).all()) {
      const { owner, record, position } = item;
      yield [owner, record, position, () => image.get(owner, record, position)?.bytes];
    }
  } else {
    for await (const file of glob('*/*/*.original', { cwd: input })) {
      const match = file.match(/^([a-f0-9]{64})\/([a-f0-9-]{36})\/(\d{1,2})\.original$/);
      if (match) yield [match[1], match[2], Number(match[3]), () => readFile(resolve(input, file))];
    }
  }
}

const totals = [];
let processed = 0;
let skipped = 0;
let failed = 0;
let originalBytes = 0;
for await (const [owner, record, position, read] of originals()) {
  if (hasPreviews(target, owner, record, position)) {
    skipped++;
    continue;
  }
  try {
    const bytes = await read();
    if (!bytes) continue;
    const sizes = await writePreviews(target, owner, record, position, bytes);
    originalBytes += bytes.length;
    sizes.forEach((size, index) => (totals[index] ??= []).push(size));
    processed++;
  } catch {
    failed++;
  }
  if (Number(wait)) await delay(Number(wait));
}
source?.close();
console.log(JSON.stringify({
  processed, skipped, failed, originalBytes,
  previews: totals.map((sizes) => {
    sizes.sort((a, b) => a - b);
    return {
      bytes: sizes.reduce((sum, size) => sum + size, 0),
      median: sizes[Math.floor(sizes.length / 2)],
      p90: sizes[Math.floor(sizes.length * 0.9)],
      over100KB: sizes.filter((size) => size > 100_000).length,
    };
  }),
}));
