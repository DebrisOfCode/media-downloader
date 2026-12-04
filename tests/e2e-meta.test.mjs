// Test end-to-end su un Instagram simulato (HTTPS locale + --host-resolver-rules):
// una riga per reel, didascalia/autore/copertina, anteprima per i reel visti solo in rete,
// "In visione", nessun duplicato, download (unione video+audio e file unico), "Scaricato".
// Uso: node tests/e2e-meta.test.mjs <cartella-media> <cartella-lavoro>
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CDP, targets, wait, waitFor, EXT_NAME_EXPR } from './cdp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '..', 'extension');
const mediaDir = path.resolve(process.argv[2]);
const work = path.resolve(process.argv[3]);
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const CDP_PORT = 9335;
const HTTPS_PORT = 8443;

fs.mkdirSync(work, { recursive: true });
const dlDir = path.join(work, 'downloads');
const profile = path.join(work, 'edge-meta-profile');
fs.rmSync(dlDir, { recursive: true, force: true });
fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(dlDir, { recursive: true });
fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({
  download: { default_directory: dlDir, prompt_for_download: false, directory_upgrade: true },
}));

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok });
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// ---------------------------------------------------------------- materiale di prova
const clip = path.join(work, 'clip_small.mp4');
if (!fs.existsSync(clip)) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=15', '-t', '2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', clip]);
}
const keyFile = path.join(work, 'key.pem');
const certFile = path.join(work, 'cert.pem');
if (!fs.existsSync(certFile)) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=www.instagram.com',
    '-addext', 'subjectAltName=DNS:www.instagram.com,DNS:*.cdninstagram.com,DNS:*.fbcdn.net', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
}

const efg = (tag, asset) => encodeURIComponent(Buffer.from(`{"vencode_tag":"${tag}","xpv_asset_id":${asset},"duration_s":12,"urlgen_source":"www"}`).toString('base64'));
const CDN = 'https://scontent.cdninstagram.com/o1/v/t16/f2/m86';
const ASSET = { A: '1791000000000000001', B: '1791000000000000002', C: '1791000000000000003', D: '1791000000000000004' };
const TAG = { dash: 'xpv_progressive.INSTAGRAM.CLIPS.C3.360.dash_baseline_1_v1', audio: 'dash_ln_heaac_vbr3_audio', prog: 'vts_vod_urlgen.clips.c2.360.baseline' };
const u = (name, tag, asset) => `${CDN}/${name}.mp4?efg=${efg(tag, asset)}&_nc_ht=scontent.cdninstagram.com&oh=00_AbCd&oe=68000000`;
const FILES = {
  A_video: 'dash_sb/video.mp4', A_audio: 'dash_sb/audio.mp4', A_prog: 'src.mp4',
  B_video: 'merge/video_moovend.mp4', B_audio: 'dash_sb/audio.mp4', B_prog: 'src.mp4',
  C_prog: 'src.mp4',
  D_video: 'merge/video_prog.mp4', D_audio: 'merge/audio_prog.mp4',
};
const URLS = {
  A_video: u('A_video', TAG.dash, ASSET.A), A_audio: u('A_audio', TAG.audio, ASSET.A), A_prog: u('A_prog', TAG.prog, ASSET.A),
  B_video: u('B_video', TAG.dash, ASSET.B), B_audio: u('B_audio', TAG.audio, ASSET.B), B_prog: u('B_prog', TAG.prog, ASSET.B),
  C_prog: u('C_prog', TAG.prog, ASSET.C),
  D_video: u('D_video', TAG.dash, ASSET.D), D_audio: u('D_audio', TAG.audio, ASSET.D),
};
const esc = (s) => s.replace(/&/g, '&amp;');
const mpd = (v, a) => `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT0H0M12.000S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period duration="PT0H0M12.000S"><AdaptationSet lang="und"><Representation id="v" mimeType="video/mp4" codecs="avc1.64001e" width="640" height="360" frameRate="30" bandwidth="800000"><BaseURL>${esc(v)}</BaseURL><SegmentBase indexRange="799-910"><Initialization range="0-798"/></SegmentBase></Representation></AdaptationSet><AdaptationSet lang="und"><Representation id="a" mimeType="audio/mp4" codecs="mp4a.40.2" audioSamplingRate="48000" bandwidth="128000"><BaseURL>${esc(a)}</BaseURL><SegmentBase indexRange="728-839"><Initialization range="0-727"/></SegmentBase></Representation></AdaptationSet></Period></MPD>`;
const media = (k, code, user, caption, { dash = true, prog = true } = {}) => ({
  pk: `33000000000000000${k.charCodeAt(0)}`, id: `33000000000000000${k.charCodeAt(0)}_7`, code, product_type: 'clips', taken_at: 1733300000,
  user: { username: user, full_name: user.toUpperCase() }, caption: { text: caption }, video_duration: 12, original_width: 640, original_height: 360, has_audio: true,
  image_versions2: { candidates: [{ url: `https://scontent.cdninstagram.com/v/t51/cover${k}_640.jpg`, width: 640, height: 360 }, { url: `https://scontent.cdninstagram.com/v/t51/cover${k}_320.jpg`, width: 320, height: 180 }] },
  ...(prog ? { video_versions: [{ type: 101, width: 640, height: 360, url: URLS[`${k}_prog`] }] } : {}),
  ...(dash ? { video_dash_manifest: mpd(URLS[`${k}_video`], URLS[`${k}_audio`]) } : {}),
});
const CODE = { A: 'CODEAaaaaaa', B: 'CODEBbbbbbb', C: 'CODECcccccc' };
const SSR = { require: [['ScheduledServerJS', 'handle', null, [{ __bbox: { require: [['RelayPrefetchedStreamCache', 'next', [], ['adp_PolarisClipsTabDesktopContainerQueryRelayPreloader', { __bbox: { complete: true, result: { data: { xdt_api__v1__clips__home__connection_v2: { edges: [{ node: { media: media('A', CODE.A, 'utente_a', 'Reel di prova A 🌅\n#prova') } }] } } } } }]]] } }]]] };
const GRAPHQL = { data: { xdt_api__v1__clips__home__connection_v2: { edges: [
  { node: { media: media('B', CODE.B, 'utente_b', 'Secondo reel: il lago') } },
  { node: { media: media('C', CODE.C, 'utente_c', 'Terzo reel, solo file unico', { dash: false }) } },
  { node: { media: media('A', CODE.A, 'utente_a', 'Reel di prova A 🌅\n#prova') } },
] } } };
const PAGE = `<!doctype html><html lang="it"><head><meta charset="utf-8"><title>Instagram</title>
<script type="application/json" data-sjs>${JSON.stringify(SSR).replace(/</g, '\\u003c')}</script></head>
<body><main><article><header><a href="/utente_b/">utente_b</a></header><video id="pv" muted loop playsinline width="160"></video><a href="/reel/${CODE.B}/">7 h</a></article></main>
<script>
  const x = new XMLHttpRequest(); x.open('POST', '/graphql/query'); x.send('doc_id=1');
  // Il "player" scarica i file a pezzi con bytestart/byteend, come Instagram
  const files = ${JSON.stringify([URLS.A_video, URLS.A_audio, URLS.D_video, URLS.D_audio])};
  for (const f of files) { fetch(f + '&bytestart=0&byteend=40000'); fetch(f + '&bytestart=40001&byteend=90000'); }
  // Video in riproduzione tramite blob: (come la MediaSource dei player reali)
  fetch('/static/clip.mp4').then((r) => r.blob()).then((b) => { const v = document.getElementById('pv'); v.src = URL.createObjectURL(b); v.play(); });
</script></body></html>`;

const reqLog = [];
const server = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, (req, res) => {
  const url = new URL(req.url, `https://${req.headers.host}`);
  reqLog.push({ host: req.headers.host, path: url.pathname, query: url.search, range: req.headers.range || '' });
  const cors = { 'Access-Control-Allow-Origin': '*' };
  if (url.pathname.startsWith('/reels/') || url.pathname.startsWith('/reel/')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGE);
    return;
  }
  if (url.pathname === '/graphql/query') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(`${JSON.stringify(GRAPHQL)}\r\n${JSON.stringify({ data: { extensions: { is_final: true } } })}`);
    return;
  }
  let file = null;
  let type = 'video/mp4';
  if (url.pathname === '/static/clip.mp4') file = clip;
  const m = /\/o1\/v\/t16\/f2\/m86\/(\w+)\.mp4$/.exec(url.pathname);
  if (m && FILES[m[1]]) file = path.join(mediaDir, FILES[m[1]]);
  if (/^\/v\/t51\/cover\w+\.jpg$/.test(url.pathname)) { file = path.join(mediaDir, 'img', 'poster.jpg'); type = 'image/jpeg'; }
  if (!file) { res.writeHead(404, cors); res.end(); return; }
  const data = fs.readFileSync(file);
  const bs = url.searchParams.get('bytestart');
  const be = url.searchParams.get('byteend');
  if (bs !== null && be !== null) {
    const slice = data.subarray(+bs, Math.min(data.length, +be + 1));
    res.writeHead(200, { ...cors, 'Content-Type': type, 'Content-Length': slice.length });
    res.end(slice);
    return;
  }
  const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  if (r) {
    const start = +r[1];
    const end = r[2] ? Math.min(+r[2], data.length - 1) : data.length - 1;
    res.writeHead(206, { ...cors, 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${data.length}`, 'Content-Length': end - start + 1 });
    res.end(data.subarray(start, end + 1));
    return;
  }
  res.writeHead(200, { ...cors, 'Content-Type': type, 'Content-Length': data.length, 'Accept-Ranges': 'bytes' });
  res.end(data);
});
await new Promise((r) => server.listen(HTTPS_PORT, '127.0.0.1', r));

const edge = spawn(EDGE, [
  '--headless=new', `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`,
  `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
  `--host-resolver-rules=MAP www.instagram.com 127.0.0.1:${HTTPS_PORT},MAP scontent.cdninstagram.com 127.0.0.1:${HTTPS_PORT}`,
  '--ignore-certificate-errors', '--disable-quic', '--autoplay-policy=no-user-gesture-required',
  // Interfaccia in italiano: i controlli sui testi del popup verificano anche la traduzione italiana
  '--lang=it', '--no-first-run', '--no-default-browser-check', 'about:blank',
], { stdio: 'ignore' });

let browser;
const errors = [];
try {
  await waitFor(() => fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.ok), { label: 'avvio di Edge' });
  const ver = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
  browser = await CDP.connect(ver.webSocketDebuggerUrl);
  // Senza questa impostazione Edge headless, dopo un periodo di inattività, non finalizza i download
  await browser.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true });
  const sw = await waitFor(async () => {
    for (const t of (await targets(CDP_PORT)).filter((x) => x.type === 'service_worker')) {
      const c = await CDP.connect(t.webSocketDebuggerUrl);
      if (await c.eval(EXT_NAME_EXPR).catch(() => '') === 'Media Downloader') return { t, c };
      c.close();
    }
    return null;
  }, { label: 'service worker' });
  const extId = new URL(sw.t.url).host;
  sw.c.on('Runtime.exceptionThrown', (p) => errors.push(`[sw] ${p.exceptionDetails.exception ? p.exceptionDetails.exception.description : p.exceptionDetails.text}`));
  sw.c.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') errors.push(`[sw error] ${p.args.map((a) => a.value ?? a.description).join(' ')}`); });
  await sw.c.send('Runtime.enable');

  const { targetId: pageId } = await browser.send('Target.createTarget', { url: `https://www.instagram.com/reels/${CODE.B}/` });
  const { sessionId: page } = await browser.send('Target.attachToTarget', { targetId: pageId, flatten: true });
  await browser.send('Runtime.enable', {}, page);
  browser.on('Runtime.exceptionThrown', (p, sid) => { if (sid === page) errors.push(`[pagina] ${p.exceptionDetails.exception ? p.exceptionDetails.exception.description : p.exceptionDetails.text}`); });

  // In background: la scheda di Instagram deve restare in primo piano perché il video parta
  const { targetId: optId } = await browser.send('Target.createTarget', { url: `chrome-extension://${extId}/options.html`, background: true });
  const { sessionId: opt } = await browser.send('Target.attachToTarget', { targetId: optId, flatten: true });
  await waitFor(() => browser.eval('document.readyState === "complete"', opt), { label: 'pagina estensione' });
  const tabId = await waitFor(() => browser.eval(`chrome.tabs.query({}).then(ts => (ts.find(t => (t.url || '').includes('instagram.com/reels/')) || {}).id)`, opt), { label: 'scheda Instagram' });
  const getItems = () => browser.eval(`chrome.runtime.sendMessage({ target: 'bg', type: 'get-state', tabId: ${tabId} }).then(s => s.items)`, opt);

  let lastItems = [];
  globalThis.__debugDump = () => {
    console.log('DEBUG elementi:', JSON.stringify(lastItems.map((i) => ({ id: i.id, src: i.source, st: i.streamType, title: i.title, code: i.code, assets: i.assetIds, playing: i.playing, url: (i.url || '').slice(0, 90), v: (i.variants || []).map((v) => v.label) })), null, 1));
    console.log('DEBUG richieste:', reqLog.map((r) => `${r.host} ${r.path}${r.query.includes('bytestart') ? ' [pezzo]' : ''}`).join(' | '));
  };
  const items = await waitFor(async () => {
    const it = await getItems();
    lastItems = it;
    const d = it.find((x) => x.assetIds && x.assetIds.includes(ASSET.D));
    return it.length >= 4 && d && d.variants.some((v) => v.videoUrl && v.audioUrl) && it.some((x) => x.playing) ? it : null;
  }, { timeout: 30000, label: 'quattro reel nella lista' });
  await wait(2500); // altre risposte/pezzi del player non devono creare righe nuove
  const final = await getItems();
  console.log(final.map((i) => `       · [${i.source}] ${i.title} | @${i.author || '-'} | ${i.code || '-'} | ${i.variants.map((v) => v.label).join(', ')}${i.playing ? ' | IN VISIONE' : ''}`).join('\n'));
  check('Una sola riga per reel (4 reel, nessun duplicato dopo altre richieste)', final.length === 4 && new Set(final.map((i) => i.id)).size === 4, `${final.length} righe`);
  const byCode = (c) => final.find((i) => i.code === c);
  const a = byCode(CODE.A);
  check('Reel A: didascalia, autore, copertina, video+audio uniti (senza doppioni)', a && a.title === 'Reel di prova A 🌅' && a.author === 'utente_a' && /coverA_640/.test(a.thumb)
    && a.variants.some((v) => v.videoUrl && v.audioUrl) && !a.variants.some((v) => v.muxed) && a.source === 'page', a ? a.variants.map((v) => v.label).join(' | ') : 'mancante');
  check('Richieste del player per A collegate alla riga del post (niente riga in più)', a && a.paths.includes('/o1/v/t16/f2/m86/A_video.mp4') && a.assetIds.includes(ASSET.A));
  check('Reel C solo con file unico', byCode(CODE.C) && byCode(CODE.C).variants.every((v) => v.muxed));
  const d = final.find((i) => i.assetIds && i.assetIds.includes(ASSET.D));
  check('Reel visto solo in rete: una riga con video e audio uniti', d && d.source === 'network' && d.variants[0].videoUrl.includes('D_video') && d.variants[0].audioUrl.includes('D_audio'), d ? d.title : 'mancante');
  check('Il reel in riproduzione è segnato "In visione"', final.find((i) => i.playing)?.code === CODE.B);

  // ---------------------------------------------------------------- popup
  const { targetId: popId } = await browser.send('Target.createTarget', { url: `chrome-extension://${extId}/popup.html?tabId=${tabId}` });
  const { sessionId: pop } = await browser.send('Target.attachToTarget', { targetId: popId, flatten: true });
  await browser.send('Runtime.enable', {}, pop);
  browser.on('Runtime.exceptionThrown', (p, sid) => { if (sid === pop) errors.push(`[popup] ${p.exceptionDetails.exception ? p.exceptionDetails.exception.description : p.exceptionDetails.text}`); });
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 440, height: 560, deviceScaleFactor: 1, mobile: false }, pop);
  const cards = await waitFor(async () => {
    const c = await browser.eval(`[...document.querySelectorAll('#mediaList .card')].map(x => ({ title: x.querySelector('.card-title').textContent, meta: x.querySelector('.meta').textContent, img: (x.querySelector('.thumb img') || {}).src || '', portrait: x.querySelector('.thumb').classList.contains('portrait'), open: !!x.querySelector('[aria-label="Apri il post"]') }))`, pop);
    return c.length === 4 && c.every((x) => x.img) ? c : null;
  }, { timeout: 40000, label: 'copertine e anteprime nel popup' });
  console.log(cards.map((c) => `       · ${c.title} | ${c.meta} | ${c.img.slice(0, 40)}…`).join('\n'));
  check('Il reel in visione è il primo della lista', cards[0].meta.includes('In visione') && cards[0].title.startsWith('Secondo reel'));
  check('Autori mostrati nelle schede', cards.filter((c) => /@utente_[abc]/.test(c.meta)).length === 3);
  check('Anteprima generata per il reel senza copertina', cards.some((c) => c.img.startsWith('data:image/jpeg')), '');
  check('Pulsante per aprire il post sui reel con link', cards.filter((c) => c.open).length === 3);
  await wait(400);
  const shot = await browser.send('Page.captureScreenshot', { format: 'png' }, pop);
  fs.writeFileSync(path.join(work, 'popup-instagram.png'), Buffer.from(shot.data, 'base64'));

  // ---------------------------------------------------------------- download
  const clickFor = (match) => browser.eval(`(() => { const c = [...document.querySelectorAll('#mediaList .card')].find(x => x.querySelector('.card-title').textContent.startsWith(${JSON.stringify(match)})); c.querySelector('.btn.primary').click(); return true; })()`, pop);
  await clickFor('Reel di prova A');
  await wait(400);
  await clickFor('Terzo reel');
  await wait(400);
  await clickFor('Video Instagram');
  const jobs = await waitFor(async () => {
    const js = await browser.eval(`[...document.querySelectorAll('#jobList .job')].map(j => ({ cls: j.className, title: j.querySelector('.job-title').textContent, status: j.querySelector('.job-status').textContent }))`, pop);
    return js.length >= 3 && js.every((j) => /\b(done|error)\b/.test(j.cls)) ? js : null;
  }, { timeout: 60000, interval: 500, label: 'download completati' });
  console.log(jobs.map((j) => `       · [${j.cls.replace('job ', '')}] ${j.title} — ${j.status}`).join('\n'));
  check('Tre download completati', jobs.every((j) => j.cls.includes('done')));
  await wait(800);
  const files = fs.readdirSync(dlDir).filter((f) => f.endsWith('.mp4'));
  console.log(files.map((f) => `       · ${f}`).join('\n'));
  let valid = 0;
  for (const f of files) {
    const fp = path.join(dlDir, f);
    const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', fp]).toString());
    const errs = (spawnSync('ffmpeg', ['-v', 'error', '-i', fp, '-f', 'null', '-'], { encoding: 'utf8' }).stderr || '').trim();
    const types = info.streams.map((s) => s.codec_type).sort().join('+');
    if (!errs && types === 'audio+video' && Math.abs(+info.format.duration - 12) < 0.3) valid++;
    else console.log(`       ✗ ${f}: ${types} ${info.format.duration} ${errs.slice(0, 160)}`);
  }
  check('File MP4 validi con audio e video', files.length === 3 && valid === 3, `${valid}/${files.length}`);
  check('Nomi file con @autore, didascalia e codice del post', files.some((f) => f.startsWith('@utente_a - Reel di prova A') && f.includes(CODE.A)) && files.some((f) => f.includes(CODE.C)));

  await browser.eval(`document.querySelector('.tab[data-tab="media"]').click()`, pop);
  const marked = await waitFor(async () => {
    const n = await browser.eval(`[...document.querySelectorAll('#mediaList .card .meta')].filter(m => m.textContent.includes('Scaricato')).length`, pop);
    return n >= 3 ? n : null;
  }, { timeout: 10000, label: 'badge "Scaricato"' }).catch(() => 0);
  check('I reel scaricati sono segnati "Scaricato"', marked >= 3, `${marked} schede`);
  const shot2 = await browser.send('Page.captureScreenshot', { format: 'png' }, pop);
  fs.writeFileSync(path.join(work, 'popup-instagram-dopo.png'), Buffer.from(shot2.data, 'base64'));
} catch (e) {
  check('Esecuzione del test', false, e.stack || String(e));
  if (globalThis.__debugDump) globalThis.__debugDump();
} finally {
  if (errors.length) console.log(`\nErrori nella console:\n${errors.map((x) => `  ${x}`).join('\n')}`);
  check('Nessun errore JavaScript', errors.length === 0, `${errors.length} errori`);
  try { if (browser) await browser.send('Browser.close'); } catch { /* già chiuso */ }
  await wait(500);
  try { edge.kill(); } catch { /* già terminato */ }
  server.close();
  const failed = checks.filter((c) => !c.ok).length;
  console.log(failed ? `\n${failed} verifiche fallite` : '\nTutte le verifiche superate');
  process.exit(failed ? 1 : 0);
}
