// Controlli sulle traduzioni (extension/_locales). Uso: node --test tests/i18n.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LOCALES_DIR, readMessages, installI18n } from './i18n-shim.mjs';
import { t, fail, msg, localize } from '../extension/lib/i18n.js';

const EXT = path.dirname(LOCALES_DIR);
const LANGS = fs.readdirSync(LOCALES_DIR).filter((d) => fs.existsSync(path.join(LOCALES_DIR, d, 'messages.json'))).sort();
const EN = readMessages('en');

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '_locales' ? [] : walk(p);
    return /\.(js|html|json)$/.test(e.name) ? [p] : [];
  });
}
const SOURCES = walk(EXT).map((f) => ({ f: path.relative(EXT, f), src: fs.readFileSync(f, 'utf8') }));

/** Nomi "$nome$" che Chrome cercherebbe tra i placeholders (se non definiti l'estensione non si carica). */
function chromeVariables(message) {
  const out = [];
  let beg = 0;
  for (;;) {
    beg = message.indexOf('$', beg);
    if (beg < 0) return out;
    beg += 1;
    const end = message.indexOf('$', beg);
    if (end < 0) return out;
    const name = message.slice(beg, end);
    if (/^[A-Za-z0-9_@]+$/.test(name)) {
      out.push(name);
      beg = end + 1;
    }
  }
}

test('lingue disponibili: inglese (predefinita) e almeno l’italiano', () => {
  assert.ok(LANGS.includes('en') && LANGS.includes('it'), LANGS.join(','));
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.default_locale, 'en');
  for (const m of JSON.stringify(manifest).matchAll(/__MSG_(\w+)__/g)) assert.ok(EN[m[1]], `manifest: ${m[1]}`);
  assert.match(manifest.name, /^__MSG_/);
  assert.match(manifest.description, /^__MSG_/);
});

test('ogni lingua ha esattamente le chiavi dell’inglese', () => {
  for (const lang of LANGS) {
    const keys = Object.keys(readMessages(lang));
    const missing = Object.keys(EN).filter((k) => !keys.includes(k));
    const extra = keys.filter((k) => !(k in EN));
    assert.deepEqual({ lang, missing, extra }, { lang, missing: [], extra: [] });
  }
});

test('segnaposto e markup coerenti con l’inglese e validi per Chrome', () => {
  const nums = (s) => [...new Set(s.match(/\$[1-9]/g) || [])].sort().join(',');
  const tags = (s) => (s.match(/<\/?[a-z][^>]*>/gi) || []).join('');
  for (const lang of LANGS) {
    for (const [key, entry] of Object.entries(readMessages(lang))) {
      const where = `${lang}.${key}`;
      assert.equal(typeof entry.message, 'string', where);
      assert.ok(entry.message.trim(), `${where}: messaggio vuoto`);
      assert.equal(nums(entry.message), nums(EN[key].message), `${where}: segnaposto diversi dall’inglese`);
      const defined = Object.keys(entry.placeholders || {}).map((x) => x.toLowerCase());
      for (const v of chromeVariables(entry.message)) assert.ok(defined.includes(v.toLowerCase()), `${where}: $${v}$ senza placeholder`);
      assert.ok(/^(<\/?code>)*$/.test(tags(entry.message)), `${where}: è ammesso solo <code>`);
      assert.equal(tags(entry.message), tags(EN[key].message), `${where}: markup diverso dall’inglese`);
    }
  }
});

test('le chiavi usate nel codice esistono e ogni chiave è usata', () => {
  const used = new Map();
  const patterns = [
    /\b(?:t|fail|msg)\(\s*'([A-Za-z0-9_]+)'/g,
    /getMessage\(\s*'([A-Za-z0-9_]+)'/g,
    /data-i18n(?:-title|-aria|-placeholder)?="([A-Za-z0-9_]+)"/g,
    /__MSG_([A-Za-z0-9_]+)__/g,
  ];
  for (const { f, src } of SOURCES) {
    for (const re of patterns) for (const m of src.matchAll(re)) used.set(m[1], f);
  }
  const missing = [...used].filter(([k]) => !(k in EN)).map(([k, f]) => `${k} (${f})`);
  assert.deepEqual(missing, []);
  const all = SOURCES.map((s) => s.src).join('\n');
  const unused = Object.keys(EN).filter((k) => !new RegExp(`['"]${k}['"]|__MSG_${k}__`).test(all));
  assert.deepEqual(unused, []);
});

test('nessun testo italiano rimasto nell’interfaccia HTML', () => {
  for (const { f, src } of SOURCES.filter((s) => s.f.endsWith('.html'))) {
    const text = src.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/g, ' ');
    assert.ok(!/\b(Scarica|Impostazioni|Nessun|Immagini|Salvataggio|cartella)\b/.test(text), f);
  }
});

test('ripiego: lingue mancanti in inglese, traduzioni con i segnaposto', () => {
  installI18n('ja');
  assert.equal(t('tabMedia'), EN.tabMedia.message);
  installI18n('pt-BR');
  assert.equal(t('btnDownload'), 'Download');
  installI18n('it-IT');
  assert.equal(t('btnDownload'), 'Scarica');
  assert.equal(t('stSegments', 3, 7), 'Segmenti 3/7');
  installI18n('de');
  assert.equal(t('metaKindOnPlatform', 'Reel', 'Instagram'), 'Instagram-Reel');
  installI18n('en');
  assert.equal(t('dlImagesMany', 4), 'Download 4 images');
  assert.equal(t('chiaveInesistente'), 'chiaveInesistente');
});

test('errori e avvisi del motore: chiave + parametri, tradotti da localize()', () => {
  installI18n('en');
  const e = fail('errHttp', 404, 'cdn.example/…/a.ts');
  assert.equal(e.message, 'HTTP error 404 (cdn.example/…/a.ts)');
  assert.deepEqual(e.i18n, { key: 'errHttp', subs: ['404', 'cdn.example/…/a.ts'] });
  installI18n('it');
  assert.equal(localize(e.i18n), 'Errore HTTP 404 (cdn.example/…/a.ts)');
  assert.equal(localize(msg('warnSkippedMany', 3)), '3 segmenti non disponibili sono stati saltati');
  assert.equal(localize('testo già pronto'), 'testo già pronto');
  // Senza chrome.i18n (documento offscreen) il testo è la chiave, ma resta traducibile altrove
  const saved = globalThis.chrome;
  delete globalThis.chrome;
  const off = fail('errNoData');
  assert.equal(off.message, 'errNoData');
  globalThis.chrome = saved;
  assert.equal(localize(off.i18n), 'Nessun dato scaricato');
  installI18n('en');
});
