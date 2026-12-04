// Instagram / Threads / Facebook: raggruppa in un'unica voce per reel/video le richieste
// separate (video, audio, qualità diverse) e i dati estratti dalla pagina.
import { parseMPD, getSegmentPlan } from './dash.js';
import { qualityLabel, formatBitrate, codecName, hashString } from './util.js';
import { t } from './i18n.js';

const META_CDN = /(^|\.)(fbcdn\.net|cdninstagram\.com)$/i;

export function isMetaCdnUrl(url) {
  try { return META_CDN.test(new URL(url).hostname); } catch { return false; }
}

export function metaPlatformFor(url) {
  let h = '';
  try { h = new URL(url).hostname.toLowerCase(); } catch { return ''; }
  if (/(^|\.)instagram\.com$/.test(h)) return 'instagram';
  if (/(^|\.)threads\.(net|com)$/.test(h)) return 'threads';
  if (/(^|\.)(facebook|fb)\.com$/.test(h)) return 'facebook';
  return '';
}

export const PLATFORM_NAMES = { instagram: 'Instagram', threads: 'Threads', facebook: 'Facebook' };

/** Chiave per collegare URL diversi dello stesso file (stesso percorso, firma/intervalli diversi). */
export function pathKey(url) {
  try { return new URL(url).pathname; } catch { return String(url); }
}

/**
 * Il parametro "efg" degli URL del CDN di Meta è un JSON in base64 con il tipo di codifica
 * (vencode_tag) e l'identificativo del video (xpv_asset_id), uguale per tutte le qualità e per l'audio.
 */
export function decodeEfg(url) {
  let raw = '';
  try {
    const m = /(?:^|[?&])efg=([^&]*)/.exec(new URL(url).search);
    if (!m) return null;
    raw = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  let b = raw.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/');
  while (b.length % 4) b += '=';
  let json = '';
  try { json = atob(b); } catch { return null; }
  const tag = /"vencode_tag"\s*:\s*"([^"]*)"/.exec(json);
  const asset = /"xpv_asset_id"\s*:\s*"?(\d+)/.exec(json) || /"video_id"\s*:\s*"?(\d+)/.exec(json);
  const dur = /"duration_s"\s*:\s*"?([\d.]+)/.exec(json);
  return { tag: tag ? tag[1] : '', assetId: asset ? asset[1] : '', duration: dur ? Number(dur[1]) : 0 };
}

/** Interpreta vencode_tag: audio, video DASH (solo video) o file progressivo (con audio). */
export function tagInfo(tag) {
  const tg = String(tag || '').toLowerCase();
  const audio = /audio/.test(tg);
  const dash = !audio && /dash/.test(tg);
  const q = /(?:^|[._-])(\d{3,4})p?(?=[._-]|$)/.exec(tg);
  let codec = audio ? 'AAC' : 'H.264';
  if (/vp9/.test(tg)) codec = 'VP9';
  else if (/av1/.test(tg)) codec = 'AV1';
  else if (/hevc|h265|hvc1/.test(tg)) codec = 'HEVC';
  return { audio, dash, muxed: !audio && !dash, quality: q ? Number(q[1]) : 0, codec };
}

export function permalinkFor(post) {
  if (!post) return '';
  if (post.platform === 'instagram' && post.code) return `https://www.instagram.com/${post.product === 'clips' ? 'reel' : 'p'}/${post.code}/`;
  if (post.platform === 'threads' && post.code) return `https://www.threads.com/${post.author ? `@${post.author}/` : ''}post/${post.code}`;
  if (post.platform === 'facebook' && post.id) {
    return post.product === 'reel' ? `https://www.facebook.com/reel/${post.id}` : `https://www.facebook.com/watch/?v=${post.id}`;
  }
  return '';
}

function firstLine(s, max = 110) {
  const line = String(s || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '';
  const chars = Array.from(line);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : line;
}

/** Tipo di post come codice ('reel' | 'video' | 'carousel' | 'post'): il testo lo dà metaKindLabel(). */
export function metaKind(post) {
  if (post.platform === 'facebook') return post.product === 'reel' ? 'reel' : 'video';
  if (post.product === 'clips') return 'reel';
  if (post.index !== null && post.index !== undefined) return 'carousel';
  return 'post';
}

const KIND_KEYS = { reel: 'kindReel', video: 'kindVideo', carousel: 'kindCarousel', post: 'kindPost' };

/** Nome tradotto del tipo di post (Reel, Video, Carosello…). */
export function metaKindLabel(kind) {
  return t(KIND_KEYS[String(kind || '').toLowerCase()] || 'kindVideo');
}

/** Titolo leggibile: prima riga della didascalia, altrimenti "Reel di @utente" (tradotto). */
export function metaTitle(post) {
  const cap = firstLine(post.caption) || firstLine(post.title);
  const who = post.author ? (post.platform === 'facebook' ? post.author : `@${post.author}`) : '';
  const part = post.index !== null && post.index !== undefined ? ` (${post.index + 1})` : '';
  if (cap) return `${cap}${part}`;
  const kind = metaKindLabel(metaKind(post));
  return `${who ? t('metaTitleBy', kind, who) : kind}${part}`;
}

/** Nome file: "@utente - didascalia (codice)". */
export function metaBaseName(item) {
  const who = item.author ? (item.platform === 'facebook' ? item.author : `@${item.author}`) : (item.platformName || 'Video');
  const cap = firstLine(item.caption, 60);
  const ref = item.code || item.postId || (item.assetIds && item.assetIds[0]) || '';
  return [who, cap].filter(Boolean).join(' - ') + (ref ? ` (${ref})` : '');
}

function labelAll(variants) {
  for (const v of variants) {
    if (v.kind === 'audio') v.label = t('labelAudioOnly');
    else if (v.muxed) v.label = qualityLabel(v.width, v.height) || (v.quality ? `${v.quality}p` : v.qualityText || t('labelOriginal'));
    else v.label = qualityLabel(v.width, v.height, v.frameRate) || (v.quality ? `${v.quality}p` : t('labelVideo'));
  }
  const count = {};
  for (const v of variants) count[v.label] = (count[v.label] || 0) + 1;
  for (const v of variants) {
    if (count[v.label] > 1) {
      const extra = v.codecName || (v.bandwidth ? formatBitrate(v.bandwidth) : '');
      if (extra) v.label += ` · ${extra}`;
    }
    v.detail = [codecName(v.codecs) || v.codecName || '', v.bandwidth ? formatBitrate(v.bandwidth) : '', v.muxed ? t('detailMuxed') : (v.audioUrl ? t('detailMerged') : '')]
      .filter(Boolean).join(' · ');
  }
  return variants;
}

/** Varianti da un post estratto dalla pagina (manifest DASH + file progressivi). */
export function variantsFromPost(post) {
  const videos = [];
  const audios = [];
  for (const xml of post.dash || []) {
    let mpd;
    try { mpd = parseMPD(xml, 'https://www.instagram.com/'); } catch { continue; }
    for (const r of mpd.reps) {
      if (r.drm) continue;
      let url = null;
      try {
        const plan = getSegmentPlan(r);
        url = plan.segmentBase ? plan.segmentBase.url : null;
      } catch { /* rappresentazione non a file singolo */ }
      if (!url) continue;
      (r.kind === 'video' ? videos : audios).push({ rep: r, url });
    }
  }
  audios.sort((a, b) => b.rep.bandwidth - a.rep.bandwidth);
  const audio = post.hasAudio === false ? null : audios[0] || null;
  videos.sort((a, b) => (Math.min(b.rep.width, b.rep.height) - Math.min(a.rep.width, a.rep.height)) || (b.rep.bandwidth - a.rep.bandwidth));
  const out = [];
  const seen = new Set();
  for (const { rep, url } of videos) {
    const key = `${rep.width}x${rep.height}|${codecName(rep.codecs)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `d:${rep.id}`, kind: 'video', videoUrl: url, audioUrl: audio ? audio.url : null,
      width: rep.width, height: rep.height, frameRate: rep.frameRate,
      bandwidth: rep.bandwidth + (audio ? audio.rep.bandwidth : 0),
      codecs: [rep.codecs, audio && audio.rep.codecs].filter(Boolean).join(','),
    });
  }
  const seenP = new Set();
  // I file unici con audio servono solo se offrono una risoluzione che il manifest non ha
  const dashSizes = new Set(out.map((v) => Math.min(v.width, v.height)));
  const versions = [...(post.versions || [])].sort((a, b) => Math.min(b.width, b.height) - Math.min(a.width, a.height));
  for (const v of versions) {
    const k = pathKey(v.url);
    const side = Math.min(v.width, v.height);
    if (seenP.has(k) || (side && dashSizes.has(side))) continue;
    seenP.add(k);
    if (side) dashSizes.add(side);
    out.push({ id: `p:${hashString(k)}`, kind: 'video', url: v.url, muxed: true, width: v.width, height: v.height, qualityText: v.label || '' });
  }
  if (audio) out.push({ id: 'a', kind: 'audio', audioUrl: audio.url, bandwidth: audio.rep.bandwidth, codecs: audio.rep.codecs });
  if (post.duration) for (const v of out) if (v.bandwidth) v.size = Math.round((v.bandwidth * post.duration) / 8);
  return labelAll(out);
}

/** Varianti da sole richieste di rete osservate (senza dati della pagina). */
export function variantsFromNetwork(net) {
  const audio = net.audio || null;
  const vids = Object.values(net.videos || {}).sort((a, b) => (b.quality - a.quality) || ((b.size || 0) - (a.size || 0)));
  const out = vids.map((v) => (v.muxed
    ? { id: `n:${v.key}`, kind: 'video', url: v.url, muxed: true, quality: v.quality, codecName: v.codec, size: v.size || 0 }
    : { id: `n:${v.key}`, kind: 'video', videoUrl: v.url, audioUrl: audio ? audio.url : null, quality: v.quality, codecName: v.codec, size: (v.size || 0) + ((audio && audio.size) || 0) }));
  if (audio) out.push({ id: 'a', kind: 'audio', audioUrl: audio.url, size: audio.size || 0 });
  return labelAll(out);
}

/** Tutti gli URL (per collegare le richieste di rete all'elemento giusto). */
export function variantUrls(variants) {
  const urls = [];
  for (const v of variants || []) for (const u of [v.url, v.videoUrl, v.audioUrl]) if (u && !urls.includes(u)) urls.push(u);
  return urls;
}

/** Converte un post in un elemento della lista (una riga per reel). */
export function itemFromPost(post) {
  const variants = variantsFromPost(post);
  if (!variants.length) return null;
  const urls = variantUrls(variants);
  const assetIds = [];
  for (const u of urls) {
    const e = decodeEfg(u);
    if (e && e.assetId && !assetIds.includes(e.assetId)) assetIds.push(e.assetId);
  }
  const key = assetIds.length ? `meta:a:${assetIds[0]}` : `meta:${post.platform}:${post.id}:${post.index ?? ''}`;
  return {
    id: hashString(key),
    kind: variants.some((v) => v.kind === 'video') ? 'video' : 'audio',
    streamType: 'meta',
    platform: post.platform,
    platformName: PLATFORM_NAMES[post.platform] || '',
    postId: post.id,
    code: post.code || '',
    permalink: permalinkFor(post),
    metaKind: metaKind(post),
    title: metaTitle(post),
    author: post.author || '',
    caption: post.caption || '',
    thumb: post.thumb || '',
    duration: post.duration || 0,
    width: post.width || 0,
    height: post.height || 0,
    variants,
    assetIds,
    paths: urls.map(pathKey),
    url: permalinkFor(post) || urls[0],
  };
}

/**
 * Chiavi stabili per ricordare i media già scaricati (anche dopo aver ricaricato la pagina).
 * Un reel può essere noto prima solo dalla rete (asset) e poi dai dati della pagina (post): si usano entrambe.
 */
export function downloadedKeys(item) {
  const keys = [];
  if (item.streamType === 'meta') {
    if (item.postId) keys.push(`meta:${item.platform}:${item.postId}:${item.index ?? ''}`);
    for (const a of item.assetIds || []) keys.push(`meta:a:${a}`);
    if (keys.length) return keys;
  }
  try {
    const u = new URL(item.url);
    keys.push(`url:${u.hostname}${u.pathname}`);
  } catch {
    keys.push(`url:${item.url}`);
  }
  return keys;
}
