// Emulates chrome.i18n in Node using the messages in extension/_locales, with Chrome's rules:
// UI language (e.g. it_IT -> it_IT, it), then English (default_locale) as the fallback,
// $name$ and $1…$9 placeholders, "$$" for a literal dollar sign.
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

/** Installs globalThis.chrome.i18n for the given language (e.g. 'en', 'it', 'pt-BR'). */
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
