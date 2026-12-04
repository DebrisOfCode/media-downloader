// Parser XML minimale (sufficiente per i manifest DASH/MPD).
// Serve perché nel service worker non esiste DOMParser.

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeEntities(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return Number.isFinite(cp) ? String.fromCodePoint(cp) : m; } catch { return m; }
    }
    return ENTITIES[e] ?? m;
  });
}

function isWS(c) { return c === 32 || c === 9 || c === 10 || c === 13; }

function localName(name) {
  const i = name.indexOf(':');
  return i >= 0 ? name.slice(i + 1) : name;
}

/**
 * Restituisce l'elemento radice: { name, local, attrs, children, text }.
 * Gli attributi sono indicizzati per nome locale (senza prefisso di namespace).
 */
export function parseXML(text) {
  const doc = { name: '#document', local: '#document', attrs: {}, children: [], text: '' };
  const stack = [doc];
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  const appendText = (s) => {
    const top = stack[stack.length - 1];
    if (top !== doc) top.text += decodeEntities(s);
  };

  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) { appendText(text.slice(i)); break; }
    if (lt > i) appendText(text.slice(i, lt));

    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      const top = stack[stack.length - 1];
      if (top !== doc) top.text += text.slice(lt + 9, end < 0 ? n : end);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (text[lt + 1] === '!') {
      // DOCTYPE (eventualmente con subset interno [...])
      let j = lt + 2;
      let depth = 0;
      while (j < n) {
        const c = text[j];
        if (c === '[') depth++;
        else if (c === ']') depth--;
        else if (c === '>' && depth <= 0) break;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (text[lt + 1] === '/') {
      const end = text.indexOf('>', lt + 2);
      const name = text.slice(lt + 2, end < 0 ? n : end).trim();
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) { stack.length = k; break; }
      }
      i = end < 0 ? n : end + 1;
      continue;
    }

    // Tag di apertura
    let j = lt + 1;
    while (j < n) {
      const c = text.charCodeAt(j);
      if (isWS(c) || c === 47 /* / */ || c === 62 /* > */) break;
      j++;
    }
    const name = text.slice(lt + 1, j);
    const el = { name, local: localName(name), attrs: {}, children: [], text: '' };
    let selfClose = false;
    while (j < n) {
      while (j < n && isWS(text.charCodeAt(j))) j++;
      const c = text[j];
      if (c === '>') { j++; break; }
      if (c === '/' && text[j + 1] === '>') { j += 2; selfClose = true; break; }
      let k = j;
      while (k < n) {
        const cc = text.charCodeAt(k);
        if (isWS(cc) || cc === 61 /* = */ || cc === 62 || cc === 47) break;
        k++;
      }
      const an = text.slice(j, k);
      j = k;
      while (j < n && isWS(text.charCodeAt(j))) j++;
      let val = '';
      if (text[j] === '=') {
        j++;
        while (j < n && isWS(text.charCodeAt(j))) j++;
        const q = text[j];
        if (q === '"' || q === "'") {
          const e = text.indexOf(q, j + 1);
          val = text.slice(j + 1, e < 0 ? n : e);
          j = e < 0 ? n : e + 1;
        } else {
          let e = j;
          while (e < n && !isWS(text.charCodeAt(e)) && text[e] !== '>') e++;
          val = text.slice(j, e);
          j = e;
        }
      }
      if (an) {
        if (an.startsWith('xmlns')) continue;
        el.attrs[localName(an)] = decodeEntities(val);
      } else {
        j++; // carattere inatteso: avanza per evitare cicli infiniti
      }
    }
    stack[stack.length - 1].children.push(el);
    if (!selfClose) stack.push(el);
    i = j;
  }
  return doc.children[0] || null;
}

export function children(el, local) {
  return el ? el.children.filter((c) => c.local === local) : [];
}

export function child(el, local) {
  return el ? el.children.find((c) => c.local === local) || null : null;
}

export function attr(el, name) {
  if (!el) return undefined;
  const v = el.attrs[name];
  return v === undefined || v === '' ? undefined : v;
}
