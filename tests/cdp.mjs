// Client minimale per il Chrome DevTools Protocol (usa il WebSocket globale di Node).
export class CDP {
  static async connect(wsUrl) {
    const c = new CDP(wsUrl);
    await c.open;
    return c;
  }

  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.open = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data || ''}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params, msg.sessionId);
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  /** Valuta un'espressione (anche async) e restituisce il valore. */
  async eval(expression, sessionId) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(`Eccezione: ${r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text}`);
    return r.result.value;
  }

  close() {
    try { this.ws.close(); } catch { /* ignora */ }
  }
}

export async function targets(port) {
  return (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
}

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Espressione che restituisce il nome (tradotto) dell'estensione a cui appartiene il contesto. */
export const EXT_NAME_EXPR = "(() => { const n = chrome.runtime.getManifest().name; return /^__MSG_/.test(n) ? chrome.i18n.getMessage(n.slice(6, -2)) : n; })()";

export async function waitFor(fn, { timeout = 20000, interval = 250, label = 'condizione' } = {}) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await wait(interval);
  }
  throw new Error(`Timeout in attesa di: ${label} (ultimo valore: ${last && last.message ? last.message : JSON.stringify(last)})`);
}
