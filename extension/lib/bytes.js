// Funzioni binarie di base per demuxer e muxer.

export function readU16(b, o) { return (b[o] << 8) | b[o + 1]; }
export function readU24(b, o) { return (b[o] << 16) | (b[o + 1] << 8) | b[o + 2]; }
export function readU32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
export function readI32(b, o) { return (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]; }
export function readU64(b, o) { return readU32(b, o) * 4294967296 + readU32(b, o + 4); }
export function readI64(b, o) { return readI32(b, o) * 4294967296 + readU32(b, o + 4); }
export function fourCC(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

export function concatBytes(parts, total) {
  if (total === undefined) {
    total = 0;
    for (const p of parts) total += p.length;
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function bytesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Buffer scrivibile che cresce automaticamente (big-endian). */
export class ByteWriter {
  constructor(capacity = 256) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
  }

  ensure(n) {
    if (this.pos + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.pos + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
  }

  u8(v) { this.ensure(1); this.buf[this.pos++] = v & 0xff; return this; }

  u16(v) {
    this.ensure(2);
    this.buf[this.pos++] = (v >>> 8) & 0xff;
    this.buf[this.pos++] = v & 0xff;
    return this;
  }

  u24(v) {
    this.ensure(3);
    this.buf[this.pos++] = (v >>> 16) & 0xff;
    this.buf[this.pos++] = (v >>> 8) & 0xff;
    this.buf[this.pos++] = v & 0xff;
    return this;
  }

  /** Scrive 32 bit; accetta anche valori negativi (complemento a due). */
  u32(v) {
    this.ensure(4);
    const b = this.buf;
    let p = this.pos;
    b[p++] = (v >>> 24) & 0xff;
    b[p++] = (v >>> 16) & 0xff;
    b[p++] = (v >>> 8) & 0xff;
    b[p++] = v & 0xff;
    this.pos = p;
    return this;
  }

  i32(v) { return this.u32(v); }

  /** Scrive 64 bit da un Number (anche negativo). */
  u64(v) {
    const hi = Math.floor(v / 4294967296);
    const lo = v - hi * 4294967296;
    this.u32(hi);
    this.u32(lo);
    return this;
  }

  i64(v) { return this.u64(v); }

  bytes(arr) {
    this.ensure(arr.length);
    this.buf.set(arr, this.pos);
    this.pos += arr.length;
    return this;
  }

  str(s) {
    this.ensure(s.length);
    for (let i = 0; i < s.length; i++) this.buf[this.pos++] = s.charCodeAt(i) & 0xff;
    return this;
  }

  zeros(n) {
    this.ensure(n);
    this.buf.fill(0, this.pos, this.pos + n);
    this.pos += n;
    return this;
  }

  data() { return this.buf.subarray(0, this.pos); }
}

/** Crea un box ISO-BMFF: size(4) + type(4) + payload. */
export function box(type, ...parts) {
  let size = 8;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  out[0] = (size >>> 24) & 0xff;
  out[1] = (size >>> 16) & 0xff;
  out[2] = (size >>> 8) & 0xff;
  out[3] = size & 0xff;
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let o = 8;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function fullBox(type, version, flags, ...parts) {
  const h = new Uint8Array([version & 0xff, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff]);
  return box(type, h, ...parts);
}

/** Lettore di bit per SPS/slice header (Exp-Golomb). */
export class BitReader {
  constructor(bytes) {
    this.b = bytes;
    this.pos = 0;
  }

  get left() { return this.b.length * 8 - this.pos; }

  bit() {
    if (this.pos >= this.b.length * 8) throw new RangeError('BitReader: out of data');
    const v = (this.b[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return v;
  }

  bits(n) {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + this.bit();
    return v;
  }

  skip(n) { this.pos += n; }

  ue() {
    let zeros = 0;
    while (this.bit() === 0) {
      zeros++;
      if (zeros > 31) throw new RangeError('Invalid Exp-Golomb code');
    }
    return zeros ? 2 ** zeros - 1 + this.bits(zeros) : 0;
  }

  se() {
    const k = this.ue();
    return k % 2 === 1 ? (k + 1) / 2 : -(k / 2);
  }
}

/** Array tipizzato che cresce (per le tabelle dei campioni). */
export class GrowArray {
  constructor(Type, capacity = 1024) {
    this.Type = Type;
    this.a = new Type(capacity);
    this.length = 0;
  }

  push(v) {
    if (this.length === this.a.length) {
      const n = new this.Type(this.a.length * 2);
      n.set(this.a);
      this.a = n;
    }
    this.a[this.length++] = v;
  }

  get(i) { return this.a[i]; }

  view() { return this.a.subarray(0, this.length); }
}
