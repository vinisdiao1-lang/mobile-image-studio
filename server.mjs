import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { creditLabel, generationRequest, imageUrl, isTaskId, maxReferenceBytes, maxReferences, models } from './site/models.js';
import { archivedImages, createRecord, deleteRecords, history, ownerFor, readImage, readRecipe, readRecord, refreshRecordImages, saveRecord } from './archive.mjs';
import { previewFile, previewRoot, previewWidths, startPreviewWorker } from './previews.mjs';

const port = Number(process.env.PORT || 4317);
const pagesOrigin = process.env.PAGES_ORIGIN || 'https://vinisdiao1-lang.github.io';
const upstream = 'https://async.xinbao-ai.com';
const billingOrigin = 'https://api.xinbao-ai.com';
const billingPaths = [
  '/v1/dashboard/billing/subscription',
  '/v1/dashboard/billing/usage?start_date=1970-01-01&end_date=2099-12-31',
];
const pointsPerDollar = 60;
const prefix = '/mobile-image-api/';
const publicApi = 'https://new.linlangai88.cn' + prefix;
const referenceLifetime = 60 * 60 * 1000;
const referenceStorageLimit = 96 * 1024 * 1024;
const temporaryReferences = new Map();
let referenceBytes = 0;
setInterval(() => {
  const now = Date.now();
  for (const [token, image] of temporaryReferences) {
    if (image.expires <= now) {
      temporaryReferences.delete(token);
      referenceBytes -= image.bytes.length;
    }
  }
}, 60_000).unref();

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/models.js', ['models.js', 'text/javascript; charset=utf-8']],
  ['/dashboard.js', ['dashboard.js', 'text/javascript; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/password-elephant.jpg', ['password-elephant.jpg', 'image/jpeg']],
  ['/glass-workspace.webp', ['glass-workspace.webp', 'image/webp']],
  ['/frosted-workspace.webp', ['frosted-workspace.webp', 'image/webp']],
]);

function send(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(payload));
}

async function readJson(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new Error('请求内容过长。');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function decodeReference(value) {
  if (typeof value !== 'string' || value.length > Math.ceil(maxReferenceBytes / 3) * 4 + 32) {
    throw new Error('参考图文件无效或过大。');
  }
  const match = value.match(/^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match || match[2].length % 4 !== 0) throw new Error('参考图文件格式无效。');
  const format = match[1];
  const bytes = Buffer.from(match[2], 'base64');
  const signature = bytes.subarray(0, format === 'png' ? 8 : 3).toString('hex');
  if (bytes.length > maxReferenceBytes || signature !== (format === 'png' ? '89504e470d0a1a0a' : 'ffd8ff')) {
    throw new Error('参考图文件无效或过大。');
  }
  return { format, bytes };
}

function generationWithReferences(input) {
  const request = generationRequest(input);
  const files = input.referenceFiles ?? [];
  if (!Array.isArray(files) || files.length + (input.references?.length ?? 0) > maxReferences) {
    throw new Error('参考图最多 6 张，含图片链接。');
  }
  if (!files.length) return request;
  const images = files.map(decodeReference);
  const size = images.reduce((sum, image) => sum + image.bytes.length, 0);
  if (referenceBytes + size > referenceStorageLimit) throw new Error('参考图服务暂时繁忙，请稍后再试。');

  const expires = Date.now() + referenceLifetime;
  const entries = images.map((image) => [randomBytes(24).toString('hex') + '.' + image.format, { ...image, expires }]);
  const urls = entries.map(([token]) => publicApi + 'reference/' + token);
  const outbound = generationRequest({ ...input, references: [...(input.references ?? []), ...urls] });
  for (const [token, image] of entries) temporaryReferences.set(token, image);
  referenceBytes += size;
  return outbound;
}

function serveReference(request, response, token) {
  const image = temporaryReferences.get(token);
  if (!['GET', 'HEAD'].includes(request.method) || !image || image.expires <= Date.now()) {
    return send(response, 404, { error: '参考图不存在或已过期。' });
  }
  response.writeHead(200, {
    'Content-Type': 'image/' + image.format,
    'Content-Length': image.bytes.length,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex',
  });
  response.end(request.method === 'HEAD' ? undefined : image.bytes);
}

function resultImages(data) {
  const urls = new Set();
  function add(value) {
    const url = imageUrl(value);
    if (url) urls.add(url);
  }
  for (const value of [data, data?.result, data?.response, data?.result?.response, data?.data]) {
    add(value?.content_url);
    add(value?.image_url);
    add(value?.url);
    for (const list of [value, value?.data, value?.images, value?.image_urls, value?.output]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) add(typeof item === 'string' ? item : item?.url ?? item?.image_url);
    }
    if (!Array.isArray(value?.candidates)) continue;
    for (const candidate of value.candidates) {
      if (!Array.isArray(candidate?.content?.parts)) continue;
      for (const part of candidate.content.parts) add(part?.inlineData?.data ?? part?.fileData?.fileUri);
    }
  }
  return [...urls].slice(0, 12);
}

function providerMessage(data, fallback, key) {
  const message = data?.error?.message ?? data?.error?.detail ?? data?.message ?? data?.error;
  if (typeof message !== 'string' || !message) return fallback;
  return message.replaceAll(key, '••••')
    .replace(/(?:https?:\/\/)?(?:[\w-]+\.)*xinbao-ai\.com\b[^\s"'<>]*/gi, '生图服务')
    .replace(/新宝(?:\s*AI)?|xinbao(?:[\s-]*ai)?/gi, '生图服务')
    .slice(0, 350);
}

const recordPattern = /^[a-f0-9-]{36}$/;
const serverPolls = new Set();
const successStatuses = ['succeeded', 'completed', 'success'];
const terminalStatuses = ['failed', 'not_found', 'canceled', 'cancelled'];

function startPolling(owner, record, id, key) {
  const job = owner + record;
  if (!id || serverPolls.has(job) || serverPolls.size >= 40) return;
  serverPolls.add(job);
  void (async () => {
    let wait = 3000;
    const end = Date.now() + 20 * 60 * 1000;
    try {
      while (Date.now() < end) {
        await delay(wait, undefined, { ref: false });
        if (readRecord(owner, record)?.status !== 'pending') return;
        try {
          const response = await fetch(upstream + '/v1/tasks/batch-get', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [id] }),
            signal: AbortSignal.timeout(12000),
            redirect: 'error',
          });
          if (!response.ok) throw new Error('Task query failed');
          const data = await response.json();
          const task = data?.items?.find((item) => item.id === id);
          const images = resultImages(task);
          if (successStatuses.includes(task?.status) && images.length) {
            saveRecord(owner, record, { status: 'succeeded', images });
            return;
          }
          if (terminalStatuses.includes(task?.status)) {
            saveRecord(owner, record, { status: 'failed', error: providerMessage(task, '任务未完成。', key) });
            return;
          }
          wait = Math.max(5000, Math.min(60000, Number(data.next_poll_after_ms) || 10000));
        } catch {
          wait = 20000;
        }
      }
    } finally {
      serverPolls.delete(job);
    }
  })().catch(() => {});
}

async function archiveApi(request, response, path, key, search) {
  const owner = ownerFor(key);
  if (path === 'history') {
    const before = Number(search.get('before')) || Number.MAX_SAFE_INTEGER;
    const cursor = search.get('record') || 'z';
    return send(response, 200, history(owner, before, cursor));
  }
  if (path === 'history-delete') {
    const { records } = await readJson(request, 8192);
    if (!Array.isArray(records) || records.length > 60 || records.some((value) => typeof value !== 'string' || !recordPattern.test(value))) {
      return send(response, 400, { error: '请选择有效的任务。' });
    }
    deleteRecords(owner, records);
    return send(response, 200, { ok: true });
  }
  if (path === 'history-record') {
    const record = search.get('record');
    const task = recordPattern.test(record) ? readRecord(owner, record) : null;
    if (!task) return send(response, 404, { error: '任务已删除或不存在。' });
    if (task.status === 'pending') startPolling(owner, record, task.id, key);
    return send(response, 200, task);
  }
  if (path === 'history-recipe') {
    const record = search.get('record');
    const recipe = recordPattern.test(record) ? readRecipe(owner, record) : null;
    return recipe
      ? send(response, 200, recipe)
      : send(response, 404, { error: '此任务没有保存原始生成参数。' });
  }
  if (path.startsWith('history-preview/')) {
    const match = path.match(/^history-preview\/([a-f0-9-]{36})\/(\d{1,2})\/(\d{3})$/);
    const width = Number(match?.[3]);
    if (!match || !previewWidths.includes(width) || !readImage(owner, match[1], Number(match[2]), true)) {
      return send(response, 404, { error: '图片已删除或不存在。' });
    }
    const file = previewFile(owner, match[1], Number(match[2]), width);
    const absolute = resolve(previewRoot, file);
    const info = await stat(absolute).catch(() => null);
    if (!info?.isFile()) return send(response, 404, { error: '缩略图暂未生成。' });
    response.setHeader('Vary', 'Origin, Authorization');
    if (process.env.STUDIO_PREVIEW_ACCEL === '1') {
      response.removeHeader('Access-Control-Allow-Origin');
      response.removeHeader('Vary');
      response.writeHead(200, { 'X-Accel-Redirect': '/_studio-previews/' + file });
      return response.end();
    }
    const etag = '"' + info.size.toString(16) + '-' + Math.trunc(info.mtimeMs).toString(16) + '"';
    response.setHeader('Cache-Control', 'private, no-cache');
    response.setHeader('ETag', etag);
    if (request.headers['if-none-match'] === etag) {
      response.writeHead(304);
      return response.end();
    }
    const bytes = await readFile(absolute);
    response.writeHead(200, { 'Content-Type': 'image/webp', 'Content-Length': bytes.length, 'X-Content-Type-Options': 'nosniff' });
    return response.end(bytes);
  }
  const match = path.match(/^history-image\/([a-f0-9-]{36})\/(\d{1,2})$/);
  const image = match && readImage(owner, match[1], Number(match[2]));
  if (!image) return send(response, 404, { error: '图片已删除或不存在。' });
  response.writeHead(200, {
    'Content-Type': image.mime, 'Content-Length': image.bytes.length,
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  });
  response.end(image.bytes);
}

async function sendBalance(response, key) {
  try {
    const upstreamResponses = await Promise.all(billingPaths.map((path) => fetch(billingOrigin + path, {
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    })));
    const statuses = upstreamResponses.map((result) => result.status);
    if (statuses.some((status) => status === 401 || status === 403)) {
      return send(response, 401, { error: 'API Key 无效或没有余额查询权限。' });
    }
    if (statuses.includes(429)) return send(response, 429, { error: '余额查询过于频繁，请稍后重试。' });
    if (upstreamResponses.some((result) => !result.ok)) throw new Error('Billing request failed');
    const [subscription, usage] = await Promise.all(upstreamResponses.map((result) => result.json()));
    const limit = subscription?.hard_limit_usd;
    const used = usage?.total_usage;
    if (subscription?.error || usage?.error || !Number.isFinite(limit) || !Number.isFinite(used)) {
      throw new Error('Unexpected billing response');
    }
    const unlimited = limit === 100_000_000;
    const remaining = unlimited ? null : Math.max(0, (limit - used / 100) * pointsPerDollar);
    return send(response, 200, { remaining, unlimited });
  } catch {
    return send(response, 502, { error: '暂时无法查询积分余额，请稍后重试。' });
  }
}

async function api(request, response, path, search) {
  if (path.startsWith('reference/')) return serveReference(request, response, path.slice('reference/'.length));
  const origin = request.headers.origin;
  const selfOrigin = 'http://127.0.0.1:' + port;
  const productionOrigin = 'https://new.linlangai88.cn';
  response.setHeader('Vary', 'Origin');
  if (origin && ![pagesOrigin, selfOrigin, productionOrigin].includes(origin)) {
    return send(response, 403, { error: '此来源无法调用生图接口。' });
  }
  if (origin) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (request.method === 'GET' && path === 'health') return send(response, 200, { status: 'ok' });
  const isArchive = ['history', 'history-record', 'history-delete', 'history-recipe'].includes(path) ||
    path.startsWith('history-image/') || path.startsWith('history-preview/');
  if (!isArchive && !['generate', 'task', 'balance'].includes(path)) return send(response, 404, { error: '接口不存在。' });
  if (request.method === 'OPTIONS') {
    response.writeHead(204);
    return response.end();
  }
  const method = path === 'balance' || (isArchive && path !== 'history-delete') ? 'GET' : 'POST';
  if (request.method !== method) return send(response, 405, { error: '此接口只接受 ' + method + ' 请求。' });

  const match = request.headers.authorization?.match(/^Bearer ([!-~]{1,512})$/);
  if (!match) return send(response, 401, { error: '请先设置有效的 API Key。' });
  const key = match[1];
  if (path === 'balance') return sendBalance(response, key);
  if (isArchive) {
    try {
      return await archiveApi(request, response, path, key, search);
    } catch (error) {
      return send(response, error instanceof SyntaxError ? 400 : 500, { error: '暂时无法处理创作记录。' });
    }
  }
  const owner = ownerFor(key);
  let outbound;
  let record;
  let recovering = false;
  try {
    const input = await readJson(request, path === 'generate' ? 9 * 1024 * 1024 : 64 * 1024);
    if (path === 'generate') {
      outbound = generationWithReferences(input);
      if (input.record != null) {
        if (typeof input.record !== 'string' || !recordPattern.test(input.record)) throw new Error('创作记录编号无效。');
        record = input.record;
        const existing = readRecord(owner, record);
        if (existing) return send(response, 200, existing);
        const model = models.find((item) => item.id === input.model);
        const settings = model ? [model.name, input.ratio, input.size, creditLabel(model, input.quality)].join(' · ') : '';
        const { model: modelId, prompt, ratio, size, quality, references, referenceFiles } = input;
        createRecord(owner, record, null, prompt.trim(), settings, {
          model: modelId, prompt, ratio, size, quality, references, referenceFiles,
        });
      }
    } else {
      if (!isTaskId(input?.id)) throw new Error('请检查任务 ID。');
      if (typeof input.record === 'string' && recordPattern.test(input.record)) {
        record = input.record;
        if (input.import === true) createRecord(owner, record, input.id, '查询已有任务', '');
        const existing = readRecord(owner, record);
        if (!existing || existing.id !== input.id) return send(response, 404, { error: '任务已删除或不存在。' });
        if (existing.status === 'succeeded') {
          if (input.recover !== true || existing.images.every((url) => url.startsWith('history-image/'))) {
            return send(response, 200, existing);
          }
          recovering = true;
        } else if (existing.status === 'pending') {
          startPolling(owner, record, existing.id, key);
        }
      }
      outbound = { path: '/v1/tasks/batch-get', body: { ids: [input.id] } };
    }
  } catch (error) {
    return send(response, 400, { error: error instanceof SyntaxError ? '请求格式无效。' : error.message });
  }

  try {
    const upstreamResponse = await fetch(upstream + outbound.path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(outbound.body),
      signal: AbortSignal.timeout(22000),
      redirect: 'error',
    });
    const data = await upstreamResponse.json().catch(() => null);
    if (recovering) {
      const task = upstreamResponse.ok && data?.items?.find((item) => item.id === outbound.body.ids[0]);
      if (successStatuses.includes(task?.status)) refreshRecordImages(owner, record, resultImages(task));
      const row = readRecord(owner, record);
      return row ? send(response, 200, row) : send(response, 404, { error: '任务已删除或不存在。' });
    }
    if (!upstreamResponse.ok) {
      const status = upstreamResponse.status;
      const error = providerMessage(data, '生图服务返回 HTTP ' + status + '。', key);
      if (record && path === 'generate') saveRecord(owner, record, { status: 'failed', error });
      return send(response, status, { error });
    }
    if (data?.error) {
      const error = providerMessage(data, '生图服务返回了接口错误。', key);
      if (record && path === 'generate') saveRecord(owner, record, { status: 'failed', error });
      return send(response, 502, { error });
    }

    if (path === 'generate') {
      const id = data?.id ?? data?.task_id ?? data?.data?.id ?? data?.data?.task_id;
      const status = data?.status ?? data?.data?.status;
      if (isTaskId(id) && !['succeeded', 'completed', 'success'].includes(status)) {
        if (record) {
          saveRecord(owner, record, { id, status: 'pending' });
          startPolling(owner, record, id, key);
        }
        return send(response, 200, { id, status: 'pending' });
      }
      const images = resultImages(data);
      if (images.length) {
        if (record) saveRecord(owner, record, { id: isTaskId(id) ? id : null, status: 'succeeded', images });
        return send(response, 200, record ? readRecord(owner, record) : { status: 'succeeded', images });
      }
      if (!isTaskId(id)) return send(response, 502, { error: '未收到可识别的任务 ID。请先核对任务记录，避免重复生成。' });
      return send(response, 200, { id, status: 'pending' });
    }

    const id = outbound.body.ids[0];
    const task = data?.items?.find((item) => item.id === id);
    if (!task) return send(response, 502, { error: '暂时无法读取这条任务的状态。' });
    const images = resultImages(task);
    if (record && successStatuses.includes(task.status) && images.length) {
      saveRecord(owner, record, { id, status: 'succeeded', images });
      const row = readRecord(owner, record);
      if (row) return send(response, 200, row);
    } else if (record && terminalStatuses.includes(task.status)) {
      saveRecord(owner, record, { status: 'failed', error: providerMessage(task, '任务未完成。', key) });
    }
    return send(response, 200, {
      id,
      status: task.status,
      images,
      nextPoll: data.next_poll_after_ms,
      error: task.error ? providerMessage(task, '服务未返回任务失败原因。', key) : undefined,
    });
  } catch {
    if (recovering) {
      const row = readRecord(owner, record);
      if (row) return send(response, 200, row);
    }
    return send(response, 502, { error: path === 'generate'
      ? '提交结果暂时无法确认。请先核对任务记录，避免重复生成。'
      : '暂时无法连接生图服务。可以继续查询这条任务。' });
  }
}

startPreviewWorker(readImage, archivedImages());

createServer(async (request, response) => {
  const { pathname: path, searchParams } = new URL(request.url, 'http://localhost');
  if (path.startsWith(prefix)) return api(request, response, path.slice(prefix.length), searchParams);
  const asset = assets.get(path);
  if (process.env.API_ONLY === '1' || !asset || request.method !== 'GET') return send(response, 404, { error: '页面不存在。' });
  try {
    const data = await readFile(new URL('./site/' + asset[0], import.meta.url));
    response.writeHead(200, { 'Content-Type': asset[1] });
    response.end(data);
  } catch {
    send(response, 404, { error: '页面不存在。' });
  }
}).listen(port, '127.0.0.1', () => console.log('Image Studio listening on http://127.0.0.1:' + port));
