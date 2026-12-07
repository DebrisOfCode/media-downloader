// Settings page: autosaves to chrome.storage.local.
import { DEFAULT_SETTINGS, getSettings, sanitizePath } from './lib/util.js';
import { t, localizePage, i18nReady } from './lib/i18n.js';

const FIELDS = Object.keys(DEFAULT_SETTINGS);
const $ = (id) => document.getElementById(id);
let statusTimer = null;

function fill(s) {
  for (const k of FIELDS) {
    const el = $(k);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!s[k];
    else el.value = s[k] ?? '';
  }
}

function read() {
  const out = {};
  for (const k of FIELDS) {
    const el = $(k);
    if (!el) continue;
    if (el.type === 'checkbox') out[k] = el.checked;
    else if (el.type === 'number') {
      const v = Number(el.value);
      const min = Number(el.min || 0);
      const max = Number(el.max || Infinity);
      out[k] = Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : DEFAULT_SETTINGS[k];
    } else out[k] = el.value;
  }
  out.subfolder = sanitizePath(out.subfolder);
  out.preferredAudioLang = String(out.preferredAudioLang || '').trim().toLowerCase();
  return out;
}

function showStatus(text) {
  $('status').textContent = text;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { $('status').textContent = ''; }, 1800);
}

async function save() {
  const s = read();
  await chrome.storage.local.set({ settings: s });
  showStatus(t('optSaved'));
}

async function init() {
  await i18nReady;
  localizePage();
  fill(await getSettings());
  for (const k of FIELDS) {
    const el = $(k);
    if (!el) continue;
    el.addEventListener(el.tagName === 'TEXTAREA' || el.type === 'text' || el.type === 'number' ? 'change' : 'input', save);
  }
  $('subfolder').addEventListener('blur', () => { $('subfolder').value = sanitizePath($('subfolder').value); });
  $('reset').addEventListener('click', async () => {
    await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS } });
    fill(DEFAULT_SETTINGS);
    showStatus(t('optRestored'));
  });
}

init();
