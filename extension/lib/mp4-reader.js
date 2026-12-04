// Lettore ISO-BMFF / MP4 frammentato (init segment + moof/mdat), indipendente dal codec.
import { readU16, readU24, readU32, readI32, readU64, readI64, fourCC } from './bytes.js';

export function* iterBoxes(u8, start = 0, end = u8.length) {
  let o = start;
  while (o + 8 <= end) {
    let size = readU32(u8, o);
    const type = fourCC(u8, o + 4);
    let hdr = 8;
    if (size === 1) {
      if (o + 16 > end) return;
      size = readU64(u8, o + 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - o;
    }
    if (size < hdr) return;
    const boxEnd = o + size;
    if (boxEnd > end) {
      yield { type, start: o, end, hdr, truncated: true };
      return;
    }
    yield { type, start: o, end: boxEnd, hdr };
    o = boxEnd;
  }
}

export function findBox(u8, start, end, type) {
  for (const b of iterBoxes(u8, start, end)) if (b.type === type) return b;
  return null;
}

/** Il buffer sembra un file/segmento ISO-BMFF? */
export function looksLikeMp4(u8) {
  if (u8.length < 8) return false;
  const t = fourCC(u8, 4);
  return ['ftyp', 'styp', 'moof', 'moov', 'sidx', 'emsg', 'prft', 'free', 'skip', 'mdat'].includes(t);
}

function decodeLang(v) {
  if (!v || v === 0x7fff) return 'und';
  const s = String.fromCharCode(((v >> 10) & 31) + 0x60, ((v >> 5) & 31) + 0x60, (v & 31) + 0x60);
  return /^[a-z]{3}$/.test(s) ? s : 'und';
}

/** Analizza l'init segment (moov). Restituisce null se manca il moov. */
export function parseInit(u8) {
  const moov = findBox(u8, 0, u8.length, 'moov');
  if (!moov) return null;
  return parseMoov(u8, moov);
}

export function parseMoov(u8, moov) {
  const tracks = new Map();
  const trex = new Map();
  let fragmented = false;
  let pssh = false;
  for (const b of iterBoxes(u8, moov.start + moov.hdr, moov.end)) {
    if (b.type === 'trak') {
      const t = parseTrak(u8, b);
      if (t) tracks.set(t.id, t);
    } else if (b.type === 'mvex') {
      fragmented = true;
      for (const c of iterBoxes(u8, b.start + b.hdr, b.end)) {
        if (c.type !== 'trex') continue;
        const p = c.start + c.hdr + 4;
        trex.set(readU32(u8, p), {
          sdi: readU32(u8, p + 4),
          duration: readU32(u8, p + 8),
          size: readU32(u8, p + 12),
          flags: readU32(u8, p + 16),
          present: true,
        });
      }
    } else if (b.type === 'pssh') {
      pssh = true;
    }
  }
  for (const [id, t] of tracks) t.trex = trex.get(id) || { sdi: 1, duration: 0, size: 0, flags: 0, present: false };
  const encrypted = [...tracks.values()].some((t) => t.encrypted && (t.kind === 'video' || t.kind === 'audio'));
  return { tracks, fragmented, pssh, encrypted };
}

function parseTrak(u8, trak) {
  const t = {
    id: 0, kind: 'other', handler: '', timescale: 0, width: 0, height: 0, language: 'und',
    sampleEntry: null, entryType: '', elstMediaTime: null, encrypted: false, sampleCount: 0,
  };
  for (const b of iterBoxes(u8, trak.start + trak.hdr, trak.end)) {
    if (b.type === 'tkhd') {
      const p = b.start + b.hdr;
      t.id = readU32(u8, p + (u8[p] === 1 ? 20 : 12));
      t.width = Math.round(readU32(u8, b.end - 8) / 65536);
      t.height = Math.round(readU32(u8, b.end - 4) / 65536);
    } else if (b.type === 'edts') {
      const elst = findBox(u8, b.start + b.hdr, b.end, 'elst');
      if (elst) t.elstMediaTime = parseElst(u8, elst);
    } else if (b.type === 'mdia') {
      parseMdia(u8, b, t);
    }
  }
  return t.id ? t : null;
}

function parseElst(u8, b) {
  let p = b.start + b.hdr;
  const v = u8[p];
  p += 4;
  const count = readU32(u8, p);
  p += 4;
  for (let i = 0; i < count && p < b.end; i++) {
    let mediaTime;
    if (v === 1) { mediaTime = readI64(u8, p + 8); p += 20; } else { mediaTime = readI32(u8, p + 4); p += 12; }
    if (mediaTime >= 0) return mediaTime;
  }
  return null;
}

function parseMdia(u8, mdia, t) {
  for (const b of iterBoxes(u8, mdia.start + mdia.hdr, mdia.end)) {
    const p = b.start + b.hdr;
    if (b.type === 'mdhd') {
      if (u8[p] === 1) {
        t.timescale = readU32(u8, p + 20);
        t.language = decodeLang(readU16(u8, p + 32));
      } else {
        t.timescale = readU32(u8, p + 12);
        t.language = decodeLang(readU16(u8, p + 20));
      }
    } else if (b.type === 'hdlr') {
      t.handler = fourCC(u8, p + 8);
      t.kind = t.handler === 'vide' ? 'video' : t.handler === 'soun' ? 'audio' : 'other';
    } else if (b.type === 'minf') {
      const stbl = findBox(u8, p, b.end, 'stbl');
      if (!stbl) continue;
      t.stbl = { start: stbl.start + stbl.hdr, end: stbl.end };
      const stsd = findBox(u8, stbl.start + stbl.hdr, stbl.end, 'stsd');
      if (stsd) {
        const first = iterBoxes(u8, stsd.start + stsd.hdr + 8, stsd.end).next().value;
        if (first && !first.truncated) {
          t.sampleEntry = u8.slice(first.start, first.end);
          t.entryType = first.type;
          t.encrypted = ['encv', 'enca', 'enct', 'encs'].includes(first.type);
          if (t.kind === 'video' && (!t.width || !t.height) && first.end - first.start >= 36) {
            t.width = readU16(u8, first.start + 32);
            t.height = readU16(u8, first.start + 34);
          }
        }
      }
      const stsz = findBox(u8, stbl.start + stbl.hdr, stbl.end, 'stsz');
      if (stsz) t.sampleCount = readU32(u8, stsz.start + stsz.hdr + 8);
    }
  }
}

function parseTfhd(u8, p) {
  const flags = readU24(u8, p + 1);
  let o = p + 4;
  const r = { flags, trackId: readU32(u8, o) };
  o += 4;
  if (flags & 0x1) { r.baseDataOffset = readU64(u8, o); o += 8; }
  if (flags & 0x2) { r.sdi = readU32(u8, o); o += 4; }
  if (flags & 0x8) { r.defaultDuration = readU32(u8, o); o += 4; }
  if (flags & 0x10) { r.defaultSize = readU32(u8, o); o += 4; }
  if (flags & 0x20) { r.defaultFlags = readU32(u8, o); o += 4; }
  return r;
}

function parseTrun(u8, p, end) {
  const flags = readU24(u8, p + 1);
  let o = p + 4;
  const declared = readU32(u8, o);
  o += 4;
  const r = { count: 0, dataOffset: null, firstFlags: null, durations: null, sizes: null, flags: null, cts: null };
  if (flags & 0x1) { r.dataOffset = readI32(u8, o); o += 4; }
  if (flags & 0x4) { r.firstFlags = readU32(u8, o); o += 4; }
  const hasDur = flags & 0x100;
  const hasSize = flags & 0x200;
  const hasFlags = flags & 0x400;
  const hasCts = flags & 0x800;
  const per = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCts ? 4 : 0);
  const n = per ? Math.min(declared, Math.floor((end - o) / per)) : declared;
  if (hasDur) r.durations = new Uint32Array(n);
  if (hasSize) r.sizes = new Uint32Array(n);
  if (hasFlags) r.flags = new Uint32Array(n);
  if (hasCts) r.cts = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (hasDur) { r.durations[i] = readU32(u8, o); o += 4; }
    if (hasSize) { r.sizes[i] = readU32(u8, o); o += 4; }
    if (hasFlags) { r.flags[i] = readU32(u8, o); o += 4; }
    // Anche con version 0 interpretiamo l'offset come con segno (come fanno i browser).
    if (hasCts) { r.cts[i] = readI32(u8, o); o += 4; }
  }
  r.count = n;
  return r;
}

function parseMoof(u8, moof) {
  const trafs = [];
  for (const b of iterBoxes(u8, moof.start + moof.hdr, moof.end)) {
    if (b.type !== 'traf') continue;
    const traf = { tfhd: null, tfdt: null, truns: [] };
    for (const c of iterBoxes(u8, b.start + b.hdr, b.end)) {
      const p = c.start + c.hdr;
      if (c.type === 'tfhd') traf.tfhd = parseTfhd(u8, p);
      else if (c.type === 'tfdt') traf.tfdt = u8[p] === 1 ? readU64(u8, p + 4) : readU32(u8, p + 4);
      else if (c.type === 'trun') traf.truns.push(parseTrun(u8, p, c.end));
    }
    if (traf.tfhd) trafs.push(traf);
  }
  return { start: moof.start, end: moof.end, trafs };
}

function gather(u8, pieces) {
  if (!pieces.length) return new Uint8Array(0);
  let contiguous = true;
  let total = 0;
  for (let i = 0; i < pieces.length; i += 2) {
    total += pieces[i + 1];
    if (i > 0 && pieces[i] !== pieces[i - 2] + pieces[i - 1]) contiguous = false;
  }
  if (contiguous) return u8.subarray(pieces[0], pieces[0] + total);
  const out = new Uint8Array(total);
  let o = 0;
  for (let i = 0; i < pieces.length; i += 2) {
    out.set(u8.subarray(pieces[i], pieces[i] + pieces[i + 1]), o);
    o += pieces[i + 1];
  }
  return out;
}

/**
 * Estrae i campioni dai frammenti (moof+mdat). Mantiene lo stato tra segmenti
 * per le tracce senza tfdt.
 */
export class FragmentParser {
  constructor(init) {
    this.init = init;
    this.nextDts = new Map();
  }

  /** Restituisce [{ trackId, track, samples:[{size,dur,dts,cts,sync}], data }]. */
  parse(u8) {
    const out = [];
    let moof = null;
    for (const b of iterBoxes(u8)) {
      if (b.type === 'moof') moof = parseMoof(u8, b);
      else if (b.type === 'mdat' && moof) {
        this.extract(u8, moof, out);
        moof = null;
      }
    }
    return out;
  }

  extract(u8, moof, out) {
    let prevEnd = moof.start;
    moof.trafs.forEach((traf, ti) => {
      const tf = traf.tfhd;
      const tr = this.init.tracks.get(tf.trackId);
      const trex = tr ? tr.trex : { duration: 0, size: 0, flags: 0, present: false };
      let base;
      if ((tf.flags & 0x1) && tf.baseDataOffset < u8.length) base = tf.baseDataOffset;
      else if (tf.flags & 0x20000) base = moof.start;
      else base = ti === 0 ? moof.start : prevEnd;
      let pos = base;
      let dts = traf.tfdt ?? this.nextDts.get(tf.trackId) ?? 0;
      const defDur = tf.defaultDuration ?? trex.duration;
      const defSize = tf.defaultSize ?? trex.size;
      const defFlags = tf.defaultFlags ?? (trex.present ? trex.flags : undefined);
      const samples = [];
      const pieces = [];
      let truncated = false;
      for (const run of traf.truns) {
        if (run.dataOffset !== null) pos = base + run.dataOffset;
        for (let i = 0; i < run.count; i++) {
          const size = run.sizes ? run.sizes[i] : defSize;
          const dur = run.durations ? run.durations[i] : defDur;
          const flags = run.flags ? run.flags[i] : (i === 0 && run.firstFlags !== null ? run.firstFlags : defFlags);
          const cts = run.cts ? run.cts[i] : 0;
          if (pos < 0 || pos + size > u8.length) { truncated = true; break; }
          samples.push({ size, dur, dts, cts, sync: flags === undefined ? null : !(flags & 0x10000) });
          pieces.push(pos, size);
          pos += size;
          dts += dur;
        }
        if (truncated) break;
      }
      prevEnd = pos;
      this.nextDts.set(tf.trackId, dts);
      if (!tr || !samples.length) return;
      out.push({ trackId: tf.trackId, track: tr, samples, data: gather(u8, pieces), truncated });
    });
  }
}

/**
 * Campioni di una traccia di un MP4 NON frammentato (tabelle stbl).
 * Restituisce { count, sizes, offsets (assoluti nel file), durs, cts, sync|null }.
 */
export function readTrackSamples(u8, t) {
  const S = t.stbl;
  if (!S) return null;
  const box = (type) => findBox(u8, S.start, S.end, type);
  const stsz = box('stsz') || box('stz2');
  const stco = box('stco') || box('co64');
  const stsc = box('stsc');
  const stts = box('stts');
  if (!stsz || !stco || !stsc || !stts) return null;

  let p = stsz.start + stsz.hdr + 4;
  let sizes;
  if (stsz.type === 'stsz') {
    const fixed = readU32(u8, p);
    const count = readU32(u8, p + 4);
    p += 8;
    sizes = new Uint32Array(count);
    if (fixed) sizes.fill(fixed);
    else for (let i = 0; i < count && p + i * 4 + 4 <= stsz.end; i++) sizes[i] = readU32(u8, p + i * 4);
  } else {
    const field = u8[p + 3];
    const count = readU32(u8, p + 4);
    p += 8;
    sizes = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
      if (field === 16) sizes[i] = readU16(u8, p + i * 2);
      else if (field === 8) sizes[i] = u8[p + i];
      else sizes[i] = i & 1 ? u8[p + (i >> 1)] & 15 : u8[p + (i >> 1)] >> 4;
    }
  }
  const n = sizes.length;

  p = stco.start + stco.hdr + 4;
  const nch = readU32(u8, p);
  p += 4;
  const chunkOff = new Float64Array(nch);
  for (let i = 0; i < nch; i++) chunkOff[i] = stco.type === 'co64' ? readU64(u8, p + i * 8) : readU32(u8, p + i * 4);

  p = stsc.start + stsc.hdr + 4;
  const nsc = readU32(u8, p);
  p += 4;
  const sc = [];
  for (let i = 0; i < nsc; i++) sc.push([readU32(u8, p + i * 12), readU32(u8, p + i * 12 + 4)]);

  p = stts.start + stts.hdr + 4;
  const nts = readU32(u8, p);
  p += 4;
  const durs = new Uint32Array(n);
  for (let i = 0, k = 0; i < nts && k < n; i++) {
    const cnt = readU32(u8, p + i * 8);
    const d = readU32(u8, p + i * 8 + 4);
    for (let j = 0; j < cnt && k < n; j++) durs[k++] = d;
  }

  const cts = new Int32Array(n);
  const cttsBox = box('ctts');
  if (cttsBox) {
    p = cttsBox.start + cttsBox.hdr + 4;
    const nc = readU32(u8, p);
    p += 4;
    for (let i = 0, k = 0; i < nc && k < n; i++) {
      const cnt = readU32(u8, p + i * 8);
      const off = readI32(u8, p + i * 8 + 4);
      for (let j = 0; j < cnt && k < n; j++) cts[k++] = off;
    }
  }

  let sync = null;
  const stss = box('stss');
  if (stss) {
    p = stss.start + stss.hdr + 4;
    const ns = readU32(u8, p);
    p += 4;
    sync = new Uint8Array(n);
    for (let i = 0; i < ns; i++) {
      const idx = readU32(u8, p + i * 4) - 1;
      if (idx >= 0 && idx < n) sync[idx] = 1;
    }
  }

  const offsets = new Float64Array(n);
  let s = 0;
  let e = 0;
  for (let ci = 0; ci < nch && s < n; ci++) {
    while (e + 1 < sc.length && sc[e + 1][0] <= ci + 1) e++;
    const per = sc[e] ? sc[e][1] : 0;
    let off = chunkOff[ci];
    for (let j = 0; j < per && s < n; j++) {
      offsets[s] = off;
      off += sizes[s];
      s++;
    }
  }
  return { count: s, sizes, offsets, durs, cts, sync };
}

/** Analizza un box sidx (indice dei sottosegmenti di un file DASH "SegmentBase"). */
export function parseSidx(u8) {
  for (const b of iterBoxes(u8)) {
    if (b.type !== 'sidx') continue;
    let p = b.start + b.hdr;
    const v = u8[p];
    p += 8; // version/flags + reference_ID
    const timescale = readU32(u8, p);
    p += 4;
    let earliest;
    let firstOffset;
    if (v === 0) { earliest = readU32(u8, p); firstOffset = readU32(u8, p + 4); p += 8; } else { earliest = readU64(u8, p); firstOffset = readU64(u8, p + 8); p += 16; }
    p += 2;
    const count = readU16(u8, p);
    p += 2;
    const refs = [];
    for (let i = 0; i < count && p + 12 <= b.end; i++) {
      const a = readU32(u8, p);
      refs.push({ type: a >>> 31, size: a & 0x7fffffff, duration: readU32(u8, p + 4) });
      p += 12;
    }
    return { timescale, earliest, firstOffset, refs, boxStart: b.start, boxEnd: b.end };
  }
  return null;
}
