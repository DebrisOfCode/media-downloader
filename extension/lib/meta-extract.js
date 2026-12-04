// Extracts videos from the internal data of Instagram, Threads and Facebook: API JSON responses
// (GraphQL) and the page's <script type="application/json"> blocks.
// "Classic" script: in Edge it is a content script; in Node tests it is imported.
// Exposes globalThis.__mdMetaExtract.
(function (root) {
  'use strict';

  const MARKERS = /video_versions|video_dash_manifest|playable_url|browser_native_(?:hd|sd)_url|videoDeliveryLegacyFields|videoDeliveryResponseFragment|dash_manifest/;

  const str = (v) => (typeof v === 'string' ? v : '');
  const isUrl = (v) => typeof v === 'string' && /^https?:\/\//i.test(v);
  const textOf = (v) => {
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object' && typeof v.text === 'string') return v.text;
    return '';
  };

  function platformFor(host) {
    const h = String(host || '').toLowerCase();
    if (/(^|\.)instagram\.com$/.test(h)) return 'instagram';
    if (/(^|\.)threads\.(net|com)$/.test(h)) return 'threads';
    if (/(^|\.)(facebook|fb)\.com$/.test(h)) return 'facebook';
    return '';
  }

  /** Does the text (or serialized JSON object) contain video data? */
  function hasMediaMarkers(text) {
    return MARKERS.test(String(text || ''));
  }

  /** A response may contain several JSON objects (one per line) or the "for (;;);" prefix. */
  function parseChunks(text) {
    let t = String(text || '').trim();
    if (t.startsWith('for (;;);')) t = t.slice(9);
    try {
      return [JSON.parse(t)];
    } catch { /* several consecutive JSON objects */ }
    const out = [];
    for (const line of t.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || (s[0] !== '{' && s[0] !== '[')) continue;
      try { out.push(JSON.parse(s)); } catch { /* non-JSON line */ }
    }
    return out;
  }

  /** Thumbnail: the smallest one whose shorter side is >= 240 px (sharp but light). */
  function pickThumb(cands) {
    const list = (Array.isArray(cands) ? cands : []).filter((c) => c && isUrl(c.url));
    if (!list.length) return '';
    list.sort((a, b) => (a.width || 0) - (b.width || 0));
    const ok = list.find((c) => Math.min(c.width || 0, c.height || 0) >= 240);
    return (ok || list[list.length - 1]).url;
  }

  function igMedia(m, parent, platform, index) {
    const versions = (Array.isArray(m.video_versions) ? m.video_versions : [])
      .filter((v) => v && isUrl(v.url))
      .map((v) => ({ url: v.url, width: v.width | 0, height: v.height | 0, label: '' }));
    const dash = str(m.video_dash_manifest);
    if (!versions.length && !dash) return null;
    const src = parent || m;
    const user = m.user || m.owner || src.user || src.owner || {};
    const code = str(m.code) || str(src.code);
    const id = String(m.pk || m.id || code || '').split('_')[0];
    if (!id) return null;
    return {
      platform,
      id,
      code,
      author: str(user.username),
      authorName: str(user.full_name),
      caption: (textOf(m.caption) || textOf(src.caption)).slice(0, 400),
      title: str(m.title) || str(src.title),
      thumb: pickThumb(m.image_versions2 && m.image_versions2.candidates)
        || pickThumb(src.image_versions2 && src.image_versions2.candidates),
      duration: Number(m.video_duration) || 0,
      width: m.original_width | 0,
      height: m.original_height | 0,
      versions,
      dash: dash ? [dash] : [],
      product: str(src.product_type) || str(m.product_type),
      index: parent ? index : null,
      takenAt: Number(src.taken_at || m.taken_at) || 0,
      hasAudio: m.has_audio !== false,
    };
  }

  function fbVideo(v, ctx) {
    const legacy = v.videoDeliveryLegacyFields && typeof v.videoDeliveryLegacyFields === 'object' ? v.videoDeliveryLegacyFields : v;
    const resp = v.videoDeliveryResponseFragment && v.videoDeliveryResponseFragment.videoDeliveryResponseResult;
    const versions = [];
    const add = (url, label) => {
      if (isUrl(url) && !/\.mpd(\?|$)/i.test(url) && !versions.some((x) => x.url === url)) versions.push({ url, width: 0, height: 0, label });
    };
    add(legacy.browser_native_hd_url, 'HD');
    add(legacy.playable_url_quality_hd, 'HD');
    add(legacy.browser_native_sd_url, 'SD');
    add(legacy.playable_url, 'SD');
    const dash = [];
    const addDash = (x) => {
      let s = str(x);
      if (!s) return;
      if (/^%3C/i.test(s)) {
        try { s = decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return; }
      }
      if (s.includes('<MPD')) dash.push(s);
    };
    addDash(legacy.dash_manifest);
    addDash(legacy.dash_manifest_xml_string);
    addDash(legacy.manifest_xml);
    if (resp && typeof resp === 'object') {
      for (const d of Array.isArray(resp.dash_manifests) ? resp.dash_manifests : []) addDash(d && d.manifest_xml);
      for (const p of Array.isArray(resp.progressive_urls) ? resp.progressive_urls : []) {
        add(p && p.progressive_url, str(p && p.metadata && p.metadata.quality).toUpperCase());
      }
    }
    if (!versions.length && !dash.length) return null;
    const id = String(v.videoId || v.id || '');
    if (!/^\d+$/.test(id)) return null;
    const thumb = (v.preferred_thumbnail && v.preferred_thumbnail.image && v.preferred_thumbnail.image.uri)
      || (v.thumbnailImage && v.thumbnailImage.uri) || (v.image && v.image.uri) || '';
    const ms = Number(v.playable_duration_in_ms) || 0;
    return {
      platform: 'facebook',
      id,
      code: '',
      author: str(v.owner && v.owner.name) || ctx.owner || '',
      authorName: '',
      caption: (textOf(v.title) || textOf(v.savable_description) || textOf(v.message) || ctx.message || '').slice(0, 400),
      title: '',
      thumb: isUrl(thumb) ? thumb : '',
      duration: ms ? ms / 1000 : Number(v.length_in_second) || 0,
      width: v.width | 0,
      height: v.height | 0,
      versions,
      dash,
      product: ctx.reel ? 'reel' : 'video',
      index: null,
      takenAt: 0,
      hasAudio: true,
    };
  }

  const FB_VIDEO_KEYS = ['videoDeliveryLegacyFields', 'videoDeliveryResponseFragment', 'browser_native_hd_url', 'browser_native_sd_url', 'playable_url', 'playable_url_quality_hd'];

  function walk(rootObj, platform, out, limit) {
    const stack = [[rootObj, null]];
    let n = 0;
    while (stack.length && n < limit) {
      const [node, ctx] = stack.pop();
      n++;
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) if (node[i] && typeof node[i] === 'object') stack.push([node[i], ctx]);
        continue;
      }
      let c = ctx;
      if (platform === 'facebook') {
        const owner = str(node.video_owner && node.video_owner.name) || str(node.owner && node.owner.name);
        const message = textOf(node.message);
        const reel = !!node.short_form_video_context || !!(ctx && ctx.reel);
        if (owner || message || reel !== !!(ctx && ctx.reel)) {
          c = { owner: owner || (ctx && ctx.owner) || '', message: message || (ctx && ctx.message) || '', reel };
        }
      }
      if (platform !== 'facebook') {
        if (Array.isArray(node.carousel_media) && node.carousel_media.length) {
          node.carousel_media.forEach((child, i) => {
            if (child && typeof child === 'object') {
              const p = igMedia(child, node, platform, i);
              if (p) out.push(p);
            }
          });
          for (const k in node) if (k !== 'carousel_media' && node[k] && typeof node[k] === 'object') stack.push([node[k], c]);
          continue;
        }
        if (node.video_versions || node.video_dash_manifest) {
          const p = igMedia(node, null, platform, null);
          if (p) {
            out.push(p);
            continue;
          }
        }
      } else if (FB_VIDEO_KEYS.some((k) => node[k])) {
        const p = fbVideo(node, c || {});
        if (p) {
          out.push(p);
          continue;
        }
      }
      for (const k in node) if (node[k] && typeof node[k] === 'object') stack.push([node[k], c]);
    }
  }

  function mergePosts(posts) {
    const byKey = new Map();
    for (const p of posts) {
      const k = `${p.platform}|${p.id}|${p.index}`;
      const prev = byKey.get(k);
      if (!prev) { byKey.set(k, p); continue; }
      for (const v of p.versions) if (!prev.versions.some((x) => x.url === v.url)) prev.versions.push(v);
      for (const d of p.dash) if (!prev.dash.includes(d)) prev.dash.push(d);
      for (const f of ['code', 'author', 'authorName', 'caption', 'title', 'thumb', 'product']) if (!prev[f] && p[f]) prev[f] = p[f];
      for (const f of ['duration', 'width', 'height', 'takenAt']) if (!prev[f] && p[f]) prev[f] = p[f];
    }
    return [...byKey.values()];
  }

  function extractFromObject(obj, platform, limit = 400000) {
    const out = [];
    walk(obj, platform, out, limit);
    return mergePosts(out);
  }

  function extractFromText(text, platform) {
    if (!hasMediaMarkers(text)) return [];
    const out = [];
    for (const r of parseChunks(text)) walk(r, platform, out, 400000);
    return mergePosts(out);
  }

  root.__mdMetaExtract = { extractFromText, extractFromObject, hasMediaMarkers, platformFor, parseChunks };
})(globalThis);
