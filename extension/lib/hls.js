// Parser di playlist HLS (M3U8): master (varianti/risoluzioni) e media (segmenti).
import { fail } from './i18n.js';

export function isM3U8(text) {
  return /^\s*#EXTM3U/.test(String(text || '').replace(/^﻿/, ''));
}

export function parseAttributeList(str) {
  const out = {};
  const re = /([A-Z0-9-]+)\s*=\s*("[^"]*"|[^,]*)/gi;
  let m;
  while ((m = re.exec(str))) {
    let v = m[2].trim();
    if (v.startsWith('"')) v = v.slice(1, -1);
    out[m[1].toUpperCase()] = v;
  }
  return out;
}

function hexToBytes(hex) {
  let h = String(hex || '').replace(/^0x/i, '');
  if (h.length % 2) h = `0${h}`;
  if (!/^[0-9a-f]*$/i.test(h)) return null;
  const out = new Uint8Array(16);
  const bytes = new Uint8Array(h.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(h.substr(i * 2, 2), 16);
  out.set(bytes.subarray(Math.max(0, bytes.length - 16)), Math.max(0, 16 - bytes.length));
  return out;
}

function parseByteRange(spec) {
  const m = /^\s*(\d+)(?:@(\d+))?\s*$/.exec(spec || '');
  if (!m) return null;
  return { length: +m[1], offset: m[2] !== undefined ? +m[2] : null };
}

/** Una chiave rende il flusso non scaricabile se non è AES-128 standard ("identity"). */
export function isDrmKey(k) {
  const method = (k.METHOD || k.method || '').toUpperCase();
  if (!method || method === 'NONE') return false;
  const fmt = (k.KEYFORMAT || k.keyFormat || 'identity').toLowerCase();
  return !(method === 'AES-128' && fmt === 'identity');
}

export function parseM3U8(text, baseUrl) {
  const src = String(text || '').replace(/^﻿/, '');
  if (!isM3U8(src)) throw fail('errNotM3u8');
  const lines = src.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const resolve = (u) => {
    try { return new URL(u, baseUrl).href; } catch { return u; }
  };
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) return parseMaster(lines, resolve);
  return parseMedia(lines, resolve);
}

function parseMaster(lines, resolve) {
  const variants = [];
  const media = [];
  const sessionKeys = [];
  let pending = null;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pending = parseAttributeList(line.slice(18));
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttributeList(line.slice(13));
      media.push({
        type: (a.TYPE || '').toUpperCase(),
        groupId: a['GROUP-ID'] || '',
        name: a.NAME || '',
        language: a.LANGUAGE || '',
        default: a.DEFAULT === 'YES',
        autoselect: a.AUTOSELECT === 'YES',
        channels: a.CHANNELS || '',
        uri: a.URI ? resolve(a.URI) : null,
      });
      continue;
    }
    if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      sessionKeys.push(parseAttributeList(line.slice(19)));
      continue;
    }
    if (line.startsWith('#')) continue;
    if (pending) {
      const a = pending;
      pending = null;
      const res = /^(\d+)x(\d+)$/i.exec(a.RESOLUTION || '');
      variants.push({
        uri: resolve(line),
        bandwidth: parseInt(a.BANDWIDTH, 10) || 0,
        averageBandwidth: parseInt(a['AVERAGE-BANDWIDTH'], 10) || 0,
        width: res ? +res[1] : 0,
        height: res ? +res[2] : 0,
        frameRate: parseFloat(a['FRAME-RATE']) || 0,
        codecs: a.CODECS || '',
        audio: a.AUDIO || null,
        subtitles: a.SUBTITLES || null,
        name: a.NAME || '',
      });
    }
  }
  return {
    type: 'master',
    variants,
    media,
    sessionKeys,
    drm: sessionKeys.some(isDrmKey),
  };
}

function parseMedia(lines, resolve) {
  let targetDuration = 0;
  let mediaSequence = 0;
  let discSeq = 0;
  let endList = false;
  let playlistType = '';
  let segDuration = null;
  let byteRange = null;
  let discontinuity = false;
  let gap = false;
  let keys = new Map(); // KEYFORMAT -> chiave
  let map = null;
  let index = 0;
  let drm = false;
  let encrypted = null;
  const lastRangeEnd = new Map();
  const segments = [];

  const currentKey = () => {
    const identity = keys.get('identity');
    if (identity && identity.method === 'AES-128') return identity;
    return null;
  };

  for (const line of lines) {
    if (line[0] === '#') {
      if (line.startsWith('#EXTINF:')) {
        const v = line.slice(8);
        const c = v.indexOf(',');
        segDuration = parseFloat(c >= 0 ? v.slice(0, c) : v) || 0;
      } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
        targetDuration = parseFloat(line.slice(22)) || 0;
      } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = parseInt(line.slice(22), 10) || 0;
      } else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
        discSeq = parseInt(line.slice(30), 10) || 0;
      } else if (line === '#EXT-X-DISCONTINUITY') {
        discontinuity = true;
      } else if (line === '#EXT-X-ENDLIST') {
        endList = true;
      } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
        playlistType = line.slice(21).trim().toUpperCase();
      } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
        byteRange = parseByteRange(line.slice(17));
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const a = parseAttributeList(line.slice(11));
        const method = (a.METHOD || 'NONE').toUpperCase();
        const fmt = (a.KEYFORMAT || 'identity').toLowerCase();
        if (method === 'NONE') {
          keys = new Map();
        } else {
          if (isDrmKey(a)) drm = true;
          else encrypted = 'AES-128';
          keys.set(fmt, {
            method,
            keyFormat: fmt,
            uri: a.URI ? resolve(a.URI) : null,
            iv: a.IV ? hexToBytes(a.IV) : null,
          });
        }
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const a = parseAttributeList(line.slice(11));
        let range = null;
        if (a.BYTERANGE) {
          const r = parseByteRange(a.BYTERANGE);
          if (r) range = { offset: r.offset ?? 0, length: r.length };
        }
        map = a.URI ? { uri: resolve(a.URI), range, key: currentKey() } : null;
      } else if (line === '#EXT-X-GAP') {
        gap = true;
      }
      continue;
    }

    // Riga URI di un segmento
    const uri = resolve(line);
    let range = null;
    if (byteRange) {
      const off = byteRange.offset ?? (lastRangeEnd.get(uri) ?? 0);
      range = { offset: off, length: byteRange.length };
      lastRangeEnd.set(uri, off + byteRange.length);
    }
    // Come hls.js: ogni tag DISCONTINUITY incrementa il numero di sequenza, così la
    // numerazione resta coerente tra un ricaricamento e l'altro delle playlist live.
    if (discontinuity) discSeq++;
    if (!gap) {
      segments.push({
        uri,
        duration: segDuration ?? 0,
        range,
        discontinuity,
        discSeq,
        key: currentKey(),
        map,
        seq: mediaSequence + index,
      });
    }
    index++;
    segDuration = null;
    byteRange = null;
    discontinuity = false;
    gap = false;
  }

  let duration = 0;
  for (const s of segments) duration += s.duration;
  return {
    type: 'media',
    targetDuration,
    mediaSequence,
    endList,
    live: !endList,
    playlistType,
    segments,
    duration,
    drm,
    encrypted,
    isFmp4: segments.some((s) => s.map),
  };
}

/** Sceglie la variante migliore (risoluzione, poi bitrate). */
export function pickBestVariant(master) {
  return [...master.variants].sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth))[0] || null;
}

/** Sceglie la traccia audio di un gruppo (lingua preferita > DEFAULT > prima). */
export function pickRendition(renditions, preferredLang) {
  if (!renditions || !renditions.length) return null;
  const pref = String(preferredLang || '').toLowerCase();
  if (pref) {
    const r = renditions.find((m) => (m.language || '').toLowerCase().startsWith(pref));
    if (r) return r;
  }
  return renditions.find((m) => m.default) || renditions.find((m) => m.autoselect) || renditions[0];
}
