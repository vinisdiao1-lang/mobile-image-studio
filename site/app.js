import { creditLabel, generationRequest, imageUrl, isTaskId, maxReferenceBytes, maxReferences, models, ratios } from './models.js?v=5';

const cloudOrigin = 'https://new.linlangai88.cn';
const apiPath = '/mobile-image-api/';
const apiBase = location.hostname === '127.0.0.1' || location.origin === cloudOrigin ? apiPath : cloudOrigin + apiPath;
const keyStorage = 'mobile-image-studio.api-key';
const $ = (id) => document.getElementById(id);
let key = '';
let afterKey;
let dashboard;
let balanceRequest;
let lastBalance;
const pointFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 });
const tasks = [];
let managingTasks = false;
let nextHistory;
let historyLoading = false;
let historyController;
let resizePreviewsTimer;
const emptyGallery = document.querySelector('[data-placeholder]');
const imageLoaders = new WeakMap();
const imageTargets = new WeakMap();
const imageMessages = {
  missing: '原图链接已失效',
  size: '原图超出留存大小上限',
  format: '原图格式暂无法读取',
};
const imageObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    imageObserver.unobserve(entry.target);
    imageLoaders.get(entry.target)?.();
  }
}, { root: $('gallery') });
const qualityLabels = { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };
const successStatuses = ['succeeded', 'completed', 'success'];
const failureStatuses = ['failed', 'not_found', 'uncertain', 'canceled', 'cancelled'];
const gallery = $('gallery');
const composer = $('create');
const fileInput = $('reference-files');
const referenceFiles = [];
let preparingReferences = false;
let draggedReference;
let menuTarget;
const taskMenu = $('task-menu');
const taskDetails = $('task-details');
let activeDetails;

function options(select, items, preferred) {
  const previous = select.value;
  select.replaceChildren(...items.map((item) => Array.isArray(item) ? new Option(item[1], item[0]) : new Option(item)));
  select.value = items.some((item) => (Array.isArray(item) ? item[0] : item) === previous) ? previous : preferred;
}

function syncModel() {
  const model = models.find((item) => item.id === $('model').value);
  options($('size'), model.sizes, '2K');
  $('quality-row').hidden = !model.qualities;
  if (model.qualities) {
    options($('quality'), model.qualities.map((value) => [value, qualityLabels[value]]), 'high');
  }
  syncCredits();
}

function syncCredits() {
  const model = models.find((item) => item.id === $('model').value);
  $('model-credits').textContent = creditLabel(model, $('quality').value);
}

function setKey(value, persist = true) {
  if (persist) {
    try {
      if (value) localStorage.setItem(keyStorage, value);
      else localStorage.removeItem(keyStorage);
      $('key-storage-status').textContent = '';
    } catch {
      $('key-storage-status').textContent = '浏览器无法写入本地存储，刷新后可能需要重新设置 Key。';
    }
  }
  if (value !== key) {
    taskMenu.hidePopover();
    balanceRequest?.abort();
    balanceRequest = undefined;
    lastBalance = undefined;
    closeDashboardFrame();
    for (const task of tasks) removeTaskCards(task);
    tasks.length = 0;
    nextHistory = undefined;
    historyController?.abort();
    historyLoading = false;
    managingTasks = false;
    $('more-tasks').hidden = true;
    $('history-note').textContent = '';
    updateTaskCount();
  }
  key = value;
  $('open-key').toggleAttribute('data-ready', Boolean(value));
  $('key-label').textContent = value ? 'API Key 已设置' : '设置 API Key';
  renderBalance(lastBalance ?? (value ? '查询中…' : '—'));
  if (value) refreshBalance();
  if (value) loadHistory(value);
  if (!$('dashboard-view').hidden) openDashboardFrame();
}

function closeDashboardFrame() {
  dashboard?.close?.();
  dashboard = undefined;
}

async function openDashboardFrame() {
  if (!key || dashboard) return;
  const loading = {};
  dashboard = loading;
  const status = $('dashboard-status');
  status.textContent = '正在加载任务看板…';
  try {
    const { mountDashboard } = await import('./dashboard.js?v=1');
    if (dashboard !== loading) return;
    loading.close = mountDashboard(key, (connected) => {
      if (connected) refreshBalance();
      else if (dashboard === loading) dashboard = undefined;
    });
  } catch {
    if (dashboard !== loading) return;
    dashboard = undefined;
    status.textContent = '暂时无法加载任务看板。可切回生图后重试。';
  }
}

function switchView(showDashboard) {
  if (showDashboard && !key) return openKey(() => switchView(true));
  $('studio-view').hidden = showDashboard;
  $('dashboard-view').hidden = !showDashboard;
  $('show-studio').setAttribute('aria-pressed', String(!showDashboard));
  $('show-dashboard').setAttribute('aria-pressed', String(showDashboard));
  if (showDashboard) openDashboardFrame();
  refreshBalance();
}

function renderBalance(value, error = '') {
  $('balance-value').textContent = value;
  $('balance-refresh').toggleAttribute('data-error', Boolean(error));
  $('balance-refresh').title = error || '刷新积分余额';
  $('balance-refresh').setAttribute('aria-label', error ? '剩余积分 ' + value + '，' + error : '剩余积分 ' + value + '，点击刷新');
}

async function refreshBalance() {
  if (!key || balanceRequest) return;
  const controller = new AbortController();
  balanceRequest = controller;
  try {
    const response = await fetch(apiBase + 'balance', {
      headers: { Authorization: 'Bearer ' + key },
      cache: 'no-store',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
    });
    const data = await response.json();
    if (!response.ok || (!data.unlimited && !Number.isFinite(data.remaining))) {
      throw new Error(data?.error || '暂时无法查询积分余额。');
    }
    if (balanceRequest !== controller) return;
    lastBalance = data.unlimited ? '无限' : pointFormat.format(data.remaining);
    renderBalance(lastBalance);
  } catch (error) {
    if (balanceRequest !== controller) return;
    renderBalance(lastBalance === undefined ? '查询失败' : lastBalance + ' · 未更新', error.message);
  } finally {
    if (balanceRequest === controller) balanceRequest = undefined;
  }
}

function openKey(callback) {
  afterKey = callback;
  $('api-key').value = '';
  $('key-dialog').showModal();
}

function withKey(callback) {
  if (key) return callback();
  openKey(callback);
}

function syncPrompt() {
  $('count').textContent = $('prompt').value.length + ' / 8000';
  $('collapsed-prompt').textContent = $('prompt').value.trim() || '输入提示词';
}

function toggleComposer(expanded) {
  $('composer-panel').hidden = !expanded;
  $('collapsed-prompt').hidden = expanded;
  $('composer-size').hidden = !expanded;
  $('toggle-composer').setAttribute('aria-expanded', String(expanded));
  $('toggle-composer').textContent = expanded ? '收起输入栏 ⌄' : '展开输入栏 ⌃';
}

function maxPromptHeight() {
  return Math.max(64, Math.min(400, document.documentElement.clientHeight * 0.46));
}

function syncComposerSize() {
  const height = $('prompt').getBoundingClientRect().height;
  if (!height) return;
  $('composer-smaller').disabled = height <= 64;
  $('composer-larger').disabled = height >= maxPromptHeight() - 1;
}

function resizeComposer(change) {
  const prompt = $('prompt');
  const height = Math.max(64, Math.min(maxPromptHeight(), prompt.getBoundingClientRect().height + change));
  prompt.style.height = height + 'px';
  syncComposerSize();
}

function updateTaskCount() {
  const active = tasks.filter((task) => task.running).length;
  $('result-badge').textContent = active ? active + ' 个进行中 / ' + tasks.length + ' 个任务' : tasks.length + ' 个任务';
  emptyGallery.hidden = tasks.length !== 0;
  const eligible = tasks.filter((task) => !task.running);
  const selected = eligible.filter((task) => task.selection.checked);
  $('manage-tasks').hidden = !eligible.length && !managingTasks;
  $('manage-tasks').textContent = managingTasks ? '完成管理' : '管理任务';
  $('delete-tasks').hidden = !managingTasks;
  $('delete-tasks').disabled = !selected.length;
  $('delete-tasks').textContent = selected.length ? '删除所选（' + selected.length + '）' : '删除所选';
  for (const task of tasks) task.selection.parentElement.hidden = !managingTasks || task.running;
}

function setPreviewSize(value) {
  const percent = Math.max(50, Math.min(150, value));
  gallery.style.setProperty('--preview-scale', String(percent / 100));
  $('preview-size').value = String(percent);
  $('preview-percent').textContent = percent + '%';
  $('zoom-out').disabled = percent === 50;
  $('zoom-in').disabled = percent === 150;
  schedulePreviewResize();
}

function schedulePreviewResize() {
  clearTimeout(resizePreviewsTimer);
  resizePreviewsTimer = setTimeout(() => {
    const bounds = gallery.getBoundingClientRect();
    for (const preview of gallery.querySelectorAll('.image-preview')) {
      const rect = preview.getBoundingClientRect();
      if (rect.bottom > bounds.top && rect.top < bounds.bottom) imageTargets.get(preview)?.resize();
    }
  }, 180);
}

function updateDetails() {
  const { task, image, target, original, originalFailed } = activeDetails;
  const [model, ratio] = task.settings.split(' · ');
  $('details-model').textContent = model || '未记录';
  $('details-ratio').textContent = ratio || '未记录';
  $('details-prompt').textContent = task.prompt || '此任务没有保存提示词。';
  const status = $('details-status');
  status.textContent = originalFailed ? '原图暂时无法读取，可点下载重试。' : task.status.textContent;
  status.hidden = !status.textContent;
  const source = original || (!image.hidden && image.getAttribute('src'));
  const preview = $('preview-image');
  preview.alt = image.alt;
  preview.hidden = !source;
  $('preview-unavailable').hidden = Boolean(source);
  $('preview-loading').textContent = target.message || '正在读取图片…';
  $('preview-retry').hidden = !target.failed && !target.retrying;
  $('preview-retry').disabled = target.retrying;
  if (!source) preview.removeAttribute('src');
  else if (preview.getAttribute('src') !== source) preview.src = source;
  const originalLink = $('details-original');
  const originalSource = target.url.startsWith('history-image/') ? original : source;
  if (originalSource) originalLink.href = originalSource;
  else originalLink.removeAttribute('href');
  originalLink.hidden = !originalSource;
  $('details-download').disabled = !source && !target.url.startsWith('history-image/');
}

function releaseDetails() {
  const details = activeDetails;
  activeDetails = undefined;
  if (!details) return;
  if (details.original) URL.revokeObjectURL(details.original);
  if (details.target.originalRequest?.finished) details.target.originalRequest = undefined;
}

async function loadDetailOriginal(details) {
  const { target } = details;
  const url = target.url;
  if (!url.startsWith('history-image/') || details.originalUrl === url) return;
  details.originalUrl = url;
  details.originalFailed = false;
  try {
    const blob = await originalImage(target, key);
    if (activeDetails !== details || url !== target.url) return;
    if (details.original) URL.revokeObjectURL(details.original);
    details.original = URL.createObjectURL(blob);
  } catch {
    if (activeDetails !== details || url !== target.url) return;
    details.originalFailed = true;
  }
  if (activeDetails === details) updateDetails();
}

function showTaskDetails(target, index) {
  releaseDetails();
  const { task, image } = target;
  activeDetails = { task, image, target, index };
  $('details-download').textContent = '下载';
  updateDetails();
  if (!taskDetails.open) taskDetails.showModal();
  void loadDetailOriginal(activeDetails);
}

async function downloadResult({ task, target, index }) {
  const blob = await originalImage(target, key);
  const link = document.createElement('a');
  const objectUrl = URL.createObjectURL(blob);
  const extension = ({ 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif' })[blob.type] || 'png';
  link.href = objectUrl;
  link.download = '密码象-' + (task.id || task.number || task.record) + '-' + (index + 1) + '.' + extension;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
}

async function readResultImage(url, currentKey, controller, priority = 'auto') {
  const privateImage = url.startsWith('history-image/') || url.startsWith('history-preview/');
  const timeout = AbortSignal.timeout(url.startsWith('history-image/') ? 45000 : 12000);
  const response = await fetch(privateImage ? apiBase + url : url, {
    ...(privateImage && { headers: { Authorization: 'Bearer ' + currentKey } }),
    referrerPolicy: 'no-referrer',
    signal: controller ? AbortSignal.any([timeout, controller.signal]) : timeout,
    priority,
  });
  if (!response.ok) {
    const error = new Error('Image unavailable');
    error.status = response.status;
    throw error;
  }
  return response.blob();
}

function originalImage(target, currentKey) {
  const url = target.url;
  if (target.originalRequest?.url === url) return target.originalRequest.promise;
  const request = { url, controller: new AbortController() };
  const source = target.previewUsesOriginal ? target.image.src : url;
  request.promise = readResultImage(source, currentKey, request.controller, 'high').then((blob) => {
    request.finished = true;
    if (target.task.removed || key !== currentKey) throw new Error('Image unavailable');
    if (activeDetails?.target !== target && target.originalRequest === request) target.originalRequest = undefined;
    return blob;
  }).catch((error) => {
    if (target.originalRequest === request) target.originalRequest = undefined;
    throw error;
  });
  target.originalRequest = request;
  return request.promise;
}

async function clipboardPng(target) {
  const blob = await originalImage(target, key);
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  try {
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    return await new Promise((resolve, reject) => {
      canvas.toBlob((png) => png ? resolve(png) : reject(new Error('PNG conversion failed')), 'image/png');
    });
  } finally {
    bitmap.close();
  }
}

async function copyResultImage(target) {
  if (target.task.removed || !key) return;
  const note = taskDetails.open ? $('details-status') : $('history-note');
  note.hidden = false;
  note.textContent = '正在复制图片…';
  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem !== 'function') throw new Error('Clipboard unavailable');
    // Call write during the user gesture, even if reading the image takes longer.
    const png = clipboardPng(target);
    png.catch(() => {});
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    note.textContent = '图片已复制。';
  } catch {
    note.textContent = '图片复制失败，请稍后重试或下载原图。';
  }
}

function referenceLinks() {
  return $('references').value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function pastedImage(data) {
  const files = [...data.files].filter((file) => file.type.startsWith('image/'));
  if (files.length) return { files };
  for (const item of data.items) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  if (files.length) return { files };

  // Some image apps put only an HTML image tag on the clipboard.
  const html = data.getData('text/html');
  if (!html || !/<img\b/i.test(html) || html.length > 12 * 1024 * 1024) return null;
  const fragment = document.createElement('template');
  fragment.innerHTML = html;
  const images = fragment.content.querySelectorAll('img[src]');
  if (images.length !== 1 || fragment.content.textContent.trim()) return null;
  const source = images[0].getAttribute('src');
  const inline = source.match(/^data:(image\/(?:png|jpeg|gif|webp|avif|bmp|tiff));base64,([A-Za-z0-9+/=]+)$/i);
  if (inline) {
    try {
      const bytes = Uint8Array.from(atob(inline[2]), (char) => char.charCodeAt(0));
      return { files: [new File([bytes], '粘贴的图片', { type: inline[1] })] };
    } catch {
      return null;
    }
  }
  const url = imageUrl(source);
  return url ? { url } : null;
}

function updateReferences() {
  const count = referenceFiles.length + referenceLinks().length;
  $('reference-count').textContent = count + ' / ' + maxReferences;
  $('reference-thumbnails').hidden = referenceFiles.length === 0;
  $('add-reference').disabled = preparingReferences || count >= maxReferences;
  $('generate').disabled = preparingReferences;
}

async function prepareImage(file) {
  if (file.size > 30 * 1024 * 1024) throw new Error('单张原图不能超过 30 MB。');
  const source = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = source;
    await image.decode();
    const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    if (file.type === 'image/png') {
      const png = canvas.toDataURL('image/png');
      if (png.length <= maxReferenceBytes * 4 / 3) return png;
    }
    context.globalCompositeOperation = 'destination-over';
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const jpeg = canvas.toDataURL('image/jpeg', 0.82);
    if (jpeg.length > maxReferenceBytes * 4 / 3) throw new Error('图片太大，请缩小后重新添加。');
    return jpeg;
  } finally {
    URL.revokeObjectURL(source);
  }
}

function addReferenceThumbnail(file, data) {
  const item = document.createElement('li');
  item.className = 'reference-item';
  item.draggable = true;
  item.tabIndex = 0;
  item.setAttribute('aria-label', file.name + '，可拖动或用左右方向键排序');
  const image = new Image();
  image.src = data;
  image.alt = file.name;
  image.draggable = false;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'remove-reference';
  remove.textContent = '×';
  remove.setAttribute('aria-label', '移除参考图 ' + file.name);
  const reference = { data, item };
  item.addEventListener('dragstart', (event) => {
    draggedReference = reference;
    event.dataTransfer.setData('text/plain', '');
    event.dataTransfer.effectAllowed = 'move';
  });
  item.addEventListener('dragover', (event) => {
    if (!draggedReference || draggedReference === reference) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    item.setAttribute('data-drop', '');
  });
  item.addEventListener('dragleave', () => item.removeAttribute('data-drop'));
  item.addEventListener('dragend', () => {
    draggedReference = undefined;
    for (const ref of referenceFiles) ref.item.removeAttribute('data-drop');
  });
  item.addEventListener('drop', (event) => {
    if (!draggedReference) return;
    event.preventDefault();
    moveReference(draggedReference, referenceFiles.indexOf(reference));
    item.removeAttribute('data-drop');
    draggedReference = undefined;
  });
  item.addEventListener('keydown', (event) => {
    if (event.target !== item || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const index = referenceFiles.indexOf(reference);
    moveReference(reference, index + (event.key === 'ArrowRight' ? 1 : -1));
    item.focus();
  });
  image.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'touch') return;
    image.setPointerCapture(event.pointerId);
    item.setAttribute('data-drop', '');
  });
  image.addEventListener('pointerup', (event) => {
    if (event.pointerType !== 'touch') return;
    const destination = document.elementFromPoint(event.clientX, event.clientY)?.closest('.reference-item');
    moveReference(reference, referenceFiles.findIndex((ref) => ref.item === destination));
  });
  image.addEventListener('lostpointercapture', () => item.removeAttribute('data-drop'));
  remove.addEventListener('click', () => {
    referenceFiles.splice(referenceFiles.indexOf(reference), 1);
    item.remove();
    $('reference-note').textContent = '';
    updateReferences();
  });
  referenceFiles.push(reference);
  item.append(image, remove);
  $('reference-thumbnails').append(item);
}

function moveReference(reference, target) {
  const from = referenceFiles.indexOf(reference);
  if (target === from || target < 0 || target >= referenceFiles.length) return;
  referenceFiles.splice(from, 1);
  referenceFiles.splice(target, 0, reference);
  const next = referenceFiles[target + 1]?.item ?? null;
  $('reference-thumbnails').insertBefore(reference.item, next);
}

async function addReferenceFiles(files) {
  if (!files.length || preparingReferences) return;
  preparingReferences = true;
  $('reference-note').textContent = '正在读取参考图…';
  updateReferences();
  const errors = new Set();
  for (const file of files) {
    if (referenceFiles.length + referenceLinks().length >= maxReferences) {
      errors.add('参考图最多 6 张，含图片链接。');
      break;
    }
    try {
      const data = await prepareImage(file);
      if (referenceFiles.length + referenceLinks().length >= maxReferences) {
        errors.add('参考图最多 6 张，含图片链接。');
        break;
      }
      addReferenceThumbnail(file, data);
    } catch {
      errors.add(file.name + ' 无法添加，请使用浏览器可打开的图片（如 JPG 或 PNG，原图不超过 30 MB）。');
    }
  }
  preparingReferences = false;
  $('reference-note').textContent = [...errors].join(' ');
  updateReferences();
}

function addTask(title, settings, record = crypto.randomUUID(), append = false) {
  const node = $('task-template').content.firstElementChild.cloneNode(true);
  const task = {
    node,
    status: node.querySelector('.task-status'),
    state: node.querySelector('.task-state'),
    taskId: node.querySelector('.task-id'),
    retry: node.querySelector('.poll-again'),
    placeholder: node.querySelector('.task-placeholder'),
    selection: node.querySelector('input[type=checkbox]'),
    record,
    settings: settings || '',
    cards: [node],
    blobs: new Set(),
    running: false,
  };
  const heading = node.querySelector('h3');
  heading.textContent = title;
  heading.title = title;
  const meta = node.querySelector('.task-settings');
  meta.textContent = settings || '';
  meta.hidden = !settings;
  task.retry.addEventListener('click', () => withKey(() => runPoll(task, key)));
  task.selection.setAttribute('aria-label', '选择任务 ' + title.slice(0, 100));
  task.selection.addEventListener('change', updateTaskCount);
  tasks.push(task);
  if (append) gallery.append(node);
  else gallery.prepend(node);
  if (!append) updateTaskCount();
  if (!append) gallery.scrollTop = 0;
  return task;
}

function removeTaskCards(task) {
  task.removed = true;
  if (activeDetails?.task === task) taskDetails.close();
  for (const result of task.results || []) {
    result.previewRequest?.abort();
    result.originalRequest?.controller.abort();
  }
  for (const card of task.cards) {
    const thumbnail = card.querySelector('.thumbnail');
    if (thumbnail) imageObserver.unobserve(thumbnail);
    card.remove();
  }
  for (const url of task.blobs) URL.revokeObjectURL(url);
}

async function historyRequest(path, currentKey, payload, controller) {
  const timeout = AbortSignal.timeout(18000);
  const response = await fetch(apiBase + path, {
    method: payload ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + currentKey, ...(payload && { 'Content-Type': 'application/json' }) },
    body: payload && JSON.stringify(payload),
    signal: controller ? AbortSignal.any([timeout, controller.signal]) : timeout,
  });
  if (!response.ok) throw new Error('创作记录暂时无法访问。');
  return response.json();
}

async function loadHistory(currentKey, more = false) {
  if (historyLoading) return;
  historyLoading = true;
  const controller = new AbortController();
  historyController = controller;
  const cursor = more && nextHistory ? '?' + new URLSearchParams({ before: nextHistory.created, record: nextHistory.record }) : '';
  try {
    const data = await historyRequest('history' + cursor, currentKey, undefined, controller);
    if (key !== currentKey) return;
    for (const row of data.tasks) {
      if (tasks.some((task) => task.record === row.record)) continue;
      const task = addTask(row.prompt, row.settings, row.record, true);
      task.id = row.id;
      task.persisted = true;
      task.repeatable = row.repeatable;
      task.prompt = row.prompt === '查询已有任务' && !row.repeatable ? '' : row.prompt;
      if (row.images.length) showImages(task, row, currentKey);
      else if (row.status === 'pending' && row.id) runPoll(task, currentKey);
      else setStatus(task, row.status === 'failed' ? '任务结束' : '提交未确认', row.error || '暂无任务回执。');
    }
    updateTaskCount();
    nextHistory = data.next;
    $('more-tasks').hidden = !nextHistory;
    $('history-note').textContent = '';
  } catch {
    if (!controller.signal.aborted && key === currentKey) $('history-note').textContent = '暂时无法加载历史记录，刷新页面可重试。';
  } finally {
    if (historyController === controller) {
      historyLoading = false;
      historyController = undefined;
    }
  }
}

function setStatus(task, badge, message = '', retry = false) {
  task.state.textContent = badge;
  task.status.textContent = message;
  task.status.hidden = !message;
  task.taskId.textContent = task.id ? '任务 ID  ' + task.id : '';
  task.taskId.hidden = !task.id;
  task.retry.hidden = !retry;
  if (activeDetails?.task === task) updateDetails();
}

function setRunning(task, running) {
  task.running = running;
  updateTaskCount();
}

async function callApi(path, payload, currentKey) {
  let response;
  try {
    response = await fetch(apiBase + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + currentKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(27000),
    });
  } catch {
    throw new Error(path === 'generate'
      ? '提交结果暂时无法确认。请先核对任务记录，避免重复生成。'
      : '网络暂时不可用。可以继续查询这条任务。');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || '服务返回 HTTP ' + response.status + '。');
  return data;
}

function imageCardParts(task, index, currentKey) {
  const thumbnail = document.createElement('button');
  thumbnail.type = 'button';
  thumbnail.className = 'thumbnail';
  thumbnail.setAttribute('aria-label', '查看生成详情 ' + (index + 1));
  const image = new Image();
  image.alt = '生成结果 ' + (index + 1);
  image.hidden = true;
  image.referrerPolicy = 'no-referrer';
  const status = document.createElement('span');
  status.className = 'image-status';
  status.setAttribute('role', 'status');
  status.textContent = '正在读取图片…';
  const download = $('download-icon-template').content.firstElementChild.cloneNode(true);
  download.disabled = true;
  download.addEventListener('click', async () => {
    download.disabled = true;
    $('history-note').textContent = '';
    try {
      await downloadResult({ task, target, index });
    } catch {
      if (!task.removed) $('history-note').textContent = '下载失败，请重试或打开原图保存。';
    } finally {
      download.disabled = false;
    }
  });
  const zoom = document.createElement('span');
  zoom.className = 'zoom';
  zoom.setAttribute('aria-hidden', 'true');
  zoom.textContent = '↗';
  thumbnail.append(image, status, zoom);
  thumbnail.addEventListener('click', () => showTaskDetails(target, index));
  const preview = document.createElement('div');
  preview.className = 'image-preview';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'retry-image';
  retry.textContent = '重新读取';
  retry.hidden = true;
  const target = { task, image, message: status.textContent };
  let visible = false;
  let version = 0;
  let renderedWidth = 0;

  function previewWidth() {
    const pixels = thumbnail.clientWidth * 1.25 * Math.min(devicePixelRatio || 1, 2);
    return [384, 640, 960].find((width) => width >= pixels) || 960;
  }

  function showState(message, failed = false) {
    target.message = message;
    target.failed = failed;
    status.textContent = message;
    status.hidden = !image.hidden;
    retry.hidden = (!failed && !target.retrying) || !image.hidden;
    retry.disabled = target.retrying;
    if (activeDetails?.image === image) updateDetails();
  }

  async function loadImage() {
    const { url, error } = target;
    const load = ++version;
    target.previewRequest?.abort();
    if (error) {
      if (image.hidden) showState(imageMessages[error] || '图片暂时无法读取', true);
      return;
    }
    showState('正在读取图片…');
    const archived = url.startsWith('history-image/');
    const controller = new AbortController();
    target.previewRequest = controller;
    const width = archived ? previewWidth() : 0;
    let objectUrl;
    let timeout;
    try {
      let usesOriginal = false;
      if (archived) {
        const path = url.replace('history-image/', 'history-preview/') + '/' + width;
        let blob;
        try {
          blob = await readResultImage(path, currentKey, controller, 'high');
        } catch (error) {
          if (error.status !== 404) throw error;
          blob = await readResultImage(url, currentKey, controller, 'high');
          usesOriginal = true;
        }
        objectUrl = URL.createObjectURL(blob);
      }
      const source = objectUrl || url;
      const decoded = new Image();
      decoded.referrerPolicy = 'no-referrer';
      decoded.src = source;
      await Promise.race([decoded.decode(), new Promise((_, reject) => {
        timeout = setTimeout(() => {
          decoded.removeAttribute('src');
          reject(new Error('Image decode timed out'));
        }, 12000);
      })]);
      if (task.removed || key !== currentKey || load !== version) return;
      const previous = image.getAttribute('src');
      if (task.blobs.delete(previous)) URL.revokeObjectURL(previous);
      if (objectUrl) task.blobs.add(objectUrl);
      renderedWidth = width;
      target.previewUsesOriginal = usesOriginal;
      image.src = source;
      image.hidden = false;
      download.disabled = false;
      showState('');
    } catch {
      if (!task.removed && load === version && image.hidden) showState('图片暂时无法读取', true);
    } finally {
      clearTimeout(timeout);
      if (target.previewRequest === controller) target.previewRequest = undefined;
      if (objectUrl && !task.blobs.has(objectUrl)) URL.revokeObjectURL(objectUrl);
    }
  }

  target.update = (url, error) => {
    if (target.url === url && target.error === error) return;
    target.url = url;
    target.error = error;
    target.previewUsesOriginal = false;
    if (activeDetails?.target === target) void loadDetailOriginal(activeDetails);
    if (visible && !target.retrying) void loadImage();
  };
  target.resize = () => {
    if (visible && !image.hidden && !target.previewRequest && renderedWidth && previewWidth() > renderedWidth) void loadImage();
  };
  target.retry = async () => {
    if (target.retrying || task.removed || currentKey !== key) return;
    target.retrying = true;
    showState('正在检查原图…');
    try {
      if (task.persisted && !target.url.startsWith('history-image/')) {
        const row = task.id
          ? await callApi('task', { id: task.id, record: task.record, recover: true }, currentKey)
          : await historyRequest('history-record?record=' + task.record, currentKey);
        if (task.removed || currentKey !== key) return;
        syncArchive(task, row, currentKey);
      }
    } catch {
      // The last known source can still be retried if the status request fails.
    } finally {
      target.retrying = false;
    }
    if (!task.removed && currentKey === key) {
      if (task.saving) void checkArchive(task, currentKey);
      await loadImage();
    }
  };
  imageLoaders.set(thumbnail, () => {
    visible = true;
    void loadImage();
    if (task.saving) void checkArchive(task, currentKey);
  });
  imageObserver.observe(thumbnail);
  retry.addEventListener('click', () => void target.retry());
  imageTargets.set(preview, target);
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'more-actions';
  more.textContent = '⋯';
  more.setAttribute('aria-label', '图片操作');
  const openMenu = (x, y) => openTaskMenu(target, x, y);
  more.addEventListener('click', () => {
    const rect = more.getBoundingClientRect();
    openMenu(rect.left, rect.bottom);
  });
  const tools = document.createElement('div');
  tools.className = 'card-actions';
  tools.append(more, download);
  preview.append(thumbnail, retry, tools);
  return { preview, target, openMenu };
}

function openTaskMenu(target, x, y) {
  if (target.task.removed) return;
  menuTarget = target;
  const task = target.task;
  const repeat = taskMenu.querySelector('[data-task-action=repeat]');
  repeat.disabled = !task.repeatable || task.repeating;
  repeat.title = task.repeatable ? '' : '此任务未保存原始生成参数';
  for (const name of ['copy', 'push']) {
    taskMenu.querySelector('[data-task-action=' + name + ']').disabled = !task.prompt;
  }
  for (const name of ['copy-image', 'reference']) {
    taskMenu.querySelector('[data-task-action=' + name + ']').disabled = target.image.hidden;
  }
  taskMenu.style.left = '0px';
  taskMenu.style.top = '0px';
  if (!taskMenu.matches(':popover-open')) taskMenu.showPopover();
  taskMenu.style.left = Math.max(4, Math.min(x, window.innerWidth - taskMenu.offsetWidth - 4)) + 'px';
  taskMenu.style.top = Math.max(4, Math.min(y, window.innerHeight - taskMenu.offsetHeight - 4)) + 'px';
  taskMenu.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
}

async function useTaskAction(action, target) {
  const { task } = target;
  const currentKey = key;
  if (task.removed || !currentKey) return;
  $('history-note').textContent = '';
  if (action === 'copy-image') return copyResultImage(target);
  if (action === 'repeat') {
    if (task.repeating) return;
    task.repeating = true;
    try {
      const input = await historyRequest('history-recipe?record=' + task.record, currentKey);
      if (currentKey !== key || task.removed) return;
      void submit(input, currentKey);
    } catch {
      $('history-note').textContent = '无法读取原始生成参数。';
    } finally {
      task.repeating = false;
    }
    return;
  }
  if (action === 'copy') {
    try {
      await navigator.clipboard.writeText(task.prompt);
      $('history-note').textContent = '提示词已复制。';
    } catch {
      $('history-note').textContent = '无法访问剪贴板，可推送到输入框后手动复制。';
    }
    return;
  }
  toggleComposer(true);
  if (action === 'push') {
    $('prompt').value = task.prompt;
    syncPrompt();
    $('prompt').focus();
    return;
  }
  try {
    if (referenceFiles.length + referenceLinks().length >= maxReferences) {
      $('reference-note').textContent = '参考图最多 6 张，含图片链接。';
      return;
    }
    const blob = await originalImage(target, currentKey);
    if (currentKey === key && !task.removed) await addReferenceFiles([new File([blob], '任务图片', { type: blob.type })]);
  } catch {
    $('reference-note').textContent = '图片暂时无法读取，请等原图留存后再试。';
  }
}

function showImages(task, row, currentKey) {
  if (task.removed || task.completed) return;
  if (row.id) task.id = row.id;
  task.completed = true;
  task.results = [];
  let previous = task.node;
  row.images.forEach((_, index) => {
    const { preview, target, openMenu } = imageCardParts(task, index, currentKey);
    task.results.push(target);
    const card = index === 0 ? task.node : document.createElement('article');
    card.oncontextmenu = (event) => {
      event.preventDefault();
      openMenu(event.clientX, event.clientY);
    };
    if (index === 0) {
      task.placeholder.replaceWith(preview);
      task.node.querySelector('.task-content').hidden = true;
      return;
    }
    card.className = 'task';
    card.append(preview);
    previous.after(card);
    task.cards.push(card);
    previous = card;
  });
  syncArchive(task, row, currentKey);
}

function syncArchive(task, row, currentKey) {
  if (task.removed || currentKey !== key || !row.images?.length) return;
  task.saving = row.saving ?? row.images.some((url) => !url.startsWith('history-image/'));
  row.images.forEach((url, index) => task.results[index]?.update(url, row.archiveErrors?.[index]));
  setStatus(task, '已生成', task.saving ? '正在留存原图…' : '');
}

async function checkArchive(task, currentKey) {
  if (task.checkingArchive) return;
  task.checkingArchive = true;
  try {
    for (const wait of [3000, 5000, 10000, 20000, 30000, 60000]) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (task.removed || key !== currentKey || !task.saving) return;
      try {
        const row = await historyRequest('history-record?record=' + task.record, currentKey);
        syncArchive(task, row, currentKey);
      } catch {
        // Leave the current image in place while the archive is unavailable.
      }
    }
    if (!task.removed && task.saving) setStatus(task, '已生成', '原图留存处理中，可重新读取。');
  } finally {
    task.checkingArchive = false;
  }
}

async function poll(task, currentKey) {
  const until = Date.now() + 15 * 60 * 1000;
  setStatus(task, '进行中', '正在等待生成结果…');
  while (Date.now() < until) {
    if (task.removed) return;
    let data;
    try {
      data = await callApi('task', { id: task.id, record: task.record, import: !task.persisted }, currentKey);
      task.persisted = true;
    } catch (error) {
      setStatus(task, '查询暂停', error.message, true);
      return;
    }
    if (data.images?.length && successStatuses.includes(data.status)) {
      showImages(task, data, currentKey);
      return;
    }
    if (failureStatuses.includes(data.status) || successStatuses.includes(data.status)) {
      setStatus(task, '任务结束', data.error || '这条任务没有返回可显示的图片。', data.status === 'uncertain');
      return;
    }
    const delay = Math.max(3000, Math.min(60000, Number(data.nextPoll) || 10000));
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  setStatus(task, '查询暂停', '这条任务等待较久，可以继续查询。', true);
}

async function runPoll(task, currentKey) {
  if (task.running) return;
  setRunning(task, true);
  try {
    await poll(task, currentKey);
  } finally {
    setRunning(task, false);
  }
}

async function submit(input, currentKey) {
  const model = models.find((item) => item.id === input.model);
  const settings = [model.name, input.ratio, input.size, creditLabel(model, input.quality)].join(' · ');
  const task = addTask(input.prompt.trim(), settings);
  task.prompt = input.prompt;
  task.repeatable = true;
  task.number = tasks.length;
  setRunning(task, true);
  setStatus(task, '正在提交', '正在提交生图任务…');
  try {
    const data = await callApi('generate', { ...input, record: task.record }, currentKey);
    task.persisted = true;
    if (currentKey === key) refreshBalance();
    if (isTaskId(data.id)) task.id = data.id;
    if (data.images?.length) showImages(task, data, currentKey);
    else if (task.id) await poll(task, currentKey);
    else setStatus(task, '提交未确认', '未收到任务 ID。请先核对任务记录，避免重复生成。');
  } catch (error) {
    setStatus(task, '提交未完成', error.message);
  } finally {
    setRunning(task, false);
    if (currentKey === key) refreshBalance();
  }
}

options($('model'), models.map((model) => [model.id, model.name + ' · ' + creditLabel(model)]), 'gemini-nano-banana-2.1');
options($('ratio'), ratios, '1:1');
syncModel();
syncPrompt();
setPreviewSize(100);
$('preview-size').addEventListener('input', (event) => setPreviewSize(Number(event.target.value)));
window.addEventListener('resize', schedulePreviewResize);
$('zoom-out').addEventListener('click', () => setPreviewSize(Number($('preview-size').value) - 10));
$('zoom-in').addEventListener('click', () => setPreviewSize(Number($('preview-size').value) + 10));
$('toggle-composer').addEventListener('click', () => toggleComposer($('composer-panel').hidden));
$('composer-smaller').addEventListener('click', () => resizeComposer(-48));
$('composer-larger').addEventListener('click', () => resizeComposer(48));
new ResizeObserver(syncComposerSize).observe($('prompt'));
taskMenu.addEventListener('click', (event) => {
  const action = event.target.closest('[data-task-action]')?.dataset.taskAction;
  if (!action || !menuTarget) return;
  const target = menuTarget;
  taskMenu.hidePopover();
  void useTaskAction(action, target);
});
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey ||
      !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'c') return;
  if (window.getSelection()?.isCollapsed === false) return;
  const editor = event.target;
  if (editor.isContentEditable || (editor.matches?.('input, textarea') &&
      editor.selectionStart !== editor.selectionEnd)) return;

  let preview;
  if (taskDetails.open) {
    if (!$('preview-image').matches(':hover')) return;
    preview = activeDetails?.image.closest('.image-preview');
  } else {
    if (document.querySelector('dialog[open]')) return;
    preview = gallery.querySelector('.image-preview:hover') ||
      editor.closest?.('#gallery .image-preview');
  }
  const target = imageTargets.get(preview);
  if (!target || target.image.hidden) return;
  event.preventDefault();
  void copyResultImage(target);
});
$('more-tasks').addEventListener('click', () => { if (key) loadHistory(key, true); });
$('manage-tasks').addEventListener('click', () => {
  managingTasks = !managingTasks;
  for (const task of tasks) task.selection.checked = false;
  updateTaskCount();
});
$('delete-tasks').addEventListener('click', () => {
  const count = tasks.filter((task) => !task.running && task.selection.checked).length;
  if (!count) return;
  $('delete-dialog').returnValue = '';
  $('delete-description').textContent = '删除这 ' + count + ' 条创作记录及本站留存的图片？此操作不可撤销。';
  $('delete-dialog').showModal();
});
$('delete-dialog').addEventListener('close', async () => {
  if ($('delete-dialog').returnValue !== 'delete' || !key) return;
  const currentKey = key;
  const selected = tasks.filter((task) => !task.running && task.selection.checked);
  $('history-note').textContent = '';
  try {
    for (let start = 0; start < selected.length; start += 60) {
      const batch = selected.slice(start, start + 60);
      await historyRequest('history-delete', currentKey, { records: batch.map((task) => task.record) });
      if (currentKey !== key) return;
      for (const task of batch) {
        if (!tasks.includes(task)) continue;
        removeTaskCards(task);
        tasks.splice(tasks.indexOf(task), 1);
      }
      updateTaskCount();
    }
    managingTasks = false;
    updateTaskCount();
  } catch {
    if (currentKey === key) $('history-note').textContent = '暂时无法删除所选记录，请重试。';
  }
});
$('close-details').addEventListener('click', () => taskDetails.close());
$('preview-retry').addEventListener('click', () => {
  const preview = activeDetails?.image.closest('.image-preview');
  void imageTargets.get(preview)?.retry();
});
taskDetails.addEventListener('click', (event) => {
  if (event.target.classList.contains('result-stage')) taskDetails.close();
});
taskDetails.addEventListener('close', () => {
  if (taskDetails.open) return;
  releaseDetails();
  $('preview-image').removeAttribute('src');
});
$('details-download').addEventListener('click', async (event) => {
  const details = activeDetails;
  if (!details) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await downloadResult(details);
  } catch {
    if (activeDetails === details) button.textContent = '请打开原图保存';
  } finally {
    if (activeDetails === details) updateDetails();
  }
});
$('model').addEventListener('change', syncModel);
$('quality').addEventListener('change', syncCredits);
$('prompt').addEventListener('input', syncPrompt);
document.addEventListener('paste', (event) => {
  if (!event.clipboardData) return;
  const pasted = pastedImage(event.clipboardData);
  if (!pasted) return;
  event.preventDefault();
  if ($('studio-view').hidden) switchView(false);
  toggleComposer(true);
  if (taskDetails.open) taskDetails.close();
  if (pasted.files) {
    void addReferenceFiles(pasted.files);
    return;
  }
  const links = referenceLinks();
  if (referenceFiles.length + links.length >= maxReferences) {
    $('reference-note').textContent = '参考图最多 6 张，含图片链接。';
    return;
  }
  const references = $('references');
  references.value = [...links, pasted.url].join('\n');
  references.closest('details').open = true;
  $('reference-note').textContent = '';
  updateReferences();
}, { capture: true });
$('add-reference').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const files = [...fileInput.files];
  fileInput.value = '';
  addReferenceFiles(files);
});
$('references').addEventListener('input', updateReferences);
document.addEventListener('dragover', (event) => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  const inside = composer.contains(event.target);
  composer.toggleAttribute('data-dragging', inside);
  event.dataTransfer.dropEffect = inside ? 'copy' : 'none';
});
document.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget || !composer.contains(event.relatedTarget)) composer.removeAttribute('data-dragging');
});
document.addEventListener('drop', (event) => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  composer.removeAttribute('data-dragging');
  if (composer.contains(event.target)) addReferenceFiles([...event.dataTransfer.files]);
});
$('open-key').addEventListener('click', () => openKey());
$('show-studio').addEventListener('click', () => switchView(false));
$('show-dashboard').addEventListener('click', () => switchView(true));
window.addEventListener('storage', (event) => {
  if (event.storageArea !== localStorage || (event.key !== keyStorage && event.key !== null)) return;
  setKey(event.newValue || '', false);
  if (!key) switchView(false);
});
$('balance-refresh').addEventListener('click', () => withKey(refreshBalance));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshBalance();
});
setInterval(() => {
  if (!document.hidden) refreshBalance();
}, 20000);
$('close-key').addEventListener('click', () => $('key-dialog').close());
$('clear-key').addEventListener('click', () => {
  setKey('');
  switchView(false);
  $('key-dialog').close();
});
$('key-dialog').addEventListener('close', () => {
  afterKey = undefined;
  $('api-key').value = '';
});
$('key-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const value = $('api-key').value.trim().replace(/^Bearer\s+/i, '');
  if (!/^[!-~]{1,512}$/.test(value)) {
    $('api-key').setCustomValidity('请输入有效的 API Key。');
    $('api-key').reportValidity();
    return;
  }
  const callback = afterKey;
  setKey(value);
  $('key-dialog').close();
  callback?.();
});
$('api-key').addEventListener('input', () => $('api-key').setCustomValidity(''));
try {
  const savedKey = localStorage.getItem(keyStorage);
  if (savedKey && /^[!-~]{1,512}$/.test(savedKey)) setKey(savedKey, false);
} catch {
  $('key-storage-status').textContent = '浏览器无法读取本地存储，刷新后可能需要重新设置 Key。';
}
composer.addEventListener('submit', (event) => {
  event.preventDefault();
  if (preparingReferences) return;
  $('form-note').textContent = '';
  const input = {
    model: $('model').value,
    prompt: $('prompt').value,
    ratio: $('ratio').value,
    size: $('size').value,
    quality: $('quality').value,
    references: referenceLinks(),
    referenceFiles: referenceFiles.map((reference) => reference.data),
  };
  try {
    if (input.references.length + input.referenceFiles.length > maxReferences) throw new Error('参考图最多 6 张，含图片链接。');
    generationRequest(input);
    withKey(() => submit(input, key));
  } catch (error) {
    $('form-note').textContent = error.message;
  }
});
