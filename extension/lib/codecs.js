// Analisi dei bitstream (H.264, AAC/ADTS, MPEG audio) e costruzione delle sample entry MP4.
import { BitReader, ByteWriter, box, fullBox } from './bytes.js';

/** Rimuove gli emulation prevention byte (00 00 03 -> 00 00). */
export function unescapeRbsp(nal, maxLen = Infinity) {
  const n = Math.min(nal.length, maxLen);
  const out = new Uint8Array(n);
  let o = 0;
  let zeros = 0;
  for (let i = 0; i < n; i++) {
    const b = nal[i];
    if (zeros >= 2 && b === 3) { zeros = 0; continue; }
    out[o++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, o);
}

const SAR_TABLE = [
  [0, 0], [1, 1], [12, 11], [10, 11], [16, 11], [40, 33], [24, 11], [20, 11], [32, 11],
  [80, 33], [18, 11], [15, 11], [64, 33], [160, 99], [4, 3], [3, 2], [2, 1],
];

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

function skipScalingList(br, size) {
  let last = 8;
  let next = 8;
  for (let j = 0; j < size; j++) {
    if (next !== 0) {
      const delta = br.se();
      next = (last + delta + 256) % 256;
    }
    last = next === 0 ? last : next;
  }
}

/** Analizza un SPS H.264 (NAL completo, header incluso). */
export function parseH264SPS(nal) {
  const rbsp = unescapeRbsp(nal.subarray(1), 512);
  const br = new BitReader(rbsp);
  const profileIdc = br.bits(8);
  const constraints = br.bits(8);
  const levelIdc = br.bits(8);
  br.ue(); // seq_parameter_set_id
  let chromaFormatIdc = 1;
  let bitDepthLuma = 8;
  let bitDepthChroma = 8;
  let separateColourPlane = 0;
  if (HIGH_PROFILES.has(profileIdc)) {
    chromaFormatIdc = br.ue();
    if (chromaFormatIdc === 3) separateColourPlane = br.bit();
    bitDepthLuma = br.ue() + 8;
    bitDepthChroma = br.ue() + 8;
    br.bit(); // qpprime_y_zero_transform_bypass_flag
    if (br.bit()) {
      const lists = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < lists; i++) if (br.bit()) skipScalingList(br, i < 6 ? 16 : 64);
    }
  }
  br.ue(); // log2_max_frame_num_minus4
  const pocType = br.ue();
  if (pocType === 0) {
    br.ue();
  } else if (pocType === 1) {
    br.bit();
    br.se();
    br.se();
    const n = br.ue();
    for (let i = 0; i < n; i++) br.se();
  }
  br.ue(); // max_num_ref_frames
  br.bit(); // gaps_in_frame_num_value_allowed_flag
  const widthMbs = br.ue() + 1;
  const heightMapUnits = br.ue() + 1;
  const frameMbsOnly = br.bit();
  if (!frameMbsOnly) br.bit();
  br.bit(); // direct_8x8_inference_flag
  let cropL = 0; let cropR = 0; let cropT = 0; let cropB = 0;
  if (br.bit()) {
    cropL = br.ue(); cropR = br.ue(); cropT = br.ue(); cropB = br.ue();
  }
  let sarWidth = 1;
  let sarHeight = 1;
  let fps = 0;
  try {
    if (br.bit()) { // vui_parameters_present_flag
      if (br.bit()) { // aspect_ratio_info_present_flag
        const idc = br.bits(8);
        if (idc === 255) { sarWidth = br.bits(16); sarHeight = br.bits(16); } else if (SAR_TABLE[idc]) [sarWidth, sarHeight] = SAR_TABLE[idc];
      }
      if (br.bit()) br.bit(); // overscan
      if (br.bit()) { br.bits(4); if (br.bit()) br.bits(24); } // video_signal_type
      if (br.bit()) { br.ue(); br.ue(); } // chroma_loc_info
      if (br.bit()) { // timing_info_present_flag
        const units = br.bits(32);
        const scale = br.bits(32);
        if (units) fps = scale / (2 * units);
      }
    }
  } catch { /* VUI troncata: non essenziale */ }
  let cropUnitX;
  let cropUnitY;
  if (chromaFormatIdc === 0 || separateColourPlane) {
    cropUnitX = 1;
    cropUnitY = 2 - frameMbsOnly;
  } else {
    const subW = chromaFormatIdc === 3 ? 1 : 2;
    const subH = chromaFormatIdc === 1 ? 2 : 1;
    cropUnitX = subW;
    cropUnitY = subH * (2 - frameMbsOnly);
  }
  const width = widthMbs * 16 - cropUnitX * (cropL + cropR);
  const height = (2 - frameMbsOnly) * heightMapUnits * 16 - cropUnitY * (cropT + cropB);
  return {
    profileIdc, constraints, levelIdc, chromaFormatIdc, bitDepthLuma, bitDepthChroma,
    width, height, sarWidth: sarWidth || 1, sarHeight: sarHeight || 1, fps,
  };
}

/** Lo slice è di tipo I/SI? (per stream senza IDR) */
export function isH264ISlice(nal) {
  try {
    const br = new BitReader(unescapeRbsp(nal.subarray(1), 16));
    br.ue(); // first_mb_in_slice
    const t = br.ue() % 5;
    return t === 2 || t === 4;
  } catch {
    return false;
  }
}

export function buildAvcC(spsList, ppsList) {
  const sps = spsList[0];
  const info = parseH264SPS(sps);
  const w = new ByteWriter(64);
  w.u8(1).u8(sps[1]).u8(sps[2]).u8(sps[3]).u8(0xff);
  w.u8(0xe0 | spsList.length);
  for (const s of spsList) w.u16(s.length).bytes(s);
  w.u8(ppsList.length);
  for (const p of ppsList) w.u16(p.length).bytes(p);
  if (![66, 77, 88].includes(info.profileIdc)) {
    w.u8(0xfc | (info.chromaFormatIdc & 3));
    w.u8(0xf8 | ((info.bitDepthLuma - 8) & 7));
    w.u8(0xf8 | ((info.bitDepthChroma - 8) & 7));
    w.u8(0);
  }
  return box('avcC', w.data());
}

export function videoSampleEntry({ fourcc = 'avc1', width, height, config, sarWidth = 1, sarHeight = 1 }) {
  const w = new ByteWriter(128);
  w.zeros(6).u16(1);
  w.u16(0).u16(0).zeros(12);
  w.u16(width).u16(height);
  w.u32(0x00480000).u32(0x00480000);
  w.u32(0).u16(1);
  w.zeros(32);
  w.u16(0x0018).u16(0xffff);
  w.bytes(config);
  if (sarWidth && sarHeight && sarWidth !== sarHeight) {
    const p = new ByteWriter(8).u32(sarWidth).u32(sarHeight).data();
    w.bytes(box('pasp', p));
  }
  return box(fourcc, w.data());
}

// ---------------------------------------------------------------- AAC / ADTS

export const AAC_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

export function parseADTSHeader(u8, o) {
  if (o + 7 > u8.length) return null;
  if (u8[o] !== 0xff || (u8[o + 1] & 0xf6) !== 0xf0) return null;
  const protectionAbsent = u8[o + 1] & 1;
  const profile = (u8[o + 2] >> 6) & 3;
  const srIdx = (u8[o + 2] >> 2) & 0xf;
  if (srIdx > 12) return null;
  const channels = ((u8[o + 2] & 1) << 2) | (u8[o + 3] >> 6);
  const frameLen = ((u8[o + 3] & 3) << 11) | (u8[o + 4] << 3) | (u8[o + 5] >> 5);
  const headerLen = protectionAbsent ? 7 : 9;
  if (frameLen <= headerLen) return null;
  return {
    objectType: profile + 1,
    srIdx,
    sampleRate: AAC_SAMPLE_RATES[srIdx],
    channels,
    frameLen,
    headerLen,
    rawBlocks: (u8[o + 6] & 3) + 1,
  };
}

export function aacConfig(objectType, srIdx, channels) {
  return new Uint8Array([(objectType << 3) | (srIdx >> 1), ((srIdx & 1) << 7) | ((channels & 0xf) << 3)]);
}

// ---------------------------------------------------------------- MPEG audio (MP3)

const MPA_BITRATES = {
  v1l1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  v1l2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  v1l3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  v2l1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  v2l23: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MPA_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

export function parseMpegAudioHeader(u8, o) {
  if (o + 4 > u8.length) return null;
  if (u8[o] !== 0xff || (u8[o + 1] & 0xe0) !== 0xe0) return null;
  const ver = (u8[o + 1] >> 3) & 3;
  const layerBits = (u8[o + 1] >> 1) & 3;
  if (ver === 1 || layerBits === 0) return null;
  const brIdx = u8[o + 2] >> 4;
  const srIdx = (u8[o + 2] >> 2) & 3;
  const pad = (u8[o + 2] >> 1) & 1;
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const layer = 4 - layerBits;
  const v1 = ver === 3;
  const table = v1 ? (layer === 1 ? MPA_BITRATES.v1l1 : layer === 2 ? MPA_BITRATES.v1l2 : MPA_BITRATES.v1l3)
    : (layer === 1 ? MPA_BITRATES.v2l1 : MPA_BITRATES.v2l23);
  const bitrate = table[brIdx] * 1000;
  const sampleRate = MPA_RATES[ver][srIdx];
  let samplesPerFrame;
  let frameLen;
  if (layer === 1) {
    samplesPerFrame = 384;
    frameLen = (Math.floor((12 * bitrate) / sampleRate) + pad) * 4;
  } else {
    samplesPerFrame = layer === 3 && !v1 ? 576 : 1152;
    frameLen = Math.floor(((samplesPerFrame / 8) * bitrate) / sampleRate) + pad;
  }
  if (frameLen < 4) return null;
  return { sampleRate, channels: (u8[o + 3] >> 6) === 3 ? 1 : 2, frameLen, samplesPerFrame, layer, mpeg1: v1, bitrate };
}

// ---------------------------------------------------------------- sample entry audio

function descriptor(tag, payload) {
  const len = payload.length;
  const w = new ByteWriter(len + 5);
  w.u8(tag);
  if (len < 0x80) w.u8(len);
  else w.u8(0x80 | ((len >> 21) & 0x7f)).u8(0x80 | ((len >> 14) & 0x7f)).u8(0x80 | ((len >> 7) & 0x7f)).u8(len & 0x7f);
  w.bytes(payload);
  return w.data();
}

export function esdsBox({ objectTypeIndication, decoderSpecificInfo = null, avgBitrate = 0, maxBitrate = 0 }) {
  const dcd = new ByteWriter(32);
  dcd.u8(objectTypeIndication).u8(0x15).u24(0).u32(maxBitrate).u32(avgBitrate);
  if (decoderSpecificInfo) dcd.bytes(descriptor(0x05, decoderSpecificInfo));
  const es = new ByteWriter(64);
  es.u16(0).u8(0);
  es.bytes(descriptor(0x04, dcd.data()));
  es.bytes(descriptor(0x06, new Uint8Array([0x02])));
  return fullBox('esds', 0, 0, descriptor(0x03, es.data()));
}

export function audioSampleEntry({ fourcc = 'mp4a', channels, sampleRate, esds }) {
  const w = new ByteWriter(64);
  w.zeros(6).u16(1);
  w.zeros(8);
  w.u16(channels || 2).u16(16).u16(0).u16(0);
  w.u32((sampleRate > 65535 ? 0 : sampleRate) * 65536);
  w.bytes(esds);
  return box(fourcc, w.data());
}
