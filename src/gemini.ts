// Gemini mode: talks straight to Google's Gemini API with the user's own key, or to
// OpenRouter. Built for one job the hosted apps do badly — very long output, e.g. the
// full transcript of a multi-hour meeting:
//   • recordings are uploaded through Google's Files API (up to 2 GB), not inlined;
//   • every request asks for the model's full output allowance;
//   • when a reply still hits that ceiling, the next request picks up exactly where it
//     stopped, and the pieces are stitched into one message. Repeat until finished.
import type { Settings, Message, Attachment, TranscriptJob } from './types';
import type { StreamCallbacks, StopInfo } from './api';
import { splitDataUrl, sniffBase64 } from './image';
import { getBlob, getKv, setKv } from './db';

export interface GeminiModel { id: string; out?: number }   // out = output token limit, when known

export interface GeminiCallbacks extends StreamCallbacks {
  // A line of progress to show in the reply while nothing is streaming yet ('' clears it).
  onStatus?: (status: string) => void;
  // Transcription mode builds its reply out of parts, so it sets the whole text at once
  // (onText only appends) and hands over the job's state to keep with the reply.
  onReplace?: (text: string) => void;
  onJob?: (jobs: TranscriptJob[], save: boolean) => void;
}

// How many times one reply may be extended. At ~65k tokens a piece this is millions of
// tokens of output — a bound against a model that never stops, not a practical limit.
const MAX_ROUNDS = 40;
const CONTINUE_PROMPT =
  'Your previous message was cut off by the output length limit. Continue it from the exact ' +
  'character where it stopped — mid-sentence or mid-word if that is where it ended. Do not ' +
  'repeat anything already written, do not restart, and add no preamble, apology or summary. ' +
  'Keep the same format. Output only the continuation.';

const FILE_TTL = 46 * 60 * 60 * 1000;         // Google keeps an upload 48 h; re-upload a little early
const FILES_API_MAX = 2 * 1024 * 1024 * 1024;
// OpenRouter has no upload API: the recording rides inside the JSON request as base64,
// which a phone has to build in memory. Past this it is the wrong tool for the job.
const OPENROUTER_INLINE_MAX = 40 * 1024 * 1024;
// What transcription aims a part at on that route. OpenRouter publishes no figure for
// audio in a chat request; 25 MB is the one that recurs in its audio documentation, and a
// request is a third bigger than the audio in it (base64). 18 MB of audio stays under.
export const INLINE_PART_BYTES = 18 * 1024 * 1024;
const INLINE_IMAGE_BUDGET = 14 * 1024 * 1024; // Google caps a request body at 20 MB

const trimUrl = (u: string) => (u || '').trim().replace(/\/+$/, '');
const keyTag = (key: string) => key.slice(-6);
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;

export function geminiReady(s: Settings): boolean {
  return s.gemini_source === 'openrouter'
    ? !!(s.openrouter_url && s.openrouter_api_key)
    : !!(s.gemini_url && s.gemini_api_key);
}
export function activeGeminiModel(s: Settings): string {
  // ":batch" is OpenRouter's half-price queue — same model, answer within a day. A live
  // request needs the ordinary one.
  return (s.gemini_source === 'openrouter' ? s.openrouter_model : s.gemini_model).replace(/:batch$/, '');
}

// More than this route can carry in one request. Transcription answers it by cutting
// the part in two; anywhere else it is reported as it is.
export class TooLarge extends Error {}

export interface GeminiOptions {
  // Full 5-tier effort matching Settings.thinking_effort ('off' = fastest / minimal, no thoughts block).
  thinking?: Settings['thinking_effort'];
  // Enable live Google Search grounding (Google API) or web search plugin (OpenRouter).
  webSearch?: boolean;
}

// ── Thinking effort ──
// Gemini models spell reasoning depth differently across generations:
//   • Gemini 4 Neon & Hydrogen: LOW, MEDIUM, HIGH (default), XHIGH
//   • Gemini 4 Carbon & Argon, Gemini 3.8 Flash: LOW, MEDIUM (default), HIGH
//   • Gemini 3.6 / 3.5 Flash(-Lite): MINIMAL, LOW, MEDIUM, HIGH
//   • Gemini 2.5 line: integer thinkingBudget (0 = off, -1 = dynamic, up to 32768)
// For any chosen effort tier we build an ordered fallback ladder and remember the first
// rung each model accepts for the rest of the session — zero stale model tables, and
// zero wasted retries where known model families have documented floors/ceilings.
type ThinkingRung = Record<string, unknown> | null;

function buildThinkingRungs(
  effort: Settings['thinking_effort'] | undefined,
  model: string,
  viaOpenRouter: boolean,
): ThinkingRung[] {
  if (!effort) return [null];
  if (viaOpenRouter) {
    if (effort === 'off') return [{ effort: 'minimal', exclude: true }, { effort: 'low', exclude: true }, null];
    if (effort === 'low') return [{ effort: 'low' }, null];
    if (effort === 'medium') return [{ effort: 'medium' }, { effort: 'low' }, null];
    if (effort === 'high') return [{ effort: 'high' }, null];
    return [{ effort: 'xhigh' }, { effort: 'high' }, null];
  }
  const isGem4Or38 = /gemini-(4|3\.8)/i.test(model);
  const capsAtHigh = /gemini-4-(carbon|argon)|gemini-3\./i.test(model);
  if (effort === 'off') {
    // Gemini 4 and 3.8 reject MINIMAL and thinkingBudget: 0 — LOW is their fastest mode.
    return isGem4Or38
      ? [{ thinkingLevel: 'LOW' }, null]
      : [{ thinkingLevel: 'MINIMAL' }, { thinkingBudget: 0 }, { thinkingLevel: 'LOW' }, null];
  }
  if (effort === 'low') {
    return [{ thinkingLevel: 'LOW' }, { thinkingBudget: 2048 }, null];
  }
  if (effort === 'medium') {
    return [{ thinkingLevel: 'MEDIUM' }, { thinkingLevel: 'LOW' }, { thinkingBudget: 8192 }, { thinkingBudget: -1 }, null];
  }
  if (effort === 'high') {
    return [{ thinkingLevel: 'HIGH' }, { thinkingBudget: 24576 }, { thinkingBudget: -1 }, null];
  }
  // 'max' (Ultra)
  return capsAtHigh
    ? [{ thinkingLevel: 'HIGH' }, { thinkingBudget: 32768 }, { thinkingBudget: 24576 }, { thinkingBudget: -1 }, null]
    : [{ thinkingLevel: 'XHIGH' }, { thinkingLevel: 'HIGH' }, { thinkingBudget: 32768 }, { thinkingBudget: 24576 }, { thinkingBudget: -1 }, null];
}
const acceptedRung = new Map<string, number>();

// Errors worth trying again: the connection dropped, or the service said "busy".
class Retryable extends Error {}
const isAbort = (e: unknown) => (e as Error)?.name === 'AbortError';
const isRetryable = (e: unknown) => e instanceof Retryable || (e instanceof TypeError && !isAbort(e));   // fetch reports network failures as TypeError
const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const BACKOFF = [2, 5, 10, 20, 30];   // seconds

function sleep(seconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const t = setTimeout(resolve, seconds * 1000);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
  });
}

// fetch that rides out a busy service or a dropped connection: waits, says so, tries again.
async function sturdyFetch(what: string, make: () => Promise<Response>, cb: GeminiCallbacks, signal?: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let problem: string;
    let wait = BACKOFF[Math.min(attempt, BACKOFF.length - 1)];
    try {
      const resp = await make();
      if (resp.ok || !RETRY_STATUS.has(resp.status)) return resp;
      if (attempt >= BACKOFF.length) return resp;   // out of patience: let the caller report it
      problem = `the service is busy (HTTP ${resp.status})`;
      if (resp.status === 429) {
        // A rate limit says when it lifts ("retry in 34s"). Waiting exactly that long
        // beats guessing — and matters when a recording goes up part after part on a
        // key with a per-minute allowance. A wait measured in hours is a daily quota:
        // no point holding on, report it and let the job be resumed later.
        const told = await retryAfter(resp);
        if (told > 150) return resp;
        if (told) wait = Math.max(wait, Math.ceil(told) + 1);
        problem = 'rate limit reached';
      }
      resp.body?.cancel().catch(() => {});
    } catch (e) {
      if (isAbort(e) || !(e instanceof TypeError) || attempt >= BACKOFF.length) throw e;
      problem = 'connection lost';
    }
    cb.onStatus?.(`↻ ${what}: ${problem} — trying again in ${wait}s…`);
    await sleep(wait, signal);
  }
}

// Seconds a 429 asks to wait, from wherever it says so; 0 when it doesn't.
async function retryAfter(resp: Response): Promise<number> {
  const header = Number(resp.headers.get('retry-after'));
  if (header > 0) return header;
  const raw = await resp.clone().text().catch(() => '');
  const m = /"retryDelay"\s*:\s*"([\d.]+)s"/.exec(raw) || /retry in ([\d.]+)\s*s/i.exec(raw);
  return m ? Number(m[1]) || 0 : 0;
}

async function failure(resp: Response, what: string): Promise<Error> {
  const raw = await resp.text().catch(() => '');
  let msg = raw.slice(0, 400);
  try { const j = JSON.parse(raw); msg = j?.error?.message || j?.[0]?.error?.message || msg; } catch { /* not JSON */ }
  return new Error(`${what} failed (HTTP ${resp.status})${msg ? `: ${msg}` : ''}`);
}

// ── Model list, live from whichever service the key belongs to ──
const cacheKey = (s: Settings) => (s.gemini_source === 'openrouter' ? 'openrouterModels' : 'geminiModels');
export async function cachedGeminiModels(s: Settings): Promise<GeminiModel[]> {
  return (await getKv<GeminiModel[]>(cacheKey(s))) || [];
}

export async function fetchGeminiModels(s: Settings): Promise<GeminiModel[]> {
  let models: GeminiModel[];
  if (s.gemini_source === 'openrouter') {
    const resp = await fetch(`${trimUrl(s.openrouter_url)}/models`);
    if (!resp.ok) throw await failure(resp, 'Loading the model list');
    const json: any = await resp.json();
    models = (json?.data || [])
      .filter((m: any) => typeof m?.id === 'string' && m.id.startsWith('google/gemini') && !/:batch$/.test(m.id))
      .map((m: any) => ({ id: m.id, out: m.top_provider?.max_completion_tokens || undefined }));
  } else {
    const resp = await fetch(`${trimUrl(s.gemini_url)}/models?pageSize=1000`, { headers: { 'x-goog-api-key': s.gemini_api_key.trim() } });
    if (!resp.ok) throw await failure(resp, 'Loading the model list');
    const json: any = await resp.json();
    models = (json?.models || [])
      .filter((m: any) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m: any) => ({ id: String(m.name || '').replace(/^models\//, ''), out: m.outputTokenLimit || undefined }))
      // Chat models only: no speech, image-generation, embedding or live-session variants.
      .filter((m: GeminiModel) => /^gemini/.test(m.id) && !/tts|image|embedding|live|native-audio|robotics|computer-use/.test(m.id));
  }
  // Newest first: version numbers sort higher, and names are otherwise alphabetical.
  models.sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
  if (models.length) await setKv(cacheKey(s), models);
  return models;
}

// ── Recordings ──
const AUDIO_FORMAT: Record<string, string> = {
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/mp4': 'm4a', 'audio/m4a': 'm4a',
  'audio/aac': 'aac', 'audio/ogg': 'ogg', 'audio/opus': 'ogg', 'audio/flac': 'flac', 'audio/aiff': 'aiff', 'audio/webm': 'webm',
};

async function waitUntilUsable(base: string, key: string, file: any, a: Attachment, cb: GeminiCallbacks, signal?: AbortSignal): Promise<any> {
  // Audio is ready at once; video is processed first and can't be referenced until then.
  for (let i = 0; file?.state === 'PROCESSING'; i++) {
    if (i > 300) throw new Error(`Google is still processing "${a.name}" after 10 minutes — try sending again shortly.`);
    cb.onStatus?.(`⏳ Google is processing ${a.name}…`);
    await sleep(2, signal);
    const resp = await sturdyFetch(`Checking ${a.name}`, () => fetch(`${base}/${file.name}`, { headers: { 'x-goog-api-key': key }, signal }), cb, signal);
    if (!resp.ok) throw await failure(resp, `Checking "${a.name}"`);
    file = await resp.json();
  }
  if (file?.state === 'FAILED') throw new Error(`Google could not process "${a.name}"${file.error?.message ? `: ${file.error.message}` : ''}.`);
  if (!file?.uri) throw new Error(`Uploading "${a.name}" returned no file address.`);
  return file;
}

// Sent in pieces, so a dropped connection costs one piece rather than the whole file,
// and so there is real progress to show. 8 MB is the unit Google's own clients use.
const UPLOAD_CHUNK = 8 * 1024 * 1024;

async function uploadToGoogle(s: Settings, a: Attachment, blob: Blob, cb: GeminiCallbacks, signal?: AbortSignal): Promise<void> {
  const base = trimUrl(s.gemini_url);
  const key = s.gemini_api_key.trim();
  const u = new URL(base);
  const uploadUrl = `${u.origin}/upload${u.pathname}/files`;
  const meta = JSON.stringify({ file: { displayName: a.name.slice(0, 200) } });
  const progress = (done: number) => cb.onStatus?.(`⬆ Uploading ${a.name} — ${blob.size > UPLOAD_CHUNK ? `${Math.floor((done / blob.size) * 100)}% of ` : ''}${mb(blob.size)}…`);

  // Resumable protocol, as Google documents it: announce the file, get a one-off upload
  // address back in a response header, send the bytes there.
  const openSession = async (): Promise<string | null> => {
    const start = await sturdyFetch(`Uploading ${a.name}`, () => fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'x-goog-api-key': key,
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(blob.size),
        'X-Goog-Upload-Header-Content-Type': googleMime(a.mime),
        'Content-Type': 'application/json',
      },
      body: meta,
      signal,
    }), cb, signal);
    if (!start.ok) throw await failure(start, `Uploading "${a.name}"`);
    return start.headers.get('x-goog-upload-url');
  };

  // Piece by piece. A failed piece is retried; before each retry the server is asked how
  // much it actually has, because a piece can arrive even though its reply never did.
  const inPieces = async (session: string): Promise<Response> => {
    let offset = 0;
    let fails = 0;
    for (;;) {
      const end = Math.min(offset + UPLOAD_CHUNK, blob.size);
      const last = end === blob.size;
      progress(offset);
      try {
        const r = await fetch(session, {
          method: 'POST',
          headers: { 'X-Goog-Upload-Offset': String(offset), 'X-Goog-Upload-Command': last ? 'upload, finalize' : 'upload' },
          body: blob.slice(offset, end),
          signal,
        });
        if (RETRY_STATUS.has(r.status)) throw new Retryable(`HTTP ${r.status}`);
        if (!r.ok) {
          // Usually "wrong offset": the piece before DID arrive, only its reply was lost
          // (browsers quietly resend in that case, and the server rejects the duplicate).
          // Ask where the server is and carry on from there; a real refusal has no answer
          // to give and falls through.
          const at = await whereIsIt(session);
          if (at === null || at === offset || fails >= BACKOFF.length) throw await failure(r, `Uploading "${a.name}"`);
          r.body?.cancel().catch(() => {});
          fails++;
          offset = at;
          continue;
        }
        if (last) return r;
        offset = end;
        fails = 0;
      } catch (e) {
        if (!isRetryable(e) || fails >= BACKOFF.length) throw e;
        cb.onStatus?.(`↻ Uploading ${a.name}: connection lost at ${Math.floor((offset / blob.size) * 100)}% — resuming in ${BACKOFF[fails]}s…`);
        await sleep(BACKOFF[fails++], signal);
        const at = await whereIsIt(session);
        if (at !== null) offset = at;
      }
    }
  };
  // How many bytes the server holds for this upload; null when it won't (or can't) say.
  const whereIsIt = async (session: string): Promise<number | null> => {
    const q = await fetch(session, { method: 'POST', headers: { 'X-Goog-Upload-Command': 'query' }, signal }).catch((e) => { if (isAbort(e)) throw e; return null; });
    q?.body?.cancel().catch(() => {});
    if (q?.headers.get('x-goog-upload-status') === 'final') return null;   // finished, confirmation lost → caller starts over
    const got = q?.headers.get('x-goog-upload-size-received');
    return got != null && got !== '' && Number.isFinite(Number(got)) ? Math.min(Number(got), blob.size) : null;
  };

  const whole = (session: string) => sturdyFetch(`Uploading ${a.name}`, () => fetch(session, {
    method: 'POST',
    headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
    body: blob,
    signal,
  }), cb, signal);

  // The address wasn't readable from the page (a browser only sees response headers the
  // server chooses to expose). Same upload as one self-contained request.
  const multipart = () => {
    const boundary = `bubble${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${googleMime(a.mime)}\r\n\r\n`,
      blob,
      `\r\n--${boundary}--`,
    ]);
    return sturdyFetch(`Uploading ${a.name}`, () => fetch(`${uploadUrl}?uploadType=multipart`, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'X-Goog-Upload-Protocol': 'multipart', 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
      signal,
    }), cb, signal);
  };

  progress(0);
  let resp: Response;
  let session = await openSession();
  if (!session) {
    resp = await multipart();
  } else if (blob.size <= UPLOAD_CHUNK) {
    resp = await whole(session);
  } else {
    try {
      resp = await inPieces(session);
    } catch (e) {
      if (isAbort(e)) throw e;
      // Piecewise didn't work out (retries exhausted, or the server disliked it). One
      // more go the plain way, from the top, before giving up on the file.
      cb.onStatus?.(`↻ Uploading ${a.name}: starting over in one piece…`);
      session = await openSession();
      resp = session ? await whole(session) : await multipart();
    }
  }
  if (!resp.ok) throw await failure(resp, `Uploading "${a.name}"`);
  const file = await waitUntilUsable(base, key, (await resp.json())?.file, a, cb, signal);
  a.fileUri = file.uri;
  a.fileExpires = (Date.parse(file.expirationTime) || Date.now() + 48 * 60 * 60 * 1000) - (48 * 60 * 60 * 1000 - FILE_TTL);
  a.fileKeyTag = keyTag(key);
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => { const s = String(r.result); resolve(s.slice(s.indexOf(',') + 1)); };
    r.onerror = () => reject(r.error || new Error('could not read the file'));
    r.readAsDataURL(blob);
  });
}

// ── Request building ──
// One pass over the chat → provider-neutral parts, so both wire formats agree on what
// is sent and what is replaced by a note.
type Part =
  | { t: 'text'; text: string }
  | { t: 'inline'; mime: string; b64: string; name: string }
  | { t: 'media'; a: Attachment; blob?: Blob };
interface Turn { role: 'user' | 'model'; parts: Part[] }

// The type names Google's documentation lists, where they differ from the standard ones.
const googleMime = (mime: string) => (mime === 'audio/mpeg' ? 'audio/mp3' : mime);

async function gatherTurns(messages: Message[]): Promise<Turn[]> {
  const turns: Turn[] = [];
  let imageBytes = 0;
  // A recording that has been transcribed is in the conversation as text. Sending its
  // audio again with every follow-up question would re-upload hours of sound for nothing.
  const transcribed = new Set(messages.flatMap(m => (m.transcripts || []).filter(j => j.parts.some(p => p.done)).map(j => j.attachmentId)));
  // Newest first, so when images outgrow one request it is the oldest that are left out.
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'system') continue;
    const parts: Part[] = [];
    const notes: string[] = [];
    for (const a of m.attachments || []) {
      if (a.kind === 'media' && transcribed.has(a.id)) {
        notes.push(`[recording "${a.name}"${a.duration ? ` (${Math.round(a.duration / 60)} min)` : ''} is not attached again: its transcript is the reply that follows]`);
      } else if (a.kind === 'media') {
        const usable = !!a.fileUri && (a.fileExpires || 0) > Date.now();
        const blob = await getBlob(a.id).catch(() => undefined);
        if (blob || usable) parts.push({ t: 'media', a, blob });
        else notes.push(`[recording "${a.name}" is no longer stored on this device and its upload has expired, so it is not attached]`);
      } else if (a.kind === 'image' || (a.kind === 'pdf' && a.dataUrl)) {
        const d = a.unreadable ? null : splitDataUrl(a.dataUrl);
        const mime = a.kind === 'pdf' ? 'application/pdf' : d && sniffBase64(d.b64);
        if (d && mime && imageBytes + d.b64.length <= INLINE_IMAGE_BUDGET) {
          imageBytes += d.b64.length;
          parts.push({ t: 'inline', mime, b64: d.b64, name: a.name });
        } else if (a.kind === 'pdf' && a.text) {
          notes.push(`<attached_file name="${a.name}" type="application/pdf">\n${a.text}\n</attached_file>`);
        } else {
          notes.push(`[attached file "${a.name}" is not included: ${d && mime ? 'this conversation holds more than fits in one request' : 'it could not be read'}]`);
        }
      } else {
        notes.push(`<attached_file name="${a.name}" type="${a.mime}">\n${a.text || ''}\n</attached_file>`);
      }
    }
    const text = [...notes, m.content || ''].filter(Boolean).join('\n\n');
    if (text) parts.push({ t: 'text', text });
    if (!parts.length) parts.push({ t: 'text', text: '…' });
    turns.unshift({ role: m.role === 'assistant' ? 'model' : 'user', parts });
  }
  return turns;
}

const BLOCK_REASONS = /SAFETY|RECITATION|PROHIBITED|BLOCKLIST|SPII|LANGUAGE|IMAGE_|OTHER|content_filter/;

export async function streamGemini(
  settings: Settings,
  messages: Message[],
  systemPrompt: string,
  cb: GeminiCallbacks,
  signal?: AbortSignal,
  opts: GeminiOptions = {},
): Promise<void> {
  const viaOpenRouter = settings.gemini_source === 'openrouter';
  const model = activeGeminiModel(settings);
  const effort = opts.thinking;
  const showThoughts = !!effort && effort !== 'off' && settings.show_thoughts !== false;
  const rungs = buildThinkingRungs(effort, model, viaOpenRouter);
  const rungKey = `${viaOpenRouter ? 'or' : 'g'}:${model}:${effort || 'auto'}`;
  let rung = !effort ? -1 : (acceptedRung.get(rungKey) ?? 0);
  let steppedDown = false;
  const thinking = () => (rung >= 0 && rung < rungs.length ? rungs[rung] : null);
  let useWebSearch = !!opts.webSearch;
  // Deep thinking can mean minutes before the first word. Don't mistake it for a dead line.
  const idleMinutes = effort === 'max' || effort === 'high' ? 12 : 5;
  let allText = '';
  let allThinking = '';
  const sources: { url: string; title?: string }[] = [];
  const seenUrls = new Set<string>();
  const queries: string[] = [];
  const seenQueries = new Set<string>();
  const addSource = (url?: string, title?: string) => {
    if (!url || seenUrls.has(url)) return;
    seenUrls.add(url);
    sources.push({ url, title });
  };
  const addQuery = (q?: string) => {
    const clean = (q || '').trim();
    if (!clean || seenQueries.has(clean)) return;
    seenQueries.add(clean);
    queries.push(clean);
    cb.onSearch?.(clean);
  };
  let stop: StopInfo | undefined;

  try {
    const turns = await gatherTurns(messages);
    const outLimit = (await cachedGeminiModels(settings)).find(m => m.id === model)?.out;
    // OpenRouter reserves credit for the largest reply a request allows, and refuses the
    // request (402) if the key can't cover that — so asking for a model's theoretical
    // maximum, which can be most of a million tokens, fails on any key with a modest
    // balance or spending limit. 64k is plenty for one part; a reply that needs more is
    // continued in a further request anyway.
    let orMax = Math.min(outLimit || 65536, 65536);

    // OpenRouter carries recordings inside the request itself: check they can go.
    if (viaOpenRouter) {
      for (const turn of turns) {
        for (const p of turn.parts) {
          if (p.t !== 'media') continue;
          if (!p.blob) throw new Error(`"${p.a.name}" is no longer stored on this device — attach it again.`);
          if (p.blob.size > OPENROUTER_INLINE_MAX) {
            throw new TooLarge(`"${p.a.name}" is ${mb(p.blob.size)}. OpenRouter has no file upload, so recordings over ${mb(OPENROUTER_INLINE_MAX)} need a Google API key (Settings → Gemini → Source: Google) — that route takes files up to 2 GB.`);
          }
        }
      }
    }

    // The two wire formats.
    let url: string;
    let headers: Record<string, string>;
    let makeBody: (extra: Turn[]) => any;
    if (viaOpenRouter) {
      url = `${trimUrl(settings.openrouter_url)}/chat/completions`;
      headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.openrouter_api_key.trim()}` };
      const encoded = new Map<Attachment, string>();
      for (const t of turns) for (const p of t.parts) if (p.t === 'media') encoded.set(p.a, await blobToBase64(p.blob!));
      makeBody = (extra) => {
        const msgs: any[] = [];
        if (systemPrompt.trim()) msgs.push({ role: 'system', content: systemPrompt });
        for (const t of [...turns, ...extra]) {
          const content = t.parts.map((p): any => {
            if (p.t === 'text') return { type: 'text', text: p.text };
            if (p.t === 'inline') {
              return p.mime === 'application/pdf'
                ? { type: 'file', file: { filename: p.name, file_data: `data:${p.mime};base64,${p.b64}` } }
                : { type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.b64}` } };
            }
            const b64 = encoded.get(p.a)!;
            return p.a.mime.startsWith('video/')
              ? { type: 'video_url', video_url: { url: `data:${p.a.mime};base64,${b64}` } }
              : { type: 'input_audio', input_audio: { data: b64, format: AUDIO_FORMAT[p.a.mime] || p.a.mime.split('/')[1] || 'mp3' } };
          });
          msgs.push({
            role: t.role === 'model' ? 'assistant' : 'user',
            content: content.length === 1 && content[0].type === 'text' ? content[0].text : content,
          });
        }
        // Ask for the model's whole allowance; unknown model → leave it to the provider's default.
        const body: any = { model, messages: msgs, stream: true };
        body.max_tokens = orMax;
        if (thinking()) body.reasoning = thinking();
        if (useWebSearch) body.plugins = [{ id: 'web' }];
        return body;
      };
    } else {
      url = `${trimUrl(settings.gemini_url)}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
      headers = { 'Content-Type': 'application/json', 'x-goog-api-key': settings.gemini_api_key.trim() };
      makeBody = (extra) => {
        const body: any = {
          contents: [...turns, ...extra].map(t => ({
            role: t.role,
            parts: t.parts.map((p): any =>
              p.t === 'text' ? { text: p.text }
              : p.t === 'inline' ? { inlineData: { mimeType: p.mime, data: p.b64 } }
              : { fileData: { mimeType: googleMime(p.a.mime), fileUri: p.a.fileUri } }),
          })),
          // The content filters are adjustable settings on this API, and at their defaults
          // they cut transcripts short whenever a meeting touches a rough subject.
          safetySettings: ['HARASSMENT', 'HATE_SPEECH', 'SEXUALLY_EXPLICIT', 'DANGEROUS_CONTENT']
            .map(c => ({ category: `HARM_CATEGORY_${c}`, threshold: 'BLOCK_NONE' })),
        };
        if (systemPrompt.trim()) body.systemInstruction = { parts: [{ text: systemPrompt }] };
        if (useWebSearch) body.tools = [{ googleSearch: {} }];
        const config: any = {};
        if (outLimit) config.maxOutputTokens = outLimit;
        // Thought summaries keep the stream visibly alive through a long think and populate
        // the collapsible "Thoughts" block when thinking effort is above Off.
        if (thinking()) {
          config.thinkingConfig = showThoughts ? { ...thinking(), includeThoughts: true } : { ...thinking() };
        }
        if (Object.keys(config).length) body.generationConfig = config;
        return body;
      };
    }

    // Upload the recordings a request refers to; `force` = even ones believed uploaded.
    const ensureUploads = async (force: boolean) => {
      for (const turn of turns) {
        for (const p of turn.parts) {
          if (p.t !== 'media' || viaOpenRouter) continue;
          const ok = p.a.fileUri && (p.a.fileExpires || 0) > Date.now() && p.a.fileKeyTag === keyTag(settings.gemini_api_key.trim());
          if (ok && !(force && p.blob)) continue;
          if (!p.blob) throw new Error(`"${p.a.name}" was uploaded with a different API key and is no longer stored on this device — attach it again.`);
          if (p.blob.size > FILES_API_MAX) throw new Error(`"${p.a.name}" is ${mb(p.blob.size)}; Google accepts files up to 2 GB.`);
          if ((p.a.duration || 0) > 9.5 * 3600) throw new Error(`"${p.a.name}" runs longer than 9.5 hours, the most Gemini takes in one request.`);
          await uploadToGoogle(settings, p.a, p.blob, cb, signal);
        }
      }
    };
    await ensureUploads(false);

    let drops = 0;          // connection losses in a row, mid-reply
    let reuploaded = false;
    for (let round = 1; ; round++) {
      // Whenever there is text already — cut off at the limit, or the connection died
      // mid-reply — it goes back as the model's own turn, followed by the instruction to
      // carry straight on. Nothing already written is ever asked for twice.
      const resuming = allText.length > 0;
      const extra: Turn[] = !resuming ? [] : [
        { role: 'model', parts: [{ t: 'text', text: allText }] },
        { role: 'user', parts: [{ t: 'text', text: CONTINUE_PROMPT }] },
      ];
      const payload = JSON.stringify(makeBody(extra));
      const resp = await sturdyFetch(round === 1 ? 'Sending' : 'Continuing', () => fetch(url, { method: 'POST', headers, body: payload, signal }), cb, signal);
      if (!resp.ok) {
        const err = await failure(resp, round === 1 ? 'The request' : `Part ${round} of the reply`);
        // Google no longer has the upload (expired early, deleted, other project): send
        // the recording again, once, rather than fail a chat that still has the file.
        if (!viaOpenRouter && !reuploaded && [400, 403, 404].includes(resp.status) && /file|permission/i.test(err.message)
            && turns.some(t => t.parts.some(p => p.t === 'media' && p.blob))) {
          reuploaded = true;
          await ensureUploads(true);
          round--;
          continue;
        }
        // The key can't cover even that much. The refusal says what it can cover: ask
        // for that instead. Below a couple of thousand tokens there is nothing useful to
        // ask for — the key is simply out of credit.
        if (viaOpenRouter && resp.status === 402) {
          const afford = Number((/can only afford (\d+)/i.exec(err.message) || [])[1]);
          if (afford >= 2000 && Math.floor(afford * 0.9) < orMax) {
            orMax = Math.floor(afford * 0.9);
            cb.onStatus?.(`↻ The key's credit covers ${afford.toLocaleString()} tokens of reply — asking within that…`);
            round--;
            continue;
          }
          throw new Error(`OpenRouter says this key is out of credit${afford ? ` (it can pay for about ${afford.toLocaleString()} more tokens)` : ''}. Add credits or raise the key's limit at openrouter.ai, then press Resume — nothing done so far is lost.`);
        }
        // The thinking setting isn't one this model takes: next one down.
        if (rung >= 0 && rung < rungs.length - 1 && resp.status === 400 && /think|reasoning|effort|budget|level/i.test(err.message)) {
          rung++;
          round--;
          continue;
        }
        // Older/specialized model rejected Google Search grounding or web plugin: retry without it.
        if (useWebSearch && resp.status === 400 && /tool|google_?search|grounding|plugin/i.test(err.message)) {
          useWebSearch = false;
          round--;
          continue;
        }
        if (resp.status === 413 || /too large|payload size|request size|exceeds the (maximum|limit)|maximum allowed size/i.test(err.message)) throw new TooLarge(err.message);
        throw err;
      }
      if (rung >= 0) acceptedRung.set(rungKey, rung);
      const reader = resp.body?.getReader();
      if (!reader) throw new Error('No response body for streaming');

      // A continuation sometimes re-says the last few words before carrying on. Hold its
      // first stretch back until there is enough to compare against the end of the text
      // so far, and drop the overlap, so the seam doesn't show.
      let held = '';
      let holding = resuming;
      const release = () => {
        if (!holding) return;
        holding = false;
        const tail = allText.slice(-400);
        let cut = 0;
        for (let n = Math.min(tail.length, held.length); n >= 20; n--) {
          if (tail.endsWith(held.slice(0, n))) { cut = n; break; }
        }
        const out = held.slice(cut);
        held = '';
        if (out) { allText += out; cb.onText(out); }
      };
      let looping = false;
      let sinceCheck = 0;
      const emit = (text: string) => {
        if (!text) return;
        cb.onStatus?.('');
        if (holding) { held += text; if (held.length >= 400) release(); return; }
        allText += text;
        cb.onText(text);
        // Long transcripts have a known failure: the model gets stuck writing the same
        // line over and over until the limit — and auto-continue would then pay for 40
        // rounds of it. Same passage ≥ 12 times back to back at the end = stuck.
        sinceCheck += text.length;
        if (sinceCheck > 1500) {
          sinceCheck = 0;
          looping = /([\s\S]{12,300}?)\1{11,}$/.test(allText.slice(-4000));
        }
      };
      const think = (text: string) => { if (text && showThoughts) { allThinking += text; cb.onThinking?.(text); } };

      let finish = '';
      let blocked = '';
      let produced = 0;
      let streamError: Error | null = null;
      let dropped = false;
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (!looping) {
          // A stream can also just go silent without closing. Long audio takes a while
          // before the first word, so the patience here is generous.
          let idle: ReturnType<typeof setTimeout> | undefined;
          const chunk = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => { idle = setTimeout(() => reject(new Retryable(`no data for ${idleMinutes} minutes`)), idleMinutes * 60 * 1000); }),
          ]).finally(() => clearTimeout(idle));
          const { done, value } = chunk;
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const raw of lines) {
            const line = raw.trim();
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            let evt: any;
            try { evt = JSON.parse(data); } catch { continue; }
            if (evt?.error) {
              const code = Number(evt.error.code);
              const msg = `The reply was cut off by a server error: ${evt.error.message || evt.error.status || evt.error.code || 'unknown error'}`;
              streamError = RETRY_STATUS.has(code) || /UNAVAILABLE|overloaded|INTERNAL|DEADLINE/i.test(`${evt.error.status} ${evt.error.message}`) ? new Retryable(msg) : new Error(msg);
              continue;
            }
            // Google
            if (evt?.promptFeedback?.blockReason) blocked = evt.promptFeedback.blockReason;
            const cand = evt?.candidates?.[0];
            if (cand) {
              for (const p of cand.content?.parts || []) {
                if (typeof p?.text !== 'string') continue;
                if (p.thought) think(p.text);
                else { produced += p.text.length; emit(p.text); }
              }
              const gm = cand.groundingMetadata;
              if (gm) {
                if (Array.isArray(gm.webSearchQueries)) {
                  if (! gm.webSearchQueries.length && !queries.length) cb.onSearch?.();
                  for (const q of gm.webSearchQueries) if (typeof q === 'string') addQuery(q);
                }
                if (Array.isArray(gm.groundingChunks)) {
                  for (const ch of gm.groundingChunks) {
                    if (ch?.web?.uri) addSource(ch.web.uri, ch.web.title);
                  }
                }
              }
              if (cand.finishReason) finish = cand.finishReason;
            }
            // OpenRouter
            const choice = evt?.choices?.[0];
            if (choice) {
              const d = choice.delta || {};
              if (typeof d.content === 'string') { produced += d.content.length; emit(d.content); }
              if (typeof d.reasoning === 'string') think(d.reasoning);
              const anns = d.annotations || choice.message?.annotations;
              if (Array.isArray(anns)) {
                for (const a of anns) addSource(a?.url_citation?.url || a?.url, a?.url_citation?.title || a?.title);
              }
              if (choice.finish_reason) finish = choice.native_finish_reason === 'MAX_TOKENS' ? 'MAX_TOKENS' : choice.finish_reason;
            }
          }
          if (streamError) throw streamError;
        }
        // Closed without ever saying why it ended = the connection went, not the model.
        if (!looping && !finish && !blocked) throw new Retryable('the stream ended early');
      } catch (e) {
        reader.cancel().catch(() => {});
        if (!isRetryable(e)) { release(); throw e; }
        dropped = true;
      }
      if (looping) reader.cancel().catch(() => {});
      release();

      if (looping) { stop = { reason: 'loop' }; break; }
      if (dropped) {
        // Pick up from the last character received. Progress resets the count, so a
        // flaky line can interrupt a long transcript many times without ending it.
        if (produced) drops = 0;
        if (drops >= BACKOFF.length || round >= MAX_ROUNDS) throw new Error(`The connection kept dropping${allText ? ' — the text so far is kept. Send "continue" to carry on from here' : ''}.`);
        cb.onStatus?.(`↻ Connection lost${allText ? ' mid-reply — resuming where it stopped' : ''} in ${BACKOFF[drops]}s…`);
        await sleep(BACKOFF[drops++], signal);
        continue;
      }
      drops = 0;
      const cutOff = finish === 'MAX_TOKENS' || finish === 'length';
      if (blocked || BLOCK_REASONS.test(finish)) {
        stop = { reason: 'refusal', category: blocked || finish };
        break;
      }
      if (!cutOff) break;
      // Cut off without writing a word: the whole allowance went on thinking. Thinking as
      // hard as possible is no use if it leaves no room for the answer, so drop one level
      // and ask once more.
      if (!produced && rung >= 0 && rung < rungs.length - 1 && !steppedDown) {
        rung++;
        steppedDown = true;
        cb.onStatus?.('↻ All of the output allowance went on thinking — asking again with a little less…');
        continue;
      }
      // Still nothing (or no end in sight): asking again would loop without progress.
      if (!produced || round >= MAX_ROUNDS) { stop = { reason: 'length' }; break; }
      cb.onStatus?.(`✦ Hit the output limit — continuing (part ${round + 1})…`);
    }

    cb.onStatus?.('');
    cb.onDone({
      text: allText,
      thinking: allThinking || undefined,
      sources: sources.length ? sources : undefined,
      searched: sources.length > 0 || queries.length > 0 || undefined,
      queries: queries.length ? queries : undefined,
      stop,
    });
  } catch (e) {
    cb.onStatus?.('');
    if (isAbort(e)) {
      cb.onDone({
        text: allText,
        thinking: allThinking || undefined,
        sources: sources.length ? sources : undefined,
        searched: sources.length > 0 || queries.length > 0 || undefined,
        queries: queries.length ? queries : undefined,
      });
      return;
    }
    // A network failure that outlasted every retry reaches here as the browser's bare
    // "Failed to fetch". Say what actually happened and what to do.
    cb.onError(e instanceof TypeError
      ? new Error(`Couldn't reach ${viaOpenRouter ? 'OpenRouter' : 'Google'} after several tries — check the connection.${allText ? ' The text so far is kept; send "continue" to carry on from here.' : ' Nothing was lost: regenerate when you are back online (an uploaded recording is not sent again).'}`)
      : e as Error);
  }
}
