// Service worker: rileva i media (rete + pagina), gestisce i download e le regole sugli header.
import {
  DEFAULT_SETTINGS, getSettings, hashString, normalizeMediaUrl, extOf, fileNameOf, hostOf, originOf,
  parseIgnoreList, qualityLabel, codecName, formatBitrate, isAudioOnlyCodecs, buildDownloadPath, splitExt,
  mimeToExt, cleanMime, randomId, IMAGE_EXTS, sanitizeFilename,
} from './lib/util.js';
import { classifyResponse, sizeFromHeaders, dispositionFilename, urlShape } from './lib/detect.js';
import { parseM3U8, isM3U8, pickRendition } from './lib/hls.js';
import { parseMPD, isMPD, pickAudioFor } from './lib/dash.js';
import {
  isMetaCdnUrl, metaPlatformFor, decodeEfg, tagInfo, pathKey, itemFromPost, variantsFromNetwork,
  variantUrls, metaBaseName, downloadedKeys, PLATFORM_NAMES,
} from './lib/meta.js';
import { t, fail, localize } from './lib/i18n.js';

const REQUEST_TYPES = ['main_frame', 'sub_frame', 'xmlhttprequest', 'media', 'object', 'other'];
const HEADER_TTL = 10 * 60 * 1000;
// Header della richiesta originale da riprodurre (come Video DownloadHelper)
const REPLAY_HEADERS = /^(referer|origin|cookie|authorization|accept|accept-language|x-[\w-]+)$/i;
const ACTIVE = new Set(['starting', 'running', 'recording', 'processing', 'saving']);
const MEDIA_LINK_EXTS = ['mp4', 'm4v', 'webm', 'mkv', 'mov', 'mp3', 'm4a', 'ogg', 'oga', 'opus', 'wav', 'flac', 'm3u8', 'mpd'];

// ------------------------------------------------------------------ stato

let settings = { ...DEFAULT_SETTINGS };
let ignore = parseIgnoreList(settings.ignoreList);
const tabs = new Map();
const jobs = new Map();
let downloadsMap = {};
let ruleState = { next: 1, rules: {} };
const pendingRules = new Map();
let extRulesUnsupported = false;
const reqHeaders = new Map();
const ports = new Set();
const manifestBusy = new Set();
let downloadedSet = new Set();

const ready = init();

async function init() {
  try { settings = await getSettings(); } catch { /* valori predefiniti */ }
  ignore = parseIgnoreList(settings.ignoreList);
  try {
    const { downloaded } = await chrome.storage.local.get('downloaded');
    if (Array.isArray(downloaded)) downloadedSet = new Set(downloaded);
  } catch { /* nessun elenco */ }
  try {
    const all = await chrome.storage.session.get(null);
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith('tab:')) tabs.set(Number(k.slice(4)), { ...newTab(Number(k.slice(4))), ...v });
      else if (k === 'jobs' && Array.isArray(v)) for (const j of v) jobs.set(j.id, j);
      else if (k === 'downloads' && v) downloadsMap = v;
      else if (k === 'rules' && v) ruleState = v;
    }
  } catch (e) {
    console.warn('Media Downloader: session state not readable', e);
  }
  await recoverJobs();
  await cleanupRules();
  chrome.action.setBadgeBackgroundColor({ color: '#2563eb' }).catch(() => {});
  if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ color: '#ffffff' }).catch(() => {});
}

function newTab(id) {
  return {
    id, items: {}, pageUrl: '', pageTitle: '', thumb: '', navAt: 0,
    knownChildren: [], seenManifests: [], manifestOrigins: {}, shapes: {},
    metaPaths: {}, metaAssets: {}, playing: null,
  };
}

function getTab(id) {
  let t = tabs.get(id);
  if (!t) {
    t = newTab(id);
    tabs.set(id, t);
  }
  return t;
}

const saveTimers = new Map();
function saveTab(id) {
  clearTimeout(saveTimers.get(id));
  saveTimers.set(id, setTimeout(() => {
    saveTimers.delete(id);
    const t = tabs.get(id);
    if (t) chrome.storage.session.set({ [`tab:${id}`]: t }).catch((e) => console.warn('Media Downloader: save failed', e));
  }, 300));
}

let jobsTimer = null;
function saveJobs() {
  clearTimeout(jobsTimer);
  jobsTimer = setTimeout(() => {
    chrome.storage.session.set({ jobs: [...jobs.values()], downloads: downloadsMap }).catch(() => {});
  }, 300);
}

function persistRules() {
  chrome.storage.session.set({ rules: ruleState }).catch(() => {});
}

// ------------------------------------------------------------------ notifiche al popup

const notifyTimers = new Map();
function notifyTab(tabId) {
  updateBadge(tabId);
  if (notifyTimers.has(tabId)) return;
  notifyTimers.set(tabId, setTimeout(() => {
    notifyTimers.delete(tabId);
    for (const p of ports) {
      if (p.tabId !== tabId) continue;
      try { p.port.postMessage({ type: 'items', tabId, items: listItems(tabId), page: pageInfo(tabId) }); } catch { /* popup chiuso */ }
    }
  }, 120));
}

let jobsNotifyTimer = null;
function notifyJobs() {
  if (jobsNotifyTimer) return;
  jobsNotifyTimer = setTimeout(() => {
    jobsNotifyTimer = null;
    const list = jobList();
    for (const p of ports) {
      try { p.port.postMessage({ type: 'jobs', jobs: list }); } catch { /* popup chiuso */ }
    }
  }, 150);
}

const visibleMedia = (it) => !it.hidden && (it.kind === 'video' || it.kind === 'audio');

function updateBadge(tabId) {
  const t = tabs.get(tabId);
  const n = t ? Object.values(t.items).filter(visibleMedia).length : 0;
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
}

function isPlaying(t, it) {
  return !!(t.playing && t.playing.code && it.streamType === 'meta' && (it.code === t.playing.code || it.postId === t.playing.code));
}

function listItems(tabId) {
  const t = tabs.get(tabId);
  if (!t) return [];
  const visible = Object.values(t.items).filter(visibleMedia);
  const single = visible.length === 1;
  return visible
    .map((it) => ({ it, playing: isPlaying(t, it), seen: it.lastSeen || it.detectedAt || 0 }))
    .sort((a, b) => (b.playing - a.playing) || (b.seen - a.seen))
    .map(({ it, playing }) => {
      const { headers, net, ...rest } = it;
      return {
        ...rest,
        // La copertina della pagina vale solo se nella pagina c'è un unico video
        thumb: rest.thumb || (single && rest.streamType !== 'meta' ? t.thumb || '' : ''),
        playing,
        downloaded: downloadedKeys(it).some((k) => downloadedSet.has(k)),
      };
    });
}

let downloadedTimer = null;
function markDownloaded(keys) {
  if (!keys || !keys.length) return;
  for (const k of keys) {
    downloadedSet.delete(k);
    downloadedSet.add(k);
  }
  clearTimeout(downloadedTimer);
  downloadedTimer = setTimeout(() => {
    const list = [...downloadedSet].slice(-5000);
    downloadedSet = new Set(list);
    chrome.storage.local.set({ downloaded: list }).catch(() => {});
  }, 300);
  for (const t of tabs.values()) notifyTab(t.id);
}

function pageInfo(tabId) {
  const t = tabs.get(tabId);
  return t ? { title: t.pageTitle, url: t.pageUrl, thumb: t.thumb } : { title: '', url: '', thumb: '' };
}

function jobList() {
  return [...jobs.values()]
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(({ headers, spec, ...j }) => j);
}

// ------------------------------------------------------------------ elementi rilevati

function isIgnored(url, pageUrl) {
  if (!ignore.length) return false;
  const u = String(url || '').toLowerCase();
  const ph = hostOf(pageUrl || '').toLowerCase();
  return ignore.some((p) => u.includes(p) || (ph && ph.includes(p)));
}

function upsertItem(tabId, item) {
  const tab = getTab(tabId);
  const prev = tab.items[item.id];
  if (prev) {
    for (const [k, v] of Object.entries(item)) {
      if (v === undefined || v === null || v === '' || v === 0) continue;
      if (k === 'detectedAt') continue;
      if (k === 'source' && prev.source === 'network') continue;
      if (k === 'headers' && prev.headers && prev.headers.length && prev.source === 'network' && item.source !== 'network') continue;
      if (k === 'hidden' && !v) continue;
      prev[k] = v;
    }
    prev.lastSeen = Math.max(prev.lastSeen || prev.detectedAt || 0, item.detectedAt || 0);
  } else {
    item.lastSeen = item.lastSeen || item.detectedAt || Date.now();
    tab.items[item.id] = item;
    const ids = Object.keys(tab.items);
    if (ids.length > 150) {
      // Tiene la sessione leggera: elimina prima i segmenti nascosti, poi i più vecchi
      const old = Object.values(tab.items).sort((a, b) => (b.hidden ? 1 : 0) - (a.hidden ? 1 : 0) || a.detectedAt - b.detectedAt);
      for (const it of old.slice(0, ids.length - 150)) delete tab.items[it.id];
    }
  }
  if (!tab.pageTitle) fillTitle(tabId);
  saveTab(tabId);
  notifyTab(tabId);
}

async function fillTitle(tabId) {
  try {
    const t = await chrome.tabs.get(tabId);
    const tab = tabs.get(tabId);
    if (tab && t && t.title && !tab.pageTitle) {
      tab.pageTitle = t.title;
      if (!tab.pageUrl && t.url) tab.pageUrl = t.url;
    }
  } catch { /* scheda chiusa */ }
}

function withReferer(headers, pageUrl) {
  if (headers && headers.length) return headers;
  return pageUrl && /^https?:/i.test(pageUrl) ? [{ name: 'Referer', value: pageUrl }] : [];
}

function takeHeaders(requestId) {
  const e = reqHeaders.get(requestId);
  return e ? e.h : [];
}

function pruneHeaders() {
  const now = Date.now();
  for (const [k, v] of reqHeaders) if (now - v.t > HEADER_TTL) reqHeaders.delete(k);
  if (reqHeaders.size > 1500) {
    let excess = reqHeaders.size - 1000;
    for (const k of reqHeaders.keys()) {
      if (excess-- <= 0) break;
      reqHeaders.delete(k);
    }
  }
}

/** Sequenze di URL che differiscono per un numero progressivo = segmenti di streaming. */
function looksLikeSegments(urls) {
  if (urls.length < 4) return false;
  const nums = urls.map((u) => {
    try { return (new URL(u).pathname.match(/\d+/g) || []).map(Number); } catch { return []; }
  });
  const len = nums[0].length;
  if (!len || nums.some((n) => n.length !== len)) return false;
  for (let i = 0; i < len; i++) {
    const vals = nums.map((n) => n[i]);
    if (new Set(vals).size !== vals.length) continue;
    const sorted = [...vals].sort((a, b) => a - b);
    if (sorted[sorted.length - 1] - sorted[0] <= vals.length * 4) return true;
    const step = sorted[1] - sorted[0];
    if (step > 0 && sorted.every((v, j) => j === 0 || Math.abs(v - sorted[j - 1] - step) <= step * 0.1)) return true;
  }
  return false;
}

function handleFile(url, c, h, info) {
  const tab = getTab(info.tabId);
  if (info.time < tab.navAt && info.type !== 'main_frame') return;
  const size = sizeFromHeaders(h);
  if (size && size < (settings.minMediaSizeKB || 0) * 1024) return;
  // Come VDH: se la pagina usa HLS/DASH, i piccoli file dalla stessa origine sono segmenti
  const org = originOf(info.initiator);
  if (org && tab.manifestOrigins[org] && (!size || size < 20e6)) return;
  const nurl = normalizeMediaUrl(url);
  const shape = urlShape(nurl);
  const list = tab.shapes[shape] || (tab.shapes[shape] = []);
  if (!list.includes(nurl)) {
    list.push(nurl);
    if (list.length > 12) list.shift();
  }
  if (size > 0) {
    const name = fileNameOf(nurl);
    const id0 = hashString(nurl);
    const dup = Object.values(tab.items).find((x) => x.streamType === 'file' && x.id !== id0 && !x.hidden && x.size === size && fileNameOf(x.url) === name);
    if (dup) {
      touchItem(tab, dup.id, info.time);
      return;
    }
  }
  const segLike = (!size || size < 20e6) && looksLikeSegments(list);
  if (segLike) {
    for (const u of list) {
      const it = tab.items[hashString(u)];
      if (it && it.source === 'network') it.hidden = true;
    }
  }
  upsertItem(info.tabId, {
    id: hashString(nurl),
    kind: c.kind,
    streamType: 'file',
    url: nurl,
    mime: c.mime,
    ext: c.ext,
    size: size || 0,
    filename: dispositionFilename(h['content-disposition']) || fileNameOf(nurl),
    source: 'network',
    headers: info.headers,
    detectedAt: info.time,
    hidden: segLike,
    mainFrame: info.type === 'main_frame',
  });
}

// ------------------------------------------------------------------ Instagram / Threads / Facebook

function touchItem(tab, id, time) {
  const it = tab.items[id];
  if (!it) return;
  it.lastSeen = Math.max(it.lastSeen || it.detectedAt || 0, time || Date.now());
  saveTab(tab.id);
  notifyTab(tab.id);
}

function prunePreviews(tab) {
  const withPreview = Object.values(tab.items).filter((x) => x.preview);
  if (withPreview.length <= 80) return;
  withPreview.sort((a, b) => (a.lastSeen || a.detectedAt) - (b.lastSeen || b.detectedAt));
  for (const x of withPreview.slice(0, withPreview.length - 80)) {
    delete x.preview;
    delete x.previewFailed;
  }
}

function capItems(tab) {
  const ids = Object.keys(tab.items);
  if (ids.length <= 150) return;
  const old = Object.values(tab.items).sort((a, b) => (b.hidden ? 1 : 0) - (a.hidden ? 1 : 0) || (a.lastSeen || a.detectedAt) - (b.lastSeen || b.detectedAt));
  for (const it of old.slice(0, ids.length - 150)) delete tab.items[it.id];
  // ricostruisce gli indici dei reel
  tab.metaPaths = {};
  tab.metaAssets = {};
  for (const it of Object.values(tab.items)) {
    if (it.streamType !== 'meta') continue;
    for (const p of it.paths || []) tab.metaPaths[p] = it.id;
    for (const a of it.assetIds || []) tab.metaAssets[a] = it.id;
  }
}

/**
 * Richiesta di un file video/audio dal CDN di Meta: video, audio e qualità dello stesso reel
 * finiscono nella stessa riga (identificata da xpv_asset_id nel parametro efg).
 */
function handleMetaNetwork(url, c, h, info) {
  const tab = getTab(info.tabId);
  if (info.time < tab.navAt) return;
  const nurl = normalizeMediaUrl(url);
  const path = pathKey(nurl);
  const efg = decodeEfg(nurl);
  let id = tab.metaPaths[path] || (efg && efg.assetId ? tab.metaAssets[efg.assetId] : '');
  if (id && tab.items[id] && tab.items[id].source === 'page') {
    touchItem(tab, id, info.time);
    return;
  }
  if (!efg || !efg.assetId) {
    handleFile(url, c, h, info);
    return;
  }
  const ti = tagInfo(efg.tag);
  const isAudio = ti.audio || (!efg.tag && c.kind === 'audio');
  id = id && tab.items[id] ? id : hashString(`meta:a:${efg.assetId}`);
  let it = tab.items[id];
  if (!it) {
    const platform = metaPlatformFor(tab.pageUrl) || (/cdninstagram/i.test(hostOf(url)) ? 'instagram' : 'facebook');
    it = {
      id, kind: isAudio ? 'audio' : 'video', streamType: 'meta', platform, platformName: PLATFORM_NAMES[platform] || '',
      metaKind: 'video', title: '', assetIds: [efg.assetId], paths: [], net: { videos: {}, audio: null }, variants: [],
      source: 'network', headers: info.headers, detectedAt: info.time, lastSeen: info.time, duration: efg.duration || 0, url: nurl,
    };
    tab.items[id] = it;
    capItems(tab);
  }
  if (it.source === 'network') {
    // Con bytestart/byteend la risposta è solo un pezzo: la dimensione vale solo per richieste intere
    const partial = /[?&](bytestart|byteend)=/i.test(url) || !!h['content-range'];
    const full = partial ? 0 : sizeFromHeaders(h);
    if (!it.net) it.net = { videos: {}, audio: null };
    if (isAudio) {
      it.net.audio = { url: nurl, size: full || (it.net.audio && it.net.audio.size) || 0 };
    } else {
      const key = efg.tag || path;
      const prev = it.net.videos[key];
      it.net.videos[key] = { key: hashString(key), url: nurl, size: full || (prev && prev.size) || 0, quality: ti.quality, codec: ti.codec };
    }
    it.variants = variantsFromNetwork(it.net);
    it.kind = Object.keys(it.net.videos).length ? 'video' : 'audio';
    if (!it.paths.includes(path)) it.paths.push(path);
    if (!it.assetIds.includes(efg.assetId)) it.assetIds.push(efg.assetId);
    if (info.headers && info.headers.length) it.headers = info.headers;
    if (!it.duration && efg.duration) it.duration = efg.duration;
    if (!it.title) it.title = t('metaNetTitle', it.platformName || '', efg.assetId.slice(-6)).replace(/\s+/g, ' ').trim();
  }
  tab.metaPaths[path] = id;
  tab.metaAssets[efg.assetId] = id;
  touchItem(tab, id, info.time);
}

/** Post con video estratti dai dati della pagina: una riga per reel, con didascalia, autore e copertina. */
async function onMetaPosts(msg, sender) {
  const tabId = sender.tab && sender.tab.id;
  if (tabId === undefined || tabId < 0) return;
  await ready;
  const tab = getTab(tabId);
  if (sender.frameId === 0 && msg.page && msg.page.url) tab.pageUrl = msg.page.url;
  const referer = sender.url || tab.pageUrl;
  const now = Date.now();
  for (const post of msg.posts || []) {
    let entry = null;
    try { entry = itemFromPost(post); } catch { entry = null; }
    if (!entry) continue;
    entry.index = post.index ?? null;
    // Righe già esistenti per lo stesso reel (dalla rete, da un'altra risposta o come file generico)
    const linked = new Set();
    if (tab.items[entry.id]) linked.add(entry.id);
    for (const a of entry.assetIds) if (tab.metaAssets[a] && tab.items[tab.metaAssets[a]]) linked.add(tab.metaAssets[a]);
    for (const p of entry.paths) if (tab.metaPaths[p] && tab.items[tab.metaPaths[p]]) linked.add(tab.metaPaths[p]);
    for (const [iid, x] of Object.entries(tab.items)) {
      if (x.streamType === 'meta' && x.source === 'page' && x.platform === entry.platform && x.postId === entry.postId && (x.index ?? null) === entry.index) linked.add(iid);
      else if (x.streamType === 'file' && entry.paths.includes(pathKey(x.url))) linked.add(iid);
    }
    const olds = [...linked].map((i) => tab.items[i]).filter(Boolean);
    const keep = olds.find((x) => x.streamType === 'meta' && x.source === 'page') || olds.find((x) => x.streamType === 'meta');
    const id = keep ? keep.id : entry.id;
    const item = {
      ...entry,
      id,
      source: 'page',
      headers: (keep && keep.headers && keep.headers.length) ? keep.headers : [{ name: 'Referer', value: referer }],
      detectedAt: olds.length ? Math.min(...olds.map((x) => x.detectedAt || now)) : now,
      lastSeen: olds.length ? Math.max(...olds.map((x) => x.lastSeen || x.detectedAt || 0)) : now,
      preview: (olds.find((x) => x.preview) || {}).preview,
      previewWidth: (olds.find((x) => x.preview) || {}).previewWidth,
      previewHeight: (olds.find((x) => x.preview) || {}).previewHeight,
      thumb: entry.thumb || (keep && keep.thumb) || '',
    };
    if (!item.caption && keep && keep.caption) item.caption = keep.caption;
    for (const x of olds) delete tab.items[x.id];
    tab.items[id] = item;
    for (const a of item.assetIds) tab.metaAssets[a] = id;
    for (const p of item.paths) tab.metaPaths[p] = id;
  }
  capItems(tab);
  saveTab(tabId);
  notifyTab(tabId);
}

async function onMetaPlaying(msg, sender) {
  const tabId = sender.tab && sender.tab.id;
  if (tabId === undefined || tabId < 0) return;
  await ready;
  const tab = getTab(tabId);
  const code = String(msg.code || '');
  if (!code) return;
  tab.playing = { code, at: Date.now() };
  const it = Object.values(tab.items).find((x) => x.streamType === 'meta' && (x.code === code || x.postId === code));
  if (it) it.lastSeen = Date.now();
  saveTab(tabId);
  notifyTab(tabId);
}

function childKey(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

async function handleManifest(url, type, info, h) {
  const tab = getTab(info.tabId);
  const ck = childKey(url);
  if (tab.knownChildren.includes(ck) || tab.seenManifests.includes(url)) return;
  const busyKey = `${info.tabId} ${url}`;
  if (manifestBusy.has(busyKey)) return;
  const len = Number(h && h['content-length']) || 0;
  if (len > 20e6) return;
  manifestBusy.add(busyKey);
  try {
    tab.seenManifests.push(url);
    if (tab.seenManifests.length > 300) tab.seenManifests.splice(0, 100);
    const text = await fetchText(url, withReferer(info.headers, tab.pageUrl));
    let t = type;
    if (t === 'sniff' || (t === 'hls' && !isM3U8(text)) || (t === 'dash' && !isMPD(text))) {
      t = isM3U8(text) ? 'hls' : isMPD(text) ? 'dash' : null;
    }
    if (t === 'hls') await registerHls(url, text, info);
    else if (t === 'dash') registerDash(url, text, info);
  } catch (e) {
    console.debug('Media Downloader: manifest not read', url, e && e.message);
  } finally {
    manifestBusy.delete(busyKey);
  }
}

function labelVariants(list) {
  for (const v of list) {
    if (v.kind === 'video') {
      v.label = qualityLabel(v.width, v.height, v.frameRate) || (v.bandwidth ? formatBitrate(v.bandwidth) : t('labelVideo'));
    } else {
      const lang = v.language && !/^(und|zxx|mis)$/i.test(v.language) ? v.language : '';
      const name = v.name || lang;
      v.label = `${t('labelAudioOnly')}${name ? ` · ${name}` : ''}`;
    }
  }
  const count = {};
  for (const v of list) count[v.label] = (count[v.label] || 0) + 1;
  for (const v of list) if (count[v.label] > 1 && v.bandwidth) v.label += ` · ${formatBitrate(v.bandwidth)}`;
  for (const v of list) {
    v.detail = [
      codecName(v.codecs),
      v.kind === 'video' && v.bandwidth ? formatBitrate(v.bandwidth) : '',
      v.audioName ? t('detailAudio', v.audioName) : '',
    ].filter(Boolean).join(' · ');
  }
}

function buildHlsVariants(pl) {
  const groups = {};
  for (const m of pl.media) if (m.type === 'AUDIO') (groups[m.groupId] || (groups[m.groupId] = [])).push(m);
  const out = [];
  const seen = new Set();
  pl.variants.forEach((v, i) => {
    const key = `${v.width}x${v.height}|${v.bandwidth}|${v.codecs}`;
    if (seen.has(key)) return;
    seen.add(key);
    let audioUri = null;
    let audioName = '';
    if (v.audio && groups[v.audio]) {
      const r = pickRendition(groups[v.audio], settings.preferredAudioLang);
      if (r && r.uri) {
        audioUri = r.uri;
        audioName = r.name || r.language || '';
      }
    }
    const audioOnly = !v.width && !v.height && isAudioOnlyCodecs(v.codecs);
    out.push({
      id: `v${i}`, kind: audioOnly ? 'audio' : 'video', uri: v.uri, audioUri, audioName,
      width: v.width, height: v.height, frameRate: v.frameRate,
      bandwidth: v.averageBandwidth || v.bandwidth, codecs: v.codecs,
    });
  });
  out.sort((a, b) => ((b.kind === 'video') - (a.kind === 'video')) || (b.height - a.height) || (b.bandwidth - a.bandwidth));
  const seenA = new Set();
  pl.media.forEach((m, i) => {
    if (m.type !== 'AUDIO' || !m.uri || seenA.has(m.uri)) return;
    seenA.add(m.uri);
    out.push({ id: `a${i}`, kind: 'audio', uri: m.uri, rendition: true, language: m.language, name: m.name, bandwidth: 0, codecs: '' });
  });
  labelVariants(out);
  return out;
}

async function registerHls(url, text, info) {
  const tab = getTab(info.tabId);
  if (info.time < tab.navAt) return;
  const pl = parseM3U8(text, url);
  const org = originOf(info.initiator);
  if (org) tab.manifestOrigins[org] = Date.now();
  if (pl.type === 'master') {
    const children = [...pl.variants.map((v) => v.uri), ...pl.media.filter((m) => m.uri).map((m) => m.uri)].map(childKey);
    for (const c of children) if (!tab.knownChildren.includes(c)) tab.knownChildren.push(c);
    if (tab.knownChildren.length > 600) tab.knownChildren.splice(0, 200);
    for (const [id, it] of Object.entries(tab.items)) {
      if (it.streamType === 'hls' && children.includes(childKey(it.url))) delete tab.items[id];
    }
    const variants = buildHlsVariants(pl);
    if (!variants.length) return;
    const sig = `hls:${childKey(url)}|${variants.map((v) => v.label).join(',')}`;
    const id = hashString(sig);
    upsertItem(info.tabId, {
      id,
      kind: variants.some((v) => v.kind === 'video') ? 'video' : 'audio',
      streamType: 'hls',
      url,
      variants,
      drm: pl.drm,
      source: 'network',
      headers: info.headers,
      detectedAt: info.time,
    });
    probeHlsVariant(info.tabId, id, variants.find((v) => v.kind === 'video') || variants[0], info.headers);
  } else {
    if (tab.knownChildren.includes(childKey(url))) return;
    const audioOnly = pl.segments.length > 0 && pl.segments.every((s) => /\.(aac|mp3|ac3|ec3|m4a)(\?|$)/i.test(s.uri));
    upsertItem(info.tabId, {
      id: hashString(`hls:${url}`),
      kind: audioOnly ? 'audio' : 'video',
      streamType: 'hls',
      url,
      variants: [{ id: 'main', kind: audioOnly ? 'audio' : 'video', uri: url, label: t('labelSingleQuality'), detail: '' }],
      duration: pl.duration,
      live: !pl.endList,
      drm: pl.drm,
      encrypted: pl.encrypted,
      source: 'network',
      headers: info.headers,
      detectedAt: info.time,
    });
  }
}

async function probeHlsVariant(tabId, itemId, variant, headers) {
  if (!variant) return;
  try {
    const tab0 = tabs.get(tabId);
    const pl = parseM3U8(await fetchText(variant.uri, withReferer(headers, tab0 && tab0.pageUrl)), variant.uri);
    if (pl.type !== 'media') return;
    const item = tabs.get(tabId) && tabs.get(tabId).items[itemId];
    if (!item) return;
    item.duration = pl.duration;
    item.live = !pl.endList;
    item.drm = item.drm || pl.drm;
    item.encrypted = pl.encrypted;
    if (pl.duration && !item.live) {
      for (const v of item.variants) if (v.bandwidth && v.kind === 'video') v.size = Math.round((v.bandwidth * pl.duration) / 8);
    }
    saveTab(tabId);
    notifyTab(tabId);
  } catch { /* durata non disponibile */ }
}

function registerDash(url, text, info) {
  const tab = getTab(info.tabId);
  if (info.time < tab.navAt) return;
  const mpd = parseMPD(text, url);
  const org = originOf(info.initiator);
  if (org) tab.manifestOrigins[org] = Date.now();
  const videos = mpd.reps.filter((r) => r.kind === 'video').sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  const audios = mpd.reps.filter((r) => r.kind === 'audio');
  const variants = [];
  const seen = new Set();
  for (const v of videos) {
    const k = `${v.width}x${v.height}|${v.bandwidth}|${v.codecs}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const a = v.muxedAudio ? null : pickAudioFor(v, audios, settings.preferredAudioLang);
    variants.push({
      id: `v:${v.id}|a:${a ? a.id : ''}`, kind: 'video', videoRepId: v.id, audioRepId: a ? a.id : null,
      width: v.width, height: v.height, frameRate: v.frameRate,
      bandwidth: v.bandwidth + (a ? a.bandwidth : 0),
      codecs: [v.codecs, a && a.codecs].filter(Boolean).join(','),
      container: v.container, drm: v.drm || !!(a && a.drm),
      audioName: a ? (a.label || (a.lang && !/^(und|zxx|mis)$/i.test(a.lang) ? a.lang : '')) : '',
    });
  }
  const seenA = new Set();
  for (const a of [...audios].sort((x, y) => y.bandwidth - x.bandwidth)) {
    const k = `${a.lang}|${a.bandwidth}|${a.codecs}`;
    if (seenA.has(k)) continue;
    seenA.add(k);
    variants.push({
      id: `a:${a.id}`, kind: 'audio', audioRepId: a.id, bandwidth: a.bandwidth, codecs: a.codecs,
      language: a.lang, name: a.label, container: a.container, drm: a.drm,
    });
  }
  if (!variants.length) return;
  labelVariants(variants);
  if (mpd.duration && !mpd.live) for (const v of variants) if (v.bandwidth) v.size = Math.round((v.bandwidth * mpd.duration) / 8);
  upsertItem(info.tabId, {
    id: hashString(`dash:${childKey(url)}|${variants.map((v) => v.id).join(',')}`),
    kind: videos.length ? 'video' : 'audio',
    streamType: 'dash',
    url,
    variants,
    duration: mpd.duration,
    live: mpd.live,
    drm: variants.every((v) => v.drm),
    source: 'network',
    headers: info.headers,
    detectedAt: info.time,
  });
}

// ------------------------------------------------------------------ rete: ascolto

chrome.webRequest.onSendHeaders.addListener((d) => {
  if (d.tabId < 0 || !d.requestHeaders) return;
  const h = [];
  for (const x of d.requestHeaders) if (x.value && REPLAY_HEADERS.test(x.name)) h.push({ name: x.name, value: x.value });
  reqHeaders.set(d.requestId, { t: Date.now(), h });
  if (reqHeaders.size > 1500) pruneHeaders();
}, { urls: ['<all_urls>'], types: REQUEST_TYPES }, ['requestHeaders', 'extraHeaders']);

chrome.webRequest.onResponseStarted.addListener((d) => {
  onResponse(d).catch((e) => console.warn('Media Downloader:', e));
}, { urls: ['<all_urls>'], types: REQUEST_TYPES }, ['responseHeaders']);

async function onResponse(d) {
  if (d.tabId < 0 || d.statusCode < 200 || d.statusCode > 299) return;
  if (!/^https?:/i.test(d.url)) return;
  if (d.initiator && /^(chrome|moz|edge)-extension:/i.test(d.initiator)) return;
  const h = {};
  for (const x of d.responseHeaders || []) h[x.name.toLowerCase()] = x.value || '';
  const c = classifyResponse({ url: d.url, mime: h['content-type'], type: d.type, disposition: h['content-disposition'] });
  if (!c) return;
  await ready;
  const tab = getTab(d.tabId);
  if (isIgnored(d.url, tab.pageUrl)) return;
  const info = {
    tabId: d.tabId, frameId: d.frameId, type: d.type, initiator: d.initiator || '',
    time: d.timeStamp, headers: takeHeaders(d.requestId),
  };
  if (c.streamType === 'file') {
    if (isMetaCdnUrl(d.url)) handleMetaNetwork(d.url, c, h, info);
    else handleFile(d.url, c, h, info);
  } else {
    await handleManifest(d.url, c.streamType, info, h);
  }
}

chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId === 0) onNavigate(d).catch(() => {});
});

async function onNavigate(d) {
  await ready;
  const tab = getTab(d.tabId);
  tab.navAt = d.timeStamp;
  const navUrl = normalizeMediaUrl(d.url);
  for (const [id, it] of Object.entries(tab.items)) {
    if (it.detectedAt >= d.timeStamp) continue;
    if (it.mainFrame && it.url === navUrl) continue;
    delete tab.items[id];
  }
  Object.assign(tab, { knownChildren: [], seenManifests: [], manifestOrigins: {}, shapes: {}, thumb: '', pageUrl: d.url, pageTitle: '' });
  saveTab(d.tabId);
  notifyTab(d.tabId);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
  chrome.storage.session.remove(`tab:${tabId}`).catch(() => {});
});

chrome.tabs.onReplaced.addListener((added, removed) => {
  const t = tabs.get(removed);
  if (!t) return;
  tabs.delete(removed);
  t.id = added;
  tabs.set(added, t);
  chrome.storage.session.remove(`tab:${removed}`).catch(() => {});
  saveTab(added);
  updateBadge(added);
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (!change.title) return;
  const t = tabs.get(tabId);
  if (t) {
    t.pageTitle = change.title;
    saveTab(tabId);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    ignore = parseIgnoreList(settings.ignoreList);
  }
});

// ------------------------------------------------------------------ media dalla pagina (content script)

const probeQueue = [];
let probing = 0;

function queueProbe(tabId, id) {
  probeQueue.push([tabId, id]);
  pumpProbe();
}

function pumpProbe() {
  while (probing < 3 && probeQueue.length) {
    const [t, i] = probeQueue.shift();
    probing++;
    probeFile(t, i).finally(() => {
      probing--;
      pumpProbe();
    });
  }
}

/** Legge dimensione e tipo di un file trovato nella pagina (HEAD o Range 0-0). */
async function probeFile(tabId, id) {
  const tab = tabs.get(tabId);
  const it = tab && tab.items[id];
  if (!it || it.size) return;
  const owner = `probe:${randomId()}`;
  try {
    await acquireRules(owner, [hostOf(it.url)], withReferer(it.headers, tab.pageUrl));
    let size = 0;
    let mime = '';
    let ok = false;
    const head = await fetch(it.url, { method: 'HEAD', credentials: 'include', referrerPolicy: 'no-referrer', cache: 'no-store' }).catch(() => null);
    if (head && head.ok) {
      ok = true;
      size = Number(head.headers.get('content-length')) || 0;
      mime = cleanMime(head.headers.get('content-type'));
    }
    if (!size) {
      const ac = new AbortController();
      const r = await fetch(it.url, { headers: { Range: 'bytes=0-0' }, credentials: 'include', referrerPolicy: 'no-referrer', cache: 'no-store', signal: ac.signal }).catch(() => null);
      if (r && r.ok) {
        ok = true;
        const cr = r.headers.get('content-range');
        size = cr ? Number(cr.split('/')[1]) || 0 : Number(r.headers.get('content-length')) || 0;
        mime = mime || cleanMime(r.headers.get('content-type'));
      }
      ac.abort();
    }
    const cur = tabs.get(tabId) && tabs.get(tabId).items[id];
    if (!cur) return;
    const weak = cur.source === 'script' || cur.source === 'link';
    if ((!ok && weak) || (mime && /^(text\/|application\/(json|javascript|xml))/.test(mime))) {
      delete tabs.get(tabId).items[id];
    } else if (weak && size && size < (settings.minMediaSizeKB || 0) * 1024) {
      delete tabs.get(tabId).items[id];
    } else if (size && Object.values(tabs.get(tabId).items).some((x) => x.id !== id && x.streamType === 'file' && !x.hidden && x.size === size && fileNameOf(x.url) === fileNameOf(cur.url))) {
      delete tabs.get(tabId).items[id]; // stesso file già elencato con un altro URL
    } else {
      if (size) cur.size = size;
      if (mime && (mime.startsWith('video/') || mime.startsWith('audio/'))) {
        cur.mime = mime;
        cur.ext = mimeToExt(mime) || cur.ext;
        if (mime.startsWith('audio/')) cur.kind = 'audio';
      }
    }
    saveTab(tabId);
    notifyTab(tabId);
  } catch { /* ignora */ } finally {
    await releaseRules(owner);
  }
}

async function onDomMedia(msg, sender) {
  const tabId = sender.tab && sender.tab.id;
  if (tabId === undefined || tabId < 0) return;
  await ready;
  const tab = getTab(tabId);
  const page = msg.page || {};
  if (sender.frameId === 0) {
    if (page.title) tab.pageTitle = page.title;
    if (page.url) tab.pageUrl = page.url;
    if (page.thumb) tab.thumb = page.thumb;
  } else if (page.thumb && !tab.thumb) {
    tab.thumb = page.thumb;
  }
  const referer = sender.url || tab.pageUrl;
  for (const it of msg.items || []) {
    if (!it || !/^https?:/i.test(it.url) || isIgnored(it.url, tab.pageUrl)) continue;
    if (isMetaCdnUrl(it.url)) continue; // reel e video di Meta: raggruppati dai dati della pagina
    const headers = referer ? [{ name: 'Referer', value: referer }] : [];
    const ext = extOf(it.url);
    const info = { tabId, frameId: sender.frameId, type: 'dom', initiator: originOf(sender.url || ''), time: Date.now(), headers };
    if (ext === 'm3u8' || ext === 'mpd' || it.stream === 'hls' || it.stream === 'dash') {
      handleManifest(it.url, ext === 'mpd' || it.stream === 'dash' ? 'dash' : 'hls', info, null);
      continue;
    }
    const nurl = normalizeMediaUrl(it.url);
    const id = hashString(nurl);
    const existed = !!tab.items[id];
    upsertItem(tabId, {
      id,
      kind: it.kind === 'audio' ? 'audio' : 'video',
      streamType: 'file',
      url: nurl,
      mime: it.mime || '',
      ext: mimeToExt(it.mime) || ext || (it.kind === 'audio' ? 'mp3' : 'mp4'),
      size: 0,
      filename: fileNameOf(nurl),
      title: it.title || '',
      thumb: it.poster || '',
      width: it.width || 0,
      height: it.height || 0,
      duration: it.duration || 0,
      label: it.label || '',
      source: it.source || 'dom',
      headers,
      detectedAt: Date.now(),
    });
    if (!existed) queueProbe(tabId, id);
  }
  // Poster/durata dei <video> MSE (blob:) da associare agli stream rilevati in rete
  if (msg.players && msg.players.length) {
    const p = msg.players.find((x) => x.poster) || msg.players[0];
    if (p.poster && !tab.thumb) tab.thumb = p.poster;
  }
  saveTab(tabId);
  notifyTab(tabId);
}

// ------------------------------------------------------------------ regole sugli header (DNR)

function buildHeaderActions(headers) {
  const out = [];
  const seen = new Set();
  let hasOrigin = false;
  for (const h of headers || []) {
    const name = String(h.name || '').toLowerCase();
    if (!REPLAY_HEADERS.test(name) || seen.has(name) || !h.value || /[\r\n]/.test(h.value)) continue;
    seen.add(name);
    if (name === 'origin') hasOrigin = true;
    out.push({ header: name, operation: 'set', value: h.value });
  }
  if (!out.length) return [];
  if (!hasOrigin) out.push({ header: 'origin', operation: 'remove' });
  return out;
}

/** Applica (per la durata del download) gli header della pagina alle richieste dell'estensione verso questi host. */
async function acquireRules(owner, hosts, headers) {
  const actions = buildHeaderActions(headers);
  if (!actions.length) return;
  const key = JSON.stringify(actions);
  const action = { type: 'modifyHeaders', requestHeaders: actions };
  const resourceTypes = ['xmlhttprequest', 'media', 'other'];
  const tabRules = [];
  const extRules = [];
  const waits = [];
  for (const host of new Set(hosts.filter(Boolean))) {
    const existing = Object.entries(ruleState.rules).filter(([, r]) => r.host === host && r.key === key);
    if (existing.length) {
      for (const [id, r] of existing) {
        if (!r.owners.includes(owner)) r.owners.push(owner);
        if (pendingRules.has(Number(id))) waits.push(pendingRules.get(Number(id)));
      }
      continue;
    }
    // Richieste senza scheda: service worker, documento offscreen, popup, download del browser…
    const id = ruleState.next++;
    ruleState.rules[id] = { host, key, owners: [owner] };
    tabRules.push({ id, priority: 1, action, condition: { requestDomains: [host], tabIds: [chrome.tabs.TAB_ID_NONE], resourceTypes } });
    // …e richieste delle pagine dell'estensione aperte in una scheda
    if (!extRulesUnsupported) {
      const id2 = ruleState.next++;
      ruleState.rules[id2] = { host, key, owners: [owner] };
      extRules.push({ id: id2, priority: 1, action, condition: { requestDomains: [host], initiatorDomains: [chrome.runtime.id], resourceTypes } });
    }
  }
  const add = (rules, isExt) => {
    if (!rules.length) return;
    const p = chrome.declarativeNetRequest.updateSessionRules({ addRules: rules }).catch((e) => {
      if (isExt) extRulesUnsupported = true;
      else console.warn('Media Downloader: header rule not applied', e);
      for (const r of rules) delete ruleState.rules[r.id];
    });
    for (const r of rules) pendingRules.set(r.id, p);
    waits.push(p);
    p.finally(() => { for (const r of rules) pendingRules.delete(r.id); });
  };
  add(tabRules, false);
  add(extRules, true);
  persistRules();
  await Promise.all(waits);
}

async function releaseRules(owner) {
  const remove = [];
  for (const [id, r] of Object.entries(ruleState.rules)) {
    const i = r.owners.indexOf(owner);
    if (i < 0) continue;
    r.owners.splice(i, 1);
    if (!r.owners.length) {
      remove.push(Number(id));
      delete ruleState.rules[id];
    }
  }
  if (remove.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: remove }).catch(() => {});
  persistRules();
}

async function cleanupRules() {
  let existing = [];
  try { existing = await chrome.declarativeNetRequest.getSessionRules(); } catch { return; }
  const activeOwners = new Set([...jobs.values()].filter((j) => ACTIVE.has(j.status)).map((j) => j.id));
  const remove = [];
  for (const r of existing) {
    const st = ruleState.rules[r.id];
    if (st) st.owners = st.owners.filter((o) => activeOwners.has(o));
    if (!st || !st.owners.length) {
      remove.push(r.id);
      delete ruleState.rules[r.id];
    }
  }
  for (const id of Object.keys(ruleState.rules)) {
    if (!existing.some((r) => r.id === Number(id))) delete ruleState.rules[id];
  }
  ruleState.next = Math.max(ruleState.next || 1, ...existing.map((r) => r.id + 1), 1);
  if (remove.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: remove }).catch(() => {});
  persistRules();
}

async function fetchText(url, headers) {
  const owner = `tmp:${randomId()}`;
  await acquireRules(owner, [hostOf(url)], headers);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20000);
  try {
    const res = await fetch(url, { credentials: 'include', referrerPolicy: 'no-referrer', cache: 'no-store', signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if ((Number(res.headers.get('content-length')) || 0) > 20e6) throw new Error('Manifest too large');
    return await res.text();
  } finally {
    clearTimeout(timer);
    await releaseRules(owner);
  }
}

// ------------------------------------------------------------------ documento offscreen

let creatingOffscreen = null;

async function hasOffscreen() {
  if (!chrome.runtime.getContexts) return false;
  const c = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return c.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Download HLS/DASH segments and join them into a single video file',
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

async function sendToOffscreen(msg) {
  for (let i = 0; i < 20; i++) {
    try {
      return await chrome.runtime.sendMessage({ target: 'offscreen', ...msg });
    } catch (e) {
      if (!/Receiving end does not exist|Could not establish connection/i.test(String(e && e.message))) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw fail('errEngineNoResponse');
}

async function maybeCloseOffscreen() {
  const busy = [...jobs.values()].some((j) => j.type === 'stream' && ACTIVE.has(j.status));
  if (busy) return;
  try {
    if (await hasOffscreen()) await chrome.offscreen.closeDocument();
  } catch { /* già chiuso */ }
}

async function recoverJobs() {
  const streamActive = [...jobs.values()].filter((j) => j.type === 'stream' && ACTIVE.has(j.status) && j.status !== 'saving');
  if (!streamActive.length) return;
  let alive = [];
  try {
    if (await hasOffscreen()) {
      const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'ping' });
      alive = (r && r.jobs) || [];
    }
  } catch { /* offscreen assente */ }
  for (const j of streamActive) {
    if (!alive.includes(j.id)) {
      j.status = 'error';
      j.error = t('errEngineRestarted');
    }
  }
  saveJobs();
}

// ------------------------------------------------------------------ download

function newJob(fields) {
  const j = {
    id: randomId(), createdAt: Date.now(), status: 'starting', progress: null,
    downloadIds: [], error: '', warnings: [], ...fields,
  };
  jobs.set(j.id, j);
  const all = [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
  for (const old of all.slice(60)) if (!ACTIVE.has(old.status)) jobs.delete(old.id);
  saveJobs();
  notifyJobs();
  return j;
}

async function titleFor(tabId, item) {
  if (item && item.title) return item.title;
  const t = tabs.get(tabId);
  if (t && t.pageTitle) return t.pageTitle;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && tab.title) return tab.title;
  } catch { /* scheda chiusa */ }
  return item ? hostOf(item.url) : 'video';
}

function fileNameForItem(item, title) {
  const orig = splitExt(item.filename || fileNameOf(item.url));
  const ext = item.ext || orig.ext || (item.kind === 'audio' ? 'mp3' : 'mp4');
  const base = settings.filenameMode === 'original' && orig.base ? orig.base : (title || orig.base || 'video');
  return buildDownloadPath(settings.subfolder, base, ext);
}

async function downloadWithFallback(options, fallbackName) {
  try {
    return await chrome.downloads.download(options);
  } catch (e) {
    if (!options.filename) throw e;
    const { ext } = splitExt(options.filename);
    return chrome.downloads.download({ ...options, filename: buildDownloadPath(settings.subfolder, fallbackName, ext) });
  }
}

async function startNative({ tabId, url, filename, headers, title, label, itemKeys = [] }) {
  const job = newJob({ type: 'native', tabId, title, label, fileName: filename.split('/').pop(), itemKeys });
  await acquireRules(job.id, [hostOf(url)], headers);
  try {
    const id = await downloadWithFallback({ url, filename, conflictAction: 'uniquify', saveAs: !!settings.saveAs }, 'download');
    job.downloadIds.push(id);
    downloadsMap[id] = { jobId: job.id };
    job.status = 'running';
  } catch (e) {
    job.status = 'error';
    job.error = e && e.message ? e.message : String(e);
    await releaseRules(job.id);
  }
  saveJobs();
  notifyJobs();
  return { ok: job.status !== 'error', jobId: job.id, error: job.error };
}

async function startDownload({ tabId, itemId, variantId }) {
  await ready;
  const tab = getTab(tabId);
  const item = tab.items[itemId];
  if (!item) throw fail('errItemGone');
  const title = await titleFor(tabId, item);
  const headers = withReferer(item.headers, tab.pageUrl);

  const itemKeys = downloadedKeys(item);
  if (item.streamType === 'file') {
    return startNative({ tabId, url: item.url, filename: fileNameForItem(item, title), headers, title, label: (item.ext || '').toUpperCase(), itemKeys });
  }

  const variant = item.variants.find((v) => v.id === variantId) || item.variants[0];
  if (!variant) throw fail('errQualityGone');
  if (item.drm || variant.drm) throw fail('errDrm');
  const quality = variant.kind === 'audio' ? 'audio' : (variant.label && variant.id !== 'main' ? variant.label.split(' · ')[0] : '');
  const baseTitle = item.streamType === 'meta' ? metaBaseName(item) : title;
  const baseName = quality ? `${baseTitle} (${quality})` : baseTitle;
  let spec;
  if (item.streamType === 'meta') {
    if (variant.muxed && variant.url) {
      // File unico con audio: download diretto del browser
      return startNative({ tabId, url: variant.url, filename: buildDownloadPath(settings.subfolder, baseName, 'mp4'), headers, title, label: variant.label, itemKeys });
    }
    spec = { kind: 'merge', videoUrl: variant.videoUrl || null, audioUrl: variant.audioUrl || null };
  } else if (item.streamType === 'hls') {
    spec = variant.rendition
      ? { kind: 'hls', videoUrl: null, audioUrl: variant.uri }
      : { kind: 'hls', videoUrl: variant.uri, audioUrl: variant.audioUri || null };
  } else {
    spec = { kind: 'dash', mpdUrl: item.url, videoRepId: variant.videoRepId || null, audioRepId: variant.audioRepId || null };
  }
  spec.output = settings.hlsOutput === 'ts' ? 'ts' : 'mp4';
  spec.concurrency = Math.max(1, Math.min(8, Number(settings.concurrency) || 4));

  const job = newJob({
    type: 'stream', tabId, itemId, title, baseName, label: variant.label,
    streamType: item.streamType, live: !!item.live, headers, spec, itemKeys,
  });
  try {
    await acquireRules(job.id, [item.url, variant.uri, variant.audioUri, variant.videoUrl, variant.audioUrl].filter(Boolean).map(hostOf), headers);
    await ensureOffscreen();
    await sendToOffscreen({ type: 'start', job: { id: job.id, ...spec } });
    job.status = job.live ? 'recording' : 'running';
  } catch (e) {
    job.status = 'error';
    job.error = e && e.message ? e.message : String(e);
    await releaseRules(job.id);
  }
  saveJobs();
  notifyJobs();
  return { ok: job.status !== 'error', jobId: job.id, error: job.error };
}

function imageFileName(url, index, pageTitle) {
  let { base, ext } = splitExt(fileNameOf(url));
  if (url.startsWith('data:')) {
    const m = /^data:image\/([a-z0-9.+-]+)/i.exec(url);
    ext = m ? (mimeToExt(`image/${m[1]}`) || 'png') : 'png';
    base = '';
  }
  if (!IMAGE_EXTS.has(ext)) ext = ext && ext.length <= 4 ? ext : 'jpg';
  if (!base || /^(image|img|photo|picture|default|index|\d{1,3})$/i.test(base)) base = `${pageTitle || t('fileImage')} ${index + 1}`;
  return { base, ext };
}

async function downloadImages({ tabId, images, folder }) {
  await ready;
  const tab = getTab(tabId);
  let pageUrl = tab.pageUrl;
  if (!pageUrl) {
    try { pageUrl = (await chrome.tabs.get(tabId)).url; } catch { /* ignora */ }
  }
  const headers = withReferer([], pageUrl);
  const list = (images || []).filter((i) => i && /^(https?:|data:image\/)/i.test(i.url)).slice(0, 2000);
  if (!list.length) throw fail('errNoImagesSelected');
  const job = newJob({
    type: 'images', tabId, title: folder || tab.pageTitle || t('folderImages'),
    label: list.length === 1 ? t('imagesCountOne') : t('imagesCountMany', list.length), total: list.length,
  });
  await acquireRules(job.id, [...new Set(list.map((i) => hostOf(i.url)).filter(Boolean))], headers);
  const sub = [settings.subfolder, folder ? sanitizeFilename(folder, { maxLength: 60 }) : ''].filter(Boolean).join('/');
  let failed = 0;
  for (let i = 0; i < list.length; i++) {
    const { base, ext } = imageFileName(list[i].url, i, folder || tab.pageTitle);
    try {
      const id = await downloadWithFallback({ url: list[i].url, filename: buildDownloadPath(sub, base, ext), conflictAction: 'uniquify', saveAs: false }, t('fileImageN', i + 1));
      job.downloadIds.push(id);
      downloadsMap[id] = { jobId: job.id };
    } catch {
      failed++;
    }
  }
  job.failed = failed;
  if (!job.downloadIds.length) {
    job.status = 'error';
    job.error = t('errNoImagesDownloadable');
    await releaseRules(job.id);
  } else {
    job.status = 'running';
  }
  saveJobs();
  notifyJobs();
  return { ok: job.status !== 'error', jobId: job.id };
}

// Codici di chrome.downloads.InterruptReason -> chiave del messaggio
const DOWNLOAD_ERRORS = {
  USER_CANCELED: 'dlErrUserCanceled',
  NETWORK_FAILED: 'dlErrNetworkFailed',
  NETWORK_TIMEOUT: 'dlErrNetworkTimeout',
  NETWORK_DISCONNECTED: 'dlErrNetworkDisconnected',
  SERVER_FORBIDDEN: 'dlErrServerForbidden',
  SERVER_UNAUTHORIZED: 'dlErrServerUnauthorized',
  SERVER_BAD_CONTENT: 'dlErrServerBadContent',
  SERVER_FAILED: 'dlErrServerFailed',
  FILE_NO_SPACE: 'dlErrFileNoSpace',
  FILE_ACCESS_DENIED: 'dlErrFileAccessDenied',
  FILE_NAME_TOO_LONG: 'dlErrFileNameTooLong',
  FILE_TOO_LARGE: 'dlErrFileTooLarge',
  FILE_BLOCKED: 'dlErrFileBlocked',
  FILE_FAILED: 'dlErrFileFailed',
};

function describeDownloadError(code) {
  if (DOWNLOAD_ERRORS[code]) return t(DOWNLOAD_ERRORS[code]);
  return code ? t('errCode', code) : t('errInterrupted');
}

function finishStreamJobIfDone(job) {
  if (!job.processed) return;
  const recs = job.downloadIds.map((id) => downloadsMap[id]).filter(Boolean);
  if (recs.length < (job.filesExpected || 1)) return;
  if (!recs.every((r) => r.state === 'complete' || r.state === 'interrupted')) return;
  const bad = recs.filter((r) => r.state === 'interrupted');
  job.status = bad.length === recs.length ? 'error' : 'done';
  if (bad.length) job.error = describeDownloadError(bad[0].error);
  job.finishedAt = Date.now();
  if (job.status === 'done') markDownloaded(job.itemKeys);
  maybeCloseOffscreen();
}

chrome.downloads.onChanged.addListener((delta) => {
  onDownloadChanged(delta).catch(() => {});
});

async function onDownloadChanged(delta) {
  await ready;
  const rec = downloadsMap[delta.id];
  if (!rec) return;
  if (delta.filename && delta.filename.current) rec.filename = delta.filename.current;
  const state = delta.state && delta.state.current;
  if (state === 'complete' || state === 'interrupted') {
    rec.state = state;
    if (delta.error && delta.error.current) rec.error = delta.error.current;
    if (rec.blobUrl) {
      sendToOffscreen({ type: 'revoke', url: rec.blobUrl }).catch(() => {});
      delete rec.blobUrl;
    }
    const job = jobs.get(rec.jobId);
    if (job && state === 'complete' && rec.filename && job.type !== 'images') {
      job.fileName = rec.filename.split(/[\\/]/).pop();
    }
    if (job) {
      if (job.type === 'stream') {
        finishStreamJobIfDone(job);
      } else {
        const recs = job.downloadIds.map((id) => downloadsMap[id]).filter(Boolean);
        if (recs.every((r) => r.state === 'complete' || r.state === 'interrupted')) {
          const bad = recs.filter((r) => r.state === 'interrupted');
          job.status = bad.length === recs.length ? 'error' : 'done';
          if (job.status === 'done') markDownloaded(job.itemKeys);
          if (bad.length) {
            const why = describeDownloadError(bad[0].error);
            job.error = bad.length > 1 ? t('errFilesFailed', bad.length, why) : why;
          }
          job.finishedAt = Date.now();
          await releaseRules(job.id);
        }
      }
      notifyJobs();
    }
  }
  saveJobs();
}

// ------------------------------------------------------------------ messaggi

async function handleMessage(msg, sender) {
  switch (msg.type) {
    case 'dom-media':
      await onDomMedia(msg, sender);
      return { ok: true };
    case 'meta-posts':
      await onMetaPosts(msg, sender);
      return { ok: true };
    case 'meta-playing':
      await onMetaPlaying(msg, sender);
      return { ok: true };
    case 'preview-begin': {
      await ready;
      const tab = getTab(msg.tabId);
      const it = tab.items[msg.itemId];
      if (!it) return { ok: false };
      const urls = [it.url, ...variantUrls(it.variants), ...(it.variants || []).map((v) => v.uri)].filter(Boolean);
      await acquireRules(`preview:${msg.itemId}`, urls.map(hostOf), withReferer(it.headers, tab.pageUrl));
      const { headers, net, ...safe } = it;
      return { ok: true, item: safe };
    }
    case 'preview-hosts': {
      await ready;
      const tab = getTab(msg.tabId);
      const it = tab.items[msg.itemId];
      if (it) await acquireRules(`preview:${msg.itemId}`, msg.hosts || [], withReferer(it.headers, tab.pageUrl));
      return { ok: true };
    }
    case 'preview-end': {
      await ready;
      await releaseRules(`preview:${msg.itemId}`);
      const tab = getTab(msg.tabId);
      const it = tab.items[msg.itemId];
      if (it) {
        const r = msg.result;
        if (r && typeof r.dataUrl === 'string' && r.dataUrl.startsWith('data:image/') && r.dataUrl.length < 200000) {
          it.preview = r.dataUrl;
          it.previewWidth = r.width | 0;
          it.previewHeight = r.height | 0;
          if (it.streamType === 'file') {
            if (!it.width) it.width = r.width | 0;
            if (!it.height) it.height = r.height | 0;
            if (!it.duration && Number.isFinite(r.duration) && r.duration > 0) it.duration = r.duration;
          }
          prunePreviews(tab);
        } else {
          it.previewFailed = true;
        }
        saveTab(msg.tabId);
        notifyTab(msg.tabId);
      }
      return { ok: true };
    }
    case 'download':
      return startDownload(msg);
    case 'download-images':
      return downloadImages(msg);
    case 'download-url': {
      await ready;
      const tab = getTab(msg.tabId);
      const ext = msg.ext || extOf(msg.url) || 'mp4';
      return startNative({
        tabId: msg.tabId, url: msg.url, title: msg.title || tab.pageTitle,
        filename: buildDownloadPath(settings.subfolder, msg.name || tab.pageTitle || 'download', ext),
        headers: withReferer([], tab.pageUrl), label: ext.toUpperCase(),
      });
    }
    case 'job-action':
      return jobAction(msg);
    case 'clear-tab': {
      await ready;
      const t = getTab(msg.tabId);
      t.items = {};
      t.shapes = {};
      saveTab(msg.tabId);
      notifyTab(msg.tabId);
      return { ok: true };
    }
    case 'get-state':
      await ready;
      return { ok: true, items: listItems(msg.tabId), page: pageInfo(msg.tabId), jobs: jobList() };
    // --- dal documento offscreen
    case 'ensure-hosts': {
      await ready;
      const job = jobs.get(msg.jobId);
      if (job) await acquireRules(job.id, msg.hosts || [], job.headers);
      return { ok: true };
    }
    case 'job-progress': {
      await ready;
      const job = jobs.get(msg.jobId);
      if (job && ACTIVE.has(job.status) && job.status !== 'saving') {
        job.progress = msg.progress;
        job.status = msg.progress.phase === 'mux' ? 'processing' : (msg.progress.live ? 'recording' : 'running');
        job.live = job.live || !!msg.progress.live;
        notifyJobs();
        saveJobs();
      }
      return { ok: true };
    }
    case 'job-file': {
      await ready;
      const job = jobs.get(msg.jobId);
      if (!job) return { ok: false };
      job.status = 'saving';
      job.filesExpected = msg.count || 1;
      const filename = buildDownloadPath(settings.subfolder, `${job.baseName}${msg.suffix || ''}`, msg.ext);
      try {
        const id = await downloadWithFallback({ url: msg.url, filename, conflictAction: 'uniquify', saveAs: !!settings.saveAs }, `video${msg.suffix || ''}`);
        job.downloadIds.push(id);
        downloadsMap[id] = { jobId: job.id, blobUrl: msg.url };
        job.fileName = filename.split('/').pop();
        saveJobs();
        notifyJobs();
        return { ok: true, downloadId: id };
      } catch (e) {
        job.status = 'error';
        job.error = t('errSaveFailed', (e && e.message) || '');
        saveJobs();
        notifyJobs();
        return { ok: false, error: job.error };
      }
    }
    case 'job-done': {
      await ready;
      const job = jobs.get(msg.jobId);
      if (job) {
        job.processed = true;
        job.warnings = (msg.warnings || []).map(localize);
        await releaseRules(job.id);
        finishStreamJobIfDone(job);
        saveJobs();
        notifyJobs();
      }
      return { ok: true };
    }
    case 'job-error':
    case 'job-cancelled': {
      await ready;
      const job = jobs.get(msg.jobId);
      if (job) {
        job.status = msg.type === 'job-error' ? 'error' : 'cancelled';
        job.error = msg.type === 'job-error' ? (localize(msg.error) || t('errUnknown')) : '';
        job.finishedAt = Date.now();
        await releaseRules(job.id);
        saveJobs();
        notifyJobs();
        maybeCloseOffscreen();
      }
      return { ok: true };
    }
    default:
      return { ok: false, error: 'Unknown message' };
  }
}

async function jobAction({ jobId, action }) {
  await ready;
  if (action === 'clear-finished') {
    for (const j of [...jobs.values()]) if (!ACTIVE.has(j.status)) jobs.delete(j.id);
    saveJobs();
    notifyJobs();
    return { ok: true };
  }
  const job = jobs.get(jobId);
  if (!job) return { ok: false, error: t('errJobNotFound') };
  if (action === 'cancel') {
    if (job.type === 'stream' && job.status !== 'saving') {
      await sendToOffscreen({ type: 'cancel', jobId }).catch(() => {});
    }
    for (const id of job.downloadIds) await chrome.downloads.cancel(id).catch(() => {});
    if (ACTIVE.has(job.status)) {
      job.status = 'cancelled';
      job.finishedAt = Date.now();
      await releaseRules(job.id);
      maybeCloseOffscreen();
    }
  } else if (action === 'stop') {
    await sendToOffscreen({ type: 'stop', jobId }).catch(() => {});
    job.stopping = true;
  } else if (action === 'show') {
    const rec = job.downloadIds.find((id) => downloadsMap[id] && downloadsMap[id].state === 'complete');
    if (rec !== undefined) chrome.downloads.show(rec);
    else chrome.downloads.showDefaultFolder();
  } else if (action === 'remove') {
    if (!ACTIVE.has(job.status)) jobs.delete(jobId);
  } else if (action === 'retry') {
    if (job.type === 'stream' && job.spec && !ACTIVE.has(job.status)) {
      const copy = newJob({
        type: 'stream', tabId: job.tabId, itemId: job.itemId, title: job.title, baseName: job.baseName,
        label: job.label, streamType: job.streamType, live: job.live, headers: job.headers, spec: job.spec, itemKeys: job.itemKeys,
      });
      try {
        await acquireRules(copy.id, [copy.spec.mpdUrl, copy.spec.videoUrl, copy.spec.audioUrl].filter(Boolean).map(hostOf), copy.headers);
        await ensureOffscreen();
        await sendToOffscreen({ type: 'start', job: { id: copy.id, ...copy.spec } });
        copy.status = copy.live ? 'recording' : 'running';
      } catch (e) {
        copy.status = 'error';
        copy.error = e && e.message;
      }
    }
  }
  saveJobs();
  notifyJobs();
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'bg') return false;
  handleMessage(msg, sender).then(
    (r) => sendResponse(r ?? { ok: true }),
    (e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }),
  );
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'popup') return;
  const entry = { port, tabId: null };
  ports.add(entry);
  port.onMessage.addListener(async (msg) => {
    await ready;
    if (msg && msg.type === 'subscribe') {
      entry.tabId = msg.tabId;
      try {
        port.postMessage({ type: 'state', tabId: msg.tabId, items: listItems(msg.tabId), page: pageInfo(msg.tabId), jobs: jobList() });
      } catch { /* popup chiuso */ }
    }
  });
  port.onDisconnect.addListener(() => ports.delete(entry));
});

// ------------------------------------------------------------------ menu contestuale

// Ricreato anche all'avvio del browser: i titoli seguono la lingua corrente dell'interfaccia
function setupMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'md-media', title: t('menuDownload'), contexts: ['image', 'video', 'audio'] });
    chrome.contextMenus.create({
      id: 'md-link',
      title: t('menuDownloadLink'),
      contexts: ['link'],
      targetUrlPatterns: MEDIA_LINK_EXTS.flatMap((e) => [`*://*/*.${e}`, `*://*/*.${e}?*`]),
    });
  });
}
chrome.runtime.onInstalled.addListener(setupMenus);
chrome.runtime.onStartup.addListener(setupMenus);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  onMenu(info, tab).catch((e) => console.warn('Media Downloader:', e));
});

async function onMenu(info, tab) {
  await ready;
  const url = info.menuItemId === 'md-link' ? info.linkUrl : info.srcUrl;
  if (!url) return;
  const tabId = tab && tab.id !== undefined ? tab.id : -1;
  if (/^(blob:|mediasource:)/i.test(url)) {
    // Video in streaming (MSE): le qualità disponibili sono nel popup
    await chrome.action.openPopup().catch(() => {});
    return;
  }
  const ext = extOf(url);
  const headers = withReferer([], info.frameUrl || info.pageUrl || (tab && tab.url));
  if ((ext === 'm3u8' || ext === 'mpd') && tabId >= 0) {
    await handleManifest(url, ext === 'mpd' ? 'dash' : 'hls', { tabId, frameId: info.frameId || 0, type: 'menu', initiator: '', time: Date.now(), headers }, null);
    await chrome.action.openPopup().catch(() => {});
    return;
  }
  const isImage = info.mediaType === 'image' || IMAGE_EXTS.has(ext) || url.startsWith('data:image/');
  let filename;
  if (isImage) {
    const n = imageFileName(url, 0, tab && tab.title);
    filename = buildDownloadPath(settings.subfolder, n.base, n.ext);
  } else {
    const orig = splitExt(fileNameOf(url));
    const e = orig.ext || (info.mediaType === 'audio' ? 'mp3' : 'mp4');
    const base = settings.filenameMode === 'original' && orig.base ? orig.base : ((tab && tab.title) || orig.base || 'video');
    filename = buildDownloadPath(settings.subfolder, base, e);
  }
  await startNative({ tabId, url, filename, headers, title: (tab && tab.title) || '', label: isImage ? t('labelImage') : (ext || 'media').toUpperCase() });
}
