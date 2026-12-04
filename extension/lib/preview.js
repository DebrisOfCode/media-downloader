// Anteprime: scarica solo l'inizio del video (o il primo segmento di un flusso), lo rende
// riproducibile e ne cattura un fotogramma. Usato dal popup, solo per le schede visibili.
import { parseM3U8 } from './hls.js';
import { parseMPD, getSegmentPlan } from './dash.js';
import { TsSampleExtractor, sniffFormat } from './ts-demux.js';
import { parseInit, FragmentParser, findBox } from './mp4-reader.js';
import { Mp4Track, writeMp4 } from './mp4-writer.js';
import { buildAvcC, videoSampleEntry, parseH264SPS } from './codecs.js';
import { concatBytes } from './bytes.js';

const HEAD_BYTES = 1536 * 1024;
const FRAG_BYTES = 768 * 1024;

/** Segmento TS -> MP4 con la sola traccia video (H.264). */
function tsToMp4(bytes) {
  const ex = new TsSampleExtractor();
  ex.push(bytes);
  ex.flush();
  const { video } = ex.take();
  const h = ex.h264;
  if (!video.length || !h.sps.length || !h.pps.length) return null;
  const info = h.info || parseH264SPS(h.sps[0]);
  const out = new Mp4Track({ kind: 'video', timescale: 90000, width: info.width, height: info.height });
  const sdi = out.addSampleEntry(videoSampleEntry({
    width: info.width, height: info.height, config: buildAvcC(h.sps.slice(0, 31), h.pps.slice(0, 255)),
    sarWidth: info.sarWidth, sarHeight: info.sarHeight,
  }));
  let total = 0;
  for (const s of video) total += s.size;
  const data = new Uint8Array(total);
  let p = 0;
  const base = video[0].dts;
  const meta = video.map((s) => {
    for (const nal of s.nals) {
      const l = nal.length;
      data[p] = l >>> 24;
      data[p + 1] = l >>> 16;
      data[p + 2] = l >>> 8;
      data[p + 3] = l;
      data.set(nal, p + 4);
      p += 4 + l;
    }
    return { size: s.size, dts: s.dts - base, cts: s.pts - s.dts, sync: s.key, iSlice: s.iSlice };
  });
  out.addChunk(meta, data, sdi);
  return writeMp4([out]);
}

/** Inizio di un MP4 frammentato (anche troncato) -> MP4 pulito con la sola traccia video. */
function fmp4ToMp4(bytes, init) {
  const vt = [...init.tracks.values()].find((t) => t.kind === 'video' && t.sampleEntry && t.timescale);
  if (!vt) return null;
  const frags = new FragmentParser(init).parse(bytes).filter((f) => f.trackId === vt.id && f.samples.length);
  if (!frags.length) return null;
  const out = new Mp4Track({ kind: 'video', timescale: vt.timescale, width: vt.width, height: vt.height });
  const sdi = out.addSampleEntry(vt.sampleEntry);
  const base = frags[0].samples[0].dts;
  for (const f of frags) {
    out.addChunk(f.samples.map((s, i) => ({
      size: s.size, dts: s.dts - base, cts: s.cts, sync: s.sync === null ? i === 0 : s.sync, dur: s.dur,
    })), f.data, sdi);
  }
  return writeMp4([out]);
}

/** Rende riproducibili dal browser i primi byte di un video. */
export function playableFromBytes(bytes, mime = '') {
  const fmt = sniffFormat(bytes);
  if (fmt === 'ts') return tsToMp4(bytes);
  if (fmt === 'fmp4') {
    const init = parseInit(bytes);
    if (init && (init.fragmented || findBox(bytes, 0, bytes.length, 'moof'))) return fmp4ToMp4(bytes, init);
    if (init) return new Blob([bytes], { type: 'video/mp4' }); // MP4 normale troncato: il browser se la cava
    return null;
  }
  return new Blob([bytes], { type: mime || 'video/mp4' });
}

function lowestVideo(variants, field) {
  const vids = (variants || []).filter((v) => v.kind === 'video' && v[field]);
  vids.sort((a, b) => (Math.min(a.width || 9999, a.height || 9999) - Math.min(b.width || 9999, b.height || 9999)) || ((a.bandwidth || 0) - (b.bandwidth || 0)));
  return vids[0] || null;
}

async function hlsSample(item, net) {
  const v = lowestVideo(item.variants, 'uri') || (item.variants || []).find((x) => x.uri && !x.rendition);
  if (!v) return null;
  let pl = parseM3U8(await net.get(v.uri, { text: true, retries: 1 }), v.uri);
  if (pl.type === 'master') {
    const low = [...pl.variants].sort((a, b) => a.bandwidth - b.bandwidth)[0];
    if (!low) return null;
    pl = parseM3U8(await net.get(low.uri, { text: true, retries: 1 }), low.uri);
  }
  if (pl.drm || !pl.segments.length) return null;
  const seg = pl.segments[Math.min(1, pl.segments.length - 1)];
  let data = await net.get(seg.uri, { range: seg.range, retries: 1 });
  if (seg.key) data = await net.decrypt(seg.key, data, seg.seq);
  if (seg.map) {
    let init = await net.get(seg.map.uri, { range: seg.map.range, retries: 1 });
    if (seg.map.key) init = await net.decrypt({ ...seg.map.key, iv: seg.map.key.iv || new Uint8Array(16) }, init, 0);
    data = concatBytes([init, data]);
  }
  return playableFromBytes(data);
}

async function dashSample(item, net) {
  const mpd = parseMPD(await net.get(item.url, { text: true, retries: 1 }), item.url);
  const reps = mpd.reps.filter((r) => r.kind === 'video' && !r.drm).sort((a, b) => a.bandwidth - b.bandwidth);
  if (!reps.length) return null;
  const plan = getSegmentPlan(reps[0]);
  let data;
  if (plan.segmentBase) {
    data = await net.get(plan.segmentBase.url, { range: { offset: 0, length: FRAG_BYTES }, maxBytes: FRAG_BYTES, retries: 1 });
  } else {
    const parts = [];
    if (plan.init) parts.push(await net.get(plan.init.url, { range: plan.init.range, retries: 1 }));
    const seg = plan.segments[Math.min(1, plan.segments.length - 1)];
    if (!seg) return null;
    parts.push(await net.get(seg.url, { range: seg.range, retries: 1 }));
    data = concatBytes(parts);
  }
  return playableFromBytes(data);
}

/** Blob riproducibile con l'inizio del media, oppure null. */
export async function previewSource(item, net) {
  if (item.streamType === 'hls') return hlsSample(item, net);
  if (item.streamType === 'dash') return dashSample(item, net);
  let url = item.url;
  let max = HEAD_BYTES;
  if (item.streamType === 'meta') {
    const v = lowestVideo(item.variants, 'videoUrl') || lowestVideo(item.variants, 'url');
    if (!v) return null;
    url = v.videoUrl || v.url;
    max = FRAG_BYTES;
  }
  const bytes = await net.get(url, { range: { offset: 0, length: max }, maxBytes: max, retries: 1 });
  return playableFromBytes(bytes, item.mime);
}

function waitEvent(el, ok, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { cleanup(); reject(new Error('timeout')); }, ms);
    const done = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error('format not playable')); };
    function cleanup() {
      clearTimeout(t);
      el.removeEventListener(ok, done);
      el.removeEventListener('error', fail);
    }
    el.addEventListener(ok, done, { once: true });
    el.addEventListener('error', fail, { once: true });
  });
}

/** Cattura un fotogramma (JPEG piccolo) e legge dimensioni e durata reali. */
export async function grabFrame(blob, { seek = 1, maxSide = 200 } = {}) {
  const url = URL.createObjectURL(blob);
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  try {
    const meta = waitEvent(v, 'loadeddata', 12000);
    v.src = url;
    await meta;
    const dur = Number.isFinite(v.duration) ? v.duration : 0;
    const t = dur ? Math.min(seek, dur * 0.4) : 0;
    if (t > 0.05) {
      const seeked = waitEvent(v, 'seeked', 8000);
      v.currentTime = t;
      await seeked;
    }
    const w = v.videoWidth;
    const h = v.videoHeight;
    if (!w || !h) throw new Error('no frame');
    const scale = Math.min(1, maxSide / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    return { dataUrl: c.toDataURL('image/jpeg', 0.72), width: w, height: h, duration: dur };
  } finally {
    v.removeAttribute('src');
    v.load();
    URL.revokeObjectURL(url);
  }
}
