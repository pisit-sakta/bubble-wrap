// Cutting a recording into parts on the device.
//
// Nothing here decodes audio. Each format is cut along its own seams — WAV by sample,
// MP3 and AAC by frame, MP4/M4A by the sample table in its index — so a part is the same
// audio the recorder wrote, and a three-hour file costs a few megabytes of memory to
// plan and one part's worth to cut. Reading goes through Blob.slice, which for a picked
// file means straight from disk.
//
// Two conversions do happen, both lossless as far as the model is concerned:
//   • MP4/M4A (and the audio track of an MP4 video) comes out as an .aac stream: the
//     same AAC frames with a 7-byte header each. A video's picture is left behind, which
//     turns a 1 GB screen recording into ~50 MB of sound.
//   • Plain PCM WAV comes out as 16 kHz mono 16-bit, which is what Gemini reduces audio
//     to on arrival anyway. An hour of CD-quality stereo drops from 635 MB to 115 MB.
// Anything else (OGG, FLAC, WebM, fragmented MP4, …) has no plan: analyzeAudio() returns
// null and the caller sends the file whole.

export interface Piece {
  blob: Blob;
  mime: string;
  ext: string;
  start: number;   // seconds, where the cut actually landed
  end: number;
}

export interface AudioPlan {
  kind: 'wav' | 'mp3' | 'aac' | 'mp4';
  duration: number;   // seconds
  bytesPerSecond: number;   // size of the parts this plan produces, for routes with a size ceiling
  cut(start: number, end: number, onProgress?: (fraction: number) => void): Promise<Piece>;
}

const ascii = (b: Uint8Array | DataView, at: number, n = 4): string => {
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(b instanceof DataView ? b.getUint8(at + i) : b[at + i]);
  return s;
};
const bytes = async (file: Blob, from: number, to: number) => new Uint8Array(await file.slice(from, Math.min(to, file.size)).arrayBuffer());

export async function analyzeAudio(file: Blob): Promise<AudioPlan | null> {
  try {
    if (file.size < 64) return null;
    const head = await bytes(file, 0, 16);
    if (ascii(head, 0) === 'RIFF' && ascii(head, 8) === 'WAVE') return await planWav(file);
    if (['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(ascii(head, 4))) return await planMp4(file);
    return await planFrames(file);
  } catch {
    return null;   // unreadable or unexpected layout: not an error, just "send it whole"
  }
}

// ───────────────────────────── WAV ─────────────────────────────

const SPEECH_RATE = 16000;

async function planWav(file: Blob): Promise<AudioPlan | null> {
  let pos = 12;
  let fmt: Uint8Array | null = null;
  let dataAt = -1;
  let dataLen = 0;
  for (let i = 0; i < 64 && pos + 8 <= file.size; i++) {
    const h = new DataView((await bytes(file, pos, pos + 8)).buffer);
    const id = ascii(h, 0);
    const size = h.getUint32(4, true);
    if (id === 'fmt ') fmt = await bytes(file, pos + 8, pos + 8 + Math.min(size, 64));
    if (id === 'data') { dataAt = pos + 8; dataLen = size; break; }
    pos += 8 + size + (size & 1);
  }
  if (!fmt || fmt.length < 16 || dataAt < 0) return null;
  // A recorder that streams, or that was cut off before it could go back and fill in the
  // length, leaves 0 or 0xFFFFFFFF there. The audio is still everything up to the end.
  if (dataLen === 0 || dataAt + dataLen > file.size) dataLen = file.size - dataAt;

  const f = new DataView(fmt.buffer, fmt.byteOffset, fmt.length);
  let format = f.getUint16(0, true);
  const channels = f.getUint16(2, true);
  const rate = f.getUint32(4, true);
  const byteRate = f.getUint32(8, true);
  const blockAlign = f.getUint16(12, true);
  if (format === 0xfffe && fmt.length >= 26) format = f.getUint16(24, true);   // "extensible": the real format is in the sub-type
  if (!channels || !rate || !blockAlign) return null;

  const bytesPer = blockAlign / channels;
  const pcm = (format === 1 && [1, 2, 3, 4].includes(bytesPer)) || (format === 3 && (bytesPer === 4 || bytesPer === 8));

  if (!pcm) {
    // A compressed WAV (ADPCM, µ-law, …): blocks are still self-contained, so cut on
    // block boundaries and keep the format description as it is. How long a block plays
    // comes from the format itself where it says; the header's bytes-per-second field
    // is only an average, and some writers get it wrong.
    let perBlock = 0;   // seconds
    if (format === 6 || format === 7) perBlock = 1 / rate;                                            // A-law, µ-law: one byte a sample
    else if ((format === 2 || format === 0x11) && fmt.length >= 20) perBlock = f.getUint16(18, true) / rate;   // ADPCM states its samples per block
    if (!perBlock && byteRate) perBlock = blockAlign / byteRate;
    if (!perBlock) return null;
    const blocks = Math.floor(dataLen / blockAlign);
    const at = (t: number) => Math.max(0, Math.min(blocks, Math.round(t / perBlock)));
    return {
      kind: 'wav',
      duration: blocks * perBlock,
      bytesPerSecond: blockAlign / perBlock,
      async cut(start, end) {
        const a = at(start), b = at(end);
        return { blob: new Blob([wavHeader(fmt!, (b - a) * blockAlign), file.slice(dataAt + a * blockAlign, dataAt + b * blockAlign)], { type: 'audio/wav' }), mime: 'audio/wav', ext: 'wav', start: a * perBlock, end: b * perBlock };
      },
    };
  }

  const frames = Math.floor(dataLen / blockAlign);
  const at = (t: number) => Math.max(0, Math.min(frames, Math.round(t * rate)));
  const outRate = Math.min(rate, SPEECH_RATE);
  // Only worth converting when it saves something real (a 16 kHz mono file is left alone).
  const convert = rate * blockAlign > outRate * 2 * 1.25;
  return {
    kind: 'wav',
    duration: frames / rate,
    bytesPerSecond: convert ? outRate * 2 : rate * blockAlign,
    async cut(start, end, onProgress) {
      const a = at(start), b = at(end);
      const span = { start: a / rate, end: b / rate, mime: 'audio/wav', ext: 'wav' };
      if (!convert) {
        return { ...span, blob: new Blob([wavHeader(fmt!, (b - a) * blockAlign), file.slice(dataAt + a * blockAlign, dataAt + b * blockAlign)], { type: 'audio/wav' }) };
      }
      const resampler = makeResampler(rate / outRate);
      const out: Int16Array[] = [];
      const step = Math.max(1, Math.floor((4 << 20) / blockAlign));   // ~4 MB of input at a time
      for (let p = a; p < b; p += step) {
        const buf = await file.slice(dataAt + p * blockAlign, dataAt + Math.min(b, p + step) * blockAlign).arrayBuffer();
        out.push(resampler.push(toMono(buf, channels, bytesPer, format === 3)));
        onProgress?.((Math.min(b, p + step) - a) / Math.max(1, b - a));
      }
      out.push(resampler.flush());
      const samples = out.reduce((n, c) => n + c.length, 0);
      return { ...span, blob: new Blob([pcm16Header(outRate, samples * 2), ...out.map(c => c.buffer as ArrayBuffer)], { type: 'audio/wav' }) };
    },
  };
}

function wavHeader(fmt: Uint8Array, dataBytes: number): ArrayBuffer {
  const pad = fmt.length & 1;
  const h = new DataView(new ArrayBuffer(12 + 8 + fmt.length + pad + 8));
  const put = (at: number, s: string) => { for (let i = 0; i < 4; i++) h.setUint8(at + i, s.charCodeAt(i)); };
  put(0, 'RIFF'); h.setUint32(4, Math.min(0xffffffff, h.byteLength - 8 + dataBytes), true); put(8, 'WAVE');
  put(12, 'fmt '); h.setUint32(16, fmt.length, true);
  new Uint8Array(h.buffer).set(fmt, 20);
  put(20 + fmt.length + pad, 'data'); h.setUint32(24 + fmt.length + pad, Math.min(0xffffffff, dataBytes), true);
  return h.buffer;
}

function pcm16Header(rate: number, dataBytes: number): ArrayBuffer {
  const fmt = new DataView(new ArrayBuffer(16));
  fmt.setUint16(0, 1, true); fmt.setUint16(2, 1, true); fmt.setUint32(4, rate, true);
  fmt.setUint32(8, rate * 2, true); fmt.setUint16(12, 2, true); fmt.setUint16(14, 16, true);
  return wavHeader(new Uint8Array(fmt.buffer), dataBytes);
}

// Interleaved PCM in any of the usual encodings → one channel of floats in [-1, 1).
function toMono(buf: ArrayBuffer, channels: number, bytesPer: number, float: boolean): Float32Array {
  const n = Math.floor(buf.byteLength / (channels * bytesPer));
  const out = new Float32Array(n);
  const total = n * channels;
  let read: (i: number) => number;
  if (float) {
    const v = bytesPer === 4 ? new Float32Array(buf, 0, total) : new Float64Array(buf, 0, total);
    read = i => { const x = v[i]; return x === x ? x : 0; };   // NaN (a damaged sample) counts as silence
  } else if (bytesPer === 2) {
    const v = new Int16Array(buf, 0, total); read = i => v[i] / 32768;
  } else if (bytesPer === 4) {
    const v = new Int32Array(buf, 0, total); read = i => v[i] / 2147483648;
  } else if (bytesPer === 1) {
    const v = new Uint8Array(buf, 0, total); read = i => (v[i] - 128) / 128;
  } else {
    const v = new Uint8Array(buf, 0, total * 3);
    read = i => (((v[i * 3] | (v[i * 3 + 1] << 8) | (v[i * 3 + 2] << 16)) << 8) >> 8) / 8388608;
  }
  for (let i = 0, k = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < channels; c++) s += read(k++);
    out[i] = s / channels;
  }
  return out;
}

const toInt16 = (x: Float32Array, n = x.length): Int16Array => {
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) { const v = Math.round(x[i] * 32767); out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v; }
  return out;
};

// Streaming sample-rate reduction: a windowed-sinc low-pass (so nothing above the new
// rate's range folds back as noise) evaluated at each output instant. `ratio` = in / out.
function makeResampler(ratio: number): { push(x: Float32Array): Int16Array; flush(): Int16Array } {
  if (ratio <= 1.0001) return { push: x => toInt16(x), flush: () => new Int16Array(0) };
  const half = Math.ceil(6 * ratio);      // filter reach each side, in input samples
  const taps = half * 2;
  const PHASES = 256;                     // sub-sample positions the filter is tabulated at
  const cutoff = 0.88 / ratio;            // just under the new upper limit
  const table = new Float32Array(PHASES * taps);
  for (let p = 0; p < PHASES; p++) {
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const t = (k - half + 1) - p / PHASES;   // distance from the output instant
      const u = t / half;
      const w = Math.abs(u) >= 1 ? 0 : 0.42 + 0.5 * Math.cos(Math.PI * u) + 0.08 * Math.cos(2 * Math.PI * u);
      const s = t === 0 ? 1 : Math.sin(Math.PI * cutoff * t) / (Math.PI * cutoff * t);
      sum += (table[p * taps + k] = s * w);
    }
    for (let k = 0; k < taps; k++) table[p * taps + k] /= sum;   // unity gain at every phase
  }
  let pending = new Float32Array(half);   // starts with silence before the first sample
  let base = -half;                        // input index of pending[0]
  let j = 0;                               // next output sample
  let fed = 0;                             // input samples seen
  const run = (limit: number): Int16Array => {
    const reach = Math.min(limit, base + pending.length - half);
    const out = new Float32Array(Math.max(0, Math.ceil((reach - j * ratio) / ratio)) + 2);
    let n = 0;
    for (;;) {
      const c = j * ratio;
      let i0 = Math.floor(c);
      let p = Math.round((c - i0) * PHASES);
      if (p === PHASES) { p = 0; i0++; }
      if (i0 + half >= base + pending.length || c >= limit) break;
      const from = i0 - half + 1 - base;
      const row = p * taps;
      let acc = 0;
      for (let k = 0; k < taps; k++) acc += pending[from + k] * table[row + k];
      out[n++] = acc;
      j++;
    }
    // Keep only what the next output still reaches back to.
    const keepFrom = Math.max(0, Math.floor(j * ratio) - half + 1 - base);
    pending = pending.slice(keepFrom);
    base += keepFrom;
    return toInt16(out, n);
  };
  return {
    push(x) {
      const merged = new Float32Array(pending.length + x.length);
      merged.set(pending); merged.set(x, pending.length);
      pending = merged;
      fed += x.length;
      return run(Infinity);
    },
    flush() {
      const merged = new Float32Array(pending.length + half + 1);   // silence after the last sample
      merged.set(pending);
      pending = merged;
      return run(fed);
    },
  };
}

// ──────────────────── MP3 and raw AAC (.aac): streams of frames ────────────────────

const MP3_RATES = [[11025, 12000, 8000], [], [22050, 24000, 16000], [44100, 48000, 32000]];   // by version code
const MP3_KBPS_V1 = [[], [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384], [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448]];   // by layer code
const MP3_KBPS_V2 = [[], [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256]];
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

interface FrameInfo { len: number; rate: number; samples: number; key: number }

// What is at `o`, if it is the start of a frame. `key` identifies the stream's fixed
// properties, so a look-alike byte pattern with a different key is not taken for one.
function mp3Frame(b: Uint8Array, o: number): FrameInfo | null {
  if (b[o] !== 0xff || (b[o + 1] & 0xe0) !== 0xe0) return null;
  const ver = (b[o + 1] >> 3) & 3, layer = (b[o + 1] >> 1) & 3;
  const bri = b[o + 2] >> 4, sri = (b[o + 2] >> 2) & 3, pad = (b[o + 2] >> 1) & 1;
  if (ver === 1 || layer === 0 || bri === 0 || bri === 15 || sri === 3) return null;
  const rate = MP3_RATES[ver][sri];
  const bps = (ver === 3 ? MP3_KBPS_V1 : MP3_KBPS_V2)[layer][bri] * 1000;
  const samples = layer === 3 ? 384 : layer === 1 && ver !== 3 ? 576 : 1152;
  const len = layer === 3 ? (Math.floor((12 * bps) / rate) + pad) * 4 : Math.floor(((samples / 8) * bps) / rate) + pad;
  return len < 24 ? null : { len, rate, samples, key: (ver << 4) | (layer << 2) | sri };
}
function adtsFrame(b: Uint8Array, o: number): FrameInfo | null {
  if (b[o] !== 0xff || (b[o + 1] & 0xf6) !== 0xf0) return null;
  const sfi = (b[o + 2] >> 2) & 15;
  const len = ((b[o + 3] & 3) << 11) | (b[o + 4] << 3) | (b[o + 5] >> 5);
  if (sfi >= AAC_RATES.length || len < 8) return null;
  return { len, rate: AAC_RATES[sfi], samples: 1024 * ((b[o + 6] & 3) + 1), key: 0x100 | (sfi << 3) | ((b[o + 1] >> 3) & 1) };
}

async function planFrames(file: Blob): Promise<AudioPlan | null> {
  // An ID3v2 tag (title, cover art) sits in front of the audio; its length is in its header.
  let pos = 0;
  const tag = await bytes(file, 0, 10);
  if (ascii(tag, 0, 3) === 'ID3') pos = 10 + (((tag[6] & 127) << 21) | ((tag[7] & 127) << 14) | ((tag[8] & 127) << 7) | (tag[9] & 127)) + (tag[5] & 0x10 ? 10 : 0);

  // Find where the stream starts: the first spot where three frames follow one another.
  // (Two bytes of random data can pass for a frame header; three in a chain cannot.)
  const probe = await bytes(file, pos, pos + (512 << 10));
  let parse: ((b: Uint8Array, o: number) => FrameInfo | null) | null = null;
  let first: FrameInfo | null = null;
  let o = 0;
  for (; o + 8 < probe.length && !first; o++) {
    for (const p of [mp3Frame, adtsFrame]) {
      const a = p(probe, o);
      if (!a || o + a.len + 8 > probe.length) continue;
      const b = p(probe, o + a.len);
      if (!b || b.key !== a.key || o + a.len + b.len + 8 > probe.length) continue;
      const c = p(probe, o + a.len + b.len);
      if (c && c.key === a.key) { parse = p; first = a; break; }
    }
    if (first) break;
  }
  if (!parse || !first) return null;
  pos += o;
  const mp3 = parse === mp3Frame;
  // An MP3's first frame is often not audio but a table of contents (Xing/Info/VBRI)
  // describing the whole file. In a part it would describe the wrong file: leave it out.
  if (mp3 && /Xing|Info|VBRI/.test(ascii(probe, o, Math.min(first.len, 200)))) pos += first.len;

  const need = mp3 ? 4 : 7;
  const key = first.key;
  let offsets = new Float64Array(1 << 15);
  let count = 0;
  let end = pos;
  let buf = new Uint8Array(0);
  let base = 0;
  let lost = 0;   // bytes skipped looking for the next frame after damage
  scan: while (pos + need <= file.size) {
    if (pos < base || pos + need > base + buf.length) {
      buf = await bytes(file, pos, pos + (4 << 20));
      base = pos;
      if (buf.length < need) break;
    }
    while (pos + need <= base + buf.length) {
      const fr = parse(buf, pos - base);
      if (!fr || fr.key !== key) {
        if (ascii(buf, pos - base, 3) === 'TAG') break scan;   // ID3v1 at the very end
        pos++;
        if (++lost > (8 << 20)) break scan;                   // not a stream we can follow
        continue;
      }
      if (pos + fr.len > file.size) break scan;               // last frame cut short
      if (count === offsets.length) { const grown = new Float64Array(count * 2); grown.set(offsets); offsets = grown; }
      offsets[count++] = pos;
      pos += fr.len;
      end = pos;
    }
  }
  if (count < 3) return null;
  const perFrame = first.samples / first.rate;
  const at = (t: number) => Math.max(0, Math.min(count, Math.round(t / perFrame)));
  const mime = mp3 ? 'audio/mp3' : 'audio/aac';
  return {
    kind: mp3 ? 'mp3' : 'aac',
    duration: count * perFrame,
    bytesPerSecond: (end - offsets[0]) / (count * perFrame),
    async cut(start, end_) {
      const a = at(start), b = at(end_);
      return { blob: file.slice(offsets[a], b >= count ? end : offsets[b], mime), mime, ext: mp3 ? 'mp3' : 'aac', start: a * perFrame, end: b * perFrame };
    },
  };
}

// ─────────────────────── MP4 / M4A / MOV with an AAC track ───────────────────────

interface Box { type: string; start: number; end: number }   // content range, header excluded

function* boxes(v: DataView, start: number, end: number): Generator<Box> {
  let p = start;
  while (p + 8 <= end) {
    let size = v.getUint32(p);
    let head = 8;
    if (size === 1) { if (p + 16 > end) return; size = v.getUint32(p + 8) * 2 ** 32 + v.getUint32(p + 12); head = 16; }
    else if (size === 0) size = end - p;
    if (size < head || p + size > end) return;
    yield { type: ascii(v, p + 4), start: p + head, end: p + size };
    p += size;
  }
}
const child = (v: DataView, parent: Box, type: string): Box | null => {
  for (const b of boxes(v, parent.start, parent.end)) if (b.type === type) return b;
  return null;
};

async function planMp4(file: Blob): Promise<AudioPlan | null> {
  // The index ("moov") is one top-level box, usually written after the audio itself.
  let pos = 0;
  let v: DataView | null = null;
  for (let i = 0; i < 1000 && pos + 8 <= file.size; i++) {
    const h = new DataView((await bytes(file, pos, pos + 16)).buffer);
    let size = h.getUint32(0);
    let head = 8;
    if (size === 1) { if (h.byteLength < 16) return null; size = h.getUint32(8) * 2 ** 32 + h.getUint32(12); head = 16; }
    else if (size === 0) size = file.size - pos;
    if (size < head) return null;
    const type = ascii(h, 4);
    if (type === 'moof') return null;   // fragmented file: no single index to cut by
    if (type === 'moov') {
      if (size > (512 << 20)) return null;
      v = new DataView((await bytes(file, pos + head, pos + size)).buffer);
      break;
    }
    pos += size;
  }
  if (!v) return null;

  for (const trak of boxes(v, 0, v.byteLength)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(v, trak, 'mdia');
    const hdlr = mdia && child(v, mdia, 'hdlr');
    if (!mdia || !hdlr || ascii(v, hdlr.start + 8) !== 'soun') continue;
    const mdhd = child(v, mdia, 'mdhd');
    const minf = child(v, mdia, 'minf');
    const stbl = minf && child(v, minf, 'stbl');
    if (!mdhd || !stbl) continue;
    const timescale = v.getUint32(mdhd.start + (v.getUint8(mdhd.start) === 1 ? 20 : 12));
    const stsd = child(v, stbl, 'stsd'), stts = child(v, stbl, 'stts'), stsc = child(v, stbl, 'stsc'), stsz = child(v, stbl, 'stsz');
    const stco = child(v, stbl, 'stco'), co64 = child(v, stbl, 'co64');
    if (!timescale || !stsd || !stts || !stsc || !stsz || !(stco || co64)) continue;
    if (ascii(v, stsd.start + 12) !== 'mp4a') continue;   // AAC lives in "mp4a" entries; ALAC, Opus, PCM do not
    const config = aacConfig(v, stsd);
    if (!config) continue;

    // Size of every sample (= one AAC frame)…
    const fixed = v.getUint32(stsz.start + 4);
    let n = v.getUint32(stsz.start + 8);
    if (!fixed && stsz.start + 12 + n * 4 > stsz.end) n = Math.floor((stsz.end - stsz.start - 12) / 4);
    const sizes = new Uint32Array(n);
    for (let i = 0; i < n; i++) sizes[i] = fixed || v.getUint32(stsz.start + 12 + i * 4);
    // …where each one is: samples are stored in runs ("chunks"); the file gives each
    // chunk's position and how many samples the chunks hold.
    const chunkBox = (stco || co64)!;
    const chunks = v.getUint32(chunkBox.start + 4);
    const chunkAt = (c: number) => (stco ? v!.getUint32(chunkBox.start + 8 + c * 4) : v!.getUint32(chunkBox.start + 8 + c * 8) * 2 ** 32 + v!.getUint32(chunkBox.start + 12 + c * 8));
    const offs = new Float64Array(n);
    const runs = v.getUint32(stsc.start + 4);
    let s = 0;
    for (let e = 0; e < runs && s < n; e++) {
      const firstChunk = v.getUint32(stsc.start + 8 + e * 12);
      const perChunk = v.getUint32(stsc.start + 12 + e * 12);
      const nextFirst = e + 1 < runs ? v.getUint32(stsc.start + 8 + (e + 1) * 12) : chunks + 1;
      for (let c = firstChunk; c < nextFirst && c <= chunks && s < n; c++) {
        let at = chunkAt(c - 1);
        for (let k = 0; k < perChunk && s < n; k++) { offs[s] = at; at += sizes[s]; s++; }
      }
    }
    n = s;
    while (n > 0 && offs[n - 1] + sizes[n - 1] > file.size) n--;   // a recording that was cut short
    // …and when each one plays.
    const times = new Float64Array(n + 1);
    const spans = v.getUint32(stts.start + 4);
    let i = 0;
    for (let e = 0; e < spans && i < n; e++) {
      const cnt = v.getUint32(stts.start + 8 + e * 8), delta = v.getUint32(stts.start + 12 + e * 8);
      for (let k = 0; k < cnt && i < n; k++, i++) times[i + 1] = times[i] + delta;
    }
    for (; i < n; i++) times[i + 1] = times[i] + 1024;
    if (n < 3) continue;

    const at = (t: number) => {   // first sample starting at or after t
      const want = t * timescale;
      let lo = 0, hi = n;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (times[mid] < want - 0.5) lo = mid + 1; else hi = mid; }
      return lo;
    };
    const { profile, sfi, chan } = config;
    return {
      kind: 'mp4',
      duration: times[n] / timescale,
      bytesPerSecond: (sizes.subarray(0, n).reduce((sum, x) => sum + x + 7, 0)) / (times[n] / timescale),
      async cut(start, end, onProgress) {
        const a = at(start), b = Math.max(a, at(end));
        let total = 0;
        for (let k = a; k < b; k++) if (sizes[k]) total += sizes[k] + 7;
        const out = new Uint8Array(total);
        let w = 0;
        for (let k = a; k < b;) {
          // Read neighbouring samples in one go. In an audio file that is everything; in
          // a video, sound is stored in short runs between the picture data.
          const from = offs[k];
          let m = k + 1;
          while (m < b && offs[m] >= offs[m - 1] && offs[m] - (offs[m - 1] + sizes[m - 1]) <= (256 << 10) && offs[m] + sizes[m] - from <= (8 << 20)) m++;
          const data = await bytes(file, from, offs[m - 1] + sizes[m - 1]);
          for (; k < m; k++) {
            const len = sizes[k] + 7;
            if (!sizes[k]) continue;
            if (len > 8191) throw new Error('frame too large for an AAC stream');
            out[w] = 0xff; out[w + 1] = 0xf1;
            out[w + 2] = (profile << 6) | (sfi << 2) | (chan >> 2);
            out[w + 3] = ((chan & 3) << 6) | (len >> 11);
            out[w + 4] = (len >> 3) & 0xff;
            out[w + 5] = ((len & 7) << 5) | 0x1f;
            out[w + 6] = 0xfc;
            out.set(data.subarray(offs[k] - from, offs[k] - from + sizes[k]), w + 7);
            w += len;
          }
          onProgress?.((k - a) / Math.max(1, b - a));
        }
        return { blob: new Blob([out.buffer as ArrayBuffer], { type: 'audio/aac' }), mime: 'audio/aac', ext: 'aac', start: times[a] / timescale, end: times[b] / timescale };
      },
    };
  }
  return null;
}

// The decoder settings an .aac stream repeats in every frame header: which flavour of
// AAC, the sample rate and the channel layout. In an MP4 they are stored once, inside
// an "esds" box (in a QuickTime file, one level further down — hence the search).
function aacConfig(v: DataView, stsd: Box): { profile: number; sfi: number; chan: number } | null {
  let q = -1;
  for (let p = stsd.start + 16; p + 4 <= stsd.end; p++) {
    if (v.getUint32(p) === 0x65736473) { q = p; break; }   // "esds"
  }
  if (q < 0) return null;
  let p = q + 8;
  const len = () => { let n = 0; for (let i = 0; i < 4; i++) { const b = v.getUint8(p++); n = (n << 7) | (b & 127); if (!(b & 128)) break; } return n; };
  if (v.getUint8(p++) !== 3) return null;
  len(); p += 2;
  const flags = v.getUint8(p++);
  if (flags & 0x80) p += 2;
  if (flags & 0x40) p += 1 + v.getUint8(p);
  if (flags & 0x20) p += 2;
  if (v.getUint8(p++) !== 4) return null;
  len();
  const codec = v.getUint8(p);
  p += 13;
  if (![0x40, 0x66, 0x67, 0x68].includes(codec)) return null;   // some AAC; anything else in an mp4a entry is MP3 or exotic
  if (v.getUint8(p++) !== 5) return null;
  const size = len();
  if (size < 2 || p + size > stsd.end) return null;
  let bit = 0;
  const read = (n: number) => { let x = 0; for (let i = 0; i < n; i++, bit++) x = (x << 1) | ((v.getUint8(p + (bit >> 3)) >> (7 - (bit & 7))) & 1); return x; };
  const objectType = () => { const t = read(5); return t === 31 ? 32 + read(6) : t; };
  let type = objectType();
  let sfi = read(4);
  if (sfi === 15) sfi = AAC_RATES.indexOf(read(24));
  const chan = read(4);
  if ((type === 5 || type === 29) && bit + 9 <= size * 8) {   // HE-AAC: the plain AAC underneath is what the stream header names
    if (read(4) === 15) read(24);
    type = objectType();
  }
  if (type < 1 || type > 4 || sfi < 0 || sfi >= AAC_RATES.length || chan < 1 || chan > 7) return null;
  return { profile: type - 1, sfi, chan };
}

// ───────────────────────── Where to cut: in a pause ─────────────────────────

// A cut at exactly 30:00 lands mid-word as often as not. Listen to the stretch around
// the mark and move the cut to its quietest moment. This is the one place audio is
// decoded — forty seconds of it, by the browser — and if that fails for any reason the
// cut simply stays where it was.
export async function quietMoment(plan: AudioPlan, t: number, radius = 20): Promise<number> {
  const Ctx = (globalThis as any).OfflineAudioContext || (globalThis as any).webkitOfflineAudioContext;
  if (!Ctx) return t;
  try {
    const piece = await plan.cut(Math.max(0, t - radius), Math.min(plan.duration, t + radius));
    const data = await piece.blob.arrayBuffer();
    let ctx: OfflineAudioContext;
    try { ctx = new Ctx(1, 1, SPEECH_RATE); } catch { ctx = new Ctx(1, 1, 44100); }   // older Safari refuses low rates
    const audio: AudioBuffer = await Promise.race([
      new Promise<AudioBuffer>((resolve, reject) => { const p = ctx.decodeAudioData(data, resolve, reject); if (p && p.catch) p.catch(reject); }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000)),
    ]);
    const channels: Float32Array[] = [];
    for (let c = 0; c < audio.numberOfChannels; c++) channels.push(audio.getChannelData(c));
    const spot = quietestSpot(channels, audio.sampleRate, t - piece.start);
    return spot == null ? t : piece.start + spot;
  } catch {
    return t;
  }
}

// Centre (in seconds) of the quietest 0.4 s in the samples; nearer `prefer` wins a tie.
export function quietestSpot(channels: Float32Array[], rate: number, prefer: number): number | null {
  const hop = Math.round(rate * 0.05);
  const hops = Math.floor(channels[0].length / hop);
  const WIN = 8, EDGE = 10;   // 0.4 s window; ignore the first and last half second (decoder warm-up)
  if (hops < WIN + 2 * EDGE) return null;
  const energy = new Float64Array(hops);
  for (const x of channels) {
    for (let h = 0; h < hops; h++) {
      let e = 0;
      for (let i = h * hop, end = i + hop; i < end; i++) e += x[i] * x[i];
      energy[h] += e;
    }
  }
  const span = (hops * hop) / rate;
  let best = -1, bestScore = Infinity, sum = 0;
  for (let h = EDGE; h < EDGE + WIN; h++) sum += energy[h];
  for (let h = EDGE; h + WIN <= hops - EDGE; h++) {
    const centre = ((h + WIN / 2) * hop) / rate;
    const score = (sum + 1e-9) * (1 + Math.abs(centre - prefer) / span);
    if (score < bestScore) { bestScore = score; best = centre; }
    sum += energy[h + WIN] - energy[h];
  }
  return best < 0 ? null : best;
}
