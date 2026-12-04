// Parser di manifest DASH (MPD) e costruzione delle liste di segmenti.
import { parseXML, child, children, attr } from './xml.js';
import { fail } from './i18n.js';

export function isMPD(text) {
  return /<MPD[\s>]/.test(String(text || '').slice(0, 4096));
}

export function parseISODuration(s) {
  if (!s) return 0;
  const m = /^(-)?P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i
    .exec(String(s).trim());
  if (!m) return 0;
  const [, neg, y, mo, w, d, h, mi, sec] = m;
  const v = (+y || 0) * 31536000 + (+mo || 0) * 2592000 + (+w || 0) * 604800 + (+d || 0) * 86400
    + (+h || 0) * 3600 + (+mi || 0) * 60 + (+sec || 0);
  return neg ? -v : v;
}

function resolveBase(base, el) {
  const b = child(el, 'BaseURL');
  const t = b && b.text.trim();
  if (!t) return base;
  try { return new URL(t, base).href; } catch { return base; }
}

/** "a-b" (estremi inclusi) -> { offset, length } */
export function parseRange(s) {
  const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(s || '');
  if (!m) return null;
  const a = +m[1];
  const b = +m[2];
  return b >= a ? { offset: a, length: b - a + 1 } : null;
}

function kindOf(contentType, mime, codecs) {
  const ct = String(contentType || '').toLowerCase();
  if (['video', 'audio', 'text', 'image'].includes(ct)) return ct;
  const m = String(mime || '').toLowerCase();
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('text/') || m.includes('ttml') || m.includes('vtt')) return 'text';
  if (m.startsWith('image/')) return 'image';
  const c = String(codecs || '').toLowerCase();
  if (/^(avc|hvc|hev|vp0?8|vp0?9|av01|dvh|dva)/.test(c)) return 'video';
  if (/^(mp4a|ac-3|ec-3|opus|vorbis|flac|dts|mhm)/.test(c)) return 'audio';
  if (/^(stpp|wvtt)/.test(c)) return 'text';
  return 'unknown';
}

function containerOf(mime, codecs) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('webm')) return 'webm';
  if (m.includes('mp4') || m.includes('iso')) return 'mp4';
  if (m.includes('mp2t')) return 'ts';
  return /vp8|vorbis/i.test(codecs || '') ? 'webm' : 'mp4';
}

function parseFrameRate(s) {
  if (!s) return 0;
  const [a, b] = String(s).split('/');
  const v = b ? +a / +b : +a;
  return Number.isFinite(v) ? v : 0;
}

function channelsOf(el) {
  const c = child(el, 'AudioChannelConfiguration');
  const v = c && attr(c, 'value');
  if (!v) return 0;
  if (/^\d+$/.test(v)) return +v;
  return 0;
}

/**
 * Analizza un MPD. Restituisce { type, live, duration, reps, drm }.
 * Ogni rappresentazione ha un contesto nascosto (_ctx) usato da getSegmentPlan().
 */
export function parseMPD(text, mpdUrl) {
  const root = parseXML(String(text || ''));
  if (!root || root.local !== 'MPD') throw fail('errBadMpd');
  const type = String(attr(root, 'type') || 'static').toLowerCase();
  const mpdDuration = parseISODuration(attr(root, 'mediaPresentationDuration'));
  const base0 = resolveBase(mpdUrl, root);
  const periodEls = children(root, 'Period');
  if (!periodEls.length) throw fail('errMpdNoPeriod');

  const periods = periodEls.map((el) => ({
    el,
    start: attr(el, 'start') !== undefined ? parseISODuration(attr(el, 'start')) : null,
    dur: attr(el, 'duration') !== undefined ? parseISODuration(attr(el, 'duration')) : null,
  }));
  let t = 0;
  for (const p of periods) {
    if (p.start === null) p.start = t;
    t = p.dur !== null ? p.start + p.dur : p.start;
  }
  periods.forEach((p, i) => {
    if (p.dur === null) {
      const next = periods[i + 1];
      if (next) p.dur = Math.max(0, next.start - p.start);
      else if (mpdDuration) p.dur = Math.max(0, mpdDuration - p.start);
    }
  });
  // Con più Period (spesso pubblicità) si usa il più lungo.
  const P = periods.reduce((best, p) => ((p.dur || 0) > (best.dur || 0) ? p : best), periods[0]);
  const pBase = resolveBase(base0, P.el);

  const reps = [];
  const usedIds = new Set();
  for (const as of children(P.el, 'AdaptationSet')) {
    const asBase = resolveBase(pBase, as);
    const asDrm = children(as, 'ContentProtection').length > 0;
    const roleEl = child(as, 'Role');
    const labelEl = child(as, 'Label');
    for (const r of children(as, 'Representation')) {
      const mime = attr(r, 'mimeType') || attr(as, 'mimeType') || '';
      const codecs = attr(r, 'codecs') || attr(as, 'codecs') || '';
      const kind = kindOf(attr(as, 'contentType') || attr(r, 'contentType'), mime, codecs);
      if (kind !== 'video' && kind !== 'audio') continue;
      let id = attr(r, 'id') || String(reps.length);
      if (usedIds.has(id)) id = `${id}#${reps.length}`;
      usedIds.add(id);
      const rep = {
        id,
        kind,
        mimeType: mime,
        codecs,
        bandwidth: +attr(r, 'bandwidth') || 0,
        width: +(attr(r, 'width') || attr(as, 'width')) || 0,
        height: +(attr(r, 'height') || attr(as, 'height')) || 0,
        frameRate: parseFrameRate(attr(r, 'frameRate') || attr(as, 'frameRate')),
        sampleRate: +(attr(r, 'audioSamplingRate') || attr(as, 'audioSamplingRate')) || 0,
        channels: channelsOf(r) || channelsOf(as),
        lang: attr(as, 'lang') || attr(r, 'lang') || '',
        role: roleEl ? attr(roleEl, 'value') || '' : '',
        label: (labelEl ? labelEl.text.trim() : '') || attr(as, 'label') || '',
        drm: asDrm || children(r, 'ContentProtection').length > 0,
        container: containerOf(mime, codecs),
        muxedAudio: kind === 'video' && /mp4a|ac-3|ec-3|opus|vorbis/i.test(codecs),
      };
      Object.defineProperty(rep, '_ctx', {
        value: { period: P, as, rep: r, base: resolveBase(asBase, r), mpdDuration },
        enumerable: false,
      });
      reps.push(rep);
    }
  }
  return {
    type,
    live: type === 'dynamic',
    duration: P.dur || mpdDuration || 0,
    reps,
    drm: reps.length > 0 && reps.every((r) => r.drm),
  };
}

/** Sostituisce $RepresentationID$, $Number%05d$, $Time$, $Bandwidth$, $$. */
export function fillTemplate(tpl, vars) {
  return String(tpl).replace(/\$(RepresentationID|Number|Time|Bandwidth|SubNumber)?(?:%0?(\d*)([dxXo]))?\$/g, (m, name, width, fmt) => {
    if (!name) return '$';
    const v = vars[name];
    if (v === undefined || v === null) return m;
    if (name === 'RepresentationID') return String(v);
    let s;
    if (fmt === 'x') s = v.toString(16);
    else if (fmt === 'X') s = v.toString(16).toUpperCase();
    else if (fmt === 'o') s = v.toString(8);
    else s = v.toString();
    return width ? s.padStart(+width, '0') : s;
  });
}

function mergedAttrs(els) {
  return Object.assign({}, ...els.map((e) => e.attrs));
}

/**
 * Piano di download di una rappresentazione:
 * { init: {url, range}|null, segments: [{url, range?}], segmentBase: {url, indexRange, initRange}|null }
 */
export function getSegmentPlan(rep) {
  const { period, as, rep: r, base } = rep._ctx;
  const levels = [period.el, as, r];
  const tpls = levels.map((l) => child(l, 'SegmentTemplate')).filter(Boolean);
  if (tpls.length) return templatePlan(rep, tpls, base, period);
  const lists = levels.map((l) => child(l, 'SegmentList')).filter(Boolean);
  if (lists.length) return listPlan(lists, base);
  const sbs = levels.map((l) => child(l, 'SegmentBase')).filter(Boolean);
  const a = mergedAttrs(sbs);
  const initEl = [...sbs].reverse().map((s) => child(s, 'Initialization')).find(Boolean);
  return {
    init: null,
    segments: [],
    segmentBase: {
      url: base,
      indexRange: parseRange(a.indexRange),
      initRange: initEl ? parseRange(attr(initEl, 'range')) : null,
    },
  };
}

function templatePlan(rep, tpls, base, period) {
  const a = mergedAttrs(tpls);
  const rev = [...tpls].reverse();
  const timelineEl = rev.map((t) => child(t, 'SegmentTimeline')).find(Boolean);
  const initEl = rev.map((t) => child(t, 'Initialization')).find(Boolean);
  const ts = +a.timescale || 1;
  const startNumber = a.startNumber !== undefined && a.startNumber !== '' ? +a.startNumber : 1;
  const pto = BigInt(Math.max(0, Math.floor(+a.presentationTimeOffset || 0)));
  const vars = { RepresentationID: rep.id, Bandwidth: rep.bandwidth };
  const res = (u) => new URL(u, base).href;

  let init = null;
  if (a.initialization) init = { url: res(fillTemplate(a.initialization, vars)), range: null };
  else if (initEl) {
    const src = attr(initEl, 'sourceURL');
    init = { url: src ? res(fillTemplate(src, vars)) : base, range: parseRange(attr(initEl, 'range')) };
  }
  if (!a.media) throw fail('errTemplateNoMedia');

  const segments = [];
  const MAX = 300000;
  if (timelineEl) {
    const S = children(timelineEl, 'S');
    let t = 0n;
    let num = startNumber;
    const periodEnd = period.dur ? pto + BigInt(Math.round(period.dur * ts)) : null;
    for (let i = 0; i < S.length; i++) {
      const s = S[i];
      if (s.attrs.t !== undefined && s.attrs.t !== '') t = BigInt(s.attrs.t);
      const d = BigInt(s.attrs.d || 0);
      if (d <= 0n) continue;
      let r = parseInt(s.attrs.r || '0', 10) || 0;
      if (r < 0) {
        const next = S[i + 1];
        const endT = next && next.attrs.t !== undefined ? BigInt(next.attrs.t) : periodEnd;
        if (endT === null) throw fail('errTimelineNoEnd');
        r = Number((endT - t + d - 1n) / d) - 1;
      }
      for (let k = 0; k <= r; k++) {
        segments.push({ url: res(fillTemplate(a.media, { ...vars, Number: num, Time: t })), time: Number(t - pto) / ts, duration: Number(d) / ts });
        t += d;
        num++;
        if (segments.length > MAX) throw fail('errTooManySegments');
      }
    }
  } else {
    const dur = +a.duration;
    if (!dur) throw fail('errTemplateNoDuration');
    const total = period.dur || rep._ctx.mpdDuration;
    if (!total) throw fail('errUnknownDuration');
    let count = Math.ceil((total * ts) / dur - 1e-6);
    if (a.endNumber) count = Math.min(count, +a.endNumber - startNumber + 1);
    if (count > MAX) throw fail('errTooManySegments');
    for (let k = 0; k < count; k++) {
      const time = pto + BigInt(k) * BigInt(Math.round(dur));
      segments.push({ url: res(fillTemplate(a.media, { ...vars, Number: startNumber + k, Time: time })), time: (k * dur) / ts, duration: dur / ts });
    }
  }
  return { init, segments, segmentBase: null };
}

function listPlan(lists, base) {
  const res = (u) => new URL(u, base).href;
  const rev = [...lists].reverse();
  const initEl = rev.map((l) => child(l, 'Initialization')).find(Boolean);
  const init = initEl
    ? { url: attr(initEl, 'sourceURL') ? res(attr(initEl, 'sourceURL')) : base, range: parseRange(attr(initEl, 'range')) }
    : null;
  const segEls = rev.map((l) => children(l, 'SegmentURL')).find((x) => x.length) || [];
  const segments = segEls.map((s) => ({
    url: attr(s, 'media') ? res(attr(s, 'media')) : base,
    range: parseRange(attr(s, 'mediaRange')),
  }));
  return { init, segments, segmentBase: null };
}

/** Sceglie l'audio migliore da abbinare a un video (lingua preferita, stesso contenitore). */
export function pickAudioFor(videoRep, audioReps, preferredLang) {
  if (!audioReps.length) return null;
  let pool = audioReps.filter((a) => !a.drm);
  if (!pool.length) pool = audioReps;
  if (videoRep) {
    const same = pool.filter((a) => a.container === videoRep.container);
    if (same.length) pool = same;
  }
  const pref = String(preferredLang || '').toLowerCase();
  if (pref) {
    const byLang = pool.filter((a) => a.lang.toLowerCase().startsWith(pref));
    if (byLang.length) pool = byLang;
  } else {
    const main = pool.filter((a) => /main/i.test(a.role));
    if (main.length) pool = main;
  }
  return [...pool].sort((x, y) => y.bandwidth - x.bandwidth)[0];
}
