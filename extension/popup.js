// Popup: elenco dei media rilevati, immagini della pagina e download in corso.
import { formatBytes, formatDuration, hostOf, extOf, fileNameOf, getSettings, sanitizeFilename, qualityLabel } from './lib/util.js';
import { createNet } from './lib/engine.js';
import { previewSource, grabFrame } from './lib/preview.js';
import { metaKindLabel } from './lib/meta.js';
import { t, localizePage } from './lib/i18n.js';

const ACTIVE = new Set(['starting', 'running', 'recording', 'processing', 'saving']);
const ICONS = {
  film: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z"/></svg>',
  audio: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
  download: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14"/></svg>',
  open: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/></svg>',
};

const $ = (s) => document.querySelector(s);

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

function icon(name) {
  const tpl = document.createElement('template');
  tpl.innerHTML = ICONS[name];
  return tpl.content.firstChild;
}

const state = {
  tab: null,
  tabId: null,
  items: [],
  page: {},
  jobs: [],
  settings: null,
  selected: {},
  images: [],
  imgSel: new Set(),
  imgMeta: new Map(),
  imgMin: 100,
  imgType: 'all',
  scanning: false,
  scanError: '',
  native: {},
  speeds: {},
};
let cards = new Map();
let tiles = new Map();
let jobEls = new Map();

// ------------------------------------------------------------------ utilità UI

let toastTimer = null;
function toast(text, isError = false) {
  const box = $('#toast');
  box.textContent = text;
  box.classList.toggle('error', isError);
  box.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('show'), isError ? 4500 : 2200);
}

async function send(msg) {
  try {
    return await chrome.runtime.sendMessage({ target: 'bg', ...msg });
  } catch (e) {
    return { ok: false, error: e && e.message };
  }
}

function selectTab(name) {
  for (const b of document.querySelectorAll('.tab')) {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  }
  for (const p of document.querySelectorAll('.panel')) p.classList.toggle('active', p.id === `panel-${name}`);
}

function pageSupported() {
  return !!(state.tab && /^(https?|file):/i.test(state.tab.url || ''));
}

function renderHeader() {
  const title = state.page.title || (state.tab && state.tab.title) || 'Media Downloader';
  $('#pageTitle').textContent = title;
  $('#pageTitle').title = title;
  $('#pageHost').textContent = state.tab ? (hostOf(state.tab.url) || state.tab.url || '') : '';
}

// ------------------------------------------------------------------ video e audio

function itemTitle(it) {
  if (it.streamType === 'meta') {
    if (it.title) return it.title;
    const kind = metaKindLabel(it.metaKind);
    return it.platformName ? t('metaKindOnPlatform', kind, it.platformName) : kind;
  }
  return it.title || state.page.title || (state.tab && state.tab.title) || fileNameOf(it.url) || hostOf(it.url);
}

function typeBadge(it) {
  if (it.streamType === 'hls') return 'HLS';
  if (it.streamType === 'dash') return 'DASH';
  return (it.ext || extOf(it.url) || (it.kind === 'audio' ? 'audio' : 'video')).toUpperCase();
}

function variantText(v) {
  return `${v.label}${v.size ? ` · ~${formatBytes(v.size)}` : ''}`;
}

function sourceText(it) {
  const key = { script: 'srcScript', link: 'srcLink', meta: 'srcMeta', 'json-ld': 'srcMeta' }[it.source];
  return key ? t(key) : '';
}

function thumbBox(it) {
  const src = it.thumb || it.preview || '';
  const w = it.previewWidth || it.width || 0;
  const hh = it.previewHeight || it.height || 0;
  const portrait = w && hh ? hh > w * 1.1 : (it.streamType === 'meta' && it.metaKind === 'reel');
  const box = h('div', { class: `thumb${portrait ? ' portrait' : ''}${!src && needsPreview(it) ? ' pending' : ''}` });
  if (src) {
    const img = h('img', { src, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => {
      img.remove();
      box.prepend(icon(it.kind === 'audio' ? 'audio' : 'film'));
    }, { once: true });
    box.append(img);
  } else {
    box.append(icon(it.kind === 'audio' ? 'audio' : 'film'));
  }
  if (it.duration) box.append(h('span', { class: 'dur', text: formatDuration(it.duration) }));
  return box;
}

function mediaCard(it) {
  const variants = it.variants || [];
  const isMeta = it.streamType === 'meta';
  const meta = h('div', { class: 'meta' });
  if (isMeta) {
    meta.append(h('span', { class: 'badge', text: metaKindLabel(it.metaKind).toLocaleUpperCase(), title: it.platformName || '' }));
    if (it.author) meta.append(h('span', { class: 'author', text: it.platform === 'facebook' ? it.author : `@${it.author}` }));
    else if (it.platformName) meta.append(h('span', { text: it.platformName }));
  } else {
    meta.append(h('span', { class: 'badge', text: typeBadge(it) }));
  }
  if (it.playing) meta.append(h('span', { class: 'badge playing', text: t('badgePlaying'), title: t('badgePlayingTitle') }));
  if (it.downloaded) meta.append(h('span', { class: 'badge ok', text: t('badgeDownloaded'), title: t('badgeDownloadedTitle') }));
  if (it.live) meta.append(h('span', { class: 'badge live', text: t('badgeLive') }));
  if (it.drm) meta.append(h('span', { class: 'badge drm', text: 'DRM', title: t('badgeDrmTitle') }));
  if (it.kind === 'audio' && it.streamType === 'file') meta.append(h('span', { text: t('kindAudio') }));
  const q = it.label || qualityLabel(it.width, it.height);
  if (q && it.streamType === 'file') meta.append(h('span', { text: q }));
  if (!isMeta && it.streamType !== 'file' && variants.length > 1) {
    const nVideo = variants.filter((v) => v.kind === 'video').length;
    if (nVideo > 1) meta.append(h('span', { text: t('qualitiesCount', nVideo) }));
  }
  const sizeEl = h('span');
  meta.append(sizeEl);
  if (!isMeta) meta.append(h('span', { class: 'host', text: hostOf(it.url), title: it.url }));
  const src = sourceText(it);
  if (src && !isMeta) meta.append(h('span', { text: src }));

  const actions = h('div', { class: 'actions' });
  let sel = null;
  if (variants.length) {
    sel = h('select', { 'aria-label': t('quality') });
    for (const v of variants) sel.append(h('option', { value: v.id, title: v.detail || '', text: variantText(v) }));
    const def = state.selected[it.id] && variants.some((v) => v.id === state.selected[it.id])
      ? state.selected[it.id]
      : (variants.find((v) => v.kind === 'video') || variants[0]).id;
    sel.value = def;
    sel.disabled = variants.length < 2;
    sel.addEventListener('change', () => {
      state.selected[it.id] = sel.value;
      updateSize();
    });
    actions.append(sel);
  } else {
    actions.append(h('span', { class: 'meta', style: 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', text: it.filename || fileNameOf(it.url), title: it.url }));
  }
  const btn = h('button', { class: 'btn primary', text: it.live ? t('btnRecord') : t('btnDownload') });
  if (it.drm) {
    btn.disabled = true;
    btn.title = t('drmContent');
  } else if (it.live && it.streamType === 'dash') {
    btn.disabled = true;
    btn.title = t('dashLiveUnsupported');
  }
  btn.addEventListener('click', () => startDownload(it, sel ? sel.value : null, btn));
  actions.append(btn);
  if (isMeta && it.permalink) {
    const open = h('button', { class: 'icon-btn btn-copy', title: t('openPostTitle'), 'aria-label': t('openPost') }, icon('open'));
    open.addEventListener('click', () => {
      chrome.tabs.create({ url: it.permalink, openerTabId: state.tabId >= 0 ? state.tabId : undefined }).catch(() => {});
    });
    actions.append(open);
  }
  const copyUrl = isMeta && it.permalink ? it.permalink : it.url;
  const copyLabel = isMeta && it.permalink ? t('copyPostLink') : t('copyUrl');
  const copy = h('button', { class: 'icon-btn btn-copy', title: copyLabel, 'aria-label': copyLabel }, icon('copy'));
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(copyUrl);
      toast(t('toastCopied'));
    } catch {
      toast(t('toastCopyFailed'), true);
    }
  });
  actions.append(copy);

  function updateSize() {
    let size = it.size;
    if (sel) {
      const v = variants.find((x) => x.id === sel.value);
      size = v && v.size ? v.size : 0;
      sel.title = v ? v.detail || '' : '';
    }
    sizeEl.textContent = size ? `${sel ? '~' : ''}${formatBytes(size)}` : '';
    sizeEl.hidden = !size;
  }
  updateSize();

  const title = itemTitle(it);
  const card = h('div', { class: `card${it.playing ? ' playing' : ''}` },
    thumbBox(it),
    h('div', { class: 'card-body' }, h('div', { class: 'card-title', title: it.caption || title, text: title }), meta, actions));
  if (needsPreview(it)) watchPreview(card, it);
  return card;
}

async function startDownload(it, variantId, btn) {
  btn.disabled = true;
  const r = await send({ type: 'download', tabId: state.tabId, itemId: it.id, variantId });
  btn.disabled = false;
  if (r && r.ok) {
    toast(it.live ? t('toastRecording') : t('toastDownloadStarted'));
    selectTab('jobs');
  } else {
    toast((r && r.error) || t('toastDownloadFailed'), true);
  }
}

// ------------------------------------------------------------------ anteprime (solo schede visibili)

const previews = { queue: [], busy: 0, requested: new Set() };
let previewObserver = null;

function needsPreview(it) {
  return !!it && !it.thumb && !it.preview && !it.previewFailed && it.kind === 'video' && !it.drm && !it.live
    && !previews.requested.has(it.id) && pageSupported();
}

function watchPreview(card, it) {
  if (!previewObserver) {
    previewObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        previewObserver.unobserve(e.target);
        queuePreview(e.target.dataset.itemId);
      }
    }, { root: $('#mediaList'), rootMargin: '150px' });
  }
  card.dataset.itemId = it.id;
  previewObserver.observe(card);
}

function queuePreview(id) {
  if (!id || previews.requested.has(id)) return;
  previews.requested.add(id);
  previews.queue.push(id);
  pumpPreviews();
}

function pumpPreviews() {
  while (previews.busy < 2 && previews.queue.length) {
    const id = previews.queue.shift();
    previews.busy++;
    makePreview(id).finally(() => {
      previews.busy--;
      pumpPreviews();
    });
  }
}

async function makePreview(id) {
  const begin = await send({ type: 'preview-begin', tabId: state.tabId, itemId: id });
  if (!begin || !begin.ok) return;
  let result = null;
  let error = '';
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new DOMException('timeout', 'AbortError')), 30000);
  try {
    const net = createNet({
      signal: ac.signal,
      ensureHosts: (hosts) => send({ type: 'preview-hosts', tabId: state.tabId, itemId: id, hosts }),
    });
    const blob = await previewSource(begin.item, net);
    if (blob) result = await grabFrame(blob, { seek: 1, maxSide: 200 });
    else error = 'unsupported format';
  } catch (e) {
    error = (e && e.message) || 'error';
  } finally {
    clearTimeout(timer);
  }
  await send({ type: 'preview-end', tabId: state.tabId, itemId: id, result, error });
}

// ------------------------------------------------------------------ elenco (ordine stabile mentre il popup è aperto)

let order = [];

function stableOrder(items) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const known = new Set(order);
  const fresh = items.filter((i) => !known.has(i.id)).map((i) => i.id);
  order = [...fresh, ...order.filter((id) => byId.has(id))];
  return order.map((id) => byId.get(id));
}

const CARD_FIELDS = ['title', 'caption', 'author', 'size', 'duration', 'width', 'height', 'thumb', 'preview', 'previewFailed', 'live', 'drm', 'variants', 'ext', 'label', 'source', 'playing', 'downloaded', 'permalink', 'metaKind'];

function renderMedia() {
  const list = $('#mediaList');
  const items = stableOrder(state.items);
  $('#cntMedia').textContent = String(items.length);
  const empty = $('#mediaEmpty');
  empty.hidden = items.length > 0;
  if (!pageSupported()) {
    empty.querySelector('.empty-title').textContent = t('pageUnsupportedTitle');
    empty.querySelector('p:last-child').textContent = t('pageUnsupportedText');
  }
  const next = new Map();
  const els = [];
  for (const it of items) {
    const key = JSON.stringify([...CARD_FIELDS.map((f) => it[f]), state.page.title]);
    let entry = cards.get(it.id);
    if (!entry || entry.key !== key) entry = { key, el: mediaCard(it) };
    next.set(it.id, entry);
    els.push(entry.el);
  }
  cards = next;
  const same = els.length === list.children.length && els.every((el, i) => list.children[i] === el);
  if (!same) {
    // Se l'utente ha già scorso l'elenco, le nuove voci in cima non devono spostare quelle che sta guardando
    const top = list.scrollTop;
    const before = list.scrollHeight;
    list.replaceChildren(...els);
    if (top > 0) list.scrollTop = top + (list.scrollHeight - before);
  }
}

// ------------------------------------------------------------------ immagini

function imgExt(img) {
  if (img.url.startsWith('data:')) {
    const m = /^data:image\/([a-z0-9.+-]+)/i.exec(img.url);
    return m ? m[1].toLowerCase().replace('jpeg', 'jpg').replace('svg+xml', 'svg') : '';
  }
  const e = extOf(img.url);
  return e === 'jpeg' || e === 'jfif' ? 'jpg' : e;
}

function imgDims(img) {
  const m = state.imgMeta.get(img.url);
  return { w: (m && m.w) || img.w || 0, h: (m && m.h) || img.h || 0 };
}

function visibleImages() {
  return state.images.filter((img) => {
    const { w, h: hh } = imgDims(img);
    const known = w && hh ? Math.min(w, hh) : w;
    if (known && known < state.imgMin) return false;
    if (state.imgType === 'all') return true;
    const e = imgExt(img);
    if (state.imgType === 'other') return !['jpg', 'png', 'webp', 'gif', 'svg', 'avif'].includes(e);
    return e === state.imgType;
  });
}

function dimsText(img) {
  const { w, h: hh } = imgDims(img);
  const e = imgExt(img).toUpperCase();
  return [w && hh ? `${w}×${hh}` : (w ? `${w}px` : ''), e].filter(Boolean).join(' · ');
}

function imageTile(img) {
  const dims = h('span', { class: 'dims', text: dimsText(img) });
  const el = h('img', { src: img.url, alt: img.alt || '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' });
  const tile = h('div', { class: 'tile', tabindex: '0', role: 'checkbox', 'aria-checked': 'false', title: img.alt || fileNameOf(img.url) || t('imgImage') });
  el.addEventListener('load', () => {
    if (!el.naturalWidth) return;
    const before = imgDims(img);
    state.imgMeta.set(img.url, { w: el.naturalWidth, h: el.naturalHeight });
    dims.textContent = dimsText(img);
    if (!before.w || !before.h) scheduleImages();
  }, { once: true });
  el.addEventListener('error', () => tile.classList.add('broken'), { once: true });
  const dl = h('button', { class: 'tile-dl', title: t('imgDownloadOne'), 'aria-label': t('imgDownloadOne') }, icon('download'));
  dl.addEventListener('click', (e) => {
    e.stopPropagation();
    downloadImages([img], false);
  });
  const toggle = () => {
    if (state.imgSel.has(img.url)) state.imgSel.delete(img.url);
    else state.imgSel.add(img.url);
    updateSelection();
  };
  tile.addEventListener('click', toggle);
  tile.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      toggle();
    }
  });
  tile.append(el, h('span', { class: 'tick' }), dims, dl);
  return tile;
}

let imagesTimer = null;
function scheduleImages() {
  clearTimeout(imagesTimer);
  imagesTimer = setTimeout(renderImages, 250);
}

function updateSelection() {
  const vis = visibleImages();
  const visSet = new Set(vis.map((i) => i.url));
  for (const u of [...state.imgSel]) if (!visSet.has(u)) state.imgSel.delete(u);
  for (const [url, el] of tiles) {
    const on = state.imgSel.has(url);
    el.classList.toggle('selected', on);
    el.setAttribute('aria-checked', String(on));
  }
  const n = state.imgSel.size;
  const btn = $('#imgDownload');
  btn.disabled = n === 0;
  btn.textContent = n === 0 ? t('btnDownload') : (n === 1 ? t('dlImagesOne') : t('dlImagesMany', n));
  const all = $('#imgAll');
  all.checked = vis.length > 0 && n === vis.length;
  all.indeterminate = n > 0 && n < vis.length;
}

function renderImages() {
  const grid = $('#imageGrid');
  const vis = visibleImages();
  $('#cntImages').textContent = String(vis.length);
  const empty = $('#imagesEmpty');
  if (state.scanning && !state.images.length) {
    empty.hidden = false;
    $('#imagesEmptyTitle').textContent = t('imgScanning');
    $('#imagesEmptyText').textContent = '';
  } else if (state.scanError) {
    empty.hidden = false;
    $('#imagesEmptyTitle').textContent = t('pageUnsupportedTitle');
    $('#imagesEmptyText').textContent = state.scanError;
  } else {
    empty.hidden = vis.length > 0;
    $('#imagesEmptyTitle').textContent = state.images.length ? t('imgFilteredTitle') : t('imgNoneTitle');
    $('#imagesEmptyText').textContent = state.images.length ? t('imgFilteredText') : t('imgScrollHint');
  }
  const next = new Map();
  const els = [];
  for (const img of vis.slice(0, 900)) {
    const el = tiles.get(img.url) || imageTile(img);
    next.set(img.url, el);
    els.push(el);
  }
  tiles = next;
  const same = els.length === grid.children.length && els.every((el, i) => grid.children[i] === el);
  if (!same) grid.replaceChildren(...els);
  $('#imgActions').hidden = !state.images.length;
  updateSelection();
}

async function downloadImages(list, useFolder) {
  if (!list.length) return;
  const folder = useFolder && list.length > 1
    ? sanitizeFilename(state.page.title || (state.tab && state.tab.title) || hostOf(state.tab && state.tab.url) || t('folderImages'), { maxLength: 60 })
    : '';
  const r = await send({ type: 'download-images', tabId: state.tabId, images: list.map((i) => ({ url: i.url })), folder });
  if (r && r.ok) toast(list.length > 1 ? t('toastImagesMany', list.length) : t('toastDownloadStarted'));
  else toast((r && r.error) || t('toastImagesFailed'), true);
}

async function runScan() {
  const res = await chrome.scripting.executeScript({
    target: { tabId: state.tabId, allFrames: true },
    func: (o) => (typeof window.__mdScan === 'function' ? window.__mdScan(o) : null),
    args: [{ images: true }],
  });
  return res.map((r) => r && r.result);
}

async function scanPage() {
  if (!pageSupported()) {
    state.scanError = t('scanInternalPage');
    renderImages();
    return;
  }
  state.scanning = true;
  state.scanError = '';
  $('#btnRescan').classList.add('spinning');
  renderImages();
  try {
    let results = await runScan();
    if (!results.some(Boolean)) {
      await chrome.scripting.executeScript({ target: { tabId: state.tabId, allFrames: true }, files: ['content.js'] }).catch(() => {});
      results = await runScan();
    }
    const map = new Map();
    for (const r of results) {
      if (!r || !r.images) continue;
      for (const img of r.images) {
        const prev = map.get(img.url);
        if (!prev || img.w * img.h > prev.w * prev.h) map.set(img.url, img);
      }
    }
    const list = [...map.values()];
    // Prima le immagini più grandi (dimensioni note), poi le altre nell'ordine della pagina
    const area = (i) => (i.w && i.h ? i.w * i.h : (i.w ? i.w * i.w * 0.6 : 0));
    state.images = list.map((img, i) => ({ img, i })).sort((a, b) => (area(b.img) - area(a.img)) || (a.i - b.i)).map((x) => x.img);
  } catch (e) {
    state.scanError = (e && e.message) || t('scanFailed');
  }
  state.scanning = false;
  $('#btnRescan').classList.remove('spinning');
  renderImages();
}

// ------------------------------------------------------------------ download

function speedOf(id, bytes) {
  const now = Date.now();
  const s = state.speeds[id] || (state.speeds[id] = []);
  if (!s.length || s[s.length - 1].b !== bytes) s.push({ t: now, b: bytes });
  while (s.length > 2 && now - s[0].t > 6000) s.shift();
  if (s.length < 2 || now - s[s.length - 1].t > 4000) return '';
  const dt = (s[s.length - 1].t - s[0].t) / 1000;
  const db = s[s.length - 1].b - s[0].b;
  return dt > 0.5 && db > 0 ? `${formatBytes(db / dt)}/s` : '';
}

function jobStatus(j) {
  const p = j.progress || {};
  const nat = state.native[j.id];
  switch (j.status) {
    case 'starting':
      return { text: t('stStarting'), pct: null };
    case 'running':
      if (j.type === 'stream') {
        const pct = p.total ? Math.min(100, (p.done / p.total) * 100) : null;
        return { text: [t('stSegments', p.done || 0, p.total || '…'), formatBytes(p.bytes), speedOf(j.id, p.bytes || 0)].filter(Boolean).join(' · '), pct };
      }
      if (nat) {
        const pct = nat.total ? Math.min(100, (nat.received / nat.total) * 100) : null;
        return {
          text: [
            j.type === 'images' ? t('stFiles', nat.done, nat.count) : '',
            nat.total ? t('stBytesOf', formatBytes(nat.received) || '0 B', formatBytes(nat.total)) : formatBytes(nat.received),
            speedOf(j.id, nat.received),
          ].filter(Boolean).join(' · ') || t('stDownloading'),
          pct,
        };
      }
      return { text: t('stDownloading'), pct: null };
    case 'recording':
      return {
        text: t('stRecording', formatDuration(p.seconds) || '0:00', formatBytes(p.bytes) || '0 B') + (j.stopping ? ` · ${t('stClosing')}` : ''),
        pct: null,
        rec: true,
      };
    case 'processing':
      return { text: t('stMerging'), pct: null };
    case 'saving':
      return { text: t('stSaving'), pct: 100 };
    case 'done':
      return { text: t('stDone') + (j.fileName ? ` · ${j.fileName}` : ''), pct: 100 };
    case 'error':
      return { text: j.error || t('stError'), pct: 100 };
    case 'cancelled':
      return { text: t('stCancelled'), pct: 100 };
    default:
      return { text: j.status, pct: null };
  }
}

function jobAction(id, action) {
  return send({ type: 'job-action', jobId: id, action });
}

function jobButtons(j) {
  const btns = [];
  const b = (text, cls, action) => {
    const el = h('button', { class: `btn small ${cls}`, text });
    el.addEventListener('click', async () => {
      el.disabled = true;
      await jobAction(j.id, action);
      el.disabled = false;
    });
    btns.push(el);
  };
  if (j.status === 'recording') b(t('btnStopSave'), 'primary', 'stop');
  if (ACTIVE.has(j.status)) b(t('btnCancel'), 'danger', 'cancel');
  if (j.status === 'done') b(t('btnShowInFolder'), '', 'show');
  if (j.status === 'error' && j.type === 'stream') b(t('btnRetry'), '', 'retry');
  if (!ACTIVE.has(j.status)) b(t('btnRemove'), '', 'remove');
  return btns;
}

function jobView(j) {
  const titleEl = h('div', { class: 'job-title' });
  const label = h('span', { class: 'badge' });
  const fill = h('div');
  const bar = h('div', { class: 'bar' }, fill);
  const status = h('div', { class: 'job-status' });
  const warn = h('div', { class: 'job-warn' });
  const actions = h('div', { class: 'job-actions' });
  const el = h('div', { class: 'job' }, h('div', { class: 'job-head' }, titleEl, label), bar, status, warn, actions);
  return { el, titleEl, label, fill, bar, status, warn, actions, statusKey: '' };
}

function renderJobs() {
  const list = $('#jobList');
  const jobs = state.jobs;
  const active = jobs.filter((j) => ACTIVE.has(j.status)).length;
  $('#cntJobs').textContent = String(active || jobs.length);
  $('#jobsEmpty').hidden = jobs.length > 0;
  $('#jobsActions').hidden = !jobs.some((j) => !ACTIVE.has(j.status));
  const next = new Map();
  const els = [];
  for (const j of jobs) {
    const v = jobEls.get(j.id) || jobView(j);
    v.titleEl.textContent = j.title || j.fileName || t('jobUntitled');
    v.titleEl.title = j.title || '';
    v.label.textContent = j.label || '';
    v.label.hidden = !j.label;
    const st = jobStatus(j);
    v.el.className = `job ${j.status}`;
    v.status.textContent = st.text;
    v.status.title = st.text;
    v.bar.classList.toggle('indeterminate', st.pct === null);
    v.fill.style.width = st.pct === null ? '' : `${st.pct}%`;
    const warnings = (j.warnings || []).join(' · ');
    v.warn.textContent = warnings;
    v.warn.hidden = !warnings || j.status !== 'done';
    const key = `${j.status}|${j.type}|${!!j.stopping}`;
    if (v.statusKey !== key) {
      v.actions.replaceChildren(...jobButtons(j));
      v.statusKey = key;
    }
    next.set(j.id, v);
    els.push(v.el);
  }
  jobEls = next;
  const same = els.length === list.children.length && els.every((el, i) => list.children[i] === el);
  if (!same) list.replaceChildren(...els);
}

async function pollNative() {
  const act = state.jobs.filter((j) => (j.type === 'native' || j.type === 'images') && ACTIVE.has(j.status) && j.downloadIds && j.downloadIds.length);
  if (!act.length) return;
  for (const j of act) {
    let received = 0;
    let total = 0;
    let done = 0;
    for (const id of j.downloadIds) {
      try {
        const [d] = await chrome.downloads.search({ id });
        if (!d) continue;
        received += d.bytesReceived || 0;
        total += d.totalBytes > 0 ? d.totalBytes : 0;
        if (d.state === 'complete') done++;
      } catch { /* ignora */ }
    }
    state.native[j.id] = { received, total, done, count: j.downloadIds.length };
  }
  renderJobs();
}

// ------------------------------------------------------------------ avvio

function connect() {
  const port = chrome.runtime.connect({ name: 'popup' });
  port.onMessage.addListener((msg) => {
    if ((msg.type === 'state' || msg.type === 'items') && msg.tabId === state.tabId) {
      state.items = msg.items || [];
      state.page = msg.page || state.page;
      renderHeader();
      renderMedia();
    }
    if (msg.type === 'state' || msg.type === 'jobs') {
      state.jobs = msg.jobs || [];
      renderJobs();
    }
  });
  port.onDisconnect.addListener(() => setTimeout(connect, 300));
  port.postMessage({ type: 'subscribe', tabId: state.tabId });
}

function bindUi() {
  for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => selectTab(b.dataset.tab));
  $('#btnOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('#btnRescan').addEventListener('click', () => scanPage());
  const min = $('#imgMin');
  const near = [0, 50, 100, 200, 400, 800].reduce((a, v) => (Math.abs(v - state.imgMin) < Math.abs(a - state.imgMin) ? v : a), 100);
  state.imgMin = near;
  min.value = String(near);
  min.addEventListener('change', () => {
    state.imgMin = Number(min.value) || 0;
    renderImages();
  });
  $('#imgType').addEventListener('change', (e) => {
    state.imgType = e.target.value;
    renderImages();
  });
  $('#imgAll').addEventListener('change', (e) => {
    const vis = visibleImages();
    if (e.target.checked) for (const i of vis) state.imgSel.add(i.url);
    else state.imgSel.clear();
    updateSelection();
  });
  $('#imgDownload').addEventListener('click', () => {
    const sel = state.images.filter((i) => state.imgSel.has(i.url));
    downloadImages(sel, $('#imgFolder').checked);
  });
  $('#jobsClear').addEventListener('click', () => jobAction(null, 'clear-finished'));
}

async function init() {
  localizePage();
  state.settings = await getSettings();
  state.imgMin = Number(state.settings.minImageSize) || 0;
  const qs = new URLSearchParams(location.search);
  let tab = null;
  if (qs.has('tabId')) tab = await chrome.tabs.get(Number(qs.get('tabId'))).catch(() => null);
  if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state.tab = tab || null;
  state.tabId = tab ? tab.id : -1;
  renderHeader();
  bindUi();
  renderMedia();
  renderJobs();
  connect();
  scanPage();
  setInterval(pollNative, 1000);
  setInterval(() => { if (state.jobs.some((j) => ACTIVE.has(j.status))) renderJobs(); }, 1000);
}

init();
