// Instagram / Threads / Facebook — gira nel contesto della pagina (world: MAIN).
// Osserva le risposte JSON delle API (fetch e XMLHttpRequest) e passa al content script
// solo quelle che contengono dati video (didascalia, autore, copertina, URL delle qualità).
(() => {
  if (window.__mdMetaHook) return;
  try { Object.defineProperty(window, '__mdMetaHook', { value: true }); } catch { return; }

  const API = /\/(graphql|api\/graphql|api\/v1\/|ajax\/)/i;
  const MARKERS = /video_versions|video_dash_manifest|playable_url|browser_native_(?:hd|sd)_url|videoDeliveryLegacyFields|videoDeliveryResponseFragment|dash_manifest/;

  const forward = (url, text) => {
    if (typeof text !== 'string' || text.length < 64 || !MARKERS.test(text)) return;
    try {
      window.postMessage({ __mdMeta: 1, url: String(url).slice(0, 300), text }, window.location.origin);
    } catch { /* ignora */ }
  };

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    const wrapped = function fetch(input) {
      const p = nativeFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : (input && input.url) || String(input);
        if (API.test(url)) {
          p.then((res) => {
            try {
              const ct = res.headers.get('content-type') || '';
              if (!ct || /json|javascript|text\//i.test(ct)) res.clone().text().then((t) => forward(url, t), () => {});
            } catch { /* ignora */ }
          }, () => {});
        }
      } catch { /* ignora */ }
      return p;
    };
    try { Object.defineProperty(wrapped, 'toString', { value: () => nativeFetch.toString() }); } catch { /* ignora */ }
    window.fetch = wrapped;
  }

  const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (proto) {
    const urls = new WeakMap();
    const open = proto.open;
    const send = proto.send;
    proto.open = function (method, url) {
      try { urls.set(this, String(url)); } catch { /* ignora */ }
      return open.apply(this, arguments);
    };
    proto.send = function () {
      try {
        const url = urls.get(this);
        if (url && API.test(url)) {
          this.addEventListener('load', () => {
            try {
              const rt = this.responseType;
              if (rt === '' || rt === 'text') forward(url, this.responseText);
              else if (rt === 'json' && this.response) forward(url, JSON.stringify(this.response));
            } catch { /* ignora */ }
          });
        }
      } catch { /* ignora */ }
      return send.apply(this, arguments);
    };
  }
})();
