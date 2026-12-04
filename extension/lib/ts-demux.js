// Demuxer MPEG-TS (segmenti HLS) -> campioni H.264 / AAC / MP3 pronti per il muxer MP4.
import { concatBytes, readU32, bytesEqual, BitReader } from './bytes.js';
import { parseH264SPS, isH264ISlice, parseADTSHeader, parseMpegAudioHeader, unescapeRbsp } from './codecs.js';
import { looksLikeMp4 } from './mp4-reader.js';

const PKT = 188;
const WRAP = 8589934592; // 2^33: i timestamp PES sono a 33 bit

const STREAM_TYPES = {
  0x1b: { kind: 'video', codec: 'avc' },
  0x24: { kind: 'video', codec: 'hevc' },
  0x01: { kind: 'video', codec: 'mpeg1' },
  0x02: { kind: 'video', codec: 'mpeg2' },
  0x10: { kind: 'video', codec: 'mpeg4' },
  0xea: { kind: 'video', codec: 'vc1' },
  0x0f: { kind: 'audio', codec: 'aac' },
  0x11: { kind: 'audio', codec: 'aac-latm' },
  0x03: { kind: 'audio', codec: 'mp3' },
  0x04: { kind: 'audio', codec: 'mp3' },
  0x81: { kind: 'audio', codec: 'ac3' },
  0x87: { kind: 'audio', codec: 'eac3' },
  0x82: { kind: 'audio', codec: 'dts' },
  // SAMPLE-AES (Apple): non decifrabile senza chiave/DRM
  0xdb: { kind: 'video', codec: 'avc', encrypted: true },
  0xcf: { kind: 'audio', codec: 'aac', encrypted: true },
  0xc1: { kind: 'audio', codec: 'ac3', encrypted: true },
  0xc2: { kind: 'audio', codec: 'eac3', encrypted: true },
};

function classifyPrivate(desc) {
  let i = 0;
  while (i + 2 <= desc.length) {
    const tag = desc[i];
    const len = desc[i + 1];
    const body = desc.subarray(i + 2, i + 2 + len);
    if (tag === 0x6a) return { kind: 'audio', codec: 'ac3' };
    if (tag === 0x7a) return { kind: 'audio', codec: 'eac3' };
    if (tag === 0x7b) return { kind: 'audio', codec: 'dts' };
    if (tag === 0x05 && body.length >= 4) {
      const id = String.fromCharCode(body[0], body[1], body[2], body[3]);
      if (id === 'AC-3') return { kind: 'audio', codec: 'ac3' };
      if (id === 'EAC3') return { kind: 'audio', codec: 'eac3' };
      if (id === 'Opus') return { kind: 'audio', codec: 'opus' };
      if (id === 'HEVC') return { kind: 'video', codec: 'hevc' };
    }
    i += 2 + len;
  }
  return null;
}

function readPts(d, o) {
  return ((d[o] >> 1) & 0x07) * 1073741824 + ((d[o + 1] << 22) | ((d[o + 2] >> 1) << 15) | (d[o + 3] << 7) | (d[o + 4] >> 1));
}

function unwrap(ts, ref) {
  while (ts - ref > WRAP / 2) ts -= WRAP;
  while (ref - ts > WRAP / 2) ts += WRAP;
  return ts;
}

function findSync(b, from) {
  for (let i = from; i + PKT <= b.length; i++) {
    if (b[i] === 0x47 && (i + PKT >= b.length || b[i + PKT] === 0x47)) return i;
  }
  return -1;
}

export class TsDemuxer {
  constructor() {
    this.pmtPid = -1;
    this.video = null;
    this.audio = null;
    this.streams = [];
    this.pmtSeen = false;
    this.psi = new Map();
    this.pes = new Map();
    this.leftover = null;
    this.out = { video: [], audio: [] };
  }

  push(data) {
    let b = data;
    if (this.leftover) {
      b = concatBytes([this.leftover, data]);
      this.leftover = null;
    }
    const n = b.length;
    let i = 0;
    while (i + PKT <= n) {
      if (b[i] !== 0x47) {
        const s = findSync(b, i);
        if (s < 0) {
          this.leftover = b.slice(Math.max(i, n - PKT + 1));
          return;
        }
        i = s;
        continue;
      }
      this.packet(b, i);
      i += PKT;
    }
    if (i < n) this.leftover = b.slice(i);
  }

  packet(b, o) {
    if (b[o + 1] & 0x80) return; // transport_error_indicator
    const pusi = (b[o + 1] & 0x40) !== 0;
    const pid = ((b[o + 1] & 0x1f) << 8) | b[o + 2];
    const afc = (b[o + 3] >> 4) & 3;
    if (!(afc & 1)) return;
    let p = o + 4;
    if (afc === 3) p += 1 + b[o + 4];
    const end = o + PKT;
    if (p >= end) return;
    const payload = b.subarray(p, end);
    if (pid === 0 || pid === this.pmtPid) this.psiData(pid, payload, pusi);
    else if ((this.video && pid === this.video.pid) || (this.audio && pid === this.audio.pid)) this.pesData(pid, payload, pusi);
  }

  psiData(pid, payload, pusi) {
    let st = this.psi.get(pid);
    if (pusi) {
      const ptr = payload[0];
      if (st && ptr > 0) {
        st.push(payload.subarray(1, 1 + ptr));
        this.tryPsi(pid, st);
      }
      st = [payload.subarray(1 + ptr)];
      this.psi.set(pid, st);
    } else if (st) {
      st.push(payload);
    } else {
      return;
    }
    this.tryPsi(pid, st);
  }

  tryPsi(pid, parts) {
    if (this.psi.get(pid) !== parts) return;
    const sec = parts.length === 1 ? parts[0] : concatBytes(parts);
    if (sec.length < 3) return;
    if (sec[0] === 0xff) { this.psi.delete(pid); return; }
    const len = ((sec[1] & 0x0f) << 8) | sec[2];
    if (sec.length < 3 + len) {
      if (parts.length > 1) { parts.length = 0; parts.push(sec); }
      return;
    }
    this.psi.delete(pid);
    const s = sec.subarray(0, 3 + len);
    if (pid === 0) this.parsePAT(s);
    else this.parsePMT(s);
  }

  parsePAT(s) {
    if (s[0] !== 0x00) return;
    const end = s.length - 4;
    for (let i = 8; i + 4 <= end; i += 4) {
      const prog = (s[i] << 8) | s[i + 1];
      if (prog !== 0) {
        this.pmtPid = ((s[i + 2] & 0x1f) << 8) | s[i + 3];
        break;
      }
    }
  }

  parsePMT(s) {
    if (s[0] !== 0x02 || s.length < 16) return;
    const end = s.length - 4;
    const progInfoLen = ((s[10] & 0x0f) << 8) | s[11];
    let i = 12 + progInfoLen;
    let video = null;
    let audio = null;
    const streams = [];
    while (i + 5 <= end) {
      const type = s[i];
      const pid = ((s[i + 1] & 0x1f) << 8) | s[i + 2];
      const esLen = ((s[i + 3] & 0x0f) << 8) | s[i + 4];
      const desc = s.subarray(i + 5, Math.min(end, i + 5 + esLen));
      const info = STREAM_TYPES[type] || (type === 0x06 ? classifyPrivate(desc) : null);
      streams.push({ type, pid, ...(info || {}) });
      if (info && info.kind === 'video' && !video) video = { pid, ...info };
      if (info && info.kind === 'audio' && !audio) audio = { pid, ...info };
      i += 5 + esLen;
    }
    this.video = video;
    this.audio = audio;
    this.streams = streams;
    this.pmtSeen = true;
  }

  pesData(pid, payload, pusi) {
    let st = this.pes.get(pid);
    if (pusi) {
      if (st) this.finishPES(pid, st);
      st = { parts: [payload], size: payload.length, total: -1 };
      this.pes.set(pid, st);
      if (payload.length >= 6) {
        const len = (payload[4] << 8) | payload[5];
        st.total = len ? len + 6 : -1;
      }
    } else {
      if (!st) return;
      st.parts.push(payload);
      st.size += payload.length;
    }
    if (st.total > 0 && st.size >= st.total) {
      this.finishPES(pid, st);
      this.pes.delete(pid);
    }
  }

  finishPES(pid, st) {
    const d = st.parts.length === 1 ? st.parts[0] : concatBytes(st.parts, st.size);
    if (d.length < 9 || d[0] !== 0 || d[1] !== 0 || d[2] !== 1) return;
    const flags = d[7];
    const hdrLen = d[8];
    let pts = null;
    let dts = null;
    if ((flags & 0x80) && d.length >= 14) pts = readPts(d, 9);
    if ((flags & 0x40) && d.length >= 19) dts = readPts(d, 14);
    const start = 9 + hdrLen;
    const len = (d[4] << 8) | d[5];
    const end = len ? Math.min(d.length, 6 + len) : d.length;
    if (start >= end) return;
    const es = d.subarray(start, end);
    const isVideo = this.video && pid === this.video.pid;
    (isVideo ? this.out.video : this.out.audio).push({ data: es, pts, dts: dts ?? pts });
  }

  flush() {
    for (const [pid, st] of this.pes) this.finishPES(pid, st);
    this.pes.clear();
  }

  take() {
    const o = this.out;
    this.out = { video: [], audio: [] };
    return o;
  }
}

/** Divide un flusso Annex-B nelle singole NAL unit. */
export function splitAnnexB(d) {
  const out = [];
  const n = d.length;
  let i = 0;
  let start = -1;
  while (i + 2 < n) {
    const c = d[i + 2];
    if (c > 1) { i += 3; continue; }
    if (c === 1 && d[i + 1] === 0 && d[i] === 0) {
      if (start >= 0) {
        let end = i;
        while (end > start && d[end - 1] === 0) end--;
        if (end > start) out.push(d.subarray(start, end));
      }
      i += 3;
      start = i;
      continue;
    }
    i++;
  }
  if (start >= 0 && start < n) {
    let end = n;
    while (end > start && d[end - 1] === 0) end--;
    if (end > start) out.push(d.subarray(start, end));
  }
  return out;
}

export class H264Parser {
  constructor() {
    this.cur = null;
    this.carry = null;
    this.samples = [];
    this.sps = [];
    this.pps = [];
    this.spsById = new Map();
    this.ppsById = new Map();
    this.paramChanged = false;
    this.info = null;
  }

  push(data, pts, dts) {
    const nals = splitAnnexB(data);
    if (pts === null) {
      // PES senza timestamp: continuazione dell'access unit corrente
      if (this.cur) for (const nal of nals) this.cur.nals.push(nal);
      else this.carry = this.carry ? this.carry.concat(nals) : nals;
      return;
    }
    this.finish();
    this.cur = { nals, pts, dts: dts ?? pts };
  }

  finish() {
    const au = this.cur;
    if (!au) return;
    this.cur = null;
    let nals = au.nals;
    if (this.carry) {
      nals = this.carry.concat(nals);
      this.carry = null;
    }
    const kept = [];
    let vcl = false;
    let idr = false;
    let iSlice = false;
    let size = 0;
    for (const nal of nals) {
      if (!nal.length) continue;
      const t = nal[0] & 0x1f;
      if (t === 9 || t === 12) continue; // access unit delimiter, filler
      if (t === 7) this.onSPS(nal);
      else if (t === 8) this.onPPS(nal);
      else if (t >= 1 && t <= 5) {
        if (!vcl) iSlice = t === 5 || isH264ISlice(nal);
        vcl = true;
        if (t === 5) idr = true;
      }
      kept.push(nal);
      size += 4 + nal.length;
    }
    if (!vcl) {
      // Solo parametri/SEI: li anteponiamo al prossimo access unit
      this.carry = kept.length ? kept : null;
      return;
    }
    this.samples.push({ nals: kept, size, pts: au.pts, dts: au.dts, key: idr, iSlice });
  }

  onSPS(nal) {
    let id = 0;
    try { id = new BitReader(unescapeRbsp(nal.subarray(4), 8)).ue(); } catch { /* ignora */ }
    const prev = this.spsById.get(id);
    if (!prev) {
      const copy = nal.slice();
      this.spsById.set(id, copy);
      this.sps.push(copy);
      if (!this.info) {
        try { this.info = parseH264SPS(copy); } catch { /* SPS non analizzabile */ }
      }
    } else if (!bytesEqual(prev, nal)) {
      this.paramChanged = true;
    }
  }

  onPPS(nal) {
    let id = 0;
    try { id = new BitReader(unescapeRbsp(nal.subarray(1), 8)).ue(); } catch { /* ignora */ }
    const prev = this.ppsById.get(id);
    if (!prev) {
      const copy = nal.slice();
      this.ppsById.set(id, copy);
      this.pps.push(copy);
    } else if (!bytesEqual(prev, nal)) {
      this.paramChanged = true;
    }
  }

  take() {
    const s = this.samples;
    this.samples = [];
    return s;
  }
}

/** Base per i parser audio: assegna i timestamp contando i frame e si riallinea al PTS. */
class AudioFrameParser {
  constructor() {
    this.rem = null;
    this.frames = [];
    this.config = null;
    this.configChanged = false;
    this.next = null;
  }

  resetTiming() {
    this.next = null;
    this.rem = null;
  }

  timeFor(pts, ticks) {
    if (pts !== null && (this.next === null || Math.abs(pts - this.next) > ticks)) this.next = pts;
    if (this.next === null) this.next = 0;
    const t = this.next;
    this.next += ticks;
    return t;
  }

  push(data, pts) {
    let buf = data;
    let newStart = 0;
    if (this.rem) {
      buf = concatBytes([this.rem, data]);
      newStart = this.rem.length;
      this.rem = null;
    }
    let o = 0;
    let ptsPending = pts;
    while (o + 4 <= buf.length) {
      const f = this.parseFrame(buf, o);
      if (!f) { o++; continue; }
      if (o + f.frameLen > buf.length) break;
      if (!this.config) this.config = f;
      else if (!this.sameConfig(f)) this.configChanged = true;
      const ticks = (f.samples * 90000) / this.config.sampleRate;
      let usePts = null;
      if (ptsPending !== null && o >= newStart) { usePts = ptsPending; ptsPending = null; }
      const t = this.timeFor(usePts, ticks);
      this.frames.push({ data: buf.subarray(o + f.headerLen, o + f.frameLen), pts: t, samples: f.samples });
      o += f.frameLen;
    }
    if (o < buf.length) this.rem = buf.slice(o);
  }

  take() {
    const f = this.frames;
    this.frames = [];
    return f;
  }
}

export class AdtsParser extends AudioFrameParser {
  constructor() { super(); this.codec = 'aac'; }

  parseFrame(buf, o) {
    const h = parseADTSHeader(buf, o);
    if (!h) return null;
    return { ...h, samples: 1024 * h.rawBlocks };
  }

  sameConfig(h) {
    return h.srIdx === this.config.srIdx && h.channels === this.config.channels && h.objectType === this.config.objectType;
  }
}

export class MpegAudioParser extends AudioFrameParser {
  constructor() { super(); this.codec = 'mp3'; }

  parseFrame(buf, o) {
    const h = parseMpegAudioHeader(buf, o);
    if (!h) return null;
    // Nel formato MP4 il campione MP3 include l'header del frame
    return { ...h, headerLen: 0, samples: h.samplesPerFrame };
  }

  sameConfig(h) {
    return h.sampleRate === this.config.sampleRate && h.channels === this.config.channels;
  }
}

function syncsafe(b, o) {
  return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}

/** Lunghezza dei tag ID3 iniziali (0 se assenti). */
export function id3Length(u8) {
  let o = 0;
  while (o + 10 <= u8.length && u8[o] === 0x49 && u8[o + 1] === 0x44 && u8[o + 2] === 0x33) {
    o += 10 + syncsafe(u8, o + 6) + ((u8[o + 5] & 0x10) ? 10 : 0);
  }
  return Math.min(o, u8.length);
}

/** Timestamp "com.apple.streaming.transportStreamTimestamp" dei segmenti audio HLS. */
function id3Timestamp(tag, version) {
  let p = 0;
  while (p + 10 <= tag.length) {
    const id = String.fromCharCode(tag[p], tag[p + 1], tag[p + 2], tag[p + 3]);
    const size = version >= 4 ? syncsafe(tag, p + 4) : readU32(tag, p + 4);
    if (!/^[A-Z0-9]{4}$/.test(id) || size <= 0) break;
    if (id === 'PRIV') {
      const body = tag.subarray(p + 10, p + 10 + size);
      const z = body.indexOf(0);
      if (z > 0) {
        const owner = String.fromCharCode(...body.subarray(0, z));
        if (owner === 'com.apple.streaming.transportStreamTimestamp' && body.length >= z + 9) {
          const d = body.subarray(z + 1, z + 9);
          return (d[3] & 1) * 4294967296 + readU32(d, 4);
        }
      }
    }
    p += 10 + size;
  }
  return null;
}

/**
 * Estrae campioni da segmenti TS o da audio "packed" (ADTS/MP3 con ID3).
 * Mantiene lo stato tra un segmento e l'altro.
 */
export class TsSampleExtractor {
  constructor() {
    this.demux = new TsDemuxer();
    this.h264 = new H264Parser();
    this.audioParser = null;
    this.vRef = null;
    this.aRef = null;
  }

  get audioCodec() { return this.audioParser ? this.audioParser.codec : null; }

  unwrapV(ts) {
    if (ts === null || ts === undefined) return null;
    if (this.vRef !== null) ts = unwrap(ts, this.vRef);
    this.vRef = ts;
    return ts;
  }

  unwrapA(ts) {
    if (ts === null || ts === undefined) return null;
    if (this.aRef !== null) ts = unwrap(ts, this.aRef);
    else if (this.vRef !== null) ts = unwrap(ts, this.vRef);
    this.aRef = ts;
    return ts;
  }

  ensureAudioParser(codec) {
    if (!this.audioParser) this.audioParser = codec === 'mp3' ? new MpegAudioParser() : new AdtsParser();
  }

  push(u8) {
    this.demux.push(u8);
    this.drain();
  }

  drain() {
    const { video, audio } = this.demux.take();
    for (const p of video) this.h264.push(p.data, this.unwrapV(p.pts), this.unwrapV(p.dts));
    if (audio.length) {
      this.ensureAudioParser(this.demux.audio && this.demux.audio.codec);
      for (const p of audio) this.audioParser.push(p.data, this.unwrapA(p.pts));
    }
  }

  /** Segmento audio "packed" (es. .aac con tag ID3 e timestamp). */
  pushPacked(u8) {
    let o = 0;
    let pts = null;
    while (o + 10 <= u8.length && u8[o] === 0x49 && u8[o + 1] === 0x44 && u8[o + 2] === 0x33) {
      const size = syncsafe(u8, o + 6);
      const t = id3Timestamp(u8.subarray(o + 10, o + 10 + size), u8[o + 3]);
      if (t !== null) pts = t;
      o += 10 + size + ((u8[o + 5] & 0x10) ? 10 : 0);
    }
    const payload = u8.subarray(o);
    if (!this.audioParser) {
      let codec = null;
      for (let i = 0; i < Math.min(payload.length - 4, 4096) && !codec; i++) {
        if (parseADTSHeader(payload, i)) codec = 'aac';
        else if (parseMpegAudioHeader(payload, i)) codec = 'mp3';
      }
      this.ensureAudioParser(codec || 'aac');
    }
    this.audioParser.push(payload, this.unwrapA(pts));
  }

  /** Da chiamare a fine flusso o prima di una discontinuità. */
  flush() {
    this.demux.flush();
    this.drain();
    this.h264.finish();
  }

  /** Nuova timeline (discontinuità HLS): azzera PID e riferimenti temporali. */
  resetTimeline() {
    const keepH264 = this.h264;
    this.demux = new TsDemuxer();
    this.h264 = keepH264;
    this.vRef = null;
    this.aRef = null;
    if (this.audioParser) this.audioParser.resetTiming();
  }

  take() {
    return { video: this.h264.take(), audio: this.audioParser ? this.audioParser.take() : [] };
  }
}

/** Legge PAT/PMT dei primi pacchetti per sapere quali codec contiene il segmento. */
export function probeTsStreams(u8) {
  const d = new TsDemuxer();
  d.push(u8.subarray(0, Math.min(u8.length, PKT * 3000)));
  return {
    pmt: d.pmtSeen,
    video: d.video ? d.video.codec : null,
    audio: d.audio ? d.audio.codec : null,
    encrypted: !!((d.video && d.video.encrypted) || (d.audio && d.audio.encrypted)),
  };
}

/** Riconosce il formato di un segmento: 'ts' | 'fmp4' | 'adts' | 'mp3' | 'unknown'. */
export function sniffFormat(u8) {
  if (looksLikeMp4(u8)) return 'fmp4';
  const id3 = id3Length(u8);
  const body = id3 ? u8.subarray(id3) : u8;
  for (let i = 0; i < Math.min(PKT, body.length); i++) {
    if (body[i] === 0x47 && (body.length <= i + PKT || body[i + PKT] === 0x47)
      && (body.length <= i + 2 * PKT || body[i + 2 * PKT] === 0x47)) {
      return 'ts';
    }
  }
  if (parseADTSHeader(body, 0)) return 'adts';
  if (parseMpegAudioHeader(body, 0)) return 'mp3';
  if (id3) {
    for (let i = 0; i < Math.min(body.length - 4, 4096); i++) {
      if (parseADTSHeader(body, i)) return 'adts';
      if (parseMpegAudioHeader(body, i)) return 'mp3';
    }
  }
  return 'unknown';
}
