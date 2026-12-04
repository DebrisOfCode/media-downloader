// Content script (all frames): finds video, audio and images in the page DOM.
// Like Video DownloadHelper, streaming flows (MSE/blob:) are instead
// detected by the service worker by watching network requests.
(() => {
  if (window.__mdContentLoaded) return;
  window.__mdContentLoaded = true;

  const VIDEO_EXT = /\.(mp4|m4v|webm|mkv|mov|flv|f4v|avi|wmv|3gp|ogv|mpe?g)$/i;
  const AUDIO_EXT = /\.(mp3|m4a|m4b|aac|ogg|oga|opus|wav|flac|weba|wma)$/i;
  const IMAGE_EXT = /\.(jpe?g|jfif|png|apng|gif|webp|avif|bmp|svg|ico|tiff?|heic|heif)$/i;
  const LAZY_ATTRS = [
    'data-src', 'data-lazy-src', 'data-original', 'data-lazy', 'data-full', 'data-full-src', 'data-fullsize',
    'data-large', 'data-large-file', 'data-orig-file', 'data-hires', 'data-hi-res', 'data-zoom-image',
    'data-zoom-src', 'data-image', 'data-bg', 'data-background', 'data-background-image',
  ];
  const DATA_MEDIA_ATTRS = ['data-video', 'data-video-src', 'data-video-url', 'data-mp4', 'data-hls', 'data-stream', 'data-file', 'data-url', 'data-audio', 'data-audio-src'];

  let settings = { scanScripts: true };
  try {
    chrome.storage.local.get('settings').then((r) => {
      if (r && r.settings) settings = { ...settings, ...r.settings };
    }).catch(() => {});
  } catch { /* invalid context */ }

  const abs = (u) => {
    if (!u || typeof u !== 'string') return null;
    const s = u.trim();
    if (!s || s.startsWith('javascript:') || s.startsWith('#')) return null;
    try { return new URL(s, document.baseURI).href; } catch { return null; }
  };

  const pathOf = (u) => {
    try { return new URL(u).pathname; } catch { return ''; }
  };

  function mediaKind(url, mime) {
    const m = String(mime || '').toLowerCase();
    const p = pathOf(url);
    if (/mpegurl/.test(m) || /\.m3u8$/i.test(p)) return { kind: 'video', stream: 'hls' };
    if (/dash\+xml/.test(m) || /\.mpd$/i.test(p)) return { kind: 'video', stream: 'dash' };
    if (m.startsWith('audio/') || AUDIO_EXT.test(p)) return { kind: 'audio' };
    if (m.startsWith('video/') || VIDEO_EXT.test(p)) return { kind: 'video' };
    return null;
  }

  // Roots to scan: document + open shadow DOMs
  let rootsCache = null;
  let rootsAt = 0;
  function getRoots(force) {
    if (!force && rootsCache && Date.now() - rootsAt < 5000) return rootsCache;
    const roots = [document];
    let count = 0;
    const walk = (root) => {
      const it = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let n;
      while ((n = it.nextNode())) {
        if (n.shadowRoot) {
          roots.push(n.shadowRoot);
          walk(n.shadowRoot);
        }
        if (++count > 60000) return;
      }
    };
    try { walk(document); } catch { /* DOM being modified */ }
    rootsCache = roots;
    rootsAt = Date.now();
    return roots;
  }

  function isoDuration(s) {
    const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/i.exec(String(s || ''));
    if (!m) return 0;
    return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
  }

  function metaContent(sel) {
    const el = document.querySelector(sel);
    return el ? el.getAttribute('content') || el.getAttribute('href') || '' : '';
  }

  function pageInfo() {
    const isTop = window === window.top;
    const thumb = metaContent('meta[property="og:image"]') || metaContent('meta[property="og:image:url"]')
      || metaContent('meta[name="twitter:image"]') || metaContent('link[rel="image_src"]')
      || (document.querySelector('video[poster]') || {}).poster || '';
    return {
      title: isTop ? (document.title || metaContent('meta[property="og:title"]') || '').trim() : '',
      url: location.href,
      thumb: thumb ? abs(thumb) || '' : '',
      isTop,
    };
  }

  // ---------------------------------------------------------------- media
  function scanMedia(roots) {
    const items = [];
    const players = [];
    const add = (it) => { if (it && it.url) items.push(it); };

    for (const root of roots) {
      for (const el of root.querySelectorAll('video, audio')) {
        const isAudio = el.tagName === 'AUDIO';
        const info = {
          width: el.videoWidth || 0,
          height: el.videoHeight || 0,
          duration: Number.isFinite(el.duration) ? el.duration : 0,
          poster: el.poster ? abs(el.poster) || '' : '',
          title: el.getAttribute('title') || el.getAttribute('aria-label') || '',
        };
        const cands = [];
        if (el.currentSrc) cands.push({ url: el.currentSrc, current: true });
        if (el.getAttribute('src')) cands.push({ url: el.getAttribute('src') });
        for (const s of el.querySelectorAll('source')) {
          const u = s.getAttribute('src') || s.getAttribute('data-src');
          if (!u) continue;
          cands.push({
            url: u,
            mime: s.getAttribute('type') || '',
            label: s.getAttribute('label') || s.getAttribute('title') || s.getAttribute('data-quality')
              || s.getAttribute('size') || s.getAttribute('res') || s.getAttribute('data-res') || '',
          });
        }
        for (const a of ['data-src', ...DATA_MEDIA_ATTRS]) {
          const u = el.getAttribute(a);
          if (u) cands.push({ url: u });
        }
        let mse = false;
        for (const c of cands) {
          const url = abs(c.url);
          if (!url) continue;
          if (/^(blob:|mediasource:)/i.test(url)) { mse = true; continue; }
          if (!/^https?:/i.test(url)) continue;
          const k = mediaKind(url, c.mime);
          add({
            url,
            kind: k ? k.kind : (isAudio ? 'audio' : 'video'),
            stream: k && k.stream,
            mime: c.mime || '',
            label: c.label || '',
            source: 'dom',
            poster: info.poster,
            title: info.title,
            ...(c.current ? { width: info.width, height: info.height, duration: info.duration } : {}),
          });
        }
        if (mse || info.poster) players.push({ poster: info.poster, duration: info.duration, width: info.width, height: info.height, mse });
      }
      for (const el of root.querySelectorAll('embed[src], object[data]')) {
        const url = abs(el.getAttribute('src') || el.getAttribute('data'));
        const k = url && /^https?:/i.test(url) && mediaKind(url, el.getAttribute('type'));
        if (k) add({ url, ...k, source: 'dom' });
      }
      for (const el of root.querySelectorAll(DATA_MEDIA_ATTRS.map((a) => `[${a}]`).join(','))) {
        if (el.tagName === 'VIDEO' || el.tagName === 'AUDIO') continue;
        for (const a of DATA_MEDIA_ATTRS) {
          const url = abs(el.getAttribute(a));
          const k = url && /^https?:/i.test(url) && mediaKind(url);
          if (k) add({ url, ...k, source: 'dom' });
        }
      }
      let links = 0;
      for (const a of root.querySelectorAll('a[href]')) {
        const url = a.href;
        if (!/^https?:/i.test(url)) continue;
        const k = mediaKind(url);
        if (!k) continue;
        add({ url, ...k, source: 'link', title: (a.textContent || '').trim().slice(0, 120) || a.title || '' });
        if (++links > 150) break;
      }
    }

    // Open Graph / Twitter
    const vtype = metaContent('meta[property="og:video:type"]');
    const atype = metaContent('meta[property="og:audio:type"]');
    for (const m of document.querySelectorAll('meta[property], meta[name]')) {
      const prop = (m.getAttribute('property') || m.getAttribute('name') || '').toLowerCase();
      if (!/^(og:video(:url|:secure_url)?|og:audio(:url|:secure_url)?|twitter:player:stream)$/.test(prop)) continue;
      const url = abs(m.getAttribute('content'));
      if (!url || !/^https?:/i.test(url)) continue;
      const type = prop.startsWith('og:audio') ? atype : prop.startsWith('og:video') ? vtype : '';
      if (/text\/html/i.test(type)) continue;
      const k = mediaKind(url, type);
      if (k) add({ url, ...k, source: 'meta' });
    }

    // JSON-LD (schema.org VideoObject / AudioObject)
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      let data;
      try { data = JSON.parse(s.textContent); } catch { continue; }
      const walk = (o, depth) => {
        if (!o || depth > 6) return;
        if (Array.isArray(o)) { o.forEach((x) => walk(x, depth + 1)); return; }
        if (typeof o !== 'object') return;
        const types = [].concat(o['@type'] || []).map(String);
        const isVideo = types.includes('VideoObject');
        if (isVideo || types.includes('AudioObject')) {
          const url = abs(typeof o.contentUrl === 'string' ? o.contentUrl : '');
          if (url && /^https?:/i.test(url)) {
            const k = mediaKind(url) || { kind: isVideo ? 'video' : 'audio' };
            const thumb = [].concat(o.thumbnailUrl || [])[0];
            add({
              url, ...k, source: 'json-ld',
              title: typeof o.name === 'string' ? o.name : '',
              poster: typeof thumb === 'string' ? abs(thumb) || '' : '',
              duration: isoDuration(o.duration),
            });
          }
        }
        for (const [key, v] of Object.entries(o)) if (key !== '@context') walk(v, depth + 1);
      };
      walk(data, 0);
    }

    // Media URLs in inline scripts (player configurations)
    if (settings.scanScripts !== false) {
      let text = '';
      for (const s of document.querySelectorAll('script:not([src])')) {
        const t = s.textContent;
        if (!t || t.length < 20) continue;
        text += `${t}\n`;
        if (text.length > 3e6) break;
      }
      if (text) {
        text = text.replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/').replace(/\\u0026/gi, '&').replace(/&amp;/g, '&');
        const re = /https?:\/\/[^\s"'<>\\^`{|}]+?\.(?:mp4|m4v|webm|mov|mkv|m3u8|mpd|mp3|m4a|ogg|oga|opus|flac|wav)(?![\w.-])(?:\?[^\s"'<>\\^`{|}]*)?/gi;
        let m;
        let n = 0;
        while ((m = re.exec(text)) && n < 40) {
          const url = abs(m[0]);
          const k = url && mediaKind(url);
          if (k) {
            add({ url, ...k, source: 'script' });
            n++;
          }
        }
      }
    }

    // Deduplicate (keeps the entry with the most information)
    const byUrl = new Map();
    for (const it of items) {
      const prev = byUrl.get(it.url);
      if (!prev) byUrl.set(it.url, it);
      else {
        for (const [k, v] of Object.entries(it)) if (v && !prev[k]) prev[k] = v;
        if (prev.source !== 'dom' && it.source === 'dom') prev.source = 'dom';
      }
    }
    return { items: [...byUrl.values()], players };
  }

  // ---------------------------------------------------------------- images
  function parseSrcset(s) {
    const out = [];
    let i = 0;
    const str = String(s || '');
    while (i < str.length) {
      while (i < str.length && /[\s,]/.test(str[i])) i++;
      if (i >= str.length) break;
      let start = i;
      while (i < str.length && !/\s/.test(str[i])) i++;
      let url = str.slice(start, i);
      let desc = '';
      if (/,+$/.test(url)) {
        url = url.replace(/,+$/, '');
      } else {
        start = i;
        let depth = 0;
        while (i < str.length) {
          const c = str[i];
          if (c === '(') depth++;
          else if (c === ')') depth--;
          else if (c === ',' && depth <= 0) break;
          i++;
        }
        desc = str.slice(start, i).trim();
        i++;
      }
      const w = /(\d+)w/.exec(desc);
      const x = /([\d.]+)x/.exec(desc);
      out.push({ url, w: w ? +w[1] : 0, x: x ? +x[1] : (w ? 0 : 1) });
    }
    return out;
  }

  function bestFromSrcset(s) {
    const list = parseSrcset(s);
    if (!list.length) return null;
    list.sort((a, b) => (b.w - a.w) || (b.x - a.x));
    return list[0];
  }

  function bgUrls(s) {
    const out = [];
    for (const m of String(s || '').matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/g)) if (m[2] && !m[2].startsWith('#')) out.push(m[2]);
    return out;
  }

  function scanImages(roots) {
    const map = new Map();
    const add = (url, w, h, alt, source) => {
      const u = abs(url);
      if (!u || !/^(https?:|data:image\/)/i.test(u)) return;
      if (u.startsWith('data:') && (u.length < 300 || u.length > 8e6)) return;
      const prev = map.get(u);
      if (prev) {
        if ((w || 0) * (h || 0) > prev.w * prev.h) { prev.w = w; prev.h = h; }
        if (!prev.alt && alt) prev.alt = String(alt).trim().slice(0, 120);
        return;
      }
      if (map.size >= 3000) return;
      map.set(u, { url: u, w: w || 0, h: h || 0, alt: String(alt || '').trim().slice(0, 120), source });
    };

    for (const root of roots) {
      for (const img of root.querySelectorAll('img')) {
        const alt = img.alt || img.title || '';
        const cur = img.currentSrc || img.src;
        if (cur) add(cur, img.naturalWidth, img.naturalHeight, alt, 'img');
        const ss = img.getAttribute('srcset') || img.getAttribute('data-srcset') || img.getAttribute('data-lazy-srcset');
        if (ss) {
          const b = bestFromSrcset(ss);
          if (b && abs(b.url) !== abs(cur)) add(b.url, b.w, 0, alt, 'srcset');
        }
      }
      for (const s of root.querySelectorAll('picture source')) {
        const ss = s.getAttribute('srcset') || s.getAttribute('data-srcset');
        const b = ss && bestFromSrcset(ss);
        if (b) add(b.url, b.w, 0, '', 'srcset');
      }
      for (const v of root.querySelectorAll('video[poster]')) add(v.getAttribute('poster'), 0, 0, posterAlt(), 'poster');
      for (const a of root.querySelectorAll('a[href]')) {
        const href = a.href;
        if (/^https?:/i.test(href) && IMAGE_EXT.test(pathOf(href))) {
          const inner = a.querySelector('img');
          add(href, 0, 0, a.title || (inner && inner.alt) || '', 'link');
        }
      }
      for (const el of root.querySelectorAll(LAZY_ATTRS.map((a) => `[${a}]`).join(','))) {
        for (const a of LAZY_ATTRS) {
          const v = el.getAttribute(a);
          if (!v) continue;
          if (/\s\d+[wx]\s*(,|$)/.test(v)) {
            const b = bestFromSrcset(v);
            if (b) add(b.url, b.w, 0, el.getAttribute('alt') || '', 'lazy');
          } else if (/^(https?:|\/\/|\/|\.\.?\/|data:image\/)/i.test(v.trim()) || IMAGE_EXT.test(pathOf(abs(v) || ''))) {
            add(v, 0, 0, el.getAttribute('alt') || '', 'lazy');
          }
        }
      }
      for (const el of root.querySelectorAll('[style*="url("]')) for (const u of bgUrls(el.getAttribute('style'))) add(u, 0, 0, '', 'css');
      for (const el of root.querySelectorAll('image')) {
        const href = el.getAttribute('href') || el.getAttribute('xlink:href');
        if (href) add(href, 0, 0, '', 'svg');
      }
      let n = 0;
      for (const el of root.querySelectorAll('body *')) {
        if (++n > 5000) break;
        let bg = '';
        try { bg = getComputedStyle(el).backgroundImage; } catch { continue; }
        if (bg && bg !== 'none' && bg.includes('url(')) for (const u of bgUrls(bg)) add(u, 0, 0, '', 'css');
      }
    }
    for (const m of document.querySelectorAll('meta[property="og:image"], meta[property="og:image:url"], meta[property="og:image:secure_url"], meta[name="twitter:image"], meta[name="twitter:image:src"], link[rel="image_src"]')) {
      add(m.getAttribute('content') || m.getAttribute('href'), 0, 0, previewAlt(), 'meta');
    }
    return [...map.values()];
  }

  /** Alt text (translated) for the page's preview image. */
  function previewAlt() {
    try { return chrome.i18n.getMessage('imgPreview') || 'Preview image'; } catch { return 'Preview image'; }
  }

  /** Alt text (translated) for a video's poster image. */
  function posterAlt() {
    try { return chrome.i18n.getMessage('imgVideoPoster') || 'Video thumbnail'; } catch { return 'Video thumbnail'; }
  }

  // ---------------------------------------------------------------- sending to the service worker
  const sent = new Map();
  let lastPage = '';
  let lastPlayers = '';

  function report(force) {
    if (!chrome.runtime || !chrome.runtime.id) return; // extension reloaded
    const roots = getRoots(force);
    const { items, players } = scanMedia(roots);
    const fresh = items.filter((it) => {
      const key = `${it.width || 0}x${it.height || 0}|${Math.round(it.duration || 0)}|${it.poster || ''}`;
      if (sent.get(it.url) === key) return false;
      sent.set(it.url, key);
      return true;
    });
    const page = pageInfo();
    const pageKey = JSON.stringify(page);
    const playersKey = JSON.stringify(players);
    if (!fresh.length && pageKey === lastPage && playersKey === lastPlayers && !force) return;
    lastPage = pageKey;
    lastPlayers = playersKey;
    try {
      chrome.runtime.sendMessage({ target: 'bg', type: 'dom-media', items: fresh, players, page }).catch(() => {});
    } catch { /* extension not available */ }
  }

  let timer = null;
  function schedule(delay = 800) {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      try { report(false); } catch { /* ignore */ }
    }, delay);
  }

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes') {
        const t = m.target;
        if (t && (t.tagName === 'VIDEO' || t.tagName === 'AUDIO' || t.tagName === 'SOURCE')) { schedule(); return; }
        continue;
      }
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if ((n.matches && n.matches('video, audio, source')) || (n.querySelector && n.querySelector('video, audio'))) {
          rootsCache = null;
          schedule();
          return;
        }
      }
    }
  });
  try {
    observer.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  } catch { /* document not observable */ }

  document.addEventListener('loadedmetadata', () => schedule(300), true);
  document.addEventListener('play', () => schedule(300), true);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) {
      sent.clear();
      schedule(100);
    }
  });
  schedule(document.readyState === 'complete' ? 200 : 1200);

  // Called by the popup via chrome.scripting.executeScript
  window.__mdScan = (opts = {}) => {
    const roots = getRoots(true);
    if (typeof window.__mdMetaRescan === 'function') {
      try { window.__mdMetaRescan(); } catch { /* ignore */ }
    }
    try { report(true); } catch { /* ignore */ }
    return {
      images: opts.images ? scanImages(roots) : [],
      page: pageInfo(),
      frame: location.href,
    };
  };
})();
