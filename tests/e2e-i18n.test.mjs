// Test end-to-end delle traduzioni: carica l'estensione in Microsoft Edge (headless) con diverse lingue
// dell'interfaccia e controlla popup, pagina delle impostazioni e messaggi del service worker.
// Le lingue senza traduzione devono mostrare l'inglese.
// Uso: node tests/e2e-i18n.test.mjs <cartella-lavoro>
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CDP, targets, waitFor, wait, EXT_NAME_EXPR } from './cdp.mjs';
import { readMessages, formatMessage } from './i18n-shim.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '..', 'extension');
const work = path.resolve(process.argv[2] || 'test-output/i18n');
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const CDP_PORT = 9336;

// lingua dell'interfaccia di Edge -> traduzione attesa
const CASES = [
  ['ja', 'en'],
  ['pt-BR', 'en'],
  ['en-US', 'en'],
  ['it', 'it'],
  ['es', 'es'],
  ['fr', 'fr'],
  ['de', 'de'],
];

const EN = readMessages('en');
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok });
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

/** Testo atteso di una chiave nella traduzione indicata (senza il markup <code>). */
function expected(locale, key, ...subs) {
  const m = readMessages(locale) || {};
  return formatMessage(m[key] || EN[key], subs.map(String)).replace(/<\/?code>/g, '');
}

const PAGE_TEXTS = `(() => ({
  lang: document.documentElement.lang,
  title: document.title,
  texts: [...document.querySelectorAll('[data-i18n]')].filter((e) => e.tagName !== 'TITLE').map((e) => [e.getAttribute('data-i18n'), e.textContent.trim()]),
  attrs: [...document.querySelectorAll('[data-i18n-title],[data-i18n-aria],[data-i18n-placeholder]')].flatMap((e) => [
    ...(e.hasAttribute('data-i18n-title') ? [[e.getAttribute('data-i18n-title'), e.getAttribute('title')]] : []),
    ...(e.hasAttribute('data-i18n-aria') ? [[e.getAttribute('data-i18n-aria'), e.getAttribute('aria-label')]] : []),
    ...(e.hasAttribute('data-i18n-placeholder') ? [[e.getAttribute('data-i18n-placeholder'), e.getAttribute('placeholder')]] : []),
  ]),
}))()`;

async function runCase(uiLang, locale) {
  const profile = path.join(work, `profile-${uiLang}`);
  fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(profile, { recursive: true });
  const edge = spawn(EDGE, [
    '--headless=new', `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`,
    `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, `--lang=${uiLang}`,
    '--no-first-run', '--no-default-browser-check', 'about:blank',
  ], { stdio: 'ignore' });
  let browser;
  const label = `[${uiLang} → ${locale}]`;
  try {
    await waitFor(() => fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.ok), { label: 'avvio di Edge' });
    browser = await CDP.connect((await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json()).webSocketDebuggerUrl);
    const sw = await waitFor(async () => {
      for (const tg of (await targets(CDP_PORT)).filter((x) => x.type === 'service_worker')) {
        const c = await CDP.connect(tg.webSocketDebuggerUrl);
        if (await c.eval(EXT_NAME_EXPR).catch(() => '') === 'Media Downloader') return { tg, c };
        c.close();
      }
      return null;
    }, { label: 'service worker dell’estensione' });
    const extId = new URL(sw.tg.url).host;
    const info = await sw.c.eval(`({ ui: chrome.i18n.getUILanguage(), locale: chrome.i18n.getMessage('localeCode'), desc: chrome.i18n.getMessage('extDescription'), seg: chrome.i18n.getMessage('stSegments', ['3', '7']) })`);
    check(`${label} messaggi del service worker`, info.locale === locale && info.desc === expected(locale, 'extDescription') && info.seg === expected(locale, 'stSegments', 3, 7),
      `UI ${info.ui}, traduzione "${info.locale}", ${info.seg}`);
    sw.c.close();

    // Pagina delle impostazioni
    const { targetId: optId } = await browser.send('Target.createTarget', { url: `chrome-extension://${extId}/options.html` });
    const { sessionId: opt } = await browser.send('Target.attachToTarget', { targetId: optId, flatten: true });
    await waitFor(() => browser.eval(`document.readyState === 'complete' && document.documentElement.lang === ${JSON.stringify(locale)}`, opt), { label: 'impostazioni' });
    await wait(300);
    const o = await browser.eval(PAGE_TEXTS, opt);
    const badO = [...o.texts, ...o.attrs].filter(([k, v]) => v !== expected(locale, k));
    check(`${label} impostazioni tradotte (${o.texts.length + o.attrs.length} testi)`, o.lang === locale && o.title === expected(locale, 'optTitle') && !badO.length,
      badO.length ? `diversi: ${badO.slice(0, 3).map(([k, v]) => `${k}="${v}"`).join(', ')}` : o.title);

    // Popup (su una scheda about:blank: pagina non analizzabile)
    const tabId = await browser.eval(`chrome.tabs.query({}).then((ts) => (ts.find((x) => (x.url || '').startsWith('about:blank')) || ts[0]).id)`, opt);
    const { targetId: popId } = await browser.send('Target.createTarget', { url: `chrome-extension://${extId}/popup.html?tabId=${tabId}` });
    const { sessionId: pop } = await browser.send('Target.attachToTarget', { targetId: popId, flatten: true });
    await waitFor(() => browser.eval(`document.readyState === 'complete' && !document.getElementById('mediaEmpty').hidden`, pop), { label: 'popup' });
    await wait(300);
    const p = await browser.eval(PAGE_TEXTS, pop);
    // Testi cambiati a runtime per la pagina non analizzabile
    const runtimeKeys = new Set(['mediaEmptyTitle', 'mediaEmptyText', 'imgNoneTitle', 'imgScrollHint']);
    const badP = [...p.texts, ...p.attrs].filter(([k, v]) => !runtimeKeys.has(k) && v !== expected(locale, k));
    const dyn = await browser.eval(`({ media: document.querySelector('#mediaEmpty .empty-title').textContent, images: document.getElementById('imagesEmptyText').textContent })`, pop);
    check(`${label} popup tradotto (${p.texts.length + p.attrs.length} testi)`, p.lang === locale && !badP.length
      && dyn.media === expected(locale, 'pageUnsupportedTitle') && dyn.images === expected(locale, 'scanInternalPage'),
    badP.length ? `diversi: ${badP.slice(0, 3).map(([k, v]) => `${k}="${v}"`).join(', ')}` : `${dyn.media} / ${p.texts.find(([k]) => k === 'tabMedia')[1]}`);
  } catch (e) {
    check(`${label} esecuzione`, false, e.message);
  } finally {
    try { await browser?.send('Browser.close'); } catch { /* già chiuso */ }
    await new Promise((r) => { edge.once('exit', r); setTimeout(r, 5000); });
    try { edge.kill(); } catch { /* già chiuso */ }
  }
}

for (const [ui, locale] of CASES) await runCase(ui, locale);
const failed = checks.filter((c) => !c.ok).length;
console.log(failed ? `\n${failed} verifiche fallite` : '\nTutte le verifiche superate');
process.exit(failed ? 1 : 0);
