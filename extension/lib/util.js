// Shared utility functions (service worker, offscreen, popup, options).
import { uiLocale } from './i18n.js';

export const DEFAULT_SETTINGS = Object.freeze({
  subfolder: '',            // subfolder inside "Downloads" (empty = Downloads folder)
  saveAs: false,            // ask where to save each file
  minMediaSizeKB: 500,      // like Video DownloadHelper: ignore files under 500 KB
  minImageSize: 100,        // minimum side (px) of images shown by default
  hlsOutput: 'mp4',         // 'mp4' (remux to MP4) | 'ts' (original segments concatenated)
  concurrency: 4,           // segments downloaded in parallel
  scanScripts: true,        // look for media URLs in the page's inline scripts
  filenameMode: 'title',    // 'title' (page title) | 'original' (name from the server)
  preferredAudioLang: '',   // preferred audio language for HLS/DASH (e.g. "it")
  ignoreList: [
    'googlevideo.com',
    'doubleclick.net',
    'googlesyndication.com',
    'imasdk.googleapis.com',
    'amazon-adsystem.com',
    'moatads.com',
  ].join('\n'),
});

export const VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'mkv', 'mov', 'flv', 'f4v', 'avi', 'wmv', 'asf', '3gp', '3g2', 'ogv', 'mpg', 'mpeg', 'm2v', 'divx']);
export const AUDIO_EXTS = new Set(['mp3', 'm4a', 'm4b', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'weba', 'wma', 'amr', 'aiff', 'aif', 'ac3', 'mka']);
export const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'jfif', 'png', 'apng', 'gif', 'webp', 'avif', 'bmp', 'svg', 'ico', 'tif', 'tiff', 'heic', 'heif']);

export const MIME_EXT = {
  'video/mp4': 'mp4', 'video/x-m4v': 'm4v', 'video/webm': 'webm', 'video/x-matroska': 'mkv', 'video/matroska': 'mkv',
  'video/quicktime': 'mov', 'video/x-flv': 'flv', 'video/x-msvideo': 'avi', 'video/avi': 'avi', 'video/msvideo': 'avi',
  'video/x-ms-wmv': 'wmv', 'video/x-ms-asf': 'asf', 'video/3gpp': '3gp', 'video/3gpp2': '3g2', 'video/ogg': 'ogv',
  'video/mpeg': 'mpg', 'video/mp2t': 'ts', 'application/mp4': 'mp4', 'application/ogg': 'ogg',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mpeg3': 'mp3', 'audio/x-mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a', 'audio/aac': 'aac', 'audio/x-aac': 'aac', 'audio/aacp': 'aac', 'audio/ogg': 'ogg', 'audio/opus': 'opus',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/vnd.wave': 'wav', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'audio/webm': 'weba', 'audio/x-ms-wma': 'wma', 'audio/amr': 'amr', 'audio/3gpp': '3gp', 'audio/x-matroska': 'mka',
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/pjpeg': 'jpg', 'image/png': 'png', 'image/apng': 'png', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/svg+xml': 'svg', 'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico', 'image/tiff': 'tiff', 'image/heic': 'heic', 'image/heif': 'heif',
};

export function cleanMime(mime) {
  return String(mime || '').split(';')[0].trim().toLowerCase();
}

export function mimeToExt(mime) {
  return MIME_EXT[cleanMime(mime)] || '';
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** Extension (lowercase) of the last path segment, without the query. */
export function extOf(url) {
  try {
    const last = new URL(url).pathname.split('/').pop() || '';
    const m = /\.([a-z0-9]{1,5})$/i.exec(safeDecode(last));
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

/** File name (decoded) from the URL. */
export function fileNameOf(url) {
  try {
    if (String(url).startsWith('data:')) return '';
    return safeDecode(new URL(url).pathname.split('/').pop() || '');
  } catch {
    return '';
  }
}

export function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

export function originOf(url) {
  try {
    const u = new URL(url);
    return u.origin === 'null' ? '' : u.origin;
  } catch {
    return '';
  }
}

/**
 * Normalizes a media URL: removes the fragment and the range parameters
 * (bytestart/byteend, used for example by Facebook/Instagram) to get the whole file.
 * The query is edited as a string so the encoding of signed URLs is not altered.
 */
export function normalizeMediaUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    if (/(^|[?&])(bytestart|byteend)=/i.test(u.search)) {
      const q = u.search.slice(1).split('&').filter((p) => !/^(bytestart|byteend)=/i.test(p)).join('&');
      u.search = q ? `?${q}` : '';
    }
    return u.href;
  } catch {
    return url;
  }
}

/** 32-bit FNV-1a hash in base 36 (for item IDs). */
export function hashString(s) {
  let h = 0x811c9dc5;
  const str = String(s);
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + str.length.toString(36);
}

const RESERVED_WIN = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * Makes a file name acceptable to chrome.downloads (which rejects characters such as
 * " ~ * / : < > ? \ |, control/format characters, and leading/trailing dots and spaces).
 */
export function sanitizeFilename(name, { maxLength = 110, fallback = 'download' } = {}) {
  let s = String(name ?? '');
  try { s = s.normalize('NFC'); } catch { /* ignore */ }
  if (typeof s.toWellFormed === 'function') s = s.toWellFormed();
  s = s.replace(/[\p{Cc}\p{Cf}\p{Noncharacter_Code_Point}\u2028\u2029]/gu, ' ');
  s = s
    .replace(/\s*:\s*/g, ' - ')
    .replace(/[|/\\]/g, '-')
    .replace(/["~*<>?]/g, '')
    .replace(/[\s 　]+/g, ' ');
  s = s.replace(/^[\s.\-]+|[\s.]+$/gu, '');
  const chars = Array.from(s);
  if (chars.length > maxLength) s = chars.slice(0, maxLength).join('').replace(/[\s.]+$/u, '');
  if (RESERVED_WIN.test(s)) s = `_${s}`;
  return s || fallback;
}

/** Sanitizes a relative path (subfolders separated by / or \). */
export function sanitizePath(path) {
  return String(path || '')
    .split(/[\\/]+/)
    .map((c) => sanitizeFilename(c, { maxLength: 60, fallback: '' }))
    .filter(Boolean)
    .join('/');
}

/** Builds "subfolder/name.ext" for chrome.downloads. */
export function buildDownloadPath(subfolder, baseName, ext, { maxLength = 110 } = {}) {
  const dir = sanitizePath(subfolder);
  const cleanExt = String(ext || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  const base = sanitizeFilename(baseName, { maxLength });
  const file = cleanExt ? `${base}.${cleanExt}` : base;
  return dir ? `${dir}/${file}` : file;
}

/** Splits name and extension. */
export function splitExt(name) {
  const m = /^(.*?)(?:\.([a-z0-9]{1,5}))?$/i.exec(String(name || ''));
  return { base: m[1] || '', ext: (m[2] || '').toLowerCase() };
}

const numFormats = new Map();

/** Number with at most one decimal, in the browser language's format ("1,5" / "1.5"). */
function num(n) {
  const loc = uiLocale();
  let f = numFormats.get(loc);
  if (!f) {
    try { f = new Intl.NumberFormat(loc, { maximumFractionDigits: 1 }); } catch { f = new Intl.NumberFormat('en', { maximumFractionDigits: 1 }); }
    numFormats.set(loc, f);
  }
  return f.format(n);
}

export function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i === 0 || n >= 100 ? Math.round(n) : num(n)} ${u[i]}`;
}

export function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (v) => String(v).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function formatBitrate(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1e6) return `${num(bps / 1e6)} Mbps`;
  return `${Math.round(bps / 1e3)} kbps`;
}

/** Label such as "1080p60" (uses the shorter side, so vertical videos are labeled correctly). */
export function qualityLabel(width, height, fps) {
  if (!width && !height) return '';
  const p = width && height ? Math.min(width, height) : (height || width);
  const f = fps && fps > 31 ? Math.round(fps) : '';
  return `${p}p${f}`;
}

export function codecName(codecs) {
  const c = String(codecs || '').toLowerCase();
  const names = [];
  if (/avc1|avc3/.test(c)) names.push('H.264');
  if (/hvc1|hev1/.test(c)) names.push('HEVC');
  if (/dvh1|dvhe/.test(c)) names.push('Dolby Vision');
  if (/av01/.test(c)) names.push('AV1');
  if (/vp09|vp9/.test(c)) names.push('VP9');
  if (/vp08|vp8/.test(c)) names.push('VP8');
  if (/mp4a\.40\.(5|29)/.test(c)) names.push('HE-AAC');
  else if (/mp4a\.40|mp4a\.67|mp4a\.66/.test(c)) names.push('AAC');
  else if (/mp4a\.69|mp4a\.6b|mp3/.test(c)) names.push('MP3');
  if (/ec-3/.test(c)) names.push('E-AC-3');
  else if (/ac-3/.test(c)) names.push('AC-3');
  if (/opus/.test(c)) names.push('Opus');
  if (/flac/.test(c)) names.push('FLAC');
  return names.join(' + ');
}

export function isAudioOnlyCodecs(codecs) {
  const parts = String(codecs || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return false;
  return parts.every((p) => /^(mp4a|ac-3|ec-3|opus|flac|mp3|vorbis|alac|dtsc|dtse|dtsh)/.test(p));
}

export function parseIgnoreList(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && !s.startsWith('#'));
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); return; }
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

export function randomId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}
