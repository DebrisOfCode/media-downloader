// Muxer MP4 progressivo (moov in testa, "faststart"): unisce tracce video/audio in un unico file.
import { ByteWriter, box, fullBox, GrowArray, concatBytes, bytesEqual } from './bytes.js';
import { fail } from './i18n.js';

const MOVIE_TS = 1000;
const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];
const SYNC = 1;
const ISLICE = 2;
const SYNC_KNOWN = 4;

function toBlobPart(u8) {
  // Il Blob copia i byte: libera subito il buffer del segmento e consente a Chromium
  // di spostare su disco i download molto grandi.
  return typeof Blob === 'function' ? new Blob([u8]) : u8.slice();
}

/** Una traccia in costruzione: tabelle dei campioni + dati suddivisi in chunk. */
export class Mp4Track {
  constructor({ kind, timescale, language = 'und', mediaTimeShift = null, width = 0, height = 0, displayWidth = 0, displayHeight = 0, codec = '' }) {
    this.kind = kind;
    this.timescale = timescale;
    this.language = language;
    this.mediaTimeShift = mediaTimeShift;
    this.width = width;
    this.height = height;
    this.displayWidth = displayWidth || width;
    this.displayHeight = displayHeight || height;
    this.codec = codec;
    this.entries = [];
    this.sizes = new GrowArray(Uint32Array);
    this.dts = new GrowArray(Float64Array);
    this.cts = new GrowArray(Int32Array);
    this.flags = new GrowArray(Uint8Array);
    this.durs = new GrowArray(Float64Array);
    this.chunks = [];
    this.pending = null;
    this.dataBytes = 0;
  }

  get sampleCount() { return this.sizes.length; }

  /** Registra una sample entry (avc1/mp4a/...) e restituisce il suo indice (base 1). */
  addSampleEntry(bytes) {
    const i = this.entries.findIndex((e) => bytesEqual(e, bytes));
    if (i >= 0) return i + 1;
    this.entries.push(bytes);
    return this.entries.length;
  }

  /**
   * Aggiunge campioni consecutivi e i relativi dati (contigui, nello stesso ordine).
   * samples: [{ size, dts, cts, sync (true/false/null), iSlice?, dur? }] con tempi nella timescale della traccia.
   */
  addChunk(samples, data, sdi = 1) {
    if (!samples.length) return;
    let bytes = 0;
    for (const s of samples) {
      this.sizes.push(s.size);
      this.dts.push(s.dts);
      this.cts.push(Math.round(s.cts || 0));
      let f = 0;
      if (s.sync !== null && s.sync !== undefined) f |= SYNC_KNOWN | (s.sync ? SYNC : 0);
      if (s.iSlice) f |= ISLICE;
      this.flags.push(f);
      this.durs.push(s.dur > 0 ? s.dur : NaN);
      bytes += s.size;
    }
    if (bytes !== data.length) throw new Error(`Inconsistent sample data size (${bytes} != ${data.length})`);
    if (this.pending && this.pending.sdi !== sdi) this.flushPending();
    if (!this.pending) this.pending = { parts: [], count: 0, bytes: 0, sdi, time: samples[0].dts, end: samples[0].dts };
    const p = this.pending;
    p.parts.push(data);
    p.count += samples.length;
    p.bytes += bytes;
    const last = samples[samples.length - 1];
    p.end = last.dts + (last.dur > 0 ? last.dur : 0);
    this.dataBytes += bytes;
    if ((p.end - p.time) / this.timescale >= 1 || p.bytes >= 8 * 1024 * 1024) this.flushPending();
  }

  flushPending() {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    const u8 = p.parts.length === 1 ? p.parts[0] : concatBytes(p.parts, p.bytes);
    this.chunks.push({ part: toBlobPart(u8), count: p.count, bytes: p.bytes, sdi: p.sdi, time: p.time });
  }

  typicalDuration(idts, hints) {
    const diffs = [];
    for (let i = 1; i < Math.min(idts.length, 400); i++) {
      const d = idts[i] - idts[i - 1];
      if (d > 0) diffs.push(d);
    }
    if (diffs.length) {
      diffs.sort((a, b) => a - b);
      return diffs[diffs.length >> 1];
    }
    for (let i = 0; i < hints.length; i++) if (hints[i] > 0) return hints[i];
    return this.kind === 'audio' ? 1024 : Math.round(this.timescale / 30);
  }

  /** Calcola durate, sync sample e allineamento temporale. */
  finalize(trackId) {
    this.flushPending();
    const n = this.sizes.length;
    const dts = this.dts.view();
    const hints = this.durs.view();
    const idts = new Float64Array(n);
    for (let i = 0; i < n; i++) idts[i] = Math.round(dts[i]);
    const typical = this.typicalDuration(idts, hints);
    const durations = new Uint32Array(n);
    const maxGap = this.timescale * 30;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      let d = i + 1 < n ? idts[i + 1] - idts[i] : (hints[i] > 0 ? hints[i] : typical);
      const nominal = hints[i] > 0 ? hints[i] : 0;
      if (this.kind === 'audio' && nominal) {
        // L'audio va riprodotto senza interruzioni: si conserva solo un vero "buco".
        if (Math.abs(d - nominal) <= nominal / 2 || d < nominal) d = nominal;
      }
      if (!(d > 0) || d > maxGap) d = nominal || typical;
      durations[i] = Math.max(1, Math.round(d));
      sum += durations[i];
    }

    // Sync sample (solo video)
    let syncList = null;
    if (this.kind === 'video') {
      const flags = this.flags.view();
      let known = false;
      let anySync = false;
      for (let i = 0; i < n; i++) {
        if (flags[i] & SYNC_KNOWN) known = true;
        if (flags[i] & SYNC) anySync = true;
      }
      const list = [];
      if (known && anySync) {
        for (let i = 0; i < n; i++) if (flags[i] & SYNC) list.push(i + 1);
      } else {
        for (let i = 0; i < n; i++) if (flags[i] & ISLICE) list.push(i + 1);
        if (!list.length) {
          let idx = 0;
          for (const c of this.chunks) { list.push(idx + 1); idx += c.count; }
        }
      }
      if (list.length !== n) syncList = list.length ? Uint32Array.from(list) : Uint32Array.of(1);
    }

    // Prima composizione (relativa al primo DTS) entro i primi campioni
    const cts = this.cts.view();
    let minC = Infinity;
    let acc = 0;
    for (let i = 0; i < Math.min(n, 600); i++) {
      minC = Math.min(minC, acc + cts[i]);
      acc += durations[i];
    }
    if (!Number.isFinite(minC)) minC = 0;
    const D0 = n ? idts[0] : 0;
    const M = this.mediaTimeShift;
    const firstAbs = D0 + minC;
    const pStart = M === null || M === undefined ? firstAbs : Math.max(firstAbs, M);
    const sFirst = (M === null || M === undefined ? pStart : pStart - M) / this.timescale;
    const mediaTime = Math.max(0, Math.round(pStart - D0));
    return { trackId, durations, sum, syncList, sFirst, mediaTime };
  }
}

function packLang(l) {
  const s = /^[a-z]{3}$/.test(l || '') ? l : 'und';
  return ((s.charCodeAt(0) - 0x60) << 10) | ((s.charCodeAt(1) - 0x60) << 5) | (s.charCodeAt(2) - 0x60);
}

function ftyp(hasVideo) {
  const w = new ByteWriter(32);
  w.str('isom').u32(512).str('isom').str('iso2');
  if (hasVideo) w.str('avc1');
  w.str('mp41');
  return box('ftyp', w.data());
}

function mvhd(durationMs, nextTrackId) {
  const v1 = durationMs > 0xffffffff;
  const w = new ByteWriter(112);
  if (v1) w.u64(0).u64(0).u32(MOVIE_TS).u64(durationMs);
  else w.u32(0).u32(0).u32(MOVIE_TS).u32(durationMs);
  w.u32(0x00010000).u16(0x0100).zeros(10);
  for (const m of MATRIX) w.u32(m);
  w.zeros(24).u32(nextTrackId);
  return fullBox('mvhd', v1 ? 1 : 0, 0, w.data());
}

function tkhd(t, trackId, durationMs) {
  const v1 = durationMs > 0xffffffff;
  const w = new ByteWriter(96);
  if (v1) w.u64(0).u64(0).u32(trackId).u32(0).u64(durationMs);
  else w.u32(0).u32(0).u32(trackId).u32(0).u32(durationMs);
  w.zeros(8).u16(0).u16(0).u16(t.kind === 'audio' ? 0x0100 : 0).u16(0);
  for (const m of MATRIX) w.u32(m);
  const isV = t.kind === 'video';
  w.u32(Math.round((isV ? t.displayWidth : 0) * 65536)).u32(Math.round((isV ? t.displayHeight : 0) * 65536));
  return fullBox('tkhd', v1 ? 1 : 0, 3, w.data());
}

function edts(entries) {
  const v1 = entries.some((e) => e.dur > 0xffffffff || e.mediaTime > 0x7fffffff);
  const w = new ByteWriter(48);
  w.u32(entries.length);
  for (const e of entries) {
    if (v1) w.u64(e.dur).i64(e.mediaTime);
    else w.u32(e.dur).i32(e.mediaTime);
    w.u16(1).u16(0);
  }
  return box('edts', fullBox('elst', v1 ? 1 : 0, 0, w.data()));
}

function mdhd(timescale, duration, lang) {
  const v1 = duration > 0xffffffff;
  const w = new ByteWriter(40);
  if (v1) w.u64(0).u64(0).u32(timescale).u64(duration);
  else w.u32(0).u32(0).u32(timescale).u32(duration);
  w.u16(packLang(lang)).u16(0);
  return fullBox('mdhd', v1 ? 1 : 0, 0, w.data());
}

function hdlr(kind) {
  const w = new ByteWriter(48);
  w.u32(0).str(kind === 'video' ? 'vide' : 'soun').zeros(12).str(kind === 'video' ? 'VideoHandler' : 'SoundHandler').u8(0);
  return fullBox('hdlr', 0, 0, w.data());
}

function runs(arr) {
  const out = [];
  let i = 0;
  while (i < arr.length) {
    let j = i + 1;
    while (j < arr.length && arr[j] === arr[i]) j++;
    out.push(j - i, arr[i]);
    i = j;
  }
  return out;
}

function stts(durations) {
  const r = runs(durations);
  const w = new ByteWriter(r.length * 4 + 8);
  w.u32(r.length / 2);
  for (const v of r) w.u32(v);
  return fullBox('stts', 0, 0, w.data());
}

function ctts(cts) {
  let any = false;
  let neg = false;
  for (let i = 0; i < cts.length; i++) {
    if (cts[i] !== 0) any = true;
    if (cts[i] < 0) neg = true;
  }
  if (!any) return null;
  const r = runs(cts);
  const w = new ByteWriter(r.length * 4 + 8);
  w.u32(r.length / 2);
  for (const v of r) w.u32(v);
  return fullBox('ctts', neg ? 1 : 0, 0, w.data());
}

function stss(list) {
  const w = new ByteWriter(list.length * 4 + 8);
  w.u32(list.length);
  for (const v of list) w.u32(v);
  return fullBox('stss', 0, 0, w.data());
}

function stsc(chunks) {
  const entries = [];
  let prev = null;
  chunks.forEach((c, i) => {
    if (!prev || prev.count !== c.count || prev.sdi !== c.sdi) {
      entries.push(i + 1, c.count, c.sdi);
      prev = c;
    }
  });
  const w = new ByteWriter(entries.length * 4 + 8);
  w.u32(entries.length / 3);
  for (const v of entries) w.u32(v);
  return fullBox('stsc', 0, 0, w.data());
}

function stsz(sizes) {
  let same = sizes.length > 0;
  for (let i = 1; i < sizes.length && same; i++) if (sizes[i] !== sizes[0]) same = false;
  const w = new ByteWriter(same ? 8 : sizes.length * 4 + 8);
  if (same) {
    w.u32(sizes[0]).u32(sizes.length);
  } else {
    w.u32(0).u32(sizes.length);
    for (let i = 0; i < sizes.length; i++) w.u32(sizes[i]);
  }
  return fullBox('stsz', 0, 0, w.data());
}

function stco(offsets, co64) {
  const w = new ByteWriter(offsets.length * (co64 ? 8 : 4) + 8);
  w.u32(offsets.length);
  for (let i = 0; i < offsets.length; i++) {
    if (co64) w.u64(offsets[i]);
    else w.u32(offsets[i]);
  }
  return fullBox(co64 ? 'co64' : 'stco', 0, 0, w.data());
}

function buildTrak(t, info, chunkOffsets, co64) {
  const editDurMs = Math.max(0, Math.round(((info.sum - info.mediaTime) / t.timescale) * MOVIE_TS));
  const emptyMs = Math.round(info.emptyEdit * MOVIE_TS);
  const parts = [tkhd(t, info.trackId, info.durationMs)];
  if (emptyMs > 0 || info.mediaTime > 0) {
    const entries = [];
    if (emptyMs > 0) entries.push({ dur: emptyMs, mediaTime: -1 });
    entries.push({ dur: editDurMs, mediaTime: info.mediaTime });
    parts.push(edts(entries));
  }
  const sd = new ByteWriter(256);
  sd.u32(t.entries.length);
  for (const e of t.entries) sd.bytes(e);
  const stblParts = [fullBox('stsd', 0, 0, sd.data()), stts(info.durations)];
  const c = ctts(t.cts.view());
  if (c) stblParts.push(c);
  if (info.syncList) stblParts.push(stss(info.syncList));
  stblParts.push(stsc(t.chunks), stsz(t.sizes.view()), stco(chunkOffsets, co64));
  const mhd = t.kind === 'video'
    ? fullBox('vmhd', 0, 1, new Uint8Array(8))
    : fullBox('smhd', 0, 0, new Uint8Array(4));
  const dinf = box('dinf', fullBox('dref', 0, 0, new Uint8Array([0, 0, 0, 1]), fullBox('url ', 0, 1)));
  const minf = box('minf', mhd, dinf, box('stbl', ...stblParts));
  const mdia = box('mdia', mdhd(t.timescale, info.sum, t.language), hdlr(t.kind), minf);
  parts.push(mdia);
  return box('trak', ...parts);
}

/**
 * Scrive il file MP4 finale. Restituisce un Blob (ftyp + moov + mdat).
 */
export function writeMp4(trackList) {
  const tracks = trackList.filter((t) => t && t.sampleCount > 0 && t.entries.length);
  if (!tracks.length) throw fail('errNothingToSave');
  const infos = tracks.map((t, i) => t.finalize(i + 1));
  const t0 = Math.min(...infos.map((f) => f.sFirst));
  for (let i = 0; i < tracks.length; i++) {
    const f = infos[i];
    const t = tracks[i];
    f.emptyEdit = f.sFirst - t0 > 0.0005 ? f.sFirst - t0 : 0;
    f.durationMs = Math.round(f.emptyEdit * MOVIE_TS) + Math.max(0, Math.round(((f.sum - f.mediaTime) / t.timescale) * MOVIE_TS));
  }

  // Interleaving dei chunk in ordine di tempo
  const order = [];
  tracks.forEach((t, ti) => t.chunks.forEach((c, ci) => order.push({ ti, ci, time: c.time / t.timescale })));
  order.sort((a, b) => a.time - b.time || a.ti - b.ti);
  const rel = tracks.map((t) => new Float64Array(t.chunks.length));
  let payload = 0;
  for (const o of order) {
    rel[o.ti][o.ci] = payload;
    payload += tracks[o.ti].chunks[o.ci].bytes;
  }

  const hasVideo = tracks.some((t) => t.kind === 'video');
  const ft = ftyp(hasVideo);
  const largeMdat = payload + 8 > 0xffffffff;
  const mdatHdrSize = largeMdat ? 16 : 8;
  const co64 = ft.length + mdatHdrSize + payload + 256 * 1024 * 1024 > 0xffffffff;
  const durationMs = Math.max(...infos.map((f) => f.durationMs));

  const buildMoov = (base) => {
    const traks = tracks.map((t, i) => buildTrak(t, infos[i], rel[i].map((v) => v + base), co64));
    return box('moov', mvhd(durationMs, tracks.length + 1), ...traks);
  };
  const probe = buildMoov(0);
  const base = ft.length + probe.length + mdatHdrSize;
  const moov = buildMoov(base);
  if (moov.length !== probe.length) throw new Error('Internal muxer error (moov size)');

  const mdatHdr = new ByteWriter(16);
  if (largeMdat) mdatHdr.u32(1).str('mdat').u64(payload + 16);
  else mdatHdr.u32(payload + 8).str('mdat');

  const parts = [ft, moov, mdatHdr.data()];
  for (const o of order) parts.push(tracks[o.ti].chunks[o.ci].part);
  return new Blob(parts, { type: hasVideo ? 'video/mp4' : 'audio/mp4' });
}
