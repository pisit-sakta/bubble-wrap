// Transcription mode: a recording goes in, a transcript document comes out.
//
// A recording longer than an hour is cut into 30-minute parts (audiosplit.ts) which are
// sent one after another — each its own upload and its own request, with everything
// gemini.ts does to keep a request alive — and the replies are joined into one text. The
// state of the job lives on the reply (Message.transcripts) and is saved after every
// part, so a job that is stopped, crashes or loses its connection for good picks up at
// the part it was on instead of starting the recording over.
import type { Settings, Message, Attachment, TranscriptJob, TranscriptPart } from './types';
import type { StopInfo } from './api';
import { streamGemini, activeGeminiModel, TooLarge, INLINE_PART_BYTES, type GeminiCallbacks, type GeminiOptions } from './gemini';
import { analyzeAudio, quietMoment } from './audiosplit';
import { getBlob, holdBlob, releaseBlob } from './db';

export const PART_SECONDS = 30 * 60;   // how long a part is
export const SPLIT_OVER = 60 * 60;     // recordings longer than this are cut into parts
const MIN_LAST_PART = 3 * 60;          // a shorter remainder joins the part before it

// 754 → "12:34", 4354 → "1:12:34"
export function clock(seconds: number): string {
  const t = Math.max(0, Math.round(seconds));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

// Where a recording of this length is cut: [0, …, duration]. 68 min → 0, 30, 60, 68.
// `part` is the length of a part. `always` cuts a recording even if it runs under an
// hour, and `even` makes the parts equal instead of "full parts, then the remainder" —
// both for routes where a part has a size ceiling (see sizing() below).
export function partBounds(duration: number, part = PART_SECONDS, always = false, even = false): number[] {
  if (!(duration > SPLIT_OVER) && !(always && duration > part)) return [0, Math.max(0, duration || 0)];
  if (even) {
    // A remainder may not be folded into its neighbour here: that would push the
    // neighbour over the ceiling the part length was chosen to stay under.
    const n = Math.ceil(duration / part);
    return Array.from({ length: n + 1 }, (_, i) => (i === n ? duration : (i * duration) / n));
  }
  const marks = [0];
  while (duration - marks[marks.length - 1] > part + MIN_LAST_PART) marks.push(marks[marks.length - 1] + part);
  marks.push(duration);
  return marks;
}

// How long a part may be. Through Google's own API a part is uploaded as a file and
// size is no object: 30 minutes. Through OpenRouter it travels inside the request, which
// has a ceiling — so there a part is as long as fits, and a recording under an hour is
// cut too if it would not fit whole. A 64 kbps MP3 still gets its 30 minutes; a 192 kbps
// one gets about 12, and a WAV (115 MB an hour even after shrinking) gets 9.
export function sizing(audio: { duration: number; bytesPerSecond?: number }, inline: boolean): { part: number; always: boolean; even: boolean } {
  if (!inline || !audio.bytesPerSecond) return { part: PART_SECONDS, always: false, even: false };
  const fits = Math.floor(INLINE_PART_BYTES / audio.bytesPerSecond / 60) * 60;
  const part = Math.max(180, Math.min(PART_SECONDS, fits));
  return { part, always: audio.duration * audio.bytesPerSecond > INLINE_PART_BYTES, even: part < PART_SECONDS };
}

// How many parts a recording will go in — for saying so before it starts.
export function plannedParts(audio: { duration?: number; bytesPerSecond?: number }, inline: boolean): number {
  if (!audio.duration) return 1;
  const size = sizing({ duration: audio.duration, bytesPerSecond: audio.bytesPerSecond }, inline);
  return partBounds(audio.duration, size.part, size.always, size.even).length - 1;
}

// ── Timestamps ──
// Each part is transcribed on its own clock, starting at 00:00, and moved onto the
// recording's clock here. Asking the model to do that sum itself is asking for the odd
// wrong one, and a wrong timestamp looks exactly like a right one.
//
// Only what is plainly a timestamp is touched: one in brackets, or one that starts a
// line. A time someone says out loud ("see you at 10:30") is left alone.
const STAMP = String.raw`(?:\d{1,2}:)?\d{1,3}:\d{2}(?:[.,]\d{1,3})?`;
const RANGE = String.raw`(?:\s*(?:-->|->|[-–—~]|to)\s*${STAMP})?`;
const BRACKETED = new RegExp(String.raw`([\[(【（])(\s*)(${STAMP})(${RANGE})(\s*)(?=[\])】）])`, 'g');
const LEADING = new RegExp(String.raw`^([ \t]*(?:[>#*_•-]+[ \t]*)*)(${STAMP})(${RANGE})(?=[ \t]*(?:$|[\s:：|*_\]–—-]))`, 'gm');
const ONE = new RegExp(STAMP, 'g');

function seconds(stamp: string): number {
  const m = /^(?:(\d{1,2}):)?(\d{1,3}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(stamp)!;
  return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number(`0.${m[4]}`) : 0);
}

function moved(stamp: string, by: number): string {
  const m = /^(?:(\d{1,2}):)?(\d{1,3}):(\d{2})(?:([.,])(\d{1,3}))?$/.exec(stamp)!;
  const decimals = m[5]?.length || 0;
  const scale = 10 ** decimals;
  const total = Math.max(0, Math.round((seconds(stamp) + by) * scale)) / scale;
  const whole = Math.floor(total);
  const h = Math.floor(whole / 3600), min = Math.floor((whole % 3600) / 60), s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  const tail = decimals ? `${m[4]}${String(Math.round((total - whole) * scale)).padStart(decimals, '0')}` : '';
  // Same shape as it was written in; hours appear once they are needed.
  if (m[1] !== undefined || h > 0) return `${m[1] !== undefined ? String(h).padStart(m[1].length, '0') : h}:${two(min)}:${two(s)}${tail}`;
  return `${String(min).padStart(m[2].length, '0')}:${two(s)}${tail}`;
}

export function shiftTimestamps(text: string, by: number): string {
  if (!by) return text;
  const all = (s: string) => s.replace(ONE, x => moved(x, by));
  return text
    .replace(BRACKETED, (_m, open, sp, first, range, sp2) => `${open}${sp}${moved(first, by)}${all(range)}${sp2}`)
    .replace(LEADING, (_m, lead, first, range) => `${lead}${moved(first, by)}${all(range)}`);
}

// The latest moment the text's timestamps reach, and how many there are.
export function stamps(text: string): { last: number; count: number } {
  let last = 0, count = 0;
  const note = (s: string) => { for (const x of s.match(ONE) || []) { last = Math.max(last, seconds(x)); count++; } };
  for (const m of text.matchAll(BRACKETED)) note(m[3] + m[4]);
  for (const m of text.matchAll(LEADING)) note(m[2] + m[3]);
  return { last, count };
}

const withoutStamps = (text: string) => text.replace(new RegExp(String.raw`[\[(【（]\s*${STAMP}${RANGE}\s*[\])】）][ \t]*`, 'g'), '').replace(LEADING, '$1');

// The labels a transcript gives its speakers ("Speaker 1", "Anna"), most used first.
function speakerLabels(text: string): string[] {
  const seen = new Map<string, number>();
  const line = new RegExp(String.raw`^[ \t]*(?:[>#*_•-]+[ \t]*)*(?:[\[(]?${STAMP}[\])]?[ \t]*(?:[-–—|][ \t]*)?)?(?:\*\*|__)?([^\n:：*_\[\]()]{1,40}?)(?:\*\*|__)?[ \t]*[:：]`, 'gm');
  for (const m of text.matchAll(line)) {
    const label = m[1].trim();
    if (label && !/^\d+$/.test(label)) seen.set(label, (seen.get(label) || 0) + 1);
  }
  return [...seen].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([label]) => label);
}

// ── What each request says ──
const stem = (name: string) => name.replace(/\.[a-z0-9]{1,5}$/i, '') || name;

function partPrompt(o: { name: string; index: number; count: number; earlier: string; extra: string }): string {
  const out: string[] = [];
  if (o.count === 1) {
    out.push(
      `Transcribe the attached recording (“${o.name}”) from its first second to its last, completely and verbatim, following the instructions you were given.`,
      'Begin directly with the transcript and end when the audio ends: no title, introduction, summary or closing remark.',
    );
  } else {
    const k = o.index + 1;
    out.push(
      `The attached audio is part ${k} of ${o.count} of one long recording (“${o.name}”), cut at a pause. Transcribe this part from its first second to its last, completely and verbatim, following the instructions you were given.`,
      '',
      '- Begin directly with the transcript and end when this audio ends: no title, introduction, summary or closing remark. Your text is joined to the other parts exactly as written.',
      '- Timestamps count from the start of THIS audio, which begins at 00:00. Do not carry on an earlier part\'s clock; the times are converted afterwards.',
    );
    if (k < o.count) out.push('- The audio may stop mid-sentence. Transcribe up to the last word you hear.');
    if (o.index > 0) {
      out.push(`- This part picks up exactly where part ${k - 1} stopped. Do not repeat anything from it.`);
      const labels = speakerLabels(o.earlier);
      out.push(`- Keep the same speaker labels as the earlier parts wherever the conversation lets you tell who is speaking.${labels.length ? ` Labels used so far: ${labels.join(', ')}.` : ''}`);
      // How the previous part ended, so a sentence and a speaker can be carried across.
      // Without its timestamps: seeing "[0:29:41]" invites continuing that clock.
      let tail = withoutStamps(o.earlier).trim().slice(-1200);
      if (tail.length === 1200 && tail.includes('\n')) tail = tail.slice(tail.indexOf('\n') + 1);
      if (tail) out.push(`- For continuity, part ${k - 1} ended like this (timestamps removed):`, '"""', tail, '"""');
    }
  }
  if (o.extra.trim()) out.push('', `Notes from the user (names, terms, anything to get right): ${o.extra.trim()}`);
  return out.join('\n');
}

// ── Judging what came back ──
interface Attempt { text: string; flaw?: string; minor?: boolean; reach: number }

// A model stuck in a loop leaves the same passage dozens of times at the end: keep one.
function trimRepeats(text: string): string {
  const at = Math.max(0, text.length - 8000);
  return text.slice(0, at) + text.slice(at).replace(/([\s\S]{12,300}?)\1{5,}$/, '$1');
}

function judge(raw: string, stop: StopInfo | undefined, part: TranscriptPart): Attempt {
  let text = raw.trim();
  let flaw: string | undefined;
  let minor = false;
  if (stop?.reason === 'loop') { text = trimRepeats(text); flaw = 'the model got stuck repeating itself, so the rest of this stretch is missing'; }
  else if (stop?.reason === 'refusal') flaw = `Gemini stopped it${stop.category ? ` (${stop.category})` : ''}`;
  else if (stop?.reason === 'length') flaw = text ? 'the reply ran past every length limit' : 'the model used its whole allowance without writing anything';
  else if (!text) flaw = 'the model returned nothing';
  const length = part.end - part.start;
  const { last, count } = stamps(text);
  const reach = count ? Math.max(0, last - part.start) : 0;
  // Finished normally, but well short of the end of its audio? Only said when it is
  // clear-cut — plenty of timestamps, and the last one not even three quarters in.
  if (!flaw && count >= 4 && length >= 180 && reach < length * 0.75) {
    flaw = `its last timestamp is ${clock(reach)} into ${clock(length)} of audio, so it may have stopped early`;
    minor = true;
  }
  return { text, flaw, minor, reach };
}

const rank = (a: Attempt) => (!a.flaw ? 2 : a.minor ? 1 : 0);
const better = (a: Attempt, b: Attempt) => (rank(a) !== rank(b) ? rank(a) > rank(b) : a.reach !== b.reach ? a.reach > b.reach : a.text.length > b.text.length);

// ── The text as it stands ──
type Live = { job: number; part: number; text: string } | null;

function compose(jobs: TranscriptJob[], live: Live): string {
  const sections = jobs.map((job, ji) => {
    const n = job.parts.length;
    const body = job.parts.map((p, pi) => {
      const text = live && live.job === ji && live.part === pi ? (live.text || p.text || '') : p.done ? (p.text || '') : '';
      // A hole in the transcript has to be visible in the transcript, not only in a notice.
      const mark = p.done && p.flaw && !p.minor && !(live && live.job === ji && live.part === pi)
        ? `> ⚠ **${n > 1 ? `Part ${pi + 1} of ${n} (${clock(p.start)}–${clock(p.end)})` : 'This transcript'} is incomplete:** ${p.flaw}.`
        : '';
      return [text, mark].filter(Boolean).join('\n\n');
    }).filter(Boolean).join('\n\n');
    return jobs.length > 1 && body ? `## ${job.name}\n\n${body}` : body;
  });
  return sections.filter(Boolean).join('\n\n');
}

// One request for one part, as a promise. Resolves with whatever text there is when the
// request ends — including when the user stops it; the caller checks the signal.
function runPart(settings: Settings, ask: Message, system: string, onLive: (text: string) => void, onStatus: (s: string) => void, signal: AbortSignal | undefined, opts: GeminiOptions): Promise<{ text: string; stop?: StopInfo }> {
  return new Promise((resolve, reject) => {
    let text = '';
    streamGemini(settings, [ask], system, {
      onText: (d) => { text += d; onLive(text); },
      onThinking: () => { if (!text) onStatus('thinking…'); },
      onStatus,
      onDone: (full) => resolve({ text: full.text, stop: full.stop }),
      onError: reject,
    }, signal, opts).catch(reject);
  });
}

class Stopped extends Error {}

export async function streamTranscription(
  settings: Settings,
  messages: Message[],
  systemPrompt: string,
  cb: GeminiCallbacks,
  signal?: AbortSignal,
  resume?: TranscriptJob[],
  opts: GeminiOptions = {},
): Promise<void> {
  const turn = messages[messages.length - 1];
  const recordings = (turn?.attachments || []).filter(a => a.kind === 'media');
  const context = (turn?.attachments || []).filter(a => a.kind !== 'media');   // an agenda, a list of names: goes with every part
  const inline = settings.gemini_source === 'openrouter';
  const jobs: TranscriptJob[] = recordings.map(a => {
    const old = resume?.find(j => j.attachmentId === a.id);
    return old ? { ...old, parts: old.parts.map(p => ({ ...p })) } : { attachmentId: a.id, name: a.name, duration: a.duration || 0, parts: [] };
  });
  let live: Live = null;
  let where = '';
  const publish = (save: boolean) => { cb.onReplace?.(compose(jobs, live)); cb.onJob?.(jobs, save); };
  const todo = (p: TranscriptPart) => !p.done || !!p.flaw;
  const checkStop = () => { if (signal?.aborted) throw new Stopped(); };

  try {
    for (let ji = 0; ji < jobs.length; ji++) {
      const job = jobs[ji];
      const a = recordings[ji];
      if (job.done && !job.parts.some(todo)) continue;
      const tag = jobs.length > 1 ? `${a.name} · ` : '';
      where = `“${a.name}”`;

      const blob = await getBlob(a.id).catch(() => undefined);
      if (!blob) throw new Error(`“${a.name}” is no longer stored on this device, so it can't be transcribed from here. Choose it again on the Transcribe page.`);
      cb.onStatus?.(`🎙 ${tag}Reading the recording…`);
      const plan = await analyzeAudio(blob);
      if (plan) job.duration = plan.duration;
      job.model = activeGeminiModel(settings);

      // A cut, moved to the nearest pause.
      const pause = async (t: number) => {
        cb.onStatus?.(`🎙 ${tag}Finding a pause near ${clock(t)} to cut at…`);
        const at = await quietMoment(plan!, t);
        checkStop();
        return at;
      };
      // Planned but not started (it failed on its first part, say): plan again, in case
      // what stopped it was the plan — parts too big for the route it is going by.
      if (!job.parts.some(p => p.done)) job.parts = [];
      if (!job.parts.length) {
        const size = plan ? sizing(plan, inline) : { part: PART_SECONDS, always: false, even: false };
        const marks = plan ? partBounds(plan.duration, size.part, size.always, size.even) : [0, job.duration];
        for (let i = 1; i < marks.length - 1; i++) marks[i] = await pause(marks[i]);
        job.parts = marks.slice(1).map((end, i) => ({ start: marks[i], end }));
        // Too long to want in one piece, but no way to cut it here: say so afterwards.
        job.whole = !plan && job.duration > SPLIT_OVER;
      }
      publish(true);

      for (let pi = 0; pi < job.parts.length; pi++) {
        const part = job.parts[pi];
        if (!todo(part)) continue;
        checkStop();
        const n = job.parts.length;
        const label = n > 1 ? `Part ${pi + 1} of ${n} (${clock(part.start)}–${clock(part.end)})` : `Transcribing ${a.name}${job.duration ? ` (${clock(job.duration)})` : ''}`;
        where = n > 1 ? `part ${pi + 1} of ${n}` : `“${a.name}”`;
        let trying = '';
        const status = (s: string) => cb.onStatus?.(`🎙 ${tag}${label} · ${s || `${trying}transcribing…`}`);

        // The audio for this part. With no plan the recording itself goes, as attached.
        let audio: Attachment = a;
        let held = '';
        if (plan) {
          status('cutting…');
          const piece = await plan.cut(part.start, part.end, f => status(`preparing the audio ${Math.floor(f * 100)}%…`));
          checkStop();
          held = `${a.id}#${pi}#${Date.now().toString(36)}`;
          holdBlob(held, piece.blob);
          audio = {
            id: held, kind: 'media', mime: piece.mime, size: piece.blob.size, duration: piece.end - piece.start,
            name: n > 1 ? `${stem(a.name)} — part ${pi + 1} of ${n}.${piece.ext}` : `${stem(a.name)}.${piece.ext}`,
          };
        }
        try {
          const ask: Message = {
            id: `transcribe-${held || a.id}`, role: 'user', createdAt: Date.now(),
            attachments: [...context, audio],
            content: partPrompt({ name: a.name, index: pi, count: n, earlier: job.parts.slice(0, pi).map(p => p.text || '').join('\n\n'), extra: turn.transcribe?.notes || '' }),
          };
          const onClock = (t: string) => (n > 1 ? shiftTimestamps(t, part.start) : t);
          // Redoing a flagged part: what is there already stays unless the new try beats it.
          let best: Attempt | null = part.done ? { text: part.text || '', flaw: part.flaw, minor: part.minor, reach: Math.max(0, stamps(part.text || '').last - part.start) } : null;
          for (let attempt = 1; attempt <= 2; attempt++) {
            live = { job: ji, part: pi, text: '' };
            const r = await runPart(settings, ask, systemPrompt, (t) => { live!.text = onClock(t); cb.onReplace?.(compose(jobs, live)); }, status, signal, opts);
            live.text = onClock(r.text);
            checkStop();
            const got = judge(live.text, r.stop, part);
            if (!best || better(got, best)) best = got;
            if (!got.flaw) break;
            // One more go is cheap next to a hole in the transcript, and these failures
            // (a stuck loop, an early stop, a filter tripping) often don't repeat.
            trying = 'second try — ';
          }
          Object.assign(part, { done: true, text: best!.text, flaw: best!.flaw, minor: best!.minor });
          if (!part.flaw) { delete part.flaw; delete part.minor; }
          live = null;
          publish(true);
        } catch (e) {
          // Too big for one request on this route. Halve this part and every part still
          // to come, and carry on from the first half; nothing already done is touched.
          if (!(e instanceof TooLarge) || !plan || part.end - part.start < 240) throw e;
          live = null;
          const halved: TranscriptPart[] = [];
          for (const [i, p] of job.parts.entries()) {
            if (i < pi || p.done || p.end - p.start < 240) { halved.push(p); continue; }
            const mid = await pause((p.start + p.end) / 2);
            halved.push({ start: p.start, end: mid }, { start: mid, end: p.end });
          }
          job.parts = halved;
          publish(true);
          pi--;   // the same position again: it now holds the first half
        } finally {
          if (held) releaseBlob(held);
        }
      }
      job.done = true;
    }

    const text = compose(jobs, null);
    const notes: string[] = [];
    const flagged = jobs.flatMap(job => job.parts.map((p, i) => (p.flaw ? `${jobs.length > 1 ? `${job.name}, ` : ''}${job.parts.length > 1 ? `part ${i + 1}` : 'the transcript'}: ${p.flaw}` : '')).filter(Boolean));
    if (flagged.length) notes.push(`Worth a look — ${flagged.join('; ')}. “Redo flagged parts” tries ${flagged.length === 1 ? 'it' : 'them'} again.`);
    for (const job of jobs) {
      if (job.whole) notes.push(`“${job.name}” is in a format that can't be cut into parts on the device, so it went in one piece. MP3, WAV, M4A and MP4 recordings are cut into 30-minute parts.`);
    }
    // The parts' own copies of the text are only needed to redo one of them.
    if (!flagged.length) for (const job of jobs) for (const p of job.parts) delete p.text;
    cb.onStatus?.('');
    cb.onReplace?.(text);
    cb.onJob?.(jobs, true);
    cb.onDone({ text, notice: notes.join(' ') || undefined });
  } catch (e) {
    cb.onStatus?.('');
    // Show what there is, including the part that was underway. Nothing in it is marked
    // done, so resuming does that part again from its start.
    cb.onReplace?.(compose(jobs, live));
    cb.onJob?.(jobs, true);
    if (e instanceof Stopped || (e as Error)?.name === 'AbortError') { cb.onDone({ text: compose(jobs, live) }); return; }
    const done = jobs.reduce((k, j) => k + j.parts.filter(p => p.done).length, 0);
    const many = jobs.some(j => j.parts.length > 1) || jobs.length > 1;
    cb.onError(new Error(`${many ? `Stopped at ${where}: ` : ''}${(e as Error).message || e}${done ? ' Everything before it is kept — “Resume” carries on from there.' : ''}`));
  }
}

// What the second request is told: the write-up, made from the whole transcript at once.
export const WRITEUP_SYSTEM = [
  'The conversation holds the transcript of a recording, followed by a request for a document based on it: minutes, a summary, a translation, or whatever the request describes. The request may speak of "the audio" or "the recording"; the transcript is that recording.',
  'Write exactly the document asked for, in the language and with the heading, structure and level of detail the request specifies. Where it does not specify, be complete rather than brief: cover every topic, decision, figure, date and action item, with who said or owns what.',
  'Use only what the transcript contains. Keep names, numbers and terms as they appear there. Where the transcript is marked incomplete or is unclear, say so at that point instead of guessing.',
  'Give the whole document, however long, and nothing else: no preamble, no remarks about the transcript, no closing note.',
].join('\n');

// A recording's name as the start of a file name. Letters of any alphabet stay; only
// what file systems refuse goes.
export function safeStem(name: string): string {
  return stem(name).replace(/[\/\\:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'recording';
}

// ── The document ──
export function transcriptFile(m: Message): { name: string; text: string } {
  const jobs = m.transcripts || [];
  const title = jobs.length === 1 ? stem(jobs[0].name) : jobs.length ? `${stem(jobs[0].name)} + ${jobs.length - 1} more` : 'Transcript';
  const parts = jobs.reduce((k, j) => k + j.parts.length, 0);
  const facts = [
    jobs.length === 1 ? (jobs[0].duration ? `${clock(jobs[0].duration)} recording` : '') : `${jobs.length} recordings`,
    parts > jobs.length ? `transcribed in ${parts} parts` : '',
    jobs[0]?.model || '',
    new Date(m.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }),
  ].filter(Boolean).join(' · ');
  const safe = jobs.length === 1 ? safeStem(jobs[0].name) : safeStem(title);
  return { name: `${safe} transcript.md`, text: `# ${title}\n\n*${facts}*\n\n---\n\n${(m.content || '').trim()}\n` };
}
