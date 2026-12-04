// Emula chrome.i18n in Node con i messaggi di extension/_locales, con le stesse regole di Chrome:
// lingua dell'interfaccia (es. it_IT -> it_IT, it) e poi l'inglese (default_locale) come ripiego,
// segnaposto $nome$ e $1…$9, "$$" per il simbolo del dollaro.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LOCALES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension', '_locales');

export function readMessages(locale) {
  const file = path.join(LOCALES_DIR, locale, 'messages.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function lowerKeys(obj) {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k.toLowerCase(), v]));
}

export function formatMessage(entry, subs = []) {
  if (!entry) return '';
  const ph = lowerKeys(Object.fromEntries(Object.entries(entry.placeholders || {}).map(([k, v]) => [k, v.content])));
  const text = entry.message.replace(/\$([A-Za-z0-9_@]+)\$/g, (m, name) => ph[name.toLowerCase()] ?? m);
  return text.replace(/\$(\$|[1-9])/g, (m, d) => (d === '$' ? '$' : String(subs[Number(d) - 1] ?? '')));
}

/** Installa globalThis.chrome.i18n per la lingua indicata (es. 'en', 'it', 'pt-BR'). */
export function installI18n(uiLanguage = 'en') {
  const [lang, region] = uiLanguage.split(/[-_]/);
  const chain = [...(region ? [`${lang}_${region.toUpperCase()}`] : []), lang, 'en'];
  const bundles = chain.map(readMessages).filter(Boolean).map(lowerKeys);
  globalThis.chrome = {
    ...(globalThis.chrome || {}),
    i18n: {
      getUILanguage: () => uiLanguage,
      getMessage(key, subs) {
        const list = subs === undefined ? [] : (Array.isArray(subs) ? subs : [subs]);
        for (const b of bundles) {
          const e = b[String(key).toLowerCase()];
          if (e) return formatMessage(e, list);
        }
        return '';
      },
    },
  };
}
