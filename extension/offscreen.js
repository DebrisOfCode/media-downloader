// Offscreen document: runs HLS/DASH downloads (even long ones) and builds the final file.
import { runJob } from './lib/engine.js';

const active = new Map(); // jobId -> { controller, stop }

function send(msg) {
  return chrome.runtime.sendMessage({ target: 'bg', ...msg }).catch(() => null);
}

function throttle(fn, ms) {
  let last = 0;
  let timer = null;
  let pending = null;
  const run = () => {
    last = Date.now();
    timer = null;
    const arg = pending;
    pending = null;
    fn(arg);
  };
  const t = (arg) => {
    pending = arg;
    if (timer) return;
    timer = setTimeout(run, Math.max(0, ms - (Date.now() - last)));
  };
  t.flush = () => { if (timer) { clearTimeout(timer); run(); } };
  t.cancel = () => { clearTimeout(timer); timer = null; pending = null; };
  return t;
}

async function start(job) {
  if (active.has(job.id)) return;
  const state = { controller: new AbortController(), stop: false };
  active.set(job.id, state);
  const progress = throttle((p) => send({ type: 'job-progress', jobId: job.id, progress: p }), 400);
  try {
    const result = await runJob(job, {
      signal: state.controller.signal,
      shouldStop: () => state.stop,
      onProgress: progress,
      ensureHosts: (hosts) => send({ type: 'ensure-hosts', jobId: job.id, hosts }),
    });
    progress.flush();
    progress.cancel();
    const files = result.files;
    for (const f of files) {
      const url = URL.createObjectURL(f.blob);
      const r = await send({ type: 'job-file', jobId: job.id, url, ext: f.ext, suffix: f.suffix || '', size: f.blob.size, count: files.length });
      if (!r || !r.ok) URL.revokeObjectURL(url);
    }
    await send({ type: 'job-done', jobId: job.id, warnings: result.warnings || [] });
  } catch (e) {
    progress.cancel();
    if (state.controller.signal.aborted) {
      await send({ type: 'job-cancelled', jobId: job.id });
    } else {
      console.error('Media Downloader:', e);
      // The offscreen document has no chrome.i18n: the error travels as a key and the service worker translates it
      await send({ type: 'job-error', jobId: job.id, error: (e && e.i18n) || (e && e.message) || String(e) });
    }
  } finally {
    active.delete(job.id);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  switch (msg.type) {
    case 'start':
      start(msg.job);
      sendResponse({ ok: true });
      break;
    case 'cancel': {
      const a = active.get(msg.jobId);
      if (a) a.controller.abort(new DOMException('Cancelled', 'AbortError'));
      sendResponse({ ok: true });
      break;
    }
    case 'stop': {
      const a = active.get(msg.jobId);
      if (a) a.stop = true;
      sendResponse({ ok: true });
      break;
    }
    case 'revoke':
      try { URL.revokeObjectURL(msg.url); } catch { /* already revoked */ }
      sendResponse({ ok: true });
      break;
    case 'ping':
      sendResponse({ ok: true, jobs: [...active.keys()] });
      break;
    default:
      return false;
  }
  return false;
});
