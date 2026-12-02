import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdirSync } from 'node:fs';
import { request } from 'node:https';
import { BlockList } from 'node:net';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { queuePreview, removePreviews } from './previews.mjs';

const root = resolve(process.env.STUDIO_DATA_DIR || '.studio-data');
mkdirSync(root, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(resolve(root, 'archive.sqlite'));
db.exec(`
  PRAGMA auto_vacuum = INCREMENTAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS tasks (
    owner TEXT NOT NULL, record TEXT NOT NULL, provider TEXT, prompt TEXT NOT NULL,
    settings TEXT NOT NULL, status TEXT NOT NULL, sources TEXT NOT NULL DEFAULT '[]',
    error TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL,
    PRIMARY KEY (owner, record)
  );
  CREATE INDEX IF NOT EXISTS task_history ON tasks(owner, created DESC);
  CREATE TABLE IF NOT EXISTS images (
    owner TEXT NOT NULL, record TEXT NOT NULL, position INTEGER NOT NULL,
    mime TEXT NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY (owner, record, position),
    FOREIGN KEY (owner, record) REFERENCES tasks(owner, record) ON DELETE CASCADE
  );
`);
if (!db.prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name='recipe'").get()) {
  db.exec('ALTER TABLE tasks ADD COLUMN recipe TEXT');
}
if (!db.prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name='archive_errors'").get()) {
  db.exec("ALTER TABLE tasks ADD COLUMN archive_errors TEXT NOT NULL DEFAULT '{}'");
}

export function ownerFor(key) {
  return createHash('sha256').update(key).digest('hex');
}

const findTask = db.prepare('SELECT record, provider, prompt, settings, status, sources, error, created, archive_errors, recipe IS NOT NULL AS repeatable FROM tasks WHERE owner=? AND record=?');
const insertTask = db.prepare('INSERT OR IGNORE INTO tasks (owner, record, provider, prompt, settings, status, created, recipe) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
const updateTask = db.prepare('UPDATE tasks SET provider = coalesce(?, provider), status = ?, sources = ?, error = ? WHERE owner = ? AND record = ?');
const imagePositions = db.prepare('SELECT position FROM images WHERE owner = ? AND record = ? ORDER BY position');
const savedOriginal = db.prepare('SELECT mime, bytes FROM images WHERE owner=? AND record=? AND position=?');
const originalExists = db.prepare('SELECT 1 FROM images WHERE owner=? AND record=? AND position=?');
const historyPageSize = 16;
const archiveJobs = new Set();
const retryAfter = new Map();
const sourceLifetime = 3 * 60 * 60 * 1000;
const freshArchiveJobs = 3;
let recoveringOldRecord = false;
const maxImage = 16 * 1024 * 1024;
const maxStorage = 8 * 1024 * 1024 * 1024;
const storageBytes = db.prepare('SELECT (page_count - freelist_count) * page_size AS bytes FROM pragma_page_count(), pragma_freelist_count(), pragma_page_size()');
const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]) blocked.addSubnet(address, prefix);

class ArchiveError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function imageMime(bytes) {
  const hex = bytes.subarray(0, 12).toString('hex');
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (hex.startsWith('ffd8ff')) return 'image/jpeg';
  if (hex.startsWith('474946383761') || hex.startsWith('474946383961')) return 'image/gif';
  if (hex.startsWith('52494646') && hex.endsWith('57454250')) return 'image/webp';
  if (['ftypavif', 'ftypavis'].includes(bytes.toString('ascii', 4, 12))) return 'image/avif';
  throw new ArchiveError('format');
}

async function downloadImage(value, signal, redirects = 0) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || redirects > 3) {
    throw new ArchiveError('format');
  }
  const { address } = await lookup(url.hostname, { family: 4 });
  if (blocked.check(address)) throw new Error('Non-public image destination');
  return new Promise((resolveDownload, reject) => {
    const req = request(url, {
      family: 4, signal, autoSelectFamily: false,
      lookup: (_hostname, _options, callback) => callback(null, address, 4),
      headers: { Accept: 'image/*' },
    }, async (response) => {
      try {
        if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
          response.destroy();
          return resolveDownload(await downloadImage(new URL(response.headers.location, url), signal, redirects + 1));
        }
        if (response.statusCode !== 200) {
          response.destroy();
          if ([404, 410].includes(response.statusCode)) throw new ArchiveError('missing');
          throw new Error('Image source unavailable');
        }
        if (Number(response.headers['content-length']) > maxImage) {
          response.destroy();
          throw new ArchiveError('size');
        }
        const chunks = [];
        let length = 0;
        for await (const chunk of response) {
          length += chunk.length;
          if (length > maxImage) throw new ArchiveError('size');
          chunks.push(chunk);
        }
        const bytes = Buffer.concat(chunks);
        resolveDownload({ mime: imageMime(bytes), bytes });
      } catch (error) {
        reject(error);
      }
    });
    req.setTimeout(8000, () => req.destroy(new Error('Image source stopped responding')));
    req.on('error', reject);
    req.end();
  });
}

async function copyImage(url, old) {
  const source = new URL(url);
  let direct;
  if (source.hostname === 'cdn.xinbao-ai.cn' && source.pathname === '/proxy/image') {
    const embedded = source.searchParams.get('url');
    if (embedded && URL.canParse(embedded)) {
      const candidate = new URL(embedded);
      if (candidate.protocol === 'https:' && candidate.hostname === 'image.imagesave.cn') direct = candidate;
    }
  }
  if (direct) {
    try {
      return await downloadImage(direct, AbortSignal.timeout(45000));
    } catch (error) {
      if (old && error instanceof ArchiveError && error.code === 'missing') throw error;
    }
  }
  return downloadImage(source, AbortSignal.timeout(45000));
}

function enqueue(owner, row) {
  const job = owner + row.record;
  const now = Date.now();
  const old = row.created < now - sourceLifetime;
  if (archiveJobs.has(job) || (retryAfter.get(job) || 0) > now) return;
  if (old ? recoveringOldRecord : archiveJobs.size - Number(recoveringOldRecord) >= freshArchiveJobs) return;
  const errors = JSON.parse(row.archive_errors);
  const saved = new Set(imagePositions.all(owner, row.record).map(({ position }) => position));
  const pending = JSON.parse(row.sources).map((url, position) => ({ url, position }))
    .filter(({ position }) => !saved.has(position) && !errors[position]);
  if (!pending.length) return;
  if (old) recoveringOldRecord = true;
  archiveJobs.add(job);
  void (async () => {
    let retry = false;
    try {
      for (const { position, url } of pending) {
        if (!findTask.get(owner, row.record)) return;
        try {
          const image = await copyImage(url, old);
          if (!findTask.get(owner, row.record)) return;
          if (storageBytes.get().bytes + image.bytes.length > maxStorage) throw new Error('Image storage is full');
          const saved = db.prepare('INSERT OR IGNORE INTO images VALUES (?, ?, ?, ?, ?)')
            .run(owner, row.record, position, image.mime, image.bytes);
          if (saved.changes) queuePreview(owner, row.record, position);
        } catch (error) {
          if (error instanceof ArchiveError) errors[position] = error.code;
          else retry = true;
        }
      }
      const sources = !retry && !Object.keys(errors).length ? '[]' : row.sources;
      db.prepare('UPDATE tasks SET sources=?, archive_errors=? WHERE owner=? AND record=? AND sources=?')
        .run(sources, JSON.stringify(errors), owner, row.record, row.sources);
    } finally {
      if (retry && findTask.get(owner, row.record)?.sources === row.sources) {
        const wait = old ? 15 * 60_000 : 20_000;
        const until = Date.now() + wait;
        retryAfter.set(job, until);
        setTimeout(() => { if (retryAfter.get(job) === until) retryAfter.delete(job); }, wait).unref();
      }
      archiveJobs.delete(job);
      if (old) recoveringOldRecord = false;
      setImmediate(queueArchive).unref();
    }
  })().catch(() => {});
}

export function readRecord(owner, record) {
  const row = findTask.get(owner, record);
  if (!row) return null;
  const positions = new Set(imagePositions.all(owner, record).map((image) => image.position));
  const sources = JSON.parse(row.sources);
  const archiveErrors = JSON.parse(row.archive_errors);
  const savedImage = (position) => 'history-image/' + record + '/' + position;
  const images = sources.length
    ? sources.map((url, position) => positions.has(position) ? savedImage(position) : url)
    : [...positions].map(savedImage);
  const saving = sources.some((_, position) => !positions.has(position) && !archiveErrors[position]);
  return { record, id: row.provider, prompt: row.prompt, settings: row.settings, status: row.status,
    images, saving, archiveErrors, error: row.error, repeatable: Boolean(row.repeatable) };
}

export function readRecipe(owner, record) {
  const row = db.prepare("SELECT recipe FROM tasks WHERE owner=? AND record=? AND status='succeeded'").get(owner, record);
  return row?.recipe ? JSON.parse(row.recipe) : null;
}
const archiveQueue = db.prepare(`SELECT owner, record, sources, created, archive_errors FROM tasks t
  WHERE status='succeeded' AND sources<>'[]' AND json_array_length(sources) >
    (SELECT COUNT(*) FROM images i WHERE i.owner=t.owner AND i.record=t.record) +
    (SELECT COUNT(*) FROM json_each(t.archive_errors))
  ORDER BY created DESC`);

function queueArchive() {
  for (const row of archiveQueue.iterate()) {
    if (archiveJobs.size >= freshArchiveJobs + 1) break;
    if (recoveringOldRecord && row.created < Date.now() - sourceLifetime) break;
    enqueue(row.owner, row);
  }
}
setInterval(queueArchive, 5000).unref();

export function refreshRecordImages(owner, record, images) {
  const row = findTask.get(owner, record);
  if (row?.status !== 'succeeded' || !images.length) return;
  const sources = JSON.parse(row.sources);
  if (sources.length !== images.length) return;
  const errors = JSON.parse(row.archive_errors);
  const positions = new Set(imagePositions.all(owner, record).map(({ position }) => position));
  for (let position = 0; position < sources.length; position++) {
    if (positions.has(position) || sources[position] === images[position]) continue;
    sources[position] = images[position];
    delete errors[position];
  }
  const updated = JSON.stringify(sources);
  if (updated !== row.sources) {
    db.prepare('UPDATE tasks SET sources=?, archive_errors=? WHERE owner=? AND record=?')
      .run(updated, JSON.stringify(errors), owner, record);
  }
  retryAfter.delete(owner + record);
  enqueue(owner, findTask.get(owner, record));
}

export function history(owner, before, record) {
  const rows = db.prepare('SELECT record, created FROM tasks WHERE owner=? AND (created, record)<(?, ?) ORDER BY created DESC, record DESC LIMIT ?')
    .all(owner, before, record, historyPageSize + 1);
  const page = rows.slice(0, historyPageSize);
  return { tasks: page.map(({ record }) => readRecord(owner, record)), next: rows.length > historyPageSize ? page.at(-1) : null };
}

export function createRecord(owner, record, provider, prompt, settings, recipe = null) {
  const json = recipe && JSON.stringify(recipe);
  if (json && storageBytes.get().bytes + Buffer.byteLength(json) > maxStorage) {
    throw new Error('创作记录存储空间不足，请清理后再提交。');
  }
  insertTask.run(owner, record, provider, prompt, settings, 'pending', Date.now(), json);
}

export function saveRecord(owner, record, { id = null, status, images = [], error = '' }) {
  const row = findTask.get(owner, record);
  if (!row || row.status === 'succeeded') return;
  updateTask.run(id, status, JSON.stringify(images), error, owner, record);
  if (status === 'succeeded') enqueue(owner, findTask.get(owner, record));
}

export function deleteRecords(owner, records) {
  db.exec('BEGIN');
  try {
    const remove = db.prepare('DELETE FROM tasks WHERE owner=? AND record=?');
    for (const record of records) remove.run(owner, record);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  db.exec('PRAGMA incremental_vacuum(128)');
  for (const record of records) void removePreviews(owner, record).catch(() => {});
}

export function readImage(owner, record, position, existsOnly = false) {
  return (existsOnly ? originalExists : savedOriginal).get(owner, record, position);
}

export function archivedImages() {
  return db.prepare('SELECT i.owner, i.record, i.position FROM images i JOIN tasks t USING(owner, record) ORDER BY t.created, i.position').all();
}
