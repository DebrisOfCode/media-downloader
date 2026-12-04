// Motore di download per flussi HLS e DASH: scarica i segmenti, decifra (AES-128),
// demultiplexa e unisce audio/video in un unico MP4. Gira nel documento offscreen.
import { parseM3U8, pickBestVariant } from './hls.js';
import { parseMPD, getSegmentPlan } from './dash.js';
import { TsSampleExtractor, probeTsStreams, sniffFormat } from './ts-demux.js';
import { parseInit, FragmentParser, parseSidx, findBox, readTrackSamples } from './mp4-reader.js';
import { Mp4Track, writeMp4 } from './mp4-writer.js';
import { buildAvcC, videoSampleEntry, aacConfig, esdsBox, audioSampleEntry, parseH264SPS } from './codecs.js';
import { concatBytes } from './bytes.js';
import { sleep } from './util.js';
import { fail, msg } from './i18n.js';

// Errori (fail) e avvisi (msg) portano la chiave del messaggio: il documento offscreen non ha chrome.i18n,
// li traduce il service worker.

/** Avvisi senza ripetizioni (lo stesso problema può presentarsi in molti segmenti). */
function uniqueWarnings(list) {
  const seen = new Set();
  return list.filter((w) => {
    const k = JSON.stringify(w);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function toBlob(u8) {
  return new Blob([u8]);
}

function shortUrl(u) {
  try {
    const x = new URL(u);
    const name = x.pathname.split('/').pop() || x.pathname;
    return `${x.hostname}/…/${name}`.slice(0, 90);
  } catch {
    return String(u).slice(0, 90);
  }
}

function ivFromSeq(seq) {
  const iv = new Uint8Array(16);
  let s = Math.max(0, Math.floor(seq));
  for (let i = 15; i >= 8 && s > 0; i--) {
    iv[i] = s % 256;
    s = Math.floor(s / 256);
  }
  return iv;
}

function mapKey(map) {
  return `${map.uri}|${map.range ? `${map.range.offset}-${map.range.length}` : ''}`;
}

// ------------------------------------------------------------------ rete

async function readBody(res, net, maxBytes = Infinity) {
  const len = Number(res.headers.get('content-length')) || 0;
  if (len && net.onLength && maxBytes === Infinity) net.onLength(len);
  if (!res.body) {
    const b = new Uint8Array(await res.arrayBuffer());
    net.addBytes(b.length);
    return b;
  }
  const reader = res.body.getReader();
  let buf = len > 0 && len < 2 ** 31 ? new Uint8Array(len) : null;
  let pos = 0;
  const parts = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    net.addBytes(value.length);
    if (buf && pos + value.length <= buf.length) {
      buf.set(value, pos);
    } else {
      if (buf) { parts.push(buf.subarray(0, pos)); buf = null; }
      parts.push(value);
    }
    pos += value.length;
    if (pos >= maxBytes) {
      // Basta l'inizio del file (anteprime): interrompe il download
      try { await reader.cancel(); } catch { /* già chiuso */ }
      break;
    }
  }
  if (buf) return pos === buf.length ? buf : buf.subarray(0, pos);
  return concatBytes(parts);
}

class Net {
  constructor(ctx) {
    this.ctx = ctx;
    this.hosts = new Set();
    this.whole = new Map();
    this.keys = new Map();
    this.bytes = 0;
    this.onBytes = null;
    this.onLength = null;
  }

  addBytes(n) {
    this.bytes += n;
    if (this.onBytes) this.onBytes();
  }

  /** Chiede al service worker di applicare gli header della pagina (Referer, Cookie...) a questi host. */
  async ensureHosts(urls) {
    const fresh = [];
    for (const u of urls) {
      let h = '';
      try { h = new URL(u).hostname; } catch { continue; }
      if (h && !this.hosts.has(h)) {
        this.hosts.add(h);
        fresh.push(h);
      }
    }
    if (fresh.length && this.ctx.ensureHosts) await this.ctx.ensureHosts(fresh);
  }

  async get(url, { range = null, text = false, retries = 4, maxBytes = Infinity } = {}) {
    let attempt = 0;
    for (;;) {
      this.ctx.signal.throwIfAborted();
      try {
        return await this.getOnce(url, range, text, maxBytes);
      } catch (e) {
        if (this.ctx.signal.aborted) throw this.ctx.signal.reason ?? e;
        attempt++;
        const st = e.status || 0;
        const permanent = st >= 400 && st < 500 && st !== 408 && st !== 429;
        if (attempt > retries || (permanent && attempt > 1)) throw e;
        await sleep(Math.min(8000, 700 * 2 ** (attempt - 1)), this.ctx.signal);
      }
    }
  }

  async getOnce(url, range, text, maxBytes = Infinity) {
    await this.ensureHosts([url]);
    if (range && this.whole.has(url)) {
      const full = await this.whole.get(url);
      return full.subarray(range.offset, range.offset + range.length);
    }
    const headers = {};
    if (range) headers.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
    const res = await fetch(url, {
      headers,
      credentials: 'include',
      referrerPolicy: 'no-referrer',
      cache: text ? 'no-store' : 'default',
      signal: this.ctx.signal,
    });
    if (!res.ok) {
      const key = [401, 403, 410].includes(res.status) ? 'errHttpDenied' : res.status === 404 ? 'errHttpNotFound' : 'errHttp';
      const err = fail(key, res.status, shortUrl(url));
      err.status = res.status;
      throw err;
    }
    if (text) return res.text();
    if (range && res.status === 200) {
      if (maxBytes !== Infinity) {
        const part = await readBody(res, this, range.offset + range.length);
        return part.subarray(range.offset, range.offset + range.length);
      }
      // Il server ignora "Range": scarichiamo il file una volta sola e lo ritagliamo.
      const p = readBody(res, this);
      this.whole.set(url, p);
      try {
        const full = await p;
        return full.subarray(range.offset, range.offset + range.length);
      } catch (e) {
        this.whole.delete(url);
        throw e;
      }
    }
    return readBody(res, this, maxBytes);
  }

  getKey(uri) {
    if (!this.keys.has(uri)) {
      const p = (async () => {
        let raw = await this.get(uri);
        if (raw.length === 32) {
          const txt = new TextDecoder().decode(raw);
          if (/^[0-9a-f]{32}$/i.test(txt)) raw = Uint8Array.from(txt.match(/../g).map((h) => parseInt(h, 16)));
        }
        if (raw.length !== 16) throw fail('errAesKey');
        return crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
      })();
      this.keys.set(uri, p);
      p.catch(() => this.keys.delete(uri));
    }
    return this.keys.get(uri);
  }

  async decrypt(key, data, seq) {
    if (!key.uri) throw fail('errKeyMissing');
    const k = await this.getKey(key.uri);
    const iv = key.iv || ivFromSeq(seq);
    try {
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, k, data));
    } catch {
      throw fail('errDecrypt');
    }
  }
}

// ------------------------------------------------------------------ utilità

/** Scarica in parallelo ma elabora in ordine. */
async function orderedPool(n, concurrency, fetchFn, processFn, signal, shouldStop) {
  if (!n) return;
  const results = new Array(n);
  const conc = Math.max(1, Math.min(16, concurrency | 0 || 1));
  const ahead = conc * 3;
  let next = 0;
  let inflight = 0;
  let processed = 0;
  const pump = () => {
    while (inflight < conc && next < n && next - processed < ahead) {
      if (signal && signal.aborted) return;
      if (shouldStop && shouldStop()) return;
      const i = next++;
      inflight++;
      const p = (async () => fetchFn(i))();
      results[i] = p;
      p.catch(() => {}).finally(() => {
        inflight--;
        pump();
      });
    }
  };
  pump();
  for (let i = 0; i < n; i++) {
    if (signal) signal.throwIfAborted();
    if (!results[i]) pump();
    if (!results[i]) break; // stop richiesto (registrazione live)
    const data = await results[i];
    results[i] = undefined;
    await processFn(i, data);
    processed = i + 1;
    pump();
  }
}

class Progress {
  constructor(ctx, net) {
    this.ctx = ctx;
    this.net = net;
    this.phase = 'download';
    this.done = 0;
    this.total = 0;
    this.live = false;
    this.secondsBy = new Map();
    this.expected = 0;
    net.onBytes = () => this.emit();
  }

  addSeconds(key, s) {
    this.secondsBy.set(key, (this.secondsBy.get(key) || 0) + s);
  }

  emit() {
    if (!this.ctx.onProgress) return;
    let seconds = 0;
    for (const v of this.secondsBy.values()) seconds = Math.max(seconds, v);
    this.ctx.onProgress({
      phase: this.phase,
      done: this.done,
      total: this.total,
      bytes: this.net.bytes,
      expected: this.expected,
      seconds,
      live: this.live,
    });
  }
}

// ------------------------------------------------------------------ tracce da fMP4

/** Logica comune per chi riceve frammenti fMP4 (HLS-fMP4 e DASH). */
const FragSink = {
  setInit(init) {
    if (!init) throw fail('errInitSegment');
    if (init.encrypted) throw fail('errDrm');
    this.init = init;
    this.frag = new FragmentParser(init);
    this.trackMap = new Map();
    for (const t of init.tracks.values()) {
      if (!t.sampleEntry || !t.timescale) continue;
      if (t.kind === 'video' && this.role === 'main' && ![...this.trackMap.values()].some((m) => m.out.kind === 'video')) {
        if (!this.video) {
          this.video = new Mp4Track({ kind: 'video', timescale: t.timescale, language: t.language, width: t.width, height: t.height, codec: t.entryType });
        }
        this.trackMap.set(t.id, { out: this.video, sdi: this.video.addSampleEntry(t.sampleEntry), src: t });
      } else if (t.kind === 'audio' && !this.dropAudio && ![...this.trackMap.values()].some((m) => m.out.kind === 'audio')) {
        if (!this.audio) {
          this.audio = new Mp4Track({ kind: 'audio', timescale: t.timescale, language: t.language, codec: t.entryType });
        }
        this.trackMap.set(t.id, { out: this.audio, sdi: this.audio.addSampleEntry(t.sampleEntry), src: t });
      }
    }
  },

  addFrags(frags) {
    if (!frags.length || !this.trackMap) return;
    let minSec = Infinity;
    for (const f of frags) {
      if (this.trackMap.has(f.trackId)) minSec = Math.min(minSec, f.samples[0].dts / f.track.timescale);
    }
    if (!Number.isFinite(minSec)) return;
    const offSec = this.groupOffsetSec('fmp4', minSec);
    for (const f of frags) {
      const m = this.trackMap.get(f.trackId);
      if (!m) continue;
      const out = m.out;
      const scale = out.timescale / f.track.timescale;
      const off = offSec * out.timescale;
      if (!out.mtsSet) {
        out.mtsSet = true;
        out.mediaTimeShift = m.src.elstMediaTime === null ? null : m.src.elstMediaTime * scale + off;
      }
      const isAudio = out.kind === 'audio';
      const meta = f.samples.map((s, i) => ({
        size: s.size,
        dts: s.dts * scale + off,
        cts: s.cts * scale,
        sync: s.sync === null ? (isAudio || i === 0) : s.sync,
        dur: s.dur * scale,
      }));
      out.addChunk(meta, f.data, m.sdi);
    }
    if (frags.some((f) => f.truncated)) this.warnings.push(msg('warnTruncated'));
  },

  groupOffsetSec(family, minSec) {
    const key = `${family}:${this.curDisc ?? 0}`;
    let off = this.shared.groupOffsets.get(key);
    if (off === undefined) {
      off = (this.groupStart || 0) - minSec;
      this.shared.groupOffsets.set(key, off);
    }
    return off;
  },
};

function makeMp4File(tracks, suffix) {
  const onlyAudio = tracks.every((t) => t.kind === 'audio');
  if (onlyAudio && tracks[0].codec === 'mp3') {
    // I campioni MP3 sono frame completi: concatenati formano un normale file .mp3
    tracks[0].flushPending();
    return { blob: new Blob(tracks[0].chunks.map((c) => c.part), { type: 'audio/mpeg' }), ext: 'mp3', suffix };
  }
  return { blob: writeMp4(tracks), ext: onlyAudio ? 'm4a' : 'mp4', suffix };
}

// ------------------------------------------------------------------ HLS

class HlsPipe {
  constructor(role, url, job, ctx, net, shared) {
    Object.assign(this, { role, url, job, ctx, net, shared });
    this.mode = null;
    this.extractor = null;
    this.init = null;
    this.initKey = null;
    this.initCache = new Map();
    this.raw = [];
    this.rawExt = 'ts';
    this.rawInitKey = null;
    this.video = null;
    this.audio = null;
    this.curDisc = null;
    this.groupStart = 0;
    this.dropAudio = false;
    this.warnings = [];
    this.skipped = 0;
  }

  async load() {
    let pl = parseM3U8(await this.net.get(this.url, { text: true }), this.url);
    if (pl.type === 'master') {
      const best = pickBestVariant(pl);
      if (!best) throw fail('errNoVariants');
      this.url = best.uri;
      pl = parseM3U8(await this.net.get(this.url, { text: true }), this.url);
      if (pl.type !== 'media') throw fail('errBadPlaylist');
    }
    if (pl.drm) throw fail('errDrm');
    this.playlist = pl;
    this.live = !pl.endList;
    let t = 0;
    for (const s of pl.segments) { s.start = t; t += s.duration; }
    if (!pl.segments.length && !this.live) throw fail('errNoSegments');
  }

  urlsOf(segs) {
    const urls = [];
    for (const s of segs) {
      urls.push(s.uri);
      if (s.key && s.key.uri) urls.push(s.key.uri);
      if (s.map) urls.push(s.map.uri);
    }
    return urls;
  }

  async fetchSegment(seg) {
    let data = await this.net.get(seg.uri, { range: seg.range });
    if (seg.key) data = await this.net.decrypt(seg.key, data, seg.seq);
    return data;
  }

  async runVod(progress) {
    const segs = this.playlist.segments;
    await this.net.ensureHosts(this.urlsOf(segs));
    await orderedPool(
      segs.length,
      this.job.concurrency || 4,
      (i) => this.fetchSegment(segs[i]),
      async (i, data) => {
        await this.process(segs[i], data);
        progress.done++;
        progress.addSeconds(this.role, segs[i].duration);
        progress.emit();
      },
      this.ctx.signal,
    );
    this.finish();
  }

  async runLive(progress) {
    const stop = () => !!(this.ctx.shouldStop && this.ctx.shouldStop());
    let pl = this.playlist;
    let lastSeq = -Infinity;
    let nextStart = 0;
    let failures = 0;
    for (;;) {
      const fresh = pl.segments.filter((s) => s.seq > lastSeq);
      for (const s of fresh) { s.start = nextStart; nextStart += s.duration; }
      if (fresh.length) {
        lastSeq = fresh[fresh.length - 1].seq;
        await this.net.ensureHosts(this.urlsOf(fresh));
        progress.total += fresh.length;
        progress.emit();
        await orderedPool(
          fresh.length,
          Math.min(this.job.concurrency || 4, 3),
          async (i) => {
            try {
              return await this.fetchSegment(fresh[i]);
            } catch (e) {
              if (this.ctx.signal.aborted) throw e;
              this.skipped++;
              return null;
            }
          },
          async (i, data) => {
            if (data) await this.process(fresh[i], data);
            progress.done++;
            progress.addSeconds(this.role, fresh[i].duration);
            progress.emit();
          },
          this.ctx.signal,
          stop,
        );
      }
      if (pl.endList || stop()) break;
      const wait = Math.max(1000, ((pl.targetDuration || 4) * 1000) / 2);
      for (let waited = 0; waited < wait && !stop(); waited += 250) await sleep(250, this.ctx.signal);
      if (stop()) break;
      try {
        const next = parseM3U8(await this.net.get(this.url, { text: true, retries: 2 }), this.url);
        if (next.type !== 'media') break;
        pl = next;
        failures = 0;
      } catch (e) {
        if (this.ctx.signal.aborted) throw e;
        if (++failures > 5) {
          this.warnings.push(msg('warnLiveStopped'));
          break;
        }
      }
    }
    this.finish();
  }

  chooseMode(data, seg) {
    const fmt = sniffFormat(data);
    const wantRaw = this.job.output === 'ts';
    if (fmt === 'fmp4' || seg.map) {
      this.rawExt = 'mp4';
      return wantRaw ? 'raw' : 'fmp4';
    }
    if (fmt === 'ts') {
      this.rawExt = 'ts';
      const info = probeTsStreams(data);
      if (info.encrypted) throw fail('errSampleAes');
      if (wantRaw) return 'raw';
      const vOk = !info.video || info.video === 'avc' || this.role !== 'main';
      const aOk = !info.audio || info.audio === 'aac' || info.audio === 'mp3' || this.dropAudio;
      if (!vOk || !aOk) {
        this.warnings.push(msg('warnCodecRaw', [info.video, info.audio].filter(Boolean).join(' + ').toUpperCase()));
        return 'raw';
      }
      this.extractor = new TsSampleExtractor();
      return 'ts';
    }
    if (fmt === 'adts' || fmt === 'mp3') {
      this.rawExt = fmt === 'adts' ? 'aac' : 'mp3';
      if (wantRaw) return 'raw';
      this.extractor = new TsSampleExtractor();
      return 'packed';
    }
    throw fail('errSegmentFormat');
  }

  async process(seg, data) {
    if (!this.mode) this.mode = this.chooseMode(data, seg);
    if (this.mode === 'raw') return this.processRaw(seg, data);
    if (this.mode === 'fmp4') return this.processFmp4(seg, data);
    return this.processTs(seg, data);
  }

  async loadInit(map) {
    const key = mapKey(map);
    if (!this.initCache.has(key)) {
      let d = await this.net.get(map.uri, { range: map.range });
      if (map.key) d = await this.net.decrypt({ ...map.key, iv: map.key.iv || new Uint8Array(16) }, d, 0);
      this.initCache.set(key, d);
    }
    return this.initCache.get(key);
  }

  async processRaw(seg, data) {
    if (seg.map) {
      const key = mapKey(seg.map);
      if (key !== this.rawInitKey) {
        this.raw.push(toBlob(await this.loadInit(seg.map)));
        this.rawInitKey = key;
      }
    }
    this.raw.push(toBlob(data));
  }

  enterGroup(seg) {
    if (this.curDisc === null || seg.discSeq !== this.curDisc) {
      const changed = this.curDisc !== null;
      this.curDisc = seg.discSeq;
      this.groupStart = seg.start || 0;
      return changed;
    }
    return false;
  }

  processTs(seg, data) {
    if (this.curDisc !== null && seg.discSeq !== this.curDisc) {
      this.extractor.flush();
      this.collect();
      this.extractor.resetTimeline();
    }
    this.enterGroup(seg);
    if (this.mode === 'packed') this.extractor.pushPacked(data);
    else this.extractor.push(data);
    this.collect();
  }

  collect() {
    const { video, audio } = this.extractor.take();
    const v = this.role === 'main' ? video : [];
    const a = this.dropAudio ? [] : audio;
    if (!v.length && !a.length) return;
    let min = Infinity;
    if (v.length) min = Math.min(min, v[0].dts);
    if (a.length) min = Math.min(min, a[0].pts);
    const off90 = this.groupOffsetSec('ts', min / 90000) * 90000;
    if (v.length) this.addVideo(v, off90);
    if (a.length) this.addAudio(a, off90);
  }

  addVideo(samples, off90) {
    if (!this.video) this.video = new Mp4Track({ kind: 'video', timescale: 90000, codec: 'avc' });
    let total = 0;
    for (const s of samples) total += s.size;
    const data = new Uint8Array(total);
    const meta = new Array(samples.length);
    let p = 0;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      for (const nal of s.nals) {
        const l = nal.length;
        data[p] = l >>> 24;
        data[p + 1] = l >>> 16;
        data[p + 2] = l >>> 8;
        data[p + 3] = l;
        data.set(nal, p + 4);
        p += 4 + l;
      }
      meta[i] = { size: s.size, dts: s.dts + off90, cts: s.pts - s.dts, sync: s.key, iSlice: s.iSlice };
    }
    this.video.addChunk(meta, data, 1);
  }

  addAudio(frames, off90) {
    const parser = this.extractor.audioParser;
    if (!this.audio) this.audio = new Mp4Track({ kind: 'audio', timescale: parser.config.sampleRate, codec: parser.codec });
    const sr = this.audio.timescale;
    let total = 0;
    for (const f of frames) total += f.data.length;
    const data = new Uint8Array(total);
    const meta = new Array(frames.length);
    let p = 0;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      data.set(f.data, p);
      p += f.data.length;
      meta[i] = { size: f.data.length, dts: ((f.pts + off90) * sr) / 90000, cts: 0, sync: true, dur: f.samples };
    }
    this.audio.addChunk(meta, data, 1);
  }

  async processFmp4(seg, data) {
    if (seg.map) {
      const key = mapKey(seg.map);
      if (key !== this.initKey) {
        this.setInit(parseInit(await this.loadInit(seg.map)));
        this.initKey = key;
      }
    }
    if (!this.init) this.setInit(parseInit(data));
    this.enterGroup(seg);
    this.addFrags(this.frag.parse(data));
  }

  finish() {
    if (this.mode !== 'ts' && this.mode !== 'packed') return;
    this.extractor.flush();
    this.collect();
    if (this.video) {
      const h = this.extractor.h264;
      if (!h.sps.length || !h.pps.length) {
        this.video = null;
        this.warnings.push(msg('warnNoSps'));
      } else {
        const info = h.info || parseH264SPS(h.sps[0]);
        this.video.addSampleEntry(videoSampleEntry({
          fourcc: h.paramChanged ? 'avc3' : 'avc1',
          width: info.width,
          height: info.height,
          config: buildAvcC(h.sps.slice(0, 31), h.pps.slice(0, 255)),
          sarWidth: info.sarWidth,
          sarHeight: info.sarHeight,
        }));
        this.video.width = info.width;
        this.video.height = info.height;
        this.video.displayWidth = Math.round((info.width * info.sarWidth) / info.sarHeight);
        this.video.displayHeight = info.height;
      }
    }
    if (this.audio) {
      const parser = this.extractor.audioParser;
      const cfg = parser.config;
      if (parser.codec === 'aac') {
        this.audio.addSampleEntry(audioSampleEntry({
          channels: cfg.channels || 2,
          sampleRate: cfg.sampleRate,
          esds: esdsBox({ objectTypeIndication: 0x40, decoderSpecificInfo: aacConfig(cfg.objectType, cfg.srIdx, cfg.channels) }),
        }));
      } else {
        this.audio.addSampleEntry(audioSampleEntry({
          channels: cfg.channels,
          sampleRate: cfg.sampleRate,
          esds: esdsBox({ objectTypeIndication: cfg.mpeg1 ? 0x6b : 0x69 }),
        }));
      }
      if (parser.configChanged) this.warnings.push(msg('warnAudioChanged'));
    }
  }
}
Object.assign(HlsPipe.prototype, { setInit: FragSink.setInit, addFrags: FragSink.addFrags, groupOffsetSec: FragSink.groupOffsetSec });

async function runHls(job, ctx, net) {
  const progress = new Progress(ctx, net);
  const shared = { groupOffsets: new Map() };
  const pipes = [];
  if (job.videoUrl) pipes.push(new HlsPipe('main', job.videoUrl, job, ctx, net, shared));
  if (job.audioUrl) pipes.push(new HlsPipe('audio', job.audioUrl, job, ctx, net, shared));
  if (!pipes.length) throw fail('errNothingToDownload');
  if (pipes.length > 1) pipes[0].dropAudio = true;
  for (const p of pipes) await p.load();
  progress.live = pipes.some((p) => p.live);
  progress.emit();
  if (progress.live) {
    await Promise.all(pipes.map((p) => p.runLive(progress)));
  } else {
    progress.total = pipes.reduce((a, p) => a + p.playlist.segments.length, 0);
    for (const p of pipes) await p.runVod(progress);
  }
  progress.phase = 'mux';
  progress.emit();

  const warnings = uniqueWarnings(pipes.flatMap((p) => p.warnings));
  const skipped = pipes.reduce((a, p) => a + p.skipped, 0);
  if (skipped) warnings.push(skipped === 1 ? msg('warnSkippedOne') : msg('warnSkippedMany', skipped));
  const files = [];
  if (pipes.some((p) => p.mode === 'raw')) {
    for (const p of pipes) {
      const suffix = pipes.length > 1 ? (p.role === 'audio' ? ' (audio)' : ' (video)') : '';
      if (p.mode === 'raw') {
        if (p.raw.length) files.push({ blob: new Blob(p.raw), ext: p.rawExt, suffix });
      } else {
        const tracks = [p.video, p.audio].filter(Boolean);
        if (tracks.length) files.push(makeMp4File(tracks, suffix));
      }
    }
  } else {
    const video = pipes.map((p) => p.video).find(Boolean) || null;
    const audio = pipes.map((p) => p.audio).find(Boolean) || null;
    if (video || audio) files.push(makeMp4File([video, audio].filter(Boolean), ''));
  }
  if (!files.length) throw fail('errNoData');
  return { files, warnings };
}

// ------------------------------------------------------------------ DASH

class DashPipe {
  constructor(rep, role, job, ctx, net, shared) {
    Object.assign(this, { rep, role, job, ctx, net, shared });
    this.mode = rep.container === 'webm' ? 'raw' : 'fmp4';
    this.rawExt = rep.container === 'webm' ? 'webm' : 'mp4';
    this.raw = [];
    this.video = null;
    this.audio = null;
    this.init = null;
    this.trackMap = null;
    this.dropAudio = false;
    this.warnings = [];
    this.curDisc = 0;
    this.groupStart = 0;
  }

  async prepare() {
    const plan = getSegmentPlan(this.rep);
    if (!plan.segmentBase) {
      this.plan = plan;
      return;
    }
    const sb = plan.segmentBase;
    if (sb.indexRange) {
      try {
        const idx = await this.net.get(sb.url, { range: sb.indexRange });
        const sidx = parseSidx(idx);
        if (sidx && sidx.refs.length && sidx.refs.every((r) => r.type === 0)) {
          let off = sb.indexRange.offset + sidx.boxEnd + sidx.firstOffset;
          const segments = sidx.refs.map((r) => {
            const s = { url: sb.url, range: { offset: off, length: r.size } };
            off += r.size;
            return s;
          });
          const initRange = sb.initRange || (sb.indexRange.offset > 0 ? { offset: 0, length: sb.indexRange.offset } : null);
          if (initRange) {
            this.plan = { init: { url: sb.url, range: initRange }, segments };
            return;
          }
        }
      } catch (e) {
        if (this.ctx.signal.aborted) throw e;
      }
    }
    // Nessun indice utilizzabile: si scarica il file intero
    this.plan = { init: null, segments: [{ url: sb.url, range: null }] };
  }

  onData(d) {
    if (this.mode === 'raw') {
      this.raw.push(toBlob(d));
      return;
    }
    if (!this.init) {
      const init = parseInit(d);
      if (!init) throw fail('errDashNoInit');
      if (!init.fragmented && !findBox(d, 0, d.length, 'moof')) {
        // MP4 non frammentato: lo si salva così com'è
        this.mode = 'raw';
        this.rawExt = 'mp4';
        this.raw.push(toBlob(d));
        return;
      }
      this.setInit(init);
    }
    this.addFrags(this.frag.parse(d));
  }

  async run(progress) {
    const { init, segments } = this.plan;
    await this.net.ensureHosts([...(init ? [init.url] : []), ...segments.map((s) => s.url)]);
    if (init) {
      this.onData(await this.net.get(init.url, { range: init.range }));
      progress.done++;
      progress.emit();
    }
    await orderedPool(
      segments.length,
      this.job.concurrency || 4,
      (i) => this.net.get(segments[i].url, { range: segments[i].range }),
      async (i, data) => {
        this.onData(data);
        progress.done++;
        if (segments[i].duration) progress.addSeconds(this.role, segments[i].duration);
        progress.emit();
      },
      this.ctx.signal,
    );
  }
}
Object.assign(DashPipe.prototype, { setInit: FragSink.setInit, addFrags: FragSink.addFrags, groupOffsetSec: FragSink.groupOffsetSec });

async function runDash(job, ctx, net) {
  const progress = new Progress(ctx, net);
  const mpd = parseMPD(await net.get(job.mpdUrl, { text: true }), job.mpdUrl);
  if (mpd.live) throw fail('errDashLive');
  const find = (id, kind) => (id ? mpd.reps.find((r) => r.id === id && r.kind === kind) || null : null);
  const vrep = find(job.videoRepId, 'video');
  const arep = find(job.audioRepId, 'audio');
  if ((job.videoRepId && !vrep) || (job.audioRepId && !arep)) throw fail('errRepGone');
  if (!vrep && !arep) throw fail('errNoTrack');
  if ((vrep && vrep.drm) || (arep && arep.drm)) throw fail('errDrm');
  const shared = { groupOffsets: new Map() };
  const pipes = [];
  if (vrep) pipes.push(new DashPipe(vrep, 'main', job, ctx, net, shared));
  if (arep) pipes.push(new DashPipe(arep, vrep ? 'audio' : 'main', job, ctx, net, shared));
  if (vrep && arep) pipes[0].dropAudio = true;
  for (const p of pipes) await p.prepare();
  progress.total = pipes.reduce((a, p) => a + p.plan.segments.length + (p.plan.init ? 1 : 0), 0);
  progress.emit();
  for (const p of pipes) await p.run(progress);
  progress.phase = 'mux';
  progress.emit();

  const warnings = uniqueWarnings(pipes.flatMap((p) => p.warnings));
  const files = [];
  if (pipes.some((p) => p.mode === 'raw')) {
    if (pipes.length > 1) warnings.push(msg('warnSeparateFiles'));
    for (const p of pipes) {
      const suffix = pipes.length > 1 ? (p.role === 'audio' ? ' (audio)' : ' (video)') : '';
      if (p.mode === 'raw') {
        if (p.raw.length) files.push({ blob: new Blob(p.raw), ext: p.role === 'audio' && p.rawExt === 'webm' ? 'weba' : p.rawExt, suffix });
      } else {
        const tracks = [p.video, p.audio].filter(Boolean);
        if (tracks.length) files.push(makeMp4File(tracks, suffix));
      }
    }
  } else {
    const video = pipes.map((p) => p.video).find(Boolean) || null;
    const audio = pipes.map((p) => p.audio).find(Boolean) || null;
    if (video || audio) files.push(makeMp4File([video, audio].filter(Boolean), ''));
  }
  if (!files.length) throw fail('errNoData');
  return { files, warnings };
}

// ------------------------------------------------------------------ unione di file separati

/** Aggiunge a una traccia i campioni di un MP4 non frammentato, a blocchi contigui. */
function addProgressiveSamples(u8, t, out, sdi, offSec) {
  const r = readTrackSamples(u8, t);
  if (!r || !r.count) return 0;
  const scale = out.timescale / t.timescale;
  const off = offSec * out.timescale;
  let dts = 0;
  let run = [];
  let runStart = 0;
  let runEnd = -1;
  let added = 0;
  const flush = () => {
    if (!run.length) return;
    out.addChunk(run, u8.subarray(runStart, runEnd), sdi);
    added += run.length;
    run = [];
  };
  for (let i = 0; i < r.count; i++) {
    const o = r.offsets[i];
    const size = r.sizes[i];
    if (o + size > u8.length) break; // file troncato
    if (run.length && (o !== runEnd || run.length >= 4000)) flush();
    if (!run.length) runStart = o;
    run.push({ size, dts: dts * scale + off, cts: r.cts[i] * scale, sync: r.sync ? !!r.sync[i] : true, dur: r.durs[i] * scale });
    runEnd = o + size;
    dts += r.durs[i];
  }
  flush();
  return added;
}

/** Un file MP4 intero (frammentato o no) da cui prendere la traccia video e/o audio. */
class FilePipe {
  constructor(url, role, job, ctx, net, shared) {
    Object.assign(this, { url, role, job, ctx, net, shared });
    this.video = null;
    this.audio = null;
    this.init = null;
    this.trackMap = null;
    this.dropAudio = false;
    this.warnings = [];
    this.curDisc = 0;
    this.groupStart = 0;
  }

  async run(progress) {
    const data = await this.net.get(this.url);
    const init = parseInit(data);
    if (!init) throw fail('errNotMp4');
    if (init.encrypted) throw fail('errDrm');
    if (init.fragmented || findBox(data, 0, data.length, 'moof')) {
      this.setInit(init);
      this.addFrags(this.frag.parse(data));
    } else {
      const offSec = this.groupOffsetSec('fmp4', 0);
      for (const t of init.tracks.values()) {
        if (!t.sampleEntry || !t.timescale) continue;
        const want = (t.kind === 'video' && this.role === 'main' && !this.video) || (t.kind === 'audio' && !this.dropAudio && !this.audio);
        if (!want) continue;
        const out = new Mp4Track({ kind: t.kind, timescale: t.timescale, language: t.language, width: t.width, height: t.height, codec: t.entryType });
        const sdi = out.addSampleEntry(t.sampleEntry);
        out.mediaTimeShift = t.elstMediaTime === null ? null : t.elstMediaTime + offSec * t.timescale;
        out.mtsSet = true;
        if (!addProgressiveSamples(data, t, out, sdi, offSec)) continue;
        if (t.kind === 'video') this.video = out;
        else this.audio = out;
      }
    }
    progress.done++;
    progress.emit();
  }
}
Object.assign(FilePipe.prototype, { setInit: FragSink.setInit, addFrags: FragSink.addFrags, groupOffsetSec: FragSink.groupOffsetSec });

/** Video e audio in due file separati (es. reel di Instagram/Facebook) -> un solo MP4. */
async function runMerge(job, ctx, net) {
  const progress = new Progress(ctx, net);
  net.onLength = (len) => { progress.expected += len; };
  const shared = { groupOffsets: new Map() };
  const pipes = [];
  if (job.videoUrl) pipes.push(new FilePipe(job.videoUrl, 'main', job, ctx, net, shared));
  if (job.audioUrl) pipes.push(new FilePipe(job.audioUrl, job.videoUrl ? 'audio' : 'main', job, ctx, net, shared));
  if (!pipes.length) throw fail('errNothingToDownload');
  if (pipes.length > 1) pipes[0].dropAudio = true;
  await net.ensureHosts(pipes.map((p) => p.url));
  progress.total = pipes.length;
  progress.emit();
  await Promise.all(pipes.map((p) => p.run(progress)));
  progress.phase = 'mux';
  progress.emit();
  const video = pipes.map((p) => p.video).find(Boolean) || null;
  const audio = pipes.map((p) => p.audio).find(Boolean) || null;
  if (!video && !audio) throw fail('errNoTracksInFiles');
  const warnings = uniqueWarnings(pipes.flatMap((p) => p.warnings));
  if (job.videoUrl && job.audioUrl && !audio) warnings.push(msg('warnNoAudio'));
  return { files: [makeMp4File([video, audio].filter(Boolean), '')], warnings };
}

// ------------------------------------------------------------------ ingresso

/** Accesso alla rete con le stesse regole del motore (usato anche per le anteprime nel popup). */
export function createNet(ctx) {
  return new Net({ signal: new AbortController().signal, ...ctx });
}

/**
 * job HLS:  { kind:'hls', videoUrl, audioUrl, output:'mp4'|'ts', concurrency }
 * job DASH: { kind:'dash', mpdUrl, videoRepId, audioRepId, concurrency }
 * job unione: { kind:'merge', videoUrl, audioUrl } (file MP4 interi, frammentati o no)
 * ctx: { signal, onProgress(p), ensureHosts(hosts), shouldStop() }
 * Restituisce { files: [{ blob, ext, suffix }], warnings: [] }
 */
export async function runJob(job, ctx) {
  const ac = new AbortController();
  const onAbort = () => ac.abort(ctx.signal.reason);
  if (ctx.signal) {
    if (ctx.signal.aborted) ac.abort(ctx.signal.reason);
    else ctx.signal.addEventListener('abort', onAbort, { once: true });
  }
  const c = { ...ctx, signal: ac.signal };
  const net = new Net(c);
  try {
    if (job.kind === 'hls') return await runHls(job, c, net);
    if (job.kind === 'dash') return await runDash(job, c, net);
    if (job.kind === 'merge') return await runMerge(job, c, net);
    throw new Error(`Unknown job kind: ${job.kind}`);
  } catch (e) {
    if (!ac.signal.aborted) ac.abort(e);
    throw e;
  } finally {
    if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
  }
}
