// UI strings translated with chrome.i18n: _locales/<language>/messages.json, with English
// (default_locale) as the fallback for missing languages and for individual missing keys.
// In the offscreen document (where chrome.i18n does not exist) and in Node tests, errors and warnings carry
// the message key ({ key, subs }) and are translated by whoever displays them, via localize().

function api() {
  const c = globalThis.chrome;
  return c && c.i18n && typeof c.i18n.getMessage === 'function' ? c.i18n : null;
}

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
  document.documentElement.lang = t('localeCode');
  for (const el of root.querySelectorAll('[data-i18n]')) setRichText(el, t(el.getAttribute('data-i18n')));
  for (const [data, attr] of ATTRS) {
    for (const el of root.querySelectorAll(`[${data}]`)) el.setAttribute(attr, t(el.getAttribute(data)));
  }
}
