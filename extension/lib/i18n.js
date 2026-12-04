// Testi dell'interfaccia tradotti con chrome.i18n: _locales/<lingua>/messages.json, con l'inglese
// (default_locale) come ripiego per le lingue e per le singole chiavi mancanti.
// Nel documento offscreen (dove chrome.i18n non esiste) e nei test in Node errori e avvisi portano
// la chiave del messaggio ({ key, subs }) e vengono tradotti da chi li mostra con localize().

function api() {
  const c = globalThis.chrome;
  return c && c.i18n && typeof c.i18n.getMessage === 'function' ? c.i18n : null;
}

/** Testo tradotto; i valori passati sostituiscono $1, $2… del messaggio. */
export function t(key, ...subs) {
  const args = subs.map((s) => String(s ?? ''));
  const i18n = api();
  if (i18n) {
    try {
      const s = i18n.getMessage(key, args);
      if (s) return s;
    } catch { /* nome di chiave non valido */ }
  }
  return args.length ? `${key}: ${args.join(', ')}` : key;
}

/** Messaggio da tradurre in seguito (es. avvisi del motore inviati al service worker). */
export function msg(key, ...subs) {
  return { key, subs: subs.map((s) => String(s ?? '')) };
}

/** Errore con il testo tradotto (dove possibile) e la chiave per tradurlo altrove. */
export function fail(key, ...subs) {
  const e = new Error(t(key, ...subs));
  e.i18n = msg(key, ...subs);
  return e;
}

/** Testo da mostrare per una stringa o per un messaggio { key, subs }. */
export function localize(x) {
  if (x && typeof x === 'object' && typeof x.key === 'string') return t(x.key, ...(Array.isArray(x.subs) ? x.subs : []));
  return x === undefined || x === null ? '' : String(x);
}

/** Lingua dell'interfaccia del browser (per il formato dei numeri). */
export function uiLocale() {
  try {
    const l = globalThis.chrome?.i18n?.getUILanguage?.();
    if (l) return l;
  } catch { /* non disponibile */ }
  return (typeof navigator !== 'undefined' && navigator.language) || 'en';
}

/** Testo con eventuali <code>…</code> (l'unico markup ammesso nei messaggi), senza usare innerHTML. */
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

/** Traduce la pagina: data-i18n (testo), data-i18n-title, data-i18n-aria, data-i18n-placeholder. */
export function localizePage(root = document) {
  document.documentElement.lang = t('localeCode');
  for (const el of root.querySelectorAll('[data-i18n]')) setRichText(el, t(el.getAttribute('data-i18n')));
  for (const [data, attr] of ATTRS) {
    for (const el of root.querySelectorAll(`[${data}]`)) el.setAttribute(attr, t(el.getAttribute(data)));
  }
}
