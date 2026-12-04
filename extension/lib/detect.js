// Classificazione delle risposte di rete (stessa logica di Video DownloadHelper):
// manifest HLS/DASH riconosciuti da MIME o URL, file audio/video da MIME o estensione,
// segmenti di streaming ignorati.
import { cleanMime, extOf, mimeToExt, VIDEO_EXTS, AUDIO_EXTS } from './util.js';

const HLS_MIME = /mpegurl/i;
const DASH_MIME = /dash\+xml|vnd\.mpeg\.dash/i;
const SEGMENT_EXT = new Set(['ts', 'm4s', 'm2ts', 'mts', 'm4f', 'cmfv', 'cmfa', 'cmft', 'vtt', 'webvtt']);
const SEGMENT_MIME = /^(video\/mp2t|video\/iso\.segment|audio\/iso\.segment|text\/vtt)$/i;
const NOT_MEDIA_MIME = /^(text\/(html|css|javascript|xml)|application\/(json|javascript|x-javascript|ecmascript|xhtml\+xml|wasm|pdf|zip)|image\/|font\/)/i;
const GENERIC_MIME = /^(application\/(octet-stream|x-download|force-download|binary|unknown)|binary\/octet-stream|text\/plain)$/i;

/** Estrae il nome file da Content-Disposition. */
export function dispositionFilename(cd) {
  if (!cd) return '';
  let m = /filename\*\s*=\s*(?:UTF-8|utf-8)?'[^']*'([^;]+)/i.exec(cd);
  if (m) {
    try { return decodeURIComponent(m[1].trim().replace(/^"|"$/g, '')); } catch { /* prosegui */ }
  }
  m = /filename\s*=\s*"([^"]*)"/i.exec(cd) || /filename\s*=\s*([^;]+)/i.exec(cd);
  return m ? m[1].trim() : '';
}

/**
 * @returns {null | { streamType: 'hls'|'dash'|'sniff'|'file', kind?: 'video'|'audio', ext?: string, mime?: string }}
 */
export function classifyResponse({ url, mime, type, disposition }) {
  const m = cleanMime(mime);
  const ext = extOf(url);
  const lower = String(url).toLowerCase();

  if (HLS_MIME.test(m) || ext === 'm3u8') return { streamType: 'hls' };
  if (DASH_MIME.test(m) || ext === 'mpd') return { streamType: 'dash' };
  if (SEGMENT_EXT.has(ext) || SEGMENT_MIME.test(m)) return null;

  // Manifest senza estensione (es. ".../playlist?format=m3u8" o servito come text/plain)
  if ((!m || GENERIC_MIME.test(m)) && /m3u8|\.mpd([?#&/]|$)|[/_-]hls[/_.-]|manifest\.mpd/i.test(lower)
      && type !== 'media') {
    return { streamType: 'sniff' };
  }

  let kind = null;
  if (m.startsWith('video/')) kind = 'video';
  else if (m.startsWith('audio/')) kind = 'audio';
  else if (m === 'application/mp4' || m === 'application/ogg' || m === 'application/x-mpegurl') kind = 'video';

  const fileExt = (() => {
    const dn = dispositionFilename(disposition);
    const dm = /\.([a-z0-9]{1,5})$/i.exec(dn);
    return dm ? dm[1].toLowerCase() : ext;
  })();

  if (!kind && (!m || GENERIC_MIME.test(m) || type === 'media')) {
    if (VIDEO_EXTS.has(fileExt)) kind = 'video';
    else if (AUDIO_EXTS.has(fileExt)) kind = 'audio';
    else if (type === 'media' && !NOT_MEDIA_MIME.test(m)) kind = 'video';
  }
  if (!kind) return null;
  if (NOT_MEDIA_MIME.test(m)) return null;

  let outExt = mimeToExt(m);
  if (!outExt || outExt === 'ts') outExt = VIDEO_EXTS.has(fileExt) || AUDIO_EXTS.has(fileExt) ? fileExt : (kind === 'audio' ? 'mp3' : 'mp4');
  return { streamType: 'file', kind, ext: outExt, mime: m };
}

/** Dimensione totale da Content-Length o Content-Range ("bytes 0-1/12345"). */
export function sizeFromHeaders(h) {
  const cr = h['content-range'];
  if (cr) {
    const m = /\/(\d+)\s*$/.exec(cr);
    if (m) return +m[1];
  }
  const cl = parseInt(h['content-length'], 10);
  return Number.isFinite(cl) ? cl : 0;
}

/** "Forma" di un URL con i numeri sostituiti: serve a riconoscere sequenze di segmenti. */
export function urlShape(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname.replace(/\d+/g, '#')}`;
  } catch {
    return url;
  }
}
