// End-to-end test: loads the extension in Microsoft Edge (headless, temporary profile),
// opens a test page, checks detection in the popup and downloads everything.
// Usage: node tests/e2e.test.mjs <media-dir> <work-dir>
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';
import { CDP, targets, wait, waitFor, EXT_NAME_EXPR } from './cdp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '..', 'extension');
const mediaDir = path.resolve(process.argv[2]);
const work = path.resolve(process.argv[3]);
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const CDP_PORT = 9334;
const HTTP_PORT = 8765;
const PAGE = `http://localhost:${HTTP_PORT}/test/page.html`;

const dlDir = path.join(work, 'downloads');
const profile = path.join(work, 'edge-e2e-profile');
fs.rmSync(dlDir, { recursive: true, force: true });
fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(dlDir, { recursive: true });
fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({
  download: { default_directory: dlDir, prompt_for_download: false, directory_upgrade: true },
  savefile: { default_directory: dlDir },
}));

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const reqLog = [];
// Simulated live stream: 3-segment window, one new segment per second, looping content
// (with EXT-X-DISCONTINUITY at each restart, as during ads).
let liveStart = 0;
function liveRoute(req, res, url) {
  if (url.pathname === '/test/live.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Test live stream</title></head><body><h1>Live</h1><script>fetch("/live/index.m3u8")</script></body></html>');
    return true;
  }
  if (url.pathname !== '/live/index.m3u8') return false;
  if (!liveStart) liveStart = Date.now();
  const avail = 3 + Math.floor((Date.now() - liveStart) / 1000);
  const first = avail - 3;
  let txt = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${first}\n#EXT-X-DISCONTINUITY-SEQUENCE:${Math.floor(first / 6)}\n`;
  for (let i = first; i < avail; i++) {
    if (i % 6 === 0 && i !== first) txt += '#EXT-X-DISCONTINUITY\n';
    txt += `#EXTINF:2.0,\n/hls_ts/seg${String(i % 6).padStart(3, '0')}.ts\n`;
  }
  res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
  res.end(txt);
  return true;
}
const server = await startServer(mediaDir, { port: HTTP_PORT, host: '::', requireReferer: '/test/page.html', log: reqLog, routes: liveRoute });

async function screenshot(browserConn, sessionId, name) {
  const { data } = await browserConn.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  const file = path.join(work, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  return file;
}
const edge = spawn(EDGE, [
  '--headless=new', `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`,
  `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
  // Italian UI: the popup text checks also verify the Italian translation
  '--lang=it', '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required', 'about:blank',
], { stdio: 'ignore' });

let browser;
const errors = [];
try {
  await waitFor(() => fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.ok), { label: 'Edge startup' });
  const ver = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
  browser = await CDP.connect(ver.webSocketDebuggerUrl);
  // "default" mode: honors the names and folders chosen by the extension ("allow" would replace them with GUIDs).
  // Without this setting, headless Edge stops finalizing downloads after a period of inactivity.
  await browser.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true });

  // --- extension service worker
  const sw = await waitFor(async () => {
    for (const t of (await targets(CDP_PORT)).filter((x) => x.type === 'service_worker')) {
      const c = await CDP.connect(t.webSocketDebuggerUrl);
      const name = await c.eval(EXT_NAME_EXPR).catch(() => '');
      if (name === 'Media Downloader') return { t, c };
      c.close();
    }
    return null;
  }, { label: 'extension service worker' });
  const extId = new URL(sw.t.url).host;
  sw.c.on('Runtime.exceptionThrown', (p) => errors.push(`[sw] ${p.exceptionDetails.exception ? p.exceptionDetails.exception.description : p.exceptionDetails.text}`));
  sw.c.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error' || p.type === 'warning') errors.push(`[sw ${p.type}] ${p.args.map((a) => a.value ?? a.description).join(' ')}`);
  });
  await sw.c.send('Runtime.enable');
  check('Extension loaded in Edge', true, `id ${extId}, Edge ${ver.Browser}`);

  // --- open the test page
  await browser.send('Target.createTarget', { url: PAGE });

  // extension page used to query the service worker
  const { targetId: optId } = await browser.send('Target.createTarget', { url: `chrome-extension://${extId}/options.html` });
  const { sessionId: opt } = await browser.send('Target.attachToTarget', { targetId: optId, flatten: true });
  await waitFor(() => browser.eval('document.readyState === "complete" && !!chrome.tabs', opt), { label: 'options page' });

  const tabId = await waitFor(() => browser.eval(`chrome.tabs.query({}).then(ts => (ts.find(t => (t.url || '').includes('/test/page.html')) || {}).id)`, opt), { label: 'test tab' });

  const getItems = () => browser.eval(`chrome.runtime.sendMessage({ target: 'bg', type: 'get-state', tabId: ${tabId} }).then(s => s.items)`, opt);
  const items = await waitFor(async () => {
    const it = await getItems();
    const hls = it.filter((i) => i.streamType === 'hls');
    const ok = it.length >= 4 && hls.length >= 2 && it.some((i) => i.streamType === 'dash') && it.some((i) => i.streamType === 'file')
      && hls.every((i) => i.duration);
    return ok ? it : null;
  }, { timeout: 30000, label: 'detection of the 4 media' });
  await wait(2500); // give time to verify the URLs found in scripts
  const finalItems = await getItems();
  const describe = (i) => `${i.streamType}/${i.kind} ${i.url.replace(/^https?:\/\/[^/]+/, '')} [${(i.variants || []).map((v) => v.label).join(', ')}] dur=${Math.round(i.duration || 0)} size=${i.size || 0}`;
  console.log(finalItems.map((i) => `       · ${describe(i)}`).join('\n'));
  const master = finalItems.find((i) => i.streamType === 'hls' && i.url.includes('master.m3u8'));
  check('HLS master with variants and audio track', master && master.variants.some((v) => v.kind === 'video' && v.audioUri) && master.variants.some((v) => v.kind === 'audio'), master ? master.variants.map((v) => v.label).join(' | ') : 'missing');
  const dash = finalItems.find((i) => i.streamType === 'dash');
  check('DASH with video+audio and audio only', dash && dash.variants.some((v) => v.videoRepId && v.audioRepId) && dash.variants.some((v) => v.kind === 'audio'), dash ? dash.variants.map((v) => v.label).join(' | ') : 'missing');
  check('Referer-protected stream detected (headers replayed via DNR)', finalItems.some((i) => i.url.includes('/protected/')), '');
  const file = finalItems.find((i) => i.streamType === 'file');
  check('Direct <video src> video with size', file && file.size > 1e6 && /src\.mp4$/.test(file.url), file ? `${file.size} bytes` : 'missing');
  check('Nonexistent URL found in scripts discarded after verification', !finalItems.some((i) => i.url.includes('missing-video')), '');
  check('.ts/.m4s segments not listed', !finalItems.some((i) => /\.(ts|m4s)(\?|$)/.test(i.url)), '');
  const menus = await browser.eval(`Promise.all(['md-media', 'md-link'].map((id) => new Promise((r) => chrome.contextMenus.update(id, {}, () => r(chrome.runtime.lastError ? id + ': ' + chrome.runtime.lastError.message : 'ok')))))`, opt);
  check('Context menu items registered', menus.every((m) => m === 'ok'), menus.join(', '));
  const badge = await browser.eval(`chrome.action.getBadgeText({ tabId: ${tabId} })`, opt);
  check('Badge shows the media count', badge === String(finalItems.length), `badge="${badge}"`);

  // --- popup
  const { targetId: popId } = await browser.send('Target.createTarget', { url: `chrome-extension://${extId}/popup.html?tabId=${tabId}` });
  const { sessionId: pop } = await browser.send('Target.attachToTarget', { targetId: popId, flatten: true });
  await browser.send('Runtime.enable', {}, pop);
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 440, height: 560, deviceScaleFactor: 1, mobile: false }, pop);
  browser.on('Runtime.exceptionThrown', (p, sid) => { if (sid === pop) errors.push(`[popup] ${p.exceptionDetails.exception ? p.exceptionDetails.exception.description : p.exceptionDetails.text}`); });
  const cards = await waitFor(() => browser.eval(`(() => { const c = [...document.querySelectorAll('#mediaList .card')]; return c.length >= 4 ? c.map(x => ({ title: x.querySelector('.card-title').textContent, meta: x.querySelector('.meta').textContent, options: [...x.querySelectorAll('select option')].map(o => o.textContent) })) : null; })()`, pop), { label: 'cards in the popup' });
  console.log(cards.map((c) => `       · ${c.title} | ${c.meta} | ${c.options.join(' / ')}`).join('\n'));
  check('Popup shows the media with the page title', cards.length === finalItems.length && cards.every((c) => c.title.includes('Test page')), `${cards.length} cards`);
  // Real previews (page with 4 videos: the page cover is not enough to tell them apart)
  const thumbs = await waitFor(async () => {
    const t = await browser.eval(`[...document.querySelectorAll('#mediaList .card')].map(c => ({ meta: c.querySelector('.meta').textContent, img: (c.querySelector('.thumb img') || {}).src || '' }))`, pop);
    // the MP4 video already has its own cover (<video poster>); the others get a real frame
    const ok = t.length >= 4 && t.every((x) => x.img.startsWith('data:image/jpeg') || (x.meta.startsWith('MP4') && x.img.includes('/img/poster.jpg')));
    return ok ? t : null;
  }, { timeout: 40000, label: 'previews of all videos' }).catch(() => null);
  check('Real preview for every video (HLS, DASH, protected stream) and its own cover for the MP4', !!thumbs, thumbs ? `${thumbs.filter((x) => x.img.startsWith('data:')).length} previews generated` : 'missing');
  await wait(500);
  await screenshot(browser, pop, 'popup-media');
  await browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] }, pop);
  await wait(300);
  await screenshot(browser, pop, 'popup-media-light');

  // Start the downloads at the default (best) quality
  const n = cards.length;
  for (let i = 0; i < n; i++) {
    await browser.eval(`document.querySelectorAll('#mediaList .card .btn.primary')[${i}].click()`, pop);
    await wait(400);
  }
  // Plus: audio only from the HLS master
  await browser.eval(`(() => { const card = [...document.querySelectorAll('#mediaList .card')].find(c => [...c.querySelectorAll('option')].some(o => o.textContent.startsWith('Solo audio')) && c.querySelector('.meta').textContent.includes('HLS')); const sel = card.querySelector('select'); sel.value = [...sel.options].find(o => o.textContent.startsWith('Solo audio')).value; sel.dispatchEvent(new Event('change')); card.querySelector('.btn.primary').click(); })()`, pop);

  const jobs = await waitFor(async () => {
    const js = await browser.eval(`[...document.querySelectorAll('#jobList .job')].map(j => ({ cls: j.className, title: j.querySelector('.job-title').textContent, label: j.querySelector('.badge').textContent, status: j.querySelector('.job-status').textContent }))`, pop);
    return js.length >= n + 1 && js.every((j) => /\b(done|error|cancelled)\b/.test(j.cls)) ? js : null;
  }, { timeout: 90000, interval: 500, label: 'downloads to finish' });
  console.log(jobs.map((j) => `       · [${j.cls.replace('job ', '')}] ${j.label} ${j.status}`).join('\n'));
  check('All downloads completed', jobs.every((j) => j.cls.includes('done')), `${jobs.filter((j) => j.cls.includes('done')).length}/${jobs.length}`);

  // --- images
  await browser.eval(`document.querySelector('.tab[data-tab="images"]').click()`, pop);
  const tilesInfo = await waitFor(async () => {
    const r = await browser.eval(`({ n: document.querySelectorAll('#imageGrid .tile').length, dims: [...document.querySelectorAll('#imageGrid .tile img')].map(i => i.naturalWidth + '×' + i.naturalHeight) })`, pop);
    return r.n >= 5 && r.dims.every((d) => !d.startsWith('0×')) ? r : null;
  }, { timeout: 20000, label: 'images in the popup' });
  console.log(`       · ${tilesInfo.dims.join(' | ')}`);
  check('Images found (img, link, CSS, poster) and small icon filtered out', tilesInfo.n === 5 && !tilesInfo.dims.some((d) => d.startsWith('32×32')), `${tilesInfo.n} images`);
  await browser.eval(`(() => { const a = document.getElementById('imgAll'); a.checked = true; a.dispatchEvent(new Event('change')); })()`, pop);
  await wait(300);
  await screenshot(browser, pop, 'popup-images');
  await browser.eval(`document.getElementById('imgDownload').click()`, pop);
  await waitFor(async () => {
    const js = await browser.eval(`[...document.querySelectorAll('#jobList .job')].map(j => j.className)`, pop);
    return js.length >= n + 2 && js.every((c) => /\b(done|error|cancelled)\b/.test(c));
  }, { timeout: 30000, label: 'image downloads' });

  // --- check the saved files
  await wait(1000);
  const files = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dlDir);
  console.log(files.map((f) => `       · ${path.relative(dlDir, f)} (${fs.statSync(f).size} bytes)`).join('\n'));
  const media = files.filter((f) => /\.(mp4|m4a)$/.test(f));
  let mediaOk = 0;
  for (const f of media) {
    const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', f]).toString());
    const errs = (spawnSync('ffmpeg', ['-v', 'error', '-i', f, '-f', 'null', '-'], { encoding: 'utf8' }).stderr || '').trim();
    const dur = +info.format.duration;
    const types = info.streams.map((s) => s.codec_type).join('+');
    const good = !errs && Math.abs(dur - 12) < 0.3 && (f.endsWith('.m4a') ? types === 'audio' : types === 'video+audio');
    if (good) mediaOk++;
    else console.log(`       ✗ ${path.basename(f)}: ${types} ${dur}s ${errs.slice(0, 200)}`);
  }
  check('Valid audio/video files (12 s long, audio+video, no decoding errors)', media.length === n + 1 && mediaOk === media.length, `${mediaOk}/${media.length} valid`);
  const images = files.filter((f) => /\.(jpe?g|png)$/i.test(f));
  check('Images saved in a subfolder', images.length === 5 && images.every((f) => path.dirname(f) !== dlDir), `${images.length} images`);
  const forbidden = reqLog.filter((r) => r.status === 403);
  check('No request rejected for a missing Referer', forbidden.length === 0, forbidden.map((r) => r.path).slice(0, 3).join(', '));
  // The page only requests the manifest: the other /protected/ requests (manifest + segments) come from the extension
  const prot = reqLog.filter((r) => r.path.startsWith('/protected/'));
  check('Extension requests carry the page Referer', prot.length > 3 && prot.every((r) => String(r.headers.referer || '').includes('/test/page.html')), `${prot.length} requests to /protected/`);

  await browser.eval(`document.querySelector('.tab[data-tab="jobs"]').click()`, pop);
  await wait(300);
  await screenshot(browser, pop, 'popup-jobs');

  // --- record a live stream from the popup
  await browser.send('Target.createTarget', { url: `http://localhost:${HTTP_PORT}/test/live.html` });
  const liveTab = await waitFor(() => browser.eval(`chrome.tabs.query({}).then(ts => (ts.find(t => (t.url || '').includes('/test/live.html')) || {}).id)`, opt), { label: 'live stream tab' });
  const { targetId: pop2Id } = await browser.send('Target.createTarget', { url: `chrome-extension://${extId}/popup.html?tabId=${liveTab}` });
  const { sessionId: pop2 } = await browser.send('Target.attachToTarget', { targetId: pop2Id, flatten: true });
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 440, height: 560, deviceScaleFactor: 1, mobile: false }, pop2);
  const liveCard = await waitFor(() => browser.eval(`(() => { const c = document.querySelector('#mediaList .card'); return c ? { meta: c.querySelector('.meta').textContent, btn: c.querySelector('.btn.primary').textContent } : null; })()`, pop2), { timeout: 20000, label: 'live stream in the popup' });
  check('Live stream detected with LIVE badge and "Registra" (Record) button', liveCard.meta.includes('LIVE') && liveCard.btn === 'Registra', `${liveCard.meta} / ${liveCard.btn}`);
  await browser.eval(`document.querySelector('#mediaList .card .btn.primary').click()`, pop2);
  const recStatus = await waitFor(() => browser.eval(`(() => { const j = document.querySelector('#jobList .job.recording'); return j && /In registrazione · 0:0[2-9]/.test(j.querySelector('.job-status').textContent) ? j.querySelector('.job-status').textContent : null; })()`, pop2), { timeout: 20000, label: 'recording in progress' });
  await screenshot(browser, pop2, 'popup-live');
  await wait(2500);
  await browser.eval(`[...document.querySelectorAll('#jobList .job.recording .btn')].find(b => b.textContent === 'Ferma e salva').click()`, pop2);
  const liveJob = await waitFor(() => browser.eval(`(() => { const j = document.querySelector('#jobList .job'); return j && /\\b(done|error)\\b/.test(j.className) ? { cls: j.className, status: j.querySelector('.job-status').textContent } : null; })()`, pop2), { timeout: 30000, label: 'end of recording' });
  await wait(800);
  const liveFile = fs.readdirSync(dlDir).find((f) => f.startsWith('Test live stream') && f.endsWith('.mp4'));
  let liveOk = false;
  let liveDetail = `${recStatus} → ${liveJob.status}`;
  if (liveFile) {
    const fp = path.join(dlDir, liveFile);
    const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', fp]).toString());
    const errs = (spawnSync('ffmpeg', ['-v', 'error', '-i', fp, '-f', 'null', '-'], { encoding: 'utf8' }).stderr || '').trim();
    const dur = +info.format.duration;
    liveOk = liveJob.cls.includes('done') && !errs && dur >= 4 && info.streams.length === 2;
    liveDetail += ` · ${liveFile} ${dur.toFixed(1)} s ${errs.slice(0, 120)}`;
  }
  check('Recording stopped and saved as a valid MP4', liveOk, liveDetail);

  // --- settings page
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 1100, deviceScaleFactor: 1, mobile: false }, opt);
  await wait(300);
  await screenshot(browser, opt, 'options');
} catch (e) {
  check('Test run', false, e.stack || String(e));
  try {
    const popT = (await targets(CDP_PORT)).find((t) => t.url.includes('popup.html'));
    if (popT) {
      const c = await CDP.connect(popT.webSocketDebuggerUrl);
      console.log('DEBUG jobs:', JSON.stringify(await c.eval(`[...document.querySelectorAll('#jobList .job')].map(j => j.className + ' | ' + j.querySelector('.job-title').textContent + ' | ' + j.querySelector('.job-status').textContent)`), null, 1));
      console.log('DEBUG Edge downloads:', JSON.stringify(await c.eval(`chrome.downloads.search({}).then(ds => ds.map(d => [d.id, d.state, d.danger, d.error || '', d.bytesReceived + '/' + d.totalBytes, (d.filename || '').split(/[\\/]/).pop(), d.url.slice(0, 40)]))`), null, 0));
      console.log('DEBUG details:', JSON.stringify(await c.eval(`chrome.downloads.search({ state: 'in_progress' }).then(ds => ds.map(d => ({ id: d.id, paused: d.paused, canResume: d.canResume, exists: d.exists, mime: d.mime, incognito: d.incognito, byExtensionId: d.byExtensionId, finalUrl: (d.finalUrl || '').slice(0, 40), estimatedEndTime: d.estimatedEndTime, startTime: d.startTime })))`), null, 0));
      console.log('DEBUG settings:', JSON.stringify(await c.eval(`chrome.storage.local.get(null).then(x => ({ settings: x.settings || null, downloaded: (x.downloaded || []).length }))`)));
      console.log('DEBUG previews:', JSON.stringify(await c.eval(`[...document.querySelectorAll('#mediaList .card')].map(x => x.querySelector('.meta').textContent + ' | ' + ((x.querySelector('.thumb img') || {}).src || 'none').slice(0, 30) + ' | ' + x.querySelector('.thumb').className)`), null, 1));
      c.close();
    }
  } catch (err) { console.log('DEBUG unavailable', err.message); }
} finally {
  if (errors.length) console.log(`\nConsole error messages:\n${errors.map((e) => `  ${e}`).join('\n')}`);
  check('No JavaScript errors in the service worker or the popup', errors.filter((e) => !e.includes('[sw warning]')).length === 0, `${errors.length} messages`);
  try { if (browser) await browser.send('Browser.close'); } catch { /* already closed */ }
  await wait(500);
  try { edge.kill(); } catch { /* already exited */ }
  await server.close();
  const failed = checks.filter((c) => !c.ok).length;
  console.log(failed ? `\n${failed} checks failed` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
}
