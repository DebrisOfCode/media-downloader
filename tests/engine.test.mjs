// Test del motore di download (HLS/DASH -> MP4) con flussi generati da ffmpeg.
// Uso: node tests/engine.test.mjs <cartella-media> <cartella-output>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { startServer } from './server.mjs';
import { runJob } from '../extension/lib/engine.js';
import { parseM3U8, pickRendition } from '../extension/lib/hls.js';
import { parseMPD, pickAudioFor } from '../extension/lib/dash.js';
import { localize } from '../extension/lib/i18n.js';
import { installI18n } from './i18n-shim.mjs';

installI18n('en');

const mediaDir = path.resolve(process.argv[2] || '.');
const outDir = path.resolve(process.argv[3] || './out');
fs.mkdirSync(outDir, { recursive: true });

function probe(file) {
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries',
    'stream=index,codec_type,codec_name,width,height,start_time,duration,nb_frames,sample_rate,channels:format=duration,format_name',
    '-of', 'json', file]).toString());
  return j;
}

function decodeErrors(file) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  return (r.stderr || '').trim();
}

const server = await startServer(mediaDir);
const base = server.url;
const results = [];

async function runCase(name, job, expect, extraCtx = {}) {
  const t0 = Date.now();
  const progress = [];
  const hosts = new Set();
  try {
    const res = await runJob({ concurrency: 4, output: 'mp4', ...job }, {
      signal: new AbortController().signal,
      ...extraCtx,
      onProgress: (p) => progress.push(p),
      ensureHosts: async (h) => { for (const x of h) hosts.add(x); },
    });
    const files = [];
    for (const f of res.files) {
      const file = path.join(outDir, `${name}${f.suffix || ''}.${f.ext}`);
      fs.writeFileSync(file, Buffer.from(await f.blob.arrayBuffer()));
      files.push(file);
    }
    const checks = [];
    for (const file of files) {
      const info = probe(file);
      const errs = decodeErrors(file);
      const streams = info.streams.map((s) => `${s.codec_type}:${s.codec_name}${s.width ? `:${s.width}x${s.height}` : ''}@${(+s.start_time).toFixed(3)}`).join(' ');
      const dur = +info.format.duration;
      let ok = !errs;
      const problems = [];
      if (errs) problems.push(`decode: ${errs.split('\n').slice(0, 3).join(' | ')}`);
      if (expect.duration && Math.abs(dur - expect.duration) > (expect.durTol || 0.25)) { ok = false; problems.push(`durata ${dur} != ${expect.duration}`); }
      if (expect.ext && !file.endsWith(`.${expect.ext}`)) { ok = false; problems.push(`estensione inattesa ${path.extname(file)}`); }
      if (expect.streams && info.streams.length !== expect.streams) { ok = false; problems.push(`stream ${info.streams.length} != ${expect.streams}`); }
      const v = info.streams.find((s) => s.codec_type === 'video');
      const a = info.streams.find((s) => s.codec_type === 'audio');
      const avExpected = expect.avOffset || 0;
      if (v && a && Math.abs((+v.start_time - +a.start_time) - avExpected) > (expect.avTol || 0.012)) { ok = false; problems.push(`A/V sfasati: v=${v.start_time} a=${a.start_time} (atteso ${avExpected})`); }
      if (expect.frames && v && Math.abs(+v.nb_frames - expect.frames) > (expect.framesTol || 0)) { ok = false; problems.push(`fotogrammi ${v.nb_frames} != ${expect.frames}`); }
      if (expect.minDuration && dur < expect.minDuration) { ok = false; problems.push(`durata ${dur} < ${expect.minDuration}`); }
      if (expect.maxDuration && dur > expect.maxDuration) { ok = false; problems.push(`durata ${dur} > ${expect.maxDuration}`); }
      if (expect.continuity) {
        for (const kind of ['v', 'a']) {
          const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', `${kind}:0`, '-show_entries', 'packet=dts_time,duration_time', '-of', 'csv=p=0', file]).toString().trim().split(/\r?\n/);
          let maxGap = 0;
          let prevEnd = null;
          for (const line of out) {
            const [dts, d] = line.split(',').map(Number);
            if (prevEnd !== null) maxGap = Math.max(maxGap, Math.abs(dts - prevEnd));
            prevEnd = dts + d;
          }
          if (maxGap > 0.002) { ok = false; problems.push(`timeline ${kind} discontinua (salto ${maxGap.toFixed(3)} s)`); }
        }
      }
      checks.push({ file: path.basename(file), ok, dur: dur.toFixed(3), streams, problems });
    }
    const last = progress[progress.length - 1] || {};
    results.push({ name, ok: checks.every((c) => c.ok) && (!expect.files || expect.files === files.length), ms: Date.now() - t0, checks, warnings: res.warnings, progress: `${last.done}/${last.total} ${last.bytes}B`, hosts: [...hosts] });
  } catch (e) {
    results.push({ name, ok: !!expect.error && String(e.message).includes(expect.error), ms: Date.now() - t0, error: e.stack || String(e) });
  }
}

// --- HLS: master con varianti e audio separato (come farebbe il service worker)
async function hlsJobFromMaster(url) {
  const master = parseM3U8(await (await fetch(url)).text(), url);
  const v = master.variants[0];
  const group = master.media.filter((m) => m.type === 'AUDIO' && m.groupId === v.audio);
  const r = pickRendition(group, '');
  return { kind: 'hls', videoUrl: v.uri, audioUrl: r && r.uri ? r.uri : null };
}

async function dashJob(url, opts = {}) {
  const mpd = parseMPD(await (await fetch(url)).text(), url);
  const video = mpd.reps.filter((r) => r.kind === 'video').sort((a, b) => b.height - a.height)[0];
  const audio = pickAudioFor(video, mpd.reps.filter((r) => r.kind === 'audio'), '');
  return { kind: 'dash', mpdUrl: url, videoRepId: opts.audioOnly ? null : video && video.id, audioRepId: audio && audio.id };
}

const TS_AV = 0.0213; // nel TS l'audio parte 1024 campioni (priming AAC) prima del video
await runCase('hls_ts', { kind: 'hls', videoUrl: `${base}/hls_ts/index.m3u8` }, { duration: 12, streams: 2, ext: 'mp4', avOffset: TS_AV, frames: 360, continuity: true });
await runCase('hls_fmp4', { kind: 'hls', videoUrl: `${base}/hls_fmp4/index.m3u8` }, { duration: 12, streams: 2, ext: 'mp4', frames: 360 });
await runCase('hls_alt_ts', await hlsJobFromMaster(`${base}/hls_alt/master.m3u8`), { duration: 12, streams: 2, ext: 'mp4', avOffset: TS_AV, frames: 360 });
await runCase('hls_alt_fmp4', await hlsJobFromMaster(`${base}/hls_alt_fmp4/master.m3u8`), { duration: 12, streams: 2, ext: 'mp4', frames: 360 });
await runCase('hls_aes', { kind: 'hls', videoUrl: `${base}/hls_aes/index.m3u8` }, { duration: 12, streams: 2, ext: 'mp4', avOffset: TS_AV, frames: 360 });
await runCase('hls_single', { kind: 'hls', videoUrl: `${base}/hls_single/index.m3u8` }, { duration: 12, streams: 2, ext: 'mp4', avOffset: TS_AV, frames: 360 });
await runCase('hls_mp3', { kind: 'hls', videoUrl: `${base}/hls_mp3/index.m3u8` }, { duration: 12, streams: 1, ext: 'mp3', durTol: 0.3 });
await runCase('hls_hevc', { kind: 'hls', videoUrl: `${base}/hls_hevc/index.m3u8` }, { duration: 4, ext: 'ts', durTol: 0.5, avOffset: TS_AV });
await runCase('hls_ts_raw', { kind: 'hls', videoUrl: `${base}/hls_ts/index.m3u8`, output: 'ts' }, { duration: 12, ext: 'ts', durTol: 0.5, avOffset: TS_AV });
await runCase('hls_audio_only', { kind: 'hls', videoUrl: null, audioUrl: `${base}/hls_alt/1.m3u8` }, { duration: 12, streams: 1, ext: 'm4a' });
await runCase('dash_template', await dashJob(`${base}/dash/manifest.mpd`), { duration: 12, streams: 2, ext: 'mp4', frames: 360, continuity: true });
await runCase('dash_list', await dashJob(`${base}/dash_single/manifest.mpd`), { duration: 12, streams: 2, ext: 'mp4', frames: 360 });
// ffmpeg ha creato i file sorgente senza edit list: il video parte davvero a 0,067 s (come nel sorgente)
await runCase('dash_segmentbase', await dashJob(`${base}/dash_sb/manifest.mpd`), { duration: 12.067, streams: 2, ext: 'mp4', avOffset: 0.0667, frames: 360 });
await runCase('dash_audio_only', await dashJob(`${base}/dash/manifest.mpd`, { audioOnly: true }), { duration: 12, streams: 1, ext: 'm4a' });

// Unione di file separati (come i reel di Instagram/Facebook): frammentati, normali, misti
await runCase('merge_fragmented', { kind: 'merge', videoUrl: `${base}/dash_sb/video.mp4`, audioUrl: `${base}/dash_sb/audio.mp4` }, { duration: 12.067, streams: 2, ext: 'mp4', avOffset: 0.0667, frames: 360 });
await runCase('merge_progressive', { kind: 'merge', videoUrl: `${base}/merge/video_prog.mp4`, audioUrl: `${base}/merge/audio_prog.mp4` }, { duration: 12, streams: 2, ext: 'mp4', frames: 360 });
await runCase('merge_mixed', { kind: 'merge', videoUrl: `${base}/merge/video_moovend.mp4`, audioUrl: `${base}/dash_sb/audio.mp4` }, { duration: 12, streams: 2, ext: 'mp4', frames: 360 });
await runCase('merge_muxed_plus_audio', { kind: 'merge', videoUrl: `${base}/src.mp4`, audioUrl: `${base}/merge/audio_prog.mp4` }, { duration: 12, streams: 2, ext: 'mp4', frames: 360 });
await runCase('merge_audio_only', { kind: 'merge', videoUrl: null, audioUrl: `${base}/dash_sb/audio.mp4` }, { duration: 12, streams: 1, ext: 'm4a' });

// Pubblicità con discontinuità (timestamp che saltano a 500 s e tornano indietro)
await runCase('hls_discontinuity', { kind: 'hls', videoUrl: `${base}/hls_disc.m3u8` }, { duration: 18, streams: 2, ext: 'mp4', avOffset: TS_AV, frames: 540, durTol: 0.3, continuity: true });

// Diretta simulata: finestra scorrevole di 3 segmenti, un nuovo segmento ogni 700 ms
const live = await startServer(mediaDir, {
  routes: (req, res, url) => {
    const m = /^\/live(\d)\/index\.m3u8$/.exec(url.pathname);
    if (!m) return false;
    globalThis.liveStart ??= {};
    globalThis.liveStart[m[1]] ??= Date.now();
    const avail = Math.min(6, 1 + Math.floor((Date.now() - globalThis.liveStart[m[1]]) / 700));
    const first = Math.max(0, avail - 3);
    let txt = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${first}\n`;
    for (let i = first; i < avail; i++) txt += `#EXTINF:2.0,\n/hls_ts/seg${String(i).padStart(3, '0')}.ts\n`;
    if (m[1] === '1' && avail === 6) txt += '#EXT-X-ENDLIST\n';
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
    res.end(txt);
    return true;
  },
});
// a) la diretta termina da sola (ENDLIST): deve contenere tutti i 6 segmenti
await runCase('hls_live_end', { kind: 'hls', videoUrl: `${live.url}/live1/index.m3u8` }, { duration: 12, streams: 2, ext: 'mp4', avOffset: TS_AV, frames: 360 });
// b) l'utente ferma la registrazione dopo ~2 s
const stopAt = Date.now() + 2000;
await runCase('hls_live_stop', { kind: 'hls', videoUrl: `${live.url}/live2/index.m3u8` }, { streams: 2, ext: 'mp4', avOffset: TS_AV, minDuration: 2, maxDuration: 10.5 }, { shouldStop: () => Date.now() > stopAt });
await live.close();

// Annullamento: deve interrompersi con AbortError
{
  const ac = new AbortController();
  const t0 = Date.now();
  setTimeout(() => ac.abort(new DOMException('Annullato', 'AbortError')), 30);
  const slow = await startServer(mediaDir, { routes: (req, res, url) => { if (!url.pathname.startsWith('/slow/')) return false; setTimeout(() => { res.writeHead(200); res.end(fs.readFileSync(path.join(mediaDir, 'hls_ts', path.basename(url.pathname)))); }, 400); return true; } });
  let outcome = 'nessun errore';
  try {
    const pl = `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${slow.url}/slow/seg000.ts\n#EXTINF:2,\n${slow.url}/slow/seg001.ts\n#EXT-X-ENDLIST\n`;
    fs.writeFileSync(path.join(mediaDir, 'slow.m3u8'), pl);
    await runJob({ kind: 'hls', videoUrl: `${slow.url}/slow.m3u8`, concurrency: 2 }, { signal: ac.signal });
  } catch (e) {
    outcome = e.name;
  }
  await slow.close();
  results.push({ name: 'cancel', ok: outcome === 'AbortError' && Date.now() - t0 < 1500, ms: Date.now() - t0, error: outcome === 'AbortError' ? undefined : `esito: ${outcome}` });
}

await server.close();
let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name.padEnd(18)} ${String(r.ms).padStart(5)}ms ${r.progress || ''}`);
  for (const c of r.checks || []) console.log(`       ${c.ok ? '✓' : '✗'} ${c.file} dur=${c.dur} ${c.streams} ${c.problems.join('; ')}`);
  if (r.warnings && r.warnings.length) console.log(`       avvisi: ${r.warnings.map(localize).join(' | ')}`);
  if (r.error) console.log(`       ${r.error.split('\n').slice(0, 4).join('\n       ')}`);
}
console.log(failed ? `\n${failed} test falliti` : '\nTutti i test superati');
process.exit(failed ? 1 : 0);
