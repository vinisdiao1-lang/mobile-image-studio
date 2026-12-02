import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import sharp from 'sharp';

export const previewWidths = [384, 640, 960];
export const previewRoot = resolve(process.env.STUDIO_PREVIEW_DIR || resolve(process.env.STUDIO_DATA_DIR || '.studio-data', 'previews'));
const previewVersion = 'v1';
const queue = new Map();
let readOriginal;
let work;

sharp.concurrency(1);
sharp.cache(false);

export function previewFile(owner, record, position, width) {
  return [previewVersion, owner, record, position + '-' + width + '.webp'].join('/');
}

export function hasPreviews(root, owner, record, position) {
  return previewWidths.every((width) => existsSync(resolve(root, previewFile(owner, record, position, width))));
}

export async function writePreviews(root, owner, record, position, bytes) {
  const source = sharp(bytes, { limitInputPixels: 36_000_000 }).autoOrient();
  const sizes = [];
  for (const width of previewWidths) {
    const file = resolve(root, previewFile(owner, record, position, width));
    const resized = source.clone().resize(width, width, { fit: 'inside', withoutEnlargement: true });
    const quality = width === 384 ? 86 : 83;
    let webp = await resized.webp({ quality, effort: 3 }).toBuffer();
    if (webp.length > 100_000) webp = await resized.webp({ quality: 74, effort: 4 }).toBuffer();
    await mkdir(dirname(file), { recursive: true, mode: 0o750 });
    const temporary = file + '.' + process.pid + '.tmp';
    try {
      await writeFile(temporary, webp, { mode: 0o640 });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    sizes.push(webp.length);
  }
  return sizes;
}

export async function removePreviews(owner, record) {
  await rm(resolve(previewRoot, previewVersion, owner, record), { recursive: true, force: true });
}

function schedule() {
  if (!readOriginal || work || !queue.size) return;
  work = setTimeout(async () => {
    const id = [...queue.keys()].at(-1);
    const args = queue.get(id);
    queue.delete(id);
    try {
      const original = readOriginal(...args);
      if (original) {
        await writePreviews(previewRoot, ...args, original.bytes);
        if (!readOriginal(...args, true)) await removePreviews(args[0], args[1]);
      }
    } catch {
      // Originals remain available even when the source cannot be resized.
    } finally {
      work = undefined;
      schedule();
    }
  }, 750).unref();
}

export function queuePreview(owner, record, position) {
  queue.set(owner + record + position, [owner, record, position]);
  schedule();
}

export function startPreviewWorker(reader, images) {
  readOriginal = reader;
  for (const { owner, record, position } of images) {
    if (!hasPreviews(previewRoot, owner, record, position)) queuePreview(owner, record, position);
  }
}
