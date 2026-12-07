// UI strings translated with chrome.i18n: _locales/<language>/messages.json, with English
// (default_locale) as the fallback for missing languages and for individual missing keys.
// In the offscreen document (where chrome.i18n does not exist) and in Node tests, errors and warnings carry
// the message key ({ key, subs }) and are translated by whoever displays them, via localize().

function api() {
  const c = globalThis.chrome;
  return c && c.i18n && typeof c.i18n.getMessage === 'function' ? c.i18n : null;
}

// Messages read directly from _locales when chrome.i18n returns nothing: this happens for example
// when the extension files have been updated but the browser has not reloaded it yet (old manifest,
// without translations), and in the offscreen document, where chrome.i18n does not exist.
let bundles = [];

/** Substitutes placeholders like chrome.i18n does: $name$ (placeholders), $1…$9 and "$$". */
export function formatMessage(entry, args = []) {
  if (!entry || typeof entry.message !== 'string') return '';
  const ph = {};
  for (const [k, v] of Object.entries(entry.placeholders || {})) ph[k.toLowerCase()] = v && v.content;
  const text = entry.message.replace(/\$([A-Za-z0-9_@]+)\$/g, (m, name) => ph[name.toLowerCase()] ?? m);
  return text.replace(/\$(\$|[1-9])/g, (m, d) => (d === '$' ? '$' : String(args[Number(d) - 1] ?? '')));
}

function lookup(key) {
  const k = String(key).toLowerCase();
  for (const b of bundles) if (b[k]) return b[k];
  return null;
}

/** Loads the fallback messages (UI language, then English). `fetchJson` is for tests. */
export async function loadFallbackMessages(fetchJson) {
  const i18n = api();
  try {
    if (i18n && i18n.getMessage('localeCode')) return false; // chrome.i18n works: no fallback needed
  } catch { /* continue */ }
  const get = fetchJson || (async (locale) => {
    const res = await fetch(new URL(`../_locales/${locale}/messages.json`, import.meta.url));
    return res.ok ? res.json() : null;
  });
  const [lang, region] = uiLocale().split(/[-_]/);
  const chain = [...new Set([...(region ? [`${lang}_${region.toUpperCase()}`] : []), lang, 'en'])];
  const loaded = [];
  for (const locale of chain) {
    try {
      const m = await get(locale);
      if (m) loaded.push(Object.fromEntries(Object.entries(m).map(([k, v]) => [k.toLowerCase(), v])));
    } catch { /* language not available */ }
  }
  bundles = loaded;
  if (loaded.length && i18n) console.warn('Media Downloader: chrome.i18n returned no messages, using _locales directly (reload the extension).');
  return loaded.length > 0;
}

/** Await before showing any text (popup, options, service worker). */
export const i18nReady = loadFallbackMessages().catch(() => false);

/** Translated text; the given values replace $1, $2… in the message. */
export function t(key, ...subs) {
  const args = subs.map((s) => String(s ?? ''));
  const i18n = api();
  if (i18n) {
    try {
      const s = i18n.getMessage(key, args);
      if (s) return s;
    } catch { /* invalid key name */ }
  }
  const entry = lookup(key);
  if (entry) return formatMessage(entry, args);
  return args.length ? `${key}: ${args.join(', ')}` : key;
}

/** Message to translate later (e.g. engine warnings sent to the service worker). */
export function msg(key, ...subs) {
  return { key, subs: subs.map((s) => String(s ?? '')) };
}

/** Error with the translated text (where possible) and the key to translate it elsewhere. */
export function fail(key, ...subs) {
  const e = new Error(t(key, ...subs));
  e.i18n = msg(key, ...subs);
  return e;
}

/** Display text for a string or for a { key, subs } message. */
export function localize(x) {
  if (x && typeof x === 'object' && typeof x.key === 'string') return t(x.key, ...(Array.isArray(x.subs) ? x.subs : []));
  return x === undefined || x === null ? '' : String(x);
}

/** Browser UI language (for number formatting). */
export function uiLocale() {
  try {
    const l = globalThis.chrome?.i18n?.getUILanguage?.();
    if (l) return l;
  } catch { /* not available */ }
  return (typeof navigator !== 'undefined' && navigator.language) || 'en';
}

/** Text with optional <code>…</code> (the only markup allowed in messages), without using innerHTML. */
export function setRichText(el, text) {
  const parts = String(text).split(/<code>(.*?)<\/code>/);
  el.replaceChildren(...parts.map((p, i) => {
    if (i % 2 === 0) return p;
    const code = document.createElement('code');
    code.textContent = p;
    return code;
  }));
}

const ATTRS = [['data-i18n-title', 'title'], ['data-i18n-aria', 'aria-label'], ['data-i18n-placeholder', 'placeholder']];

/** Translates the page: data-i18n (text), data-i18n-title, data-i18n-aria, data-i18n-placeholder. */
export function localizePage(root = document) {
  // If a key has no text in any language, the English text in the HTML is kept (never the key name)
  const text = (key) => { const s = t(key); return s === key ? null : s; };
  const lang = text('localeCode');
  if (lang) document.documentElement.lang = lang;
  for (const el of root.querySelectorAll('[data-i18n]')) {
    const s = text(el.getAttribute('data-i18n'));
    if (s !== null) setRichText(el, s);
  }
  for (const [data, attr] of ATTRS) {
    for (const el of root.querySelectorAll(`[${data}]`)) {
      const s = text(el.getAttribute(data));
      if (s !== null) el.setAttribute(attr, s);
    }
  }
}
