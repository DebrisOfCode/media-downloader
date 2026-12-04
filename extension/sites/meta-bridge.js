// Instagram / Threads / Facebook — content script (isolated world), loaded after lib/meta-extract.js.
// Receives the API responses intercepted by meta-main.js, reads the data embedded in the page,
// extracts the videos (caption, author, thumbnail, qualities) and reports which video you are watching.
(() => {
  if (window.__mdMetaBridge) return;
  window.__mdMetaBridge = true;
  const X = globalThis.__mdMetaExtract;
  if (!X) return;
  const platform = X.platformFor(location.hostname);
  if (!platform) return;

  const alive = () => !!(chrome.runtime && chrome.runtime.id);
  const send = (msg) => {
    if (!alive()) return;
    try { chrome.runtime.sendMessage({ target: 'bg', ...msg }).catch(() => {}); } catch { /* extension reloaded */ }
  };

  // ---------------------------------------------------------------- video posts
  const sent = new Map(); // key -> signature (to avoid resending identical data)
  let queue = [];
  let timer = null;

  function enqueue(posts) {
    for (const p of posts) {
      const key = `${p.platform}|${p.id}|${p.index}`;
      const sig = `${p.versions.map((v) => v.url.length).join(',')}|${p.dash.map((d) => d.length).join(',')}|${p.caption.length}|${p.thumb ? 1 : 0}|${p.author}`;
      if (sent.get(key) === sig) continue;
      sent.set(key, sig);
      queue.push(p);
    }
    if (queue.length && !timer) timer = setTimeout(flush, 250);
  }

  function flush() {
    timer = null;
    const posts = queue;
    queue = [];
    if (posts.length) send({ type: 'meta-posts', posts, page: { url: location.href, title: document.title } });
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.__mdMeta !== 1 || typeof d.text !== 'string') return;
    try { enqueue(X.extractFromText(d.text, platform)); } catch { /* unreadable response */ }
  });

  const scanned = new WeakSet();
  function scanScripts() {
    for (const s of document.querySelectorAll('script[type="application/json"]')) {
      if (scanned.has(s)) continue;
      scanned.add(s);
      const t = s.textContent;
      if (!t || t.length < 64 || !X.hasMediaMarkers(t)) continue;
      try { enqueue(X.extractFromText(t, platform)); } catch { /* unreadable block */ }
    }
  }
  document.addEventListener('DOMContentLoaded', scanScripts);
  window.addEventListener('load', scanScripts);
  let scanTimer = null;
  new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType === 1 && (n.tagName === 'SCRIPT' || (n.querySelector && n.querySelector('script[type="application/json"]')))) {
          clearTimeout(scanTimer);
          scanTimer = setTimeout(scanScripts, 400);
          return;
        }
      }
    }
  }).observe(document, { childList: true, subtree: true });

  // ---------------------------------------------------------------- video you are watching
  const RX = platform === 'facebook'
    ? /\/(?:reel|videos)\/(\d{6,})|[?&]v=(\d{6,})/
    : /\/(?:reels?|p|tv|post)\/([\w-]{5,})/;

  function codeFromHref(href) {
    const m = RX.exec(href || '');
    if (!m) return '';
    const c = m[1] || m[2] || '';
    return c === 'audio' ? '' : c;
  }

  function codeForVideo(video) {
    let el = video;
    for (let i = 0; el && i < 16; i++, el = el.parentElement) {
      const codes = new Set();
      for (const a of el.querySelectorAll('a[href]')) {
        const c = codeFromHref(a.getAttribute('href'));
        if (c) codes.add(c);
        if (codes.size > 1) break;
      }
      if (codes.size === 1) return [...codes][0];
      if (codes.size > 1) break; // container with several posts: no point going further up
    }
    return codeFromHref(location.pathname + location.search);
  }

  let lastCode = '';
  function reportPlaying(video) {
    const code = codeForVideo(video);
    if (!code || code === lastCode) return;
    lastCode = code;
    send({ type: 'meta-playing', code, platform });
  }

  document.addEventListener('playing', (e) => {
    if (e.target instanceof HTMLVideoElement) reportPlaying(e.target);
  }, true);
  setInterval(() => {
    if (document.hidden) return;
    for (const v of document.querySelectorAll('video')) {
      if (!v.paused && !v.ended && v.readyState > 2) {
        reportPlaying(v);
        break;
      }
    }
  }, 2000);

  // Used by content.js when the popup requests a rescan
  window.__mdMetaRescan = () => {
    for (const s of document.querySelectorAll('script[type="application/json"]')) scanned.delete(s);
    sent.clear();
    scanScripts();
    flush();
    lastCode = '';
  };
})();
