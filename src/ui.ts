import { store, newId } from './state';
import { streamChat, fetchSettingsFromST, type StreamCallbacks, type StopInfo } from './api';
import { fileToAttachment, repairLegacyImages, formatBytes } from './attach';
import { renderMarkdown, renderMarkdownStreaming } from './markdown';
import { CLAUDE_MODELS, GEMINI_MODELS, OPENROUTER_GEMINI_MODELS } from './defaults';
import { applyTheme, applyMode, type ThemePref } from './theme';
import { streamGemini, geminiReady, activeGeminiModel, fetchGeminiModels, cachedGeminiModels, type GeminiCallbacks, type GeminiOptions } from './gemini';
import { onStatus, getStatus, syncNowManual, startSync, scheduleSync, deleteAllRemote, type SyncStatus } from './sync';
import type { Attachment, Conversation, Message, Settings, UserStyle } from './types';
import { styleName, sameStyles } from './styles';
import { getKv, setKv, saveConversation, dropBlob } from './db';
import { streamTranscription, transcriptFile, clock, plannedParts, safeStem, WRITEUP_SYSTEM } from './transcribe';

// ─── Helpers ───
const $ = <T extends Element>(s: string, root: ParentNode = document) => root.querySelector(s) as T | null;
const escHtml = (s: string) => s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));

let pendingAttachments: Attachment[] = [];
// Picked files still being read/converted (a HEIC or a 48 MP photo takes a moment).
// Sending is held while this is non-zero so a message can't leave without its image.
let attachBusy = 0;
let abortCtrl: AbortController | null = null;
// Resolves once the reply in flight has completely finished — including the saving that
// onDone/onError do after the network part ends, which streamChat itself doesn't wait for.
let streamSettled: Promise<void> = Promise.resolve();
function settling<T extends StreamCallbacks>(cb: T, settle: () => void): T {
  return {
    ...cb,
    onDone: async (full) => { try { await cb.onDone(full); } finally { keepAwake(false); settle(); } },
    onError: async (err) => { try { await cb.onError(err); } finally { keepAwake(false); settle(); } },
  };
}

// While a reply is in flight the screen is kept on. A phone that locks itself suspends
// the page, and with it a half-hour upload or transcript. Not every browser has this;
// where it is missing nothing changes.
let wakeLock: { release: () => Promise<void> } | null = null;
let wantAwake = false;
async function keepAwake(on: boolean) {
  wantAwake = on;
  try {
    if (on && !wakeLock) {
      wakeLock = await (navigator as any).wakeLock?.request('screen') ?? null;
      (wakeLock as any)?.addEventListener?.('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      const w = wakeLock; wakeLock = null; await w.release();
    }
  } catch { /* denied (battery saver) or unsupported */ }
}
// The browser drops the lock whenever the app leaves the foreground; take it back on return.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wantAwake) keepAwake(true); });

// Did a transcript stop well short of its recording? Compares the last timestamp written
// with the recording's length. Only speaks up when it is clear-cut: a known length, a
// transcript that uses timestamps throughout, and the last one under 80% of the way in.
function shortTranscriptNote(text: string, recording?: Attachment): string | null {
  const total = recording?.duration;
  if (!total || total < 180) return null;
  const stamps = [...text.matchAll(/(?<![\d:])(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?![\d:])/g)]
    .map(m => Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]))
    .filter(t => t <= total * 1.05);
  if (stamps.length < 4) return null;
  const last = Math.max(...stamps);
  if (last >= total * 0.8) return null;
  return `Check the ending: the last timestamp here is ${clock(last)}, but the recording runs ${clock(total)}. If the transcript stopped early, send: continue from ${clock(last)}`;
}

let toastTimer: number | null = null;
function toast(msg: string, kind: 'info' | 'error' = 'info') {
  let el = $('.toast') as HTMLDivElement | null;
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
    el.addEventListener('click', () => el!.classList.remove('show'));
  }
  el.textContent = msg;
  const long = msg.length > 80;
  el.className = 'toast' + (kind === 'error' ? ' error' : '') + (long ? ' long' : '') + ' show';
  if (toastTimer) clearTimeout(toastTimer);
  // Errors stay until tapped or until 12s; info auto-dismisses fast
  toastTimer = window.setTimeout(() => el!.classList.remove('show'), kind === 'error' ? 12000 : 2800);
}

function buzz(ms = 8) {
  if ('vibrate' in navigator) {
    try { (navigator as any).vibrate(ms); } catch {}
  }
}

// ─── Top-level render ───
export function mount(root: HTMLElement) {
  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <button class="icon-btn" id="btn-menu" aria-label="Conversations">☰</button>
        <span class="icon-btn ghost" aria-hidden="true"></span>
        <button class="title" id="btn-model" aria-label="Model & compaction">
          <div class="name" id="app-name">Bubble</div>
          <div class="model" id="model-label"></div>
        </button>
        <button class="icon-btn" id="btn-transcribe" aria-label="Transcribe a recording" title="Transcribe a recording">🎙</button>
        <button class="icon-btn" id="btn-settings" aria-label="Settings">⚙</button>
      </header>

      <div class="popover hidden" id="model-popover">
        <div class="popover-section">
          <div class="popover-label" id="model-toggle-label">Active model — tap to swap</div>
          <div class="model-toggle" id="model-toggle"></div>
        </div>
        <div class="popover-section">
          <div class="popover-label">Thinking effort</div>
          <div class="seg-control wide" id="popover-effort"></div>
        </div>
        <div class="popover-section">
          <div class="popover-label">This conversation</div>
          <div class="token-row" id="token-row"></div>
        </div>
        <div class="popover-section">
          <button class="popover-btn" id="btn-compact-now">📦 Compact conversation</button>
          <div class="popover-hint">Summarizes via <span id="compact-model-name"></span> and replaces history. You can also type <code>/compact</code>.</div>
        </div>
        <div class="popover-section">
          <button class="popover-btn ghost" id="btn-duplicate">${COPY_ICON}&nbsp; Duplicate this chat</button>
          <div class="popover-hint">This chat stays as it is. To copy only up to a certain message, use <b>Branch</b> under it.</div>
        </div>
        <div class="popover-section">
          <div class="popover-label">Export this conversation</div>
          <div class="export-row">
            <button class="popover-btn ghost" id="btn-export-md">⬇ Markdown</button>
            <button class="popover-btn ghost" id="btn-export-json">⬇ JSON</button>
          </div>
        </div>
        <div class="popover-section">
          <div class="popover-label">Web search</div>
          <button class="ws-row" id="btn-ws-toggle" type="button">
            <span class="ws-txt" id="ws-txt">🔍 Let Claude search the web</span>
            <span class="toggle" id="ws-toggle-el"></span>
          </button>
          <div class="popover-hint" id="ws-hint">Claude decides when to search — ask something current, or say “search the web for…”. Requires proxy support.</div>
        </div>
      </div>

      <main class="chat-scroll" id="chat"></main>

      <footer class="composer">
        <div class="prompt-chips" id="prompt-chips"></div>
        <div class="attachments" id="attachments"></div>
        <div class="row">
          <button class="icon-btn" id="btn-attach" aria-label="Attach">+</button>
          <input type="file" id="file-input" multiple accept="image/*,.png,.jpg,.jpeg,.jfif,.webp,.gif,.bmp,.svg,.avif,.heic,.heif,.tif,.tiff,.ico,.pdf,.md,.markdown,.txt,.json,.js,.ts,.tsx,.jsx,.py,.go,.rs,.java,.c,.cpp,.h,.css,.html,.xml,.yaml,.yml,.toml,.sh,.log,text/*,audio/*,video/*,.mp3,.m4a,.wav,.aac,.ogg,.opus,.flac,.aiff,.amr,.mp4,.mov,.webm,.mkv" hidden />
          <textarea id="composer-input" rows="1" placeholder="Message..." autocapitalize="sentences"></textarea>
          <button class="icon-btn send-btn" id="btn-send" aria-label="Send">↑</button>
        </div>
      </footer>
    </div>

    <div class="scrim" id="scrim"></div>

    <aside class="drawer" id="drawer">
      <div class="head">
        <button class="new-btn" id="btn-new">＋ &nbsp;New chat</button>
        <button class="icon-btn" id="btn-close-drawer" aria-label="Close">✕</button>
      </div>
      <div class="conv-list" id="conv-list"></div>
    </aside>

    <section class="sheet" id="sheet">
      <div class="head">
        <button class="icon-btn" id="btn-close-sheet" aria-label="Close">✕</button>
        <h2>Settings</h2>
        <button class="btn-secondary" id="btn-resync">Sync from ST</button>
      </div>
      <div class="sheet-body" id="sheet-body"></div>
      <div class="save-bar hidden" id="save-bar" data-keep>
        <span class="lbl" id="save-bar-label">Unsaved changes</span>
        <button class="btn-secondary" id="btn-discard">Discard</button>
        <button class="btn-primary" id="btn-save">Save changes</button>
      </div>
    </section>

    <section class="sheet" id="tsheet">
      <div class="head">
        <button class="icon-btn" id="btn-close-tsheet" aria-label="Close">✕</button>
        <h2>Transcribe</h2>
        <span class="icon-btn ghost" aria-hidden="true"></span>
      </div>
      <div class="sheet-body" id="tsheet-body"></div>
    </section>
  `;

  // bindings
  $<HTMLButtonElement>('#btn-menu')!.addEventListener('click', () => toggleDrawer(true));
  $<HTMLButtonElement>('#btn-model')!.addEventListener('click', () => toggleModelPopover());
  $<HTMLButtonElement>('#btn-compact-now')!.addEventListener('click', async () => { toggleModelPopover(false); await runCompact(); });
  $<HTMLButtonElement>('#btn-duplicate')!.addEventListener('click', async () => {
    if (!store.current) { toast('Nothing in this chat to copy yet'); return; }
    await forkChat(store.current.id);
  });
  $<HTMLButtonElement>('#btn-export-md')!.addEventListener('click', () => { toggleModelPopover(false); exportCurrentMarkdown(); });
  $<HTMLButtonElement>('#btn-export-json')!.addEventListener('click', () => { toggleModelPopover(false); exportCurrentJSON(); });
  $<HTMLButtonElement>('#btn-ws-toggle')!.addEventListener('click', async () => {
    const next = !store.settings.enable_web_search;
    await store.updateSettings({ enable_web_search: next });
    $<HTMLSpanElement>('#ws-toggle-el')?.classList.toggle('on', next);
    toast(next ? 'Web search on — ask something current' : 'Web search off');
    buzz();
  });
  document.addEventListener('click', (e) => {
    const pop = $<HTMLDivElement>('#model-popover');
    const trigger = $<HTMLButtonElement>('#btn-model');
    if (!pop || !trigger) return;
    if (pop.classList.contains('hidden')) return;
    const t = e.target as Node;
    if (!pop.contains(t) && !trigger.contains(t)) toggleModelPopover(false);
  });
  $<HTMLButtonElement>('#btn-close-drawer')!.addEventListener('click', () => toggleDrawer(false));
  $<HTMLButtonElement>('#btn-settings')!.addEventListener('click', () => { renderSettingsSheet(); toggleSheet(true); });
  // The row of prompt chips scrolls sideways. A mouse wheel only turns one way, so let it.
  const chipRow = $<HTMLDivElement>('#prompt-chips')!;
  chipRow.addEventListener('scroll', chipEdges, { passive: true });
  chipRow.addEventListener('wheel', (e) => {
    if (chipRow.scrollWidth <= chipRow.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    chipRow.scrollLeft += e.deltaY;
    e.preventDefault();
  }, { passive: false });
  window.addEventListener('resize', chipEdges);
  $<HTMLButtonElement>('#btn-close-sheet')!.addEventListener('click', closeSheet);
  $<HTMLButtonElement>('#scrim')!.addEventListener('click', () => { toggleDrawer(false); toggleTSheet(false); closeSheet(); });
  $<HTMLButtonElement>('#btn-transcribe')!.addEventListener('click', openTranscribe);
  $<HTMLButtonElement>('#btn-close-tsheet')!.addEventListener('click', () => toggleTSheet(false));
  $<HTMLButtonElement>('#btn-save')!.addEventListener('click', saveDrafts);
  $<HTMLButtonElement>('#btn-discard')!.addEventListener('click', () => { drafts.clear(); goneStyles = []; redrawSheet(); toast('Changes discarded'); });
  getKv<PromptHistory>('promptHistory').then(h => { if (h) promptHistory = adoptHistory(h); }).catch(() => {});
  getKv<RemovedStyle[]>('removedStyles').then(r => { if (Array.isArray(r)) removedStyles = r; }).catch(() => {});
  $<HTMLButtonElement>('#btn-new')!.addEventListener('click', async () => {
    if (replyInFlight()) return;
    await store.newConversation();
    toggleDrawer(false);
    renderChat();
    focusComposer();
  });
  $<HTMLButtonElement>('#btn-attach')!.addEventListener('click', () => $<HTMLInputElement>('#file-input')!.click());
  $<HTMLInputElement>('#file-input')!.addEventListener('change', onFilesPicked);
  $<HTMLButtonElement>('#btn-send')!.addEventListener('click', onSendOrCancel);
  $<HTMLButtonElement>('#btn-resync')!.addEventListener('click', resyncFromST);

  // Track whether the user is pinned to the bottom; only auto-scroll if so.
  const chatRoot = $<HTMLDivElement>('#chat')!;
  chatRoot.addEventListener('scroll', () => { stickToBottom = atBottom(chatRoot); }, { passive: true });

  const ta = $<HTMLTextAreaElement>('#composer-input')!;
  ta.addEventListener('input', () => { autoGrow(ta); updateSendBtn(); });
  ta.addEventListener('keydown', (e) => {
    // Enter (no shift): send. Mobile: Enter = newline (default), so only desktop should send.
    if (e.key === 'Enter' && !e.shiftKey && !isMobile()) {
      e.preventDefault();
      onSendOrCancel();
    }
  });

  // Subscribe to store updates
  store.subscribe(() => {
    renderModelLabel();
    renderConvList();
    renderChat();
    renderPromptChips();
    updateSendBtn();
  });

  // Initial render
  renderModelLabel();
  renderConvList();
  renderChat();
  renderPromptChips();
  updateSendBtn();

  // Welcome / bootstrap nudge
  if (store.settings.app_mode === 'gemini' ? !geminiReady(store.settings) : !store.settings.proxy_password) {
    setTimeout(() => toast(store.settings.app_mode === 'gemini' ? 'Open Settings → Gemini → paste your API key' : 'Open Settings → fill in proxy URL & password', 'info'), 800);
  }
}

function isMobile() {
  return /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent);
}

function autoGrow(ta: HTMLTextAreaElement) {
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 220) + 'px';
}

function focusComposer() {
  const ta = $<HTMLTextAreaElement>('#composer-input');
  ta?.focus();
}

function updateSendBtn() {
  const btn = $<HTMLButtonElement>('#btn-send')!;
  const ta = $<HTMLTextAreaElement>('#composer-input')!;
  const hasContent = ta.value.trim().length > 0 || pendingAttachments.length > 0;
  if (store.streaming) {
    btn.classList.add('streaming', 'active');
    btn.textContent = '■';
    btn.setAttribute('aria-label', 'Stop');
    return;
  }
  btn.textContent = '↑';
  btn.setAttribute('aria-label', 'Send');
  btn.classList.remove('streaming');
  btn.classList.toggle('active', hasContent && !attachBusy);
}

function renderModelLabel() {
  const el = $<HTMLDivElement>('#model-label');
  if (!el) return;
  const gem = store.settings.app_mode === 'gemini';
  const m = gem ? activeGeminiModel(store.settings) : store.settings.claude_model;
  const tok = formatTokens(totalConversationTokens());
  el.textContent = `${m} · ${tok}`;
  const name = $<HTMLDivElement>('#app-name');
  if (name) name.textContent = gem ? 'Bubble ✦ Gemini' : 'Bubble';
}

// ─── Claude ⇄ Gemini (/gemini, /claude, or Settings) ───
let geminiModels: { id: string; out?: number }[] = [];
function geminiModelKey(): 'gemini_model' | 'openrouter_model' {
  return store.settings.gemini_source === 'openrouter' ? 'openrouter_model' : 'gemini_model';
}
function geminiModelOptions(): string[] {
  const fallback = store.settings.gemini_source === 'openrouter' ? OPENROUTER_GEMINI_MODELS : GEMINI_MODELS;
  return geminiModels.length ? geminiModels.map(m => m.id) : fallback;
}
// The list comes from the service itself, so new models appear without an app update.
// Cached copy first (instant, works offline); `live` asks the service again.
async function loadGeminiModels(live: boolean, s: Settings = store.settings): Promise<void> {
  geminiModels = await cachedGeminiModels(s);
  if (live && (s.gemini_source === 'openrouter' || s.gemini_api_key)) geminiModels = await fetchGeminiModels(s);
}

async function setMode(mode: Settings['app_mode']) {
  if (store.settings.app_mode === mode) { toast(mode === 'gemini' ? 'Already in Gemini mode ✦' : 'Already in Claude mode'); return; }
  applyMode(mode);
  await store.updateSettings({ app_mode: mode });
  buzz(12);
  if (mode === 'claude') { toast('Back to Claude 🫧'); return; }
  await loadGeminiModels(false).catch(() => {});
  if (geminiReady(store.settings)) {
    toast('Gemini mode ✦');
    if (!geminiModels.length) loadGeminiModels(true).catch(() => {});
  } else {
    // First visit: nothing works without a key, so go straight to where it is entered.
    toast('Gemini mode ✦ — paste your API key to start');
    renderSettingsSheet();
    toggleSheet(true);
  }
}

// ─── Token counter (chars/4 heuristic) ───
function approxTokens(text: string | undefined): number {
  return Math.ceil((text || '').length / 4);
}
function totalConversationTokens(): number {
  if (!store.current) return 0;
  let total = approxTokens(effectiveSystemPrompt());
  total += approxTokens(store.current.compactionSummary);
  for (const m of store.current.messages) {
    total += approxTokens(m.content);
    total += approxTokens(m.thinking);
    if (m.attachments) {
      for (const a of m.attachments) total += approxTokens(a.text);
    }
  }
  return total;
}
function formatTokens(n: number): string {
  if (n < 1000) return `${n} tok`;
  if (n < 100_000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n / 1000)}k`;
}

// ─── Prompt chips (the system prompt + every user style, toggleable inline) ───
// One row. With more styles than fit it scrolls sideways rather than stacking up over
// the conversation; a fade at either end says there is more that way.
let chipsHtml = '';
function renderPromptChips() {
  const root = $<HTMLDivElement>('#prompt-chips');
  if (!root) return;
  const s = store.settings;
  const chips = [
    { id: 'system_prompt_enabled', name: 'System', body: s.system_prompt, on: s.system_prompt_enabled },
    ...s.userstyles.map((st, i) => ({ id: `style:${st.id}`, name: styleName(st, i), body: st.body, on: st.enabled })),
  ];
  const html = chips.map(c => {
    const empty = !c.body || !c.body.trim();
    return `<button type="button" class="chip ${c.on ? 'on' : ''} ${empty ? 'empty' : ''}" aria-pressed="${c.on}" data-toggle-prompt="${escHtml(c.id)}" title="${escHtml(c.name)} — ${empty ? 'nothing written in it yet' : c.on ? 'on, tap to switch off' : 'off, tap to switch on'}">${escHtml(c.name)}</button>`;
  }).join('');
  // This runs on every store change (each chunk of a streaming reply included). Leave the
  // row alone unless it differs, and never let a redraw throw the scroll back to the start.
  if (html !== chipsHtml || !root.childElementCount) {
    const x = root.scrollLeft;
    root.innerHTML = chipsHtml = html;
    root.scrollLeft = x;
    root.querySelectorAll<HTMLButtonElement>('[data-toggle-prompt]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.togglePrompt!;
        if (id.startsWith('style:')) {
          await store.updateSettings({ userstyles: store.settings.userstyles.map(st => `style:${st.id}` === id ? { ...st, enabled: !st.enabled } : st) });
        } else {
          await store.updateSettings({ system_prompt_enabled: !store.settings.system_prompt_enabled });
        }
        buzz();
      });
    });
  }
  chipEdges();
}
function chipEdges() {
  const root = $<HTMLDivElement>('#prompt-chips');
  if (!root) return;
  root.classList.toggle('more-left', root.scrollLeft > 2);
  root.classList.toggle('more-right', root.scrollLeft + root.clientWidth < root.scrollWidth - 2);
}

// ─── Effective system prompt ───
function effectiveSystemPrompt(): string {
  const s = store.settings;
  const parts: string[] = [];
  if (store.current?.compactionSummary) {
    parts.push(`<previous_conversation_summary>\n${store.current.compactionSummary}\n</previous_conversation_summary>`);
  }
  // Whatever is switched on goes to the engine the chat is using, Claude or Gemini alike.
  // (The Transcribe page is separate: a transcript and its write-up have instructions of
  // their own, and a style meant for chatting has no business in meeting minutes.)
  if (s.system_prompt_enabled && s.system_prompt?.trim()) parts.push(s.system_prompt.trim());
  for (const st of s.userstyles) if (st.enabled && st.body.trim()) parts.push(st.body.trim());
  return parts.join('\n\n');
}

// ─── Model popover ───
function toggleModelPopover(force?: boolean) {
  const pop = $<HTMLDivElement>('#model-popover');
  if (!pop) return;
  const open = force === undefined ? pop.classList.contains('hidden') : force;
  if (open) {
    renderModelPopover();
    pop.classList.remove('hidden');
  } else {
    pop.classList.add('hidden');
  }
}

function renderModelPopover() {
  const s = store.settings;
  const toggle = $<HTMLDivElement>('#model-toggle');
  const gem = s.app_mode === 'gemini';
  const label = $<HTMLDivElement>('#model-toggle-label');
  if (label) label.textContent = gem ? `Gemini model · ${s.gemini_source === 'openrouter' ? 'OpenRouter' : 'Google'}` : 'Active model — tap to swap';
  if (toggle && gem) {
    const draw = () => {
      toggle.innerHTML = selectControl(geminiModelKey(), activeGeminiModel(store.settings), geminiModelOptions());
      toggle.querySelector('select')!.addEventListener('change', async (e) => {
        await store.updateSettings({ [geminiModelKey()]: (e.target as HTMLSelectElement).value } as any);
        buzz();
      });
    };
    draw();
    loadGeminiModels(!geminiModels.length).then(draw).catch(() => {});
  } else if (toggle) {
    const a = s.claude_model;
    const b = s.claude_alt_model || s.claude_model;
    toggle.innerHTML = `
      <button class="seg ${'on'}" data-pick="primary">${escHtml(a)}</button>
      <button class="seg" data-pick="alt">${escHtml(b)}</button>
    `;
    toggle.querySelector<HTMLButtonElement>('[data-pick="alt"]')?.addEventListener('click', async () => {
      // Swap primary <-> alt
      await store.updateSettings({ claude_model: b, claude_alt_model: a });
      renderModelPopover();
      buzz();
    });
  }
  const effortRow = $<HTMLDivElement>('#popover-effort');
  if (effortRow) {
    effortRow.innerHTML = ([['off', 'Off'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High'], ['max', 'Ultra']] as const)
      .map(([v, l]) => `<button type="button" class="seg ${s.thinking_effort === v ? 'on' : ''}" aria-pressed="${s.thinking_effort === v}" data-pop-effort="${v}">${l}</button>`)
      .join('');
    effortRow.querySelectorAll<HTMLButtonElement>('[data-pop-effort]').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const pick = btn.dataset.popEffort as Settings['thinking_effort'];
        effortRow.querySelectorAll<HTMLButtonElement>('[data-pop-effort]').forEach(b => {
          b.classList.toggle('on', b === btn);
          b.setAttribute('aria-pressed', String(b === btn));
        });
        await store.updateSettings({ thinking_effort: pick });
        buzz();
      });
    });
  }
  const tokens = totalConversationTokens();
  const tokRow = $<HTMLDivElement>('#token-row');
  if (tokRow) {
    tokRow.innerHTML = `
      <div class="tok-num">${formatTokens(tokens)}</div>
      <div class="tok-sub">approx tokens · using chars÷4</div>
    `;
  }
  const cmName = $<HTMLSpanElement>('#compact-model-name');
  if (cmName) cmName.textContent = gem ? activeGeminiModel(s) : s.compact_model;
  const wsTxt = $<HTMLSpanElement>('#ws-txt');
  if (wsTxt) {
    wsTxt.textContent = gem
      ? (s.gemini_source === 'openrouter' ? '🔍 Let Gemini search the web' : '🔍 Let Gemini search Google')
      : '🔍 Let Claude search the web';
  }
  const wsHint = $<HTMLDivElement>('#ws-hint');
  if (wsHint) {
    wsHint.textContent = gem
      ? (s.gemini_source === 'openrouter'
          ? 'Gemini searches the web via OpenRouter and cites sources under the reply.'
          : 'Gemini decides when to ground answers in live Google Search and cites sources.')
      : 'Claude decides when to search — ask something current, or say “search the web for…”. Requires proxy support.';
  }
  $<HTMLSpanElement>('#ws-toggle-el')?.classList.toggle('on', !!s.enable_web_search);
}

// ─── /compact: summarize current conversation, replace messages ───
let compacting = false;
async function runCompact() {
  if (compacting) return;
  if (!store.current || !store.current.messages.length) {
    toast('Nothing to compact yet', 'info');
    return;
  }
  if (store.streaming) { toast('Wait for the current response to finish', 'error'); return; }

  const s = store.settings;
  const gem = s.app_mode === 'gemini';
  if (gem) {
    if (!geminiReady(s)) {
      toast('Paste your API key in Settings → Gemini first', 'error');
      return;
    }
  } else {
    if (!s.reverse_proxy || !s.proxy_password) {
      toast('Set the proxy URL + password in Settings first', 'error');
      return;
    }
    if (!s.compact_model) { toast('No compact model set', 'error'); return; }
  }

  compacting = true;
  const beforeTokens = totalConversationTokens();
  toast('Compacting…');

  // Render the conversation as a single block of text inside a user message.
  // This avoids "conversation must end with user" 400 errors from Claude.
  const blocks: string[] = [];
  if (store.current!.compactionSummary) {
    blocks.push(`# Previous summary\n${store.current!.compactionSummary}`);
  }
  for (const m of store.current!.messages) {
    if (m.role === 'system') continue;
    blocks.push(`## ${m.role}\n${m.content || ''}`);
  }
  const conversationText = blocks.join('\n\n');

  const compactPrompt = `Summarize the following conversation concisely but information-densely. Preserve:
- The user's goals, intent, and any open questions
- Key decisions or conclusions
- Important facts, code snippets, or exact values shared
- State of ongoing tasks
- Notable preferences or style requirements

Output ONLY the summary as plain prose. Do NOT greet, do NOT comment, do NOT respond conversationally — your output replaces the conversation history.

<conversation>
${conversationText}
</conversation>`;

  let summary = '';
  try {
    if (gem) {
      await new Promise<void>((resolve, reject) => {
        streamGemini(
          s,
          [{ id: 'compact-input', role: 'user', content: compactPrompt, createdAt: Date.now() }],
          '',
          {
            onText: (delta) => { summary += delta; },
            onDone: ({ text }) => { if (!summary && text) summary = text; resolve(); },
            onError: (e) => reject(e),
          },
          undefined,
          { thinking: 'medium' },
        );
      });
    } else {
      await new Promise<void>((resolve, reject) => {
        streamChat(
          { ...store.settings, claude_model: s.compact_model, stream_openai: false, openai_max_tokens: 8000 },
          [{ id: 'compact-input', role: 'user', content: compactPrompt, createdAt: Date.now() }],
          '',
          {
            onText: (delta) => { summary += delta; },
            onDone: ({ text }) => { if (!summary && text) summary = text; resolve(); },
            onError: (e) => reject(e),
          },
        );
      });
    }
  } catch (e) {
    compacting = false;
    const err = (e as Error).message || String(e);
    console.error('Compact failed:', e);
    // Surface a hint when the model name looks like the culprit
    const hint = !gem && /model|404|invalid_request_error/i.test(err)
      ? `\n\nHint: your proxy may not recognize "${s.compact_model}". Try setting a different "Compact model" in Settings → Advanced (or sync from SillyTavern).`
      : '';
    toast(`Compact failed (tap to dismiss):\n${err}${hint}`, 'error');
    return;
  }

  if (!summary || !summary.trim()) {
    compacting = false;
    toast('Compact returned empty result', 'error');
    return;
  }

  // Persist into the conversation: clear messages, store summary
  const c = store.current!;
  // If there was already a previous summary, fold it in
  const merged = c.compactionSummary
    ? `${c.compactionSummary.trim()}\n\n---\n\n${summary.trim()}`
    : summary.trim();
  c.compactionSummary = merged;
  c.compactedAt = Date.now();
  c.compactedTokenCount = beforeTokens;
  c.messages = [];
  // Drop DOM cache for messages
  for (const [, el] of msgNodes) el.remove();
  msgNodes.clear();
  await store.saveCurrent();
  compacting = false;
  toast(`Compacted ✓ ${formatTokens(beforeTokens)} → ${formatTokens(approxTokens(summary))}`);
  buzz(20);
}

// ─── Drawer ───
function toggleDrawer(open: boolean) {
  const d = $('#drawer')!;
  const s = $('#scrim')!;
  d.classList.toggle('open', open);
  s.classList.toggle('open', open);
}

// Two overlapping sheets: "make a copy". Drawn, not typed — the glyphs for this are
// missing from too many phones' fonts.
const COPY_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/></svg>';

function renderConvList() {
  const list = $<HTMLDivElement>('#conv-list');
  if (!list) return;
  if (!store.conversations.length) {
    list.innerHTML = `<div style="padding:14px;color:var(--text-faint);font-size:13px;text-align:center;">No conversations yet.</div>`;
    return;
  }
  list.innerHTML = store.conversations.map(c => `
    <div class="conv-item ${store.current?.id === c.id ? 'active' : ''}" data-id="${c.id}">
      <div class="row">
        <div class="name">${escHtml(c.title || 'Untitled')}</div>
        <button class="dup" data-dup="${c.id}" aria-label="Duplicate this chat" title="Duplicate this chat">${COPY_ICON}</button>
        <button class="delete" data-del="${c.id}" aria-label="Delete">✕</button>
      </div>
      <div class="preview">${escHtml(lastMessagePreview(c.messages))}</div>
    </div>
  `).join('');
  list.querySelectorAll<HTMLDivElement>('.conv-item').forEach(it => {
    it.addEventListener('click', async (e) => {
      const tgt = e.target as HTMLElement;
      const dup = tgt.closest<HTMLElement>('[data-dup]');
      if (dup) {
        e.stopPropagation();
        await forkChat(dup.dataset.dup!);
        return;
      }
      if (tgt.dataset.del) {
        e.stopPropagation();
        if (replyInFlight()) return;
        if (confirm('Delete this conversation?')) await store.deleteCurrentConversation(tgt.dataset.del);
        return;
      }
      const id = it.dataset.id!;
      if (id !== store.current?.id && replyInFlight()) return;
      await store.selectConversation(id);
      toggleDrawer(false);
      scrollToBottomSoon(true);   // a chat opens at its latest message, wherever the last one was left
    });
  });
}

// Duplicate a chat, or branch one off at a message (AI Studio's "Make a copy" and "Branch
// from here"). Either way a new chat opens with the copied messages and the original is
// left exactly as it was.
async function forkChat(sourceId: string, upToMessageId?: string) {
  if (replyInFlight()) return;   // copying a half-written reply helps nobody
  const src = store.current?.id === sourceId ? store.current : store.conversations.find(c => c.id === sourceId);
  if (!src || (!src.messages.length && !src.compactionSummary)) { toast('Nothing in this chat to copy yet'); return; }
  let made: Conversation | null = null;
  try {
    made = await store.copyConversation(sourceId, upToMessageId);
  } catch (e) {
    toast(`Couldn't make the copy: ${(e as Error).message || e}`, 'error');
    return;
  }
  if (!made) { toast("Couldn't find that chat to copy", 'error'); return; }
  toggleDrawer(false);
  toggleModelPopover(false);
  renderChat();
  scrollToBottomSoon(true);
  const endsOnYours = made.messages.at(-1)?.role === 'user';
  toast(upToMessageId
    ? `Branched ✓ — you are in the new chat${endsOnYours ? '. Press Resend under your message for a reply, or edit it first' : ''}`
    : 'Duplicated ✓ — you are in the copy');
  buzz();
}

function lastMessagePreview(msgs: Message[]): string {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].content) return msgs[i].content.slice(0, 80);
  }
  return '';
}

// ─── Chat view (incremental DOM, perf-aware) ───

const msgNodes = new Map<string, HTMLElement>();
let streamingMsgId: string | null = null;

function ensureChatRoot(): HTMLDivElement | null {
  return $<HTMLDivElement>('#chat');
}

function renderEmptyState(root: HTMLDivElement) {
  const gem = store.settings.app_mode === 'gemini';
  root.innerHTML = `
    <div class="chat-empty">
      <div>
        <div class="logo">${gem ? '✦' : '🫧'}</div>
        <div class="title">${gem ? 'Gemini mode' : 'Start a conversation'}</div>
        <div class="sub">${gem ? 'Chatting with Gemini. For a transcript or meeting minutes from a recording, tap 🎙 up top. /claude to go back.' : 'Anything goes — code, debugging, prose, weird hypotheticals'}</div>
      </div>
    </div>`;
  msgNodes.clear();
}

function renderChat() {
  const root = ensureChatRoot();
  if (!root) return;
  const c = store.current;
  if (!c || (!c.messages.length && !c.compactionSummary)) { renderEmptyState(root); return; }

  // Reconcile DOM with messages list: keep nodes for messages that still exist,
  // create/delete only what's necessary, no big rebuild.
  if (root.querySelector('.chat-empty')) root.innerHTML = '';

  // Render compaction card if present
  renderCompactionCard(root, c);

  const wantedSet = new Set(c.messages.map(m => m.id));
  for (const [id, el] of msgNodes) {
    if (!wantedSet.has(id)) { el.remove(); msgNodes.delete(id); }
  }

  // Account for the compaction card sitting at the top of #chat (if present).
  const offset = root.querySelector('.compaction-card') ? 1 : 0;
  for (let i = 0; i < c.messages.length; i++) {
    const m = c.messages[i];
    let el = msgNodes.get(m.id);
    if (!el) {
      el = createMessageEl(m);
      msgNodes.set(m.id, el);
    } else {
      updateMessageEl(el, m);
    }
    const existing = root.children[i + offset];
    if (existing !== el) root.insertBefore(el, existing || null);
  }

  // (Removal of stray nodes handled implicitly by msgNodes pruning above.)

  // Mark the last message: that is where "Resend" may show (see messageInnerHtml).
  const tail = c.messages.length ? msgNodes.get(c.messages[c.messages.length - 1].id) : undefined;
  for (const el of root.querySelectorAll('.msg.tail')) if (el !== tail) el.classList.remove('tail');
  tail?.classList.add('tail');

  scrollToBottomSoon();
}

function renderCompactionCard(root: HTMLElement, c: { compactionSummary?: string; compactedAt?: number; compactedTokenCount?: number; }) {
  let card = root.querySelector<HTMLDivElement>('.compaction-card');
  if (!c.compactionSummary) { card?.remove(); return; }
  if (!card) {
    card = document.createElement('div');
    card.className = 'compaction-card';
    root.prepend(card);
  } else if (root.firstChild !== card) {
    root.prepend(card);
  }
  const when = c.compactedAt ? new Date(c.compactedAt).toLocaleString() : '';
  const before = c.compactedTokenCount ?? 0;
  const after = approxTokens(c.compactionSummary);
  card.innerHTML = `
    <div class="head">
      <span class="ico">📦</span>
      <div class="meta">
        <div class="t">Compacted ${when}</div>
        <div class="s">${formatTokens(before)} → ${formatTokens(after)} (~${Math.round((1 - after / Math.max(before, 1)) * 100)}% smaller)</div>
      </div>
      <button class="expand" aria-label="View summary">▾</button>
    </div>
    <div class="body hidden">
      <pre>${escHtml(c.compactionSummary)}</pre>
      <div class="actions">
        <button class="btn-secondary" data-act="recompact">Compact again</button>
        <button class="btn-secondary" data-act="clear-compaction">Clear summary</button>
      </div>
    </div>
  `;
  const exp = card.querySelector<HTMLButtonElement>('.expand');
  const body = card.querySelector<HTMLDivElement>('.body');
  exp?.addEventListener('click', () => {
    body?.classList.toggle('hidden');
    if (exp) exp.textContent = body?.classList.contains('hidden') ? '▾' : '▴';
  });
  card.querySelector<HTMLButtonElement>('[data-act="recompact"]')?.addEventListener('click', () => runCompact());
  card.querySelector<HTMLButtonElement>('[data-act="clear-compaction"]')?.addEventListener('click', async () => {
    if (!confirm('Remove the conversation summary? Messages stay, but the summary context is dropped.')) return;
    if (store.current) {
      store.current.compactionSummary = undefined;
      store.current.compactedAt = undefined;
      store.current.compactedTokenCount = undefined;
      await store.saveCurrent();
    }
  });
}

let scrollPending = false;
let stickToBottom = true;
function atBottom(root: HTMLElement): boolean {
  return root.scrollHeight - root.scrollTop - root.clientHeight < 90;
}
function scrollToBottomSoon(forceStick = false) {
  if (forceStick) stickToBottom = true;
  if (!stickToBottom) return;
  if (scrollPending) return;
  scrollPending = true;
  requestAnimationFrame(() => {
    scrollPending = false;
    const root = ensureChatRoot();
    if (root) root.scrollTop = root.scrollHeight;
  });
}

// Scroll a specific message to the top of the chat viewport (with a little breathing
// room), so a new/regenerating turn sits up top and the reply streams in below it.
function scrollMsgToTop(id: string) {
  requestAnimationFrame(() => {
    const root = ensureChatRoot();
    const el = msgNodes.get(id);
    if (!root || !el) return;
    // Measured against the scroller itself: el.offsetTop is relative to .app-shell, so
    // it also counts the top bar and the notch inset and would overshoot by that much.
    const top = el.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
    root.scrollTop = Math.max(0, top - 12);
  });
}

function createMessageEl(m: Message): HTMLElement {
  const el = document.createElement('div');
  el.className = `msg ${m.role}`;
  el.dataset.id = m.id;
  el.innerHTML = messageInnerHtml(m, false);
  bindMessageHandlers(el);
  return el;
}

function updateMessageEl(el: HTMLElement, m: Message) {
  if (m.id === streamingMsgId) {
    updateStreamingBody(el, m);
    return;
  }
  // Skip re-render when the message hasn't actually changed
  const sig = msgSig(m);
  if (el.dataset.sig === sig) return;
  el.dataset.sig = sig;
  el.classList.remove('streaming');
  el.innerHTML = messageInnerHtml(m, false);
  bindMessageHandlers(el);
}

function msgSig(m: Message): string {
  return [
    m.content?.length || 0,
    m.thinking?.length || 0,
    m.error || '',
    m.activeVariant ?? -1,
    m.variants?.length || 0,
    m.attachments?.length || 0,
    m.webSources?.length || 0,
    m.webSearchQueries?.length || 0,
    (m.transcripts || []).map(j => `${j.done ? 1 : 0}${j.parts.map(p => (p.flaw ? 'f' : p.done ? 'd' : '-')).join('')}`).join(','),
    m.offerDismissed ? 1 : 0,
    store.settings.chat_mode,   // doc-offer bar visibility depends on the mode → bust cache on toggle
  ].join('|');
}

let lastMdRender = 0;
function updateStreamingBody(el: HTMLElement, m: Message, force = false) {
  // Ignore stale calls for a message that has already finished streaming.
  if (m.id !== streamingMsgId) return;
  // Initial scaffold if missing
  if (!el.querySelector('.bubble')) {
    el.innerHTML = messageInnerHtml(m, true);
    bindMessageHandlers(el);
  }
  let body = el.querySelector<HTMLDivElement>('.stream-body');
  if (!body) {
    el.innerHTML = messageInnerHtml(m, true);
    bindMessageHandlers(el);
    body = el.querySelector('.stream-body');
  }
  el.classList.add('streaming');

  // Thinking block: ensure exists when needed, update text
  if (m.thinking) {
    let think = el.querySelector<HTMLDivElement>('.thinking');
    if (!think) {
      const bubble = el.querySelector('.bubble');
      if (bubble) {
        const wrap = document.createElement('div');
        wrap.innerHTML = `<div class="thinking-toggle">▾ Thoughts</div><div class="thinking"></div>`;
        bubble.prepend(wrap.children[1]);
        bubble.prepend(wrap.children[0]);
      }
      think = el.querySelector<HTMLDivElement>('.thinking');
    }
    if (think) think.textContent = m.thinking;
  }

  if (!body) return;

  // Before the first token: show animated typing dots.
  if (!m.content) {
    if (!body.querySelector('.typing')) {
      body.innerHTML = `<div class="typing"><span></span><span></span><span></span></div>`;
    }
    return;
  }

  // Throttle the (cheap, highlight-free) markdown re-parse to ~30fps for long
  // messages so we never thrash layout. Short messages render every frame.
  const now = performance.now();
  // The interval stretches with the text: re-parsing a 300-page transcript 30 times a
  // second would freeze a phone, and nobody reads the far end of it that fast anyway.
  if (!force && m.content.length > 400 && now - lastMdRender < Math.min(1500, 33 + m.content.length / 150)) return;
  lastMdRender = now;

  body.innerHTML = renderMarkdownStreaming(m.content);
  appendStreamCaret(body);
}

// Tuck a blinking caret after the last piece of text, like claude.ai.
function appendStreamCaret(body: HTMLElement) {
  const caret = document.createElement('span');
  caret.className = 'stream-caret';
  const last = body.lastElementChild;
  const inlineHosts = ['P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TD', 'TH', 'BLOCKQUOTE'];
  if (last && inlineHosts.includes(last.tagName)) last.appendChild(caret);
  else body.appendChild(caret);
}

function messageInnerHtml(m: Message, isStreaming: boolean): string {
  const imageHtml = (m.attachments || []).filter(a => a.kind === 'image' && a.dataUrl)
    .map(a => `<img src="${a.dataUrl}" alt="${escHtml(a.name)}" />`).join('');
  const fileHtml = (m.attachments || []).filter(a => a.kind !== 'image')
    .map(a => `<div class="file-chip"><span>${a.kind === 'media' ? (a.mime.startsWith('video/') ? '🎬' : '🎧') : '📎'}</span><span class="name">${escHtml(a.name)}</span><span class="size">${a.duration ? `${clock(a.duration)} · ` : ''}${formatBytes(a.size)}</span></div>`).join('');

  // Transcription jobs: carry on with an unfinished one, redo doubtful parts, get the file.
  let transcriptHtml = '';
  const jobs = m.role === 'assistant' && !isStreaming ? m.transcripts : undefined;
  if (jobs?.length) {
    const parts = jobs.flatMap(j => j.parts);
    const done = parts.filter(p => p.done).length;
    const flagged = parts.filter(p => p.flaw).length;
    const again = jobs.some(j => !j.done)
      ? `▶ Resume${parts.length > 1 ? ` — ${done} of ${parts.length} parts done` : ''}`
      : flagged ? `↻ Redo flagged part${flagged === 1 ? '' : 's'}` : '';
    transcriptHtml = `<div class="transcript-actions">${
      again ? `<button data-action="transcript-resume" data-mid="${m.id}">${again}</button>` : ''}${
      (m.content || '').trim() ? `<button data-action="transcript-md" data-mid="${m.id}">⬇ Save transcript (.md)</button>` : ''}</div>`;
  } else if (m.role === 'assistant' && !isStreaming && (m.content || '').trim()) {
    const list = store.current?.messages || [];
    if (list[list.indexOf(m) - 1]?.writeup) transcriptHtml = `<div class="transcript-actions"><button data-action="writeup-md" data-mid="${m.id}">⬇ Save summary (.md)</button></div>`;
  }

  const thinkingHtml = m.thinking
    ? `<div class="thinking-toggle">▾ Thoughts</div><div class="thinking">${escHtml(m.thinking)}</div>`
    : '';

  const bodyHtml = isStreaming
    ? `<div class="stream-body">${m.content ? renderMarkdownStreaming(m.content) : ''}</div>`
    : (m.role === 'assistant'
        ? renderMarkdown(m.content || '')
        : `<div style="white-space:pre-wrap;">${escHtml(m.content || '')}</div>`);

  const errHtml = m.error
    ? `<div style="color:var(--danger);font-size:12px;padding:6px 0;">⚠ ${escHtml(m.error)}</div>`
    : '';

  const navigator = renderVariantNavigator(m);

  const saveMenu = m.role === 'assistant'
    ? `<span class="save-wrap">
        <button data-action="save-toggle" data-mid="${m.id}">Save ▾</button>
        <span class="save-menu hidden">
          <button data-action="save-md" data-mid="${m.id}">Markdown</button>
          <button data-action="save-pdf" data-mid="${m.id}">PDF</button>
          <button data-action="save-docx" data-mid="${m.id}">DOCX</button>
          <button data-action="save-html" data-mid="${m.id}">HTML</button>
          <button data-action="save-xlsx" data-mid="${m.id}">XLSX</button>
        </span>
      </span>`
    : '';

  // "Resend" is in every message of yours but shown (style.css) only where it applies: on
  // the last message of the chat, when nothing has answered it — the reply was deleted,
  // the send failed before it began, or this chat was branched off at this point. Being
  // last is marked on the element by renderChat rather than decided here, so that a
  // message is not rebuilt (pictures and all) each time something is added after it.
  const meta = `
    <div class="meta">
      ${m.role === 'user' ? `<button class="resend" data-action="resend" data-mid="${m.id}" title="Ask for a reply to this message">Resend ▸</button>` : ''}
      ${m.role !== 'system' ? `<button data-action="edit" data-mid="${m.id}">Edit</button>` : ''}
      <button data-action="copy" data-mid="${m.id}">Copy</button>
      <button data-action="delete" data-mid="${m.id}">Delete</button>
      ${m.role === 'assistant' ? `<button data-action="regen" data-mid="${m.id}">Regenerate</button>` : ''}
      ${m.role !== 'system' ? `<button data-action="branch" data-mid="${m.id}" title="Branch from here: a new chat with everything up to and including this message. This chat stays as it is.">Branch</button>` : ''}
      ${saveMenu}
    </div>
  `;

  const hasSearch = !isStreaming && ((m.webSources && m.webSources.length) || (m.webSearchQueries && m.webSearchQueries.length));
  const queryPills = (m.webSearchQueries && m.webSearchQueries.length)
    ? `<div class="search-queries">${m.webSearchQueries.map(q => `<span class="sq">🔍 ${escHtml(q)}</span>`).join('')}</div>`
    : '';
  const sourceCards = (m.webSources && m.webSources.length)
    ? `<div class="sources-head">Sources</div>${m.webSources.map(s => {
        const safe = /^https?:\/\//i.test(s.url);  // only allow real web links
        const inner = `<span class="t">${escHtml(s.title || s.url)}</span><span class="u">${escHtml(hostOf(s.url))}</span>`;
        return safe
          ? `<a class="source" href="${escHtml(s.url)}" target="_blank" rel="noopener noreferrer">${inner}</a>`
          : `<div class="source">${inner}</div>`;
      }).join('')}`
    : '';
  const sourcesHtml = hasSearch ? `<div class="sources">${queryPills}${sourceCards}</div>` : '';

  // The proactive "save as document" bar only shows in Work mode — in Casual it'd
  // ambush every table/ASCII-art reply with a vibe-killing "WANNA DOWNLOAD??".
  const offerHtml = (store.settings.chat_mode === 'work' && !isStreaming && m.role === 'assistant' && !m.offerDismissed) ? docOfferHtml(m) : '';

  return `
    ${imageHtml ? `<div class="images">${imageHtml}</div>` : ''}
    ${fileHtml ? `<div class="files">${fileHtml}</div>` : ''}
    ${(m.content || m.thinking || m.error || isStreaming) ? `<div class="bubble">${thinkingHtml}${bodyHtml}${errHtml}</div>` : ''}
    ${sourcesHtml}
    ${transcriptHtml}
    ${offerHtml}
    ${navigator}
    ${meta}
  `;
}

function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

// Heuristic: if a finished reply looks like a document or contains a table,
// surface a one-tap "save it" offer using the same generators as the Save menu.
function docOfferHtml(m: Message): string {
  const md = m.content || '';
  if (!md.trim()) return '';
  const hasTable = /^\s*\|.*\|.*\r?\n\s*\|[\s:|-]+\|/m.test(md);
  const docLike = /^#{1,3}\s/m.test(md) && md.length > 600;
  if (!hasTable && !docLike) return '';
  const btns: string[] = [];
  if (docLike) btns.push(
    `<button data-action="save-pdf" data-mid="${m.id}">📄 PDF</button>`,
    `<button data-action="save-docx" data-mid="${m.id}">DOCX</button>`,
  );
  if (hasTable) btns.push(`<button data-action="save-xlsx" data-mid="${m.id}">📊 Excel</button>`);
  const label = hasTable && !docLike ? 'Looks like a table' : 'Looks like a document';
  return `<div class="doc-offer"><span class="lbl">✨ ${label} — save it:</span><span class="acts">${btns.join('')}</span><button class="dismiss" data-action="dismiss-offer" data-mid="${m.id}" aria-label="Dismiss">✕</button></div>`;
}

function renderVariantNavigator(m: Message): string {
  if (!m.variants || m.variants.length < 2) return '';
  const idx = (m.activeVariant ?? 0) + 1;
  const tot = m.variants.length;
  return `<div class="variant-nav">
    <button data-action="prev-variant" data-mid="${m.id}" aria-label="Previous">‹</button>
    <span>${idx} / ${tot}</span>
    <button data-action="next-variant" data-mid="${m.id}" aria-label="Next">›</button>
  </div>`;
}

function bindMessageHandlers(el: HTMLElement) {
  el.querySelectorAll<HTMLButtonElement>('[data-action]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      handleMessageAction(btn.dataset.action!, btn.dataset.mid!);
    });
  });
  el.querySelectorAll<HTMLDivElement>('.thinking-toggle').forEach(t => {
    t.addEventListener('click', () => {
      const next = t.nextElementSibling as HTMLElement | null;
      if (next) next.classList.toggle('hidden');
    });
  });
  enhanceCodeBlocks(el);
}

// Give every fenced code block a header (language label + Copy), and an
// Artifacts-style live Preview for html/svg blocks rendered in a sandboxed
// iframe. Skipped while streaming (the code isn't complete yet).
function enhanceCodeBlocks(el: HTMLElement) {
  if (el.querySelector('.stream-body')) return; // mid-stream; wait for final render
  el.querySelectorAll<HTMLPreElement>('.bubble pre').forEach(pre => {
    if (pre.dataset.enhanced) return;
    const code = pre.querySelector('code');
    if (!code) return;
    pre.dataset.enhanced = '1';

    const lang = ([...code.classList].find(c => c.startsWith('language-')) || '').slice(9).toLowerCase();
    const previewable = /^(html|svg|xml)$/.test(lang);
    const isCsv = lang === 'csv';

    const wrap = document.createElement('div');
    wrap.className = 'code-wrap';
    const head = document.createElement('div');
    head.className = 'code-head';
    head.innerHTML = `
      <span class="lang">${escHtml(lang || 'code')}</span>
      <div class="acts">
        ${previewable ? `<button class="ca-btn ca-prev" type="button">▶ Preview</button>` : ''}
        ${previewable ? `<button class="ca-btn ca-dl" type="button">⬇ file</button>` : ''}
        ${isCsv ? `<button class="ca-btn ca-xlsx" type="button">⬇ xlsx</button>` : ''}
        <button class="ca-btn ca-copy" type="button">Copy</button>
      </div>`;
    pre.replaceWith(wrap);
    wrap.appendChild(head);
    wrap.appendChild(pre);

    head.querySelector<HTMLButtonElement>('.ca-copy')!.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(code.textContent || ''); toast('Code copied'); }
      catch { toast('Copy failed', 'error'); }
    });

    head.querySelector<HTMLButtonElement>('.ca-dl')?.addEventListener('click', async () => {
      const ext = lang === 'svg' ? 'svg' : 'html';
      const mime = lang === 'svg' ? 'image/svg+xml' : 'text/html';
      const { downloadBlob } = await import('./export-doc');
      downloadBlob(`artifact.${ext}`, new Blob([code.textContent || ''], { type: mime }));
      toast(`Downloaded .${ext} ✓`);
    });

    head.querySelector<HTMLButtonElement>('.ca-xlsx')?.addEventListener('click', async () => {
      try { const { csvToXlsx } = await import('./export-doc'); await csvToXlsx(code.textContent || '', 'table'); toast('Saved XLSX ✓'); }
      catch (e) { toast((e as Error).message || 'Export failed', 'error'); }
    });

    if (previewable) {
      let frame: HTMLIFrameElement | null = null;
      let showing = false;
      const btn = head.querySelector<HTMLButtonElement>('.ca-prev')!;
      btn.addEventListener('click', () => {
        if (!frame) {
          frame = document.createElement('iframe');
          frame.className = 'artifact-frame';
          // No allow-same-origin → the artifact can run scripts but can't touch the app.
          frame.setAttribute('sandbox', 'allow-scripts allow-popups allow-forms allow-modals');
          const src = code.textContent || '';
          frame.srcdoc = lang === 'svg' || lang === 'xml'
            ? `<!doctype html><html><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#fff">${src}</body></html>`
            : src;
          wrap.appendChild(frame);
        }
        showing = !showing;
        wrap.classList.toggle('previewing', showing);
        btn.textContent = showing ? '◼ Code' : '▶ Preview';
      });
    }
  });
}

async function handleMessageAction(action: string, mid: string) {
  const c = store.current;
  if (!c) return;
  const msg = c.messages.find(m => m.id === mid);
  if (!msg) return;
  // These rewrite the conversation, and a reply that is still streaming keeps writing
  // into it. Regenerate was the worst case: it started a second stream in the same
  // bubble, and the two took turns overwriting each other's text. Stop the one in
  // flight and let it finish saving before touching anything.
  if (store.streaming && /^(regen|edit|delete|prev-variant|next-variant)$/.test(action)) {
    abortCtrl?.abort();
    await streamSettled;
  }
  if (action === 'copy') {
    try { await navigator.clipboard.writeText(msg.content || ''); toast('Copied'); } catch { toast('Copy failed', 'error'); }
  } else if (action === 'delete') {
    c.messages = c.messages.filter(m => m.id !== mid);
    msgNodes.get(mid)?.remove();
    msgNodes.delete(mid);
    await store.saveCurrent();
  } else if (action === 'edit') {
    enterEditMode(msg);
  } else if (action === 'regen') {
    // Regenerating a transcript from the build before the Transcribe page: keep it a job.
    const before = c.messages[c.messages.indexOf(msg) - 1];
    if (msg.transcripts?.length && before?.role === 'user' && !before.transcribe) before.transcribe = { ask: before.content.trim() || undefined };
    if (await store.forkForRegenerate(mid)) {
      // Re-mount the now-empty assistant message before streaming
      renderChat();
      await streamAndAppend(mid);
    }
  } else if (action === 'prev-variant') {
    if (!msg.variants || msg.variants.length < 2) return;
    const i = ((msg.activeVariant ?? 0) - 1 + msg.variants.length) % msg.variants.length;
    await store.switchVariant(mid, i);
    buzz();
  } else if (action === 'next-variant') {
    if (!msg.variants || msg.variants.length < 2) return;
    const i = ((msg.activeVariant ?? 0) + 1) % msg.variants.length;
    await store.switchVariant(mid, i);
    buzz();
  } else if (action === 'save-toggle') {
    msgNodes.get(mid)?.querySelector('.save-menu')?.classList.toggle('hidden');
  } else if (action === 'dismiss-offer') {
    msg.offerDismissed = true;
    await store.saveCurrent();
  } else if (action === 'transcript-md') {
    saveTranscript(msg);
  } else if (action === 'writeup-md') {
    saveWriteup(msg);
  } else if (action === 'transcript-resume') {
    if (store.streaming) { toast('Still working on a reply — stop that one first'); return; }
    await streamAndAppend(mid, { resume: true });
  } else if (action === 'branch') {
    await forkChat(c.id, mid);
  } else if (action === 'resend') {
    if (store.streaming || repliesUnderWay > 0) return;
    if (msg.role !== 'user' || c.messages.at(-1)?.id !== mid) return;
    buzz();
    await streamAndAppend();
  } else if (action.startsWith('save-')) {
    await saveReplyAs(action.slice(5), msg);
    msgNodes.get(mid)?.querySelector('.save-menu')?.classList.add('hidden');
  }
}

async function saveReplyAs(fmt: string, msg: Message) {
  const md = msg.content || '';
  if (!md.trim()) { toast('Nothing to save in this reply', 'info'); return; }
  const title = store.current?.title || 'bubble-reply';
  if (fmt === 'md') { deliver({ name: `${safeStem(title)}.md`, text: `${md.trim()}\n` }, false); return; }
  try {
    const ex = await import('./export-doc');
    if (fmt === 'pdf') { ex.saveReplyAsPdf(md, title); }
    else if (fmt === 'html') { ex.saveReplyAsHtml(md, title); toast('Saved HTML ✓'); }
    else if (fmt === 'docx') { toast('Building DOCX…'); await ex.saveReplyAsDocx(md, title); toast('Saved DOCX ✓'); }
    else if (fmt === 'xlsx') { await ex.saveTablesAsXlsx(md, title); toast('Saved XLSX ✓'); }
    buzz(12);
  } catch (e) {
    toast((e as Error).message || 'Export failed', 'error');
  }
}

function enterEditMode(m: Message) {
  const el = msgNodes.get(m.id);
  if (!el) return;
  const bubble = el.querySelector('.bubble') as HTMLDivElement | null;
  if (!bubble) return;
  el.classList.add('editing');
  bubble.innerHTML = `
    <textarea class="edit-input">${escHtml(m.content || '')}</textarea>
    <div class="edit-actions">
      <button class="btn-secondary" data-edit-cancel>Cancel</button>
      <button class="btn-primary" data-edit-save>${m.role === 'user' ? 'Save & resend' : 'Save'}</button>
    </div>
  `;
  const ta = bubble.querySelector('textarea') as HTMLTextAreaElement;
  ta.focus();
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 320) + 'px';
  ta.addEventListener('input', () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 320) + 'px';
  });
  bubble.querySelector('[data-edit-cancel]')?.addEventListener('click', () => {
    el.classList.remove('editing');
    delete el.dataset.sig; // edit replaced innerHTML without changing the sig; force a rebuild
    updateMessageEl(el, m);
  });
  bubble.querySelector('[data-edit-save]')?.addEventListener('click', async () => {
    const newContent = ta.value;
    el.classList.remove('editing');
    if (m.role === 'user') {
      await store.forkAtMessage(m.id, { content: newContent });
      renderChat();
      await streamAndAppend();
    } else {
      await store.forkAtMessage(m.id, { content: newContent });
      renderChat();
    }
  });
}

// A reply the API declined, cut short or paused comes back as a normal success, so say
// what happened on the message itself — otherwise half a sentence (or nothing at all)
// looks like the whole answer.
function describeStop(stop: StopInfo, hasText: boolean, gemini = store.settings.app_mode === 'gemini'): string {
  if (stop.reason === 'loop') {
    return 'Stopped — the model got stuck repeating the same passage, so Bubble cut it off rather than let it run to the limit. The repeated part is at the end; send "continue from [the last good timestamp]" or regenerate.';
  }
  if (gemini) {
    if (stop.reason === 'length') {
      return hasText
        ? 'Stopped — this reply was extended as many times as Bubble allows. Send "continue" to keep going.'
        : 'The model used its whole output allowance without writing anything (usually all spent on thinking). Regenerate, or pick another model.';
    }
    return `Gemini stopped this reply${stop.category ? ` (${stop.category})` : ''}.${hasText ? ' The text above is incomplete.' : ''}${
      stop.category === 'RECITATION' ? ' That one means the output matched existing published text too closely; rewording the request usually gets past it.' : ''}`;
  }
  if (stop.reason === 'length') return 'Cut off — this reply hit the response length limit (Max Response Tokens in Settings).';
  if (stop.reason === 'paused') return 'The API paused this turn before it finished. Regenerate to try again.';
  let s = `The API declined this reply${stop.category ? ` (safety check: ${stop.category})` : ''}.`;
  if (hasText) s += ' The text above is incomplete.';
  if (stop.explanation) s += ` ${stop.explanation}`;
  // The one category with a known, fixable cause on the prompt side — and where trying
  // again unchanged, or on another model, is documented not to help.
  if (stop.category === 'reasoning_extraction') {
    s += ' This usually means a prompt asks the model to write out its thinking — a thinking or scratchpad section, or numbered thinking steps. Take that part out (and turn on Thinking in Settings to see its reasoning instead); sending the same thing again will be declined again.';
  }
  if (stop.requestId) s += ` Request ${stop.requestId}.`;
  return s;
}

// A reply in flight is written into the chat that is open. Leaving that chat would cut it
// adrift — for a long transcription, an hour of work with nowhere to land — so moving to
// another chat waits until the reply is finished or stopped.
function replyInFlight(): boolean {
  if (!store.streaming) return false;
  toast('A reply is still coming in here — let it finish, or stop it first (■)');
  return true;
}

// ─── Send / cancel ───
async function onSendOrCancel() {
  if (store.streaming) {
    abortCtrl?.abort();
    return;
  }
  const ta = $<HTMLTextAreaElement>('#composer-input')!;
  if (attachBusy) { toast('Still preparing your attachment — one sec…'); return; }
  const text = ta.value.trim();
  if (!text && pendingAttachments.length === 0) return;

  // Slash commands
  const cmd = text.toLowerCase();
  if ((cmd === '/gemini' || cmd === '/claude') && pendingAttachments.length === 0) {
    ta.value = '';
    autoGrow(ta);
    updateSendBtn();
    await setMode(cmd === '/gemini' ? 'gemini' : 'claude');
    return;
  }
  if (cmd === '/transcribe' && pendingAttachments.length === 0) {
    ta.value = '';
    autoGrow(ta);
    updateSendBtn();
    openTranscribe();
    return;
  }
  if (text === '/compact' && pendingAttachments.length === 0) {
    ta.value = '';
    autoGrow(ta);
    await runCompact();
    return;
  }

  const userMsg: Message = {
    id: newId(),
    role: 'user',
    content: text,
    attachments: pendingAttachments.length ? pendingAttachments : undefined,
    createdAt: Date.now(),
  };
  const draft = { text: ta.value, attachments: pendingAttachments };
  ta.value = '';
  autoGrow(ta);
  pendingAttachments = [];
  renderAttachments();

  try {
    if (!store.current) await store.newConversation();
    await store.appendMessage(userMsg);
  } catch (e) {
    // The browser refused to store the message (out of space, usually). Put the draft
    // back in the composer instead of letting text + attachments vanish without a trace.
    if (store.current) store.current.messages = store.current.messages.filter(m => m.id !== userMsg.id);
    ta.value = draft.text;
    autoGrow(ta);
    pendingAttachments = draft.attachments;
    renderAttachments();
    renderChat();
    updateSendBtn();
    toast(`Couldn't save that message, so it wasn't sent: ${(e as Error).message || e}`, 'error');
    return;
  }
  buzz();
  await streamAndAppend();
}

// From the moment a reply is asked for until it is over, the chat is marked as busy with
// it — which is what keeps "Resend" (offered under a message nothing has answered) from
// showing, or working, while the answer to that very message is on its way.
let repliesUnderWay = 0;   // one can start from inside another (a transcript, then its write-up)
async function streamAndAppend(reuseAssistantId?: string, opts: { resume?: boolean } = {}) {
  const chat = $<HTMLDivElement>('#chat');
  repliesUnderWay++;
  chat?.classList.add('launching');
  try { await runReply(reuseAssistantId, opts); }
  finally { if (--repliesUnderWay === 0) chat?.classList.remove('launching'); }
}

async function runReply(reuseAssistantId?: string, opts: { resume?: boolean } = {}) {
  if (!store.current) return;
  const s = store.settings;
  const gem = s.app_mode === 'gemini';
  // The turn being answered decides who answers it. A transcription job, and the write-up
  // that follows one, always go to Gemini at full thinking effort — whatever engine the
  // app is in. Everything else goes to that engine.
  const all = store.current.messages;
  const at = reuseAssistantId ? all.findIndex(m => m.id === reuseAssistantId) : all.length;
  const turn = at > 0 ? all[at - 1] : undefined;
  const recording = turn?.role === 'user' && !!turn.attachments?.some(a => a.kind === 'media');
  // A job begun in the build where a recording attached in Gemini chat was transcribed on
  // the spot. What was typed with it was the request for the final document.
  if (recording && !turn!.transcribe && opts.resume && all[at]?.transcripts?.length) turn!.transcribe = { ask: turn!.content.trim() || undefined };
  const transcribing = recording && !!turn!.transcribe;
  const writingUp = !transcribing && turn?.role === 'user' && !!turn.writeup;
  const viaGemini = gem || transcribing || writingUp;
  if (viaGemini && !geminiReady(s)) {
    toast('Paste your API key in Settings → Gemini first', 'error');
    return;
  }
  if (!viaGemini && (!s.reverse_proxy || !s.proxy_password)) {
    toast('Set the proxy URL + password in Settings first', 'error');
    return;
  }

  if (!transcribing && !writingUp) {
    store.current.model = gem ? activeGeminiModel(s) : s.claude_model;
  }
  let asstId: string;
  if (reuseAssistantId) {
    asstId = reuseAssistantId;
  } else {
    asstId = newId();
    const asstMsg: Message = { id: asstId, role: 'assistant', content: '', createdAt: Date.now() };
    store.current.messages.push(asstMsg);
    await store.saveCurrent();
  }

  // Resuming a transcript carries on in the same reply: what it has stays, its old notice goes.
  const resumed = opts.resume ? store.current.messages.find(m => m.id === asstId) : undefined;
  if (resumed) resumed.error = undefined;

  store.streaming = true;
  keepAwake(true);
  streamingMsgId = asstId;
  // Anchor the new turn at the TOP of the viewport (claude.ai-style) and DON'T follow
  // the streaming text down — that drag-the-screen feeling was the bottom-pinning below.
  stickToBottom = false;
  updateSendBtn();
  abortCtrl = new AbortController();
  const stopSignal = abortCtrl.signal;

  const systemPrompt = transcribing ? (s.gemini_system_prompt || '')
    : writingUp ? WRITEUP_SYSTEM
    : store.current.systemPromptOverride ?? effectiveSystemPrompt();
  const idx = store.current.messages.findIndex(m => m.id === asstId);
  const historyForApi = idx === -1 ? store.current.messages : store.current.messages.slice(0, idx);

  // Mount the message node before streaming kicks in
  renderChat();

  // Scroll the just-sent user turn (or the regen target) to the top so the reply has
  // room to stream in below, instead of yanking the view to the bottom.
  const anchorId = idx > 0 && store.current.messages[idx - 1]?.role === 'user'
    ? store.current.messages[idx - 1].id
    : asstId;
  scrollMsgToTop(anchorId);

  // Chats from older builds can hold images that would get the whole request rejected
  // (wrong type label, HEIC, a 12 MB original). Fix them in place, once, before sending;
  // the save that follows every reply persists the result.
  const repaired = await repairLegacyImages(historyForApi);
  if (repaired.unreadable) {
    toast(`${repaired.unreadable} older image${repaired.unreadable === 1 ? '' : 's'} in this chat couldn't be read and won't be sent`);
  }

  let accText = resumed?.content || '';
  let accThinking = '';

  // Throttled DOM updates: at most one per animation frame
  let dirty = false;
  let raf: number | null = null;
  let lastSaved = Date.now();
  const flush = () => {
    raf = null;
    if (!dirty) return;
    dirty = false;
    const el = msgNodes.get(asstId);
    const i = store.current!.messages.findIndex(x => x.id === asstId);
    if (i !== -1) {
      store.current!.messages[i].content = accText;
      store.current!.messages[i].thinking = accThinking || undefined;
      if (el) updateStreamingBody(el, store.current!.messages[i]);
    }
    // Write the reply-so-far to disk every half minute. If the app is killed forty
    // minutes into a transcript, those forty minutes are still in the chat afterwards.
    // (Straight to the database: no sync push, no re-render, for an unfinished reply.)
    if (Date.now() - lastSaved > 30_000) {
      lastSaved = Date.now();
      saveConversation(store.current!).catch(() => {});
    }
    // Deliberately NO auto-scroll here: following the streaming text dragged the
    // viewport down. The new turn is anchored at the top once (scrollMsgToTop on send);
    // the reply just fills in below and the user stays put.
    // That also means the view is no longer pinned to the bottom, whatever the scroll
    // listener concluded earlier: text growing below the fold fires no scroll event, so
    // a "pinned" left over from the moment of sending would otherwise survive and yank
    // the reader to the bottom on the next re-render.
    stickToBottom = false;
  };
  const requestFlush = () => {
    dirty = true;
    if (raf == null) raf = requestAnimationFrame(flush);
  };

  let settle!: () => void;
  streamSettled = new Promise<void>(resolve => { settle = resolve; });
  // Progress that isn't reply text (uploading, searching, continuing) shows as a chip
  // at the top of the bubble; the final render replaces the bubble and so removes it.
  const statusChip = (text: string) => {
    const bubble = msgNodes.get(asstId)?.querySelector('.bubble');
    if (!bubble) return;
    let chip = bubble.querySelector('.search-chip') as HTMLDivElement | null;
    if (!text) { chip?.remove(); return; }
    if (!chip) {
      chip = document.createElement('div');
      chip.className = 'search-chip';
      bubble.prepend(chip);
    }
    chip.textContent = text;
  };
  const earlierJobs = resumed?.transcripts;
  const deep: GeminiOptions = { thinking: 'max' };
  const engine: (st: Settings, h: Message[], sp: string, cb: GeminiCallbacks, sig?: AbortSignal) => Promise<void> = transcribing
    ? (st, h, sp, cb, sig) => streamTranscription(st, h, sp, cb, sig, earlierJobs, deep)
    : writingUp ? (st, h, sp, cb, sig) => streamGemini(st, h, sp, cb, sig, deep)
    : gem ? (st, h, sp, cb, sig) => streamGemini(st, h, sp, cb, sig, { thinking: st.thinking_effort, webSearch: !!st.enable_web_search })
    : streamChat;
  await engine(
    s,
    historyForApi,
    systemPrompt,
    settling<GeminiCallbacks>({
      onStatus: statusChip,
      onReplace: (full) => { accText = full; requestFlush(); },
      onJob: (jobs, save) => {
        const m = store.current!.messages.find(x => x.id === asstId);
        if (!m) return;
        m.transcripts = jobs;
        // After each part: straight to disk, so a crash costs the part underway at most.
        if (save) { m.content = accText; saveConversation(store.current!).catch(() => {}); }
      },
      onText: (delta) => { accText += delta; requestFlush(); },
      onThinking: (delta) => { accThinking += delta; requestFlush(); },
      onNotice: (message) => toast(message),
      onSearch: (query) => {
        statusChip(query ? `🔍 Searching: ${query}` : '🔍 Searching the web…');
        scrollToBottomSoon();
      },
      onDone: async ({ sources, queries, stop, notice }) => {
        // Kill any pending streaming flush so it can't clobber the final render.
        if (raf != null) { cancelAnimationFrame(raf); raf = null; }
        dirty = false;
        // Decide now, from where the view really is, whether the scrolls below may move
        // it: only a reader already at the end of the text gets kept at the end. Someone
        // still on the opening lines of a long reply must not be thrown to its last line.
        const chatRoot = ensureChatRoot();
        if (chatRoot) stickToBottom = atBottom(chatRoot);
        // Final commit: swap streaming body for fully-rendered markdown.
        const el = msgNodes.get(asstId);
        const i = store.current!.messages.findIndex(x => x.id === asstId);
        if (i !== -1) {
          store.current!.messages[i].content = accText;
          store.current!.messages[i].thinking = accThinking || undefined;
          store.current!.messages[i].webSources = sources && sources.length ? sources : undefined;
          store.current!.messages[i].webSearchQueries = queries && queries.length ? queries : undefined;
          // Declines can be muted in Settings once their cause is known; a cut-off or
          // paused reply is always explained.
          if (notice) {
            store.current!.messages[i].error = notice;
          } else if (stop && (stop.reason !== 'refusal' || store.settings.show_decline_notices)) {
            store.current!.messages[i].error = describeStop(stop, !!accText, viaGemini);
          } else if (gem && !stop && !transcribing && !writingUp) {
            const recording = historyForApi[historyForApi.length - 1]?.attachments?.find(a => a.kind === 'media');
            const note = shortTranscriptNote(accText, recording);
            if (note) store.current!.messages[i].error = note;
          }
        }
        store.streaming = false;
        streamingMsgId = null;
        abortCtrl = null;
        if (el && i !== -1) {
          el.classList.remove('streaming');
          el.innerHTML = messageInnerHtml(store.current!.messages[i], false);
          el.dataset.sig = msgSig(store.current!.messages[i]);
          bindMessageHandlers(el);
        }
        if (reuseAssistantId) {
          await store.finalizeRegenVariant(asstId);
        }
        updateSendBtn();
        // Bump updatedAt so the completed reply ALWAYS out-timestamps any earlier push
        // of this conversation — saveCurrent() doesn't touch it, so without this a reply
        // can share the user-message timestamp and fail the sync's newer-than check.
        store.current!.updatedAt = Date.now();
        await store.saveCurrent();
        // Push the finished reply NOW (not on the 1500ms debounce) so it lands before
        // the user backgrounds the app — otherwise the turn syncs reply-less.
        scheduleSync(0);
        buzz(4);
        scrollToBottomSoon();
        // What was asked for is handed over as a file without being asked again: the
        // write-up if one was wanted, otherwise the transcript. (One file, not two: a
        // browser lets a page start one download by itself and then begins asking.)
        const finished = i !== -1 ? store.current!.messages[i] : undefined;
        if (transcribing && finished?.transcripts?.length && finished.transcripts.every(j => j.done) && finished.content.trim()) {
          const ask = turn!.transcribe?.ask?.trim();
          const isLast = store.current!.messages[store.current!.messages.length - 1]?.id === asstId;
          if (ask && isLast) setTimeout(() => { writeUp(ask); }, 0);
          else saveTranscript(finished, true);
        } else if (writingUp && finished && !stop && !stopSignal.aborted && finished.content.trim()) {
          saveWriteup(finished, true);
        }
      },
      onError: async (err) => {
        // Kill any pending streaming flush so it can't overwrite the error render.
        if (raf != null) { cancelAnimationFrame(raf); raf = null; }
        dirty = false;
        store.streaming = false;
        streamingMsgId = null;
        abortCtrl = null;
        const i = store.current!.messages.findIndex(x => x.id === asstId);
        if (i !== -1) {
          store.current!.messages[i].content = accText;
          store.current!.messages[i].error = err.message;
        }
        updateSendBtn();
        // A regenerate that fails is still an attempt: file it as one. Left out, the
        // reply pointed at a variant that didn't exist and its counter read "4 / 3".
        if (reuseAssistantId) await store.finalizeRegenVariant(asstId);
        renderChat();
        store.current!.updatedAt = Date.now();
        await store.saveCurrent();
        toast('Error: ' + err.message, 'error');
      },
    }, settle),
    abortCtrl.signal,
  );
}

// ─── Attachments ───
async function onFilesPicked(e: Event) {
  const input = e.target as HTMLInputElement;
  const files = Array.from(input.files || []);
  input.value = '';
  if (!files.length) return;
  // Show a placeholder per file straight away and hold the send button: conversion is
  // async, and a message sent mid-way would go out without the image it was meant for.
  attachBusy += files.length;
  renderAttachments();
  updateSendBtn();
  const failed: string[] = [];
  for (const f of files) {   // one at a time — decoding several big photos at once can exhaust a phone
    try {
      const att = await fileToAttachment(f, { media: store.settings.app_mode === 'gemini' });
      pendingAttachments.push(att);
      if (att.kind === 'media') toast(`${att.name}${att.duration ? ` (${clock(att.duration)})` : ''} will go whole, with your message. For a transcript or minutes, use 🎙 up top.`);
      if (att.unsaved) toast(`${att.name} is too big for this device to keep a copy — it will still send, as long as Bubble stays open.`);
    } catch (e) {
      failed.push(`${f.name || 'file'}: ${(e as Error).message || 'could not be read.'}`);
    }
    attachBusy--;
    renderAttachments();
    updateSendBtn();
  }
  if (failed.length) toast(`Couldn't attach ${failed.join('\nCouldn\'t attach ')}`, 'error');
}

function renderAttachments() {
  const root = $<HTMLDivElement>('#attachments')!;
  root.innerHTML = pendingAttachments.map(a => {
    if (a.kind === 'image' && a.dataUrl) {
      return `<div class="att" data-id="${a.id}"><img src="${a.dataUrl}" alt=""><span class="x" data-x="${a.id}">✕</span></div>`;
    }
    const icon = a.kind === 'pdf' ? '📕' : a.kind === 'media' ? (a.mime.startsWith('video/') ? '🎬' : '🎧') : '📄';
    return `<div class="att" data-id="${a.id}">${icon}<span class="lbl">${escHtml(a.name)}${a.duration ? ` · ${clock(a.duration)}` : ''}</span><span class="x" data-x="${a.id}">✕</span></div>`;
  }).join('') + '<div class="att busy" aria-label="Preparing attachment"><span class="spin"></span></div>'.repeat(attachBusy);
  root.querySelectorAll<HTMLSpanElement>('[data-x]').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = el.dataset.x!;
      const gone = pendingAttachments.find(a => a.id === id);
      if (gone?.kind === 'media') dropBlob(id).catch(() => {});   // its bytes were stored when it was picked
      pendingAttachments = pendingAttachments.filter(a => a.id !== id);
      renderAttachments();
      updateSendBtn();
    });
  });
}

// ─── Export / Import ───
// Hand a finished document over as a file. `auto` = nobody tapped anything (a job just
// ended): a download started while the app is in the background is silently dropped by
// browsers, so that one waits until the app is being looked at again.
function deliver(file: { name: string; text: string }, auto: boolean) {
  const go = () => {
    downloadFile(file.name, file.text, 'text/markdown;charset=utf-8');
    toast(`Saved “${file.name}” ✓`);
  };
  if (!auto || document.visibilityState === 'visible') { go(); return; }
  const whenBack = () => {
    if (document.visibilityState !== 'visible') return;
    document.removeEventListener('visibilitychange', whenBack);
    go();
  };
  document.addEventListener('visibilitychange', whenBack);
}
function saveTranscript(m: Message, auto = false) {
  deliver(transcriptFile(m), auto);
}
// The document written from a transcript, named after the recording it came from.
function saveWriteup(m: Message, auto = false) {
  const list = store.current?.messages || [];
  let source = store.current?.title || 'recording';
  for (let k = list.indexOf(m) - 1; k >= 0; k--) {
    const job = list[k].transcripts?.[0];
    if (job) { source = job.name; break; }
  }
  deliver({ name: `${safeStem(source)} summary.md`, text: `${(m.content || '').trim()}\n` }, auto);
}

// The second half of a job: the request for a document, sent as the next message once
// the transcript above it is complete. From there it is an ordinary turn — it can be
// edited, regenerated, followed up — except that Gemini answers it, thinking as hard
// as it can.
async function writeUp(ask: string) {
  await streamSettled;
  if (store.streaming || !store.current) return;
  await store.appendMessage({ id: newId(), role: 'user', content: ask, createdAt: Date.now(), writeup: true });
  renderChat();
  await streamAndAppend();
}

function downloadFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function safeFilename(s: string): string {
  return (s || 'chat').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 60) || 'chat';
}

// Pick a code fence longer than any backtick run inside the content, so fenced
// text that itself contains ``` can't terminate the fence early.
function fenceFor(s: string): string {
  let max = 2;
  for (const run of s.match(/`+/g) || []) max = Math.max(max, run.length);
  return '`'.repeat(max + 1);
}

function conversationToMarkdown(c: Conversation): string {
  const out: string[] = [];
  const model = c.model || (store.settings.app_mode === 'gemini' ? activeGeminiModel(store.settings) : store.settings.claude_model);
  const isGem = /(^|\/)gemini/i.test(model) || (!c.model && store.settings.app_mode === 'gemini');
  out.push(`# ${c.title || 'Untitled chat'}`, '');
  out.push(`*Exported ${new Date().toLocaleString()} · model \`${model}\`*`, '');
  if (c.compactionSummary) {
    out.push('> **Conversation summary (compacted):**');
    for (const ln of c.compactionSummary.split('\n')) out.push('> ' + ln);
    out.push('');
  }
  for (const m of c.messages) {
    if (m.role === 'system') continue;
    out.push(`### ${m.role === 'user' ? '🧑 You' : (isGem ? '✦ Gemini' : '🫧 Claude')}`);
    const atts = m.attachments || [];
    // Name in a code span (with backticks neutralised) so filenames with markdown chars stay intact.
    if (atts.length) out.push(atts.map(a => `📎 \`${(a.name || '').replace(/`/g, "'")}\` (${a.kind})`).join(' · '), '');
    if (m.thinking) {
      const f = fenceFor(m.thinking);
      out.push('<details><summary>Thoughts</summary>', '', f, m.thinking, f, '', '</details>', '');
    }
    out.push(m.content || '', '');
  }
  return out.join('\n');
}

function exportCurrentMarkdown() {
  const c = store.current;
  if (!c || (!c.messages.length && !c.compactionSummary)) { toast('Nothing to export yet', 'info'); return; }
  downloadFile(`${safeFilename(c.title)}.md`, conversationToMarkdown(c), 'text/markdown');
  toast('Exported Markdown ✓');
}

function exportCurrentJSON() {
  const c = store.current;
  if (!c || (!c.messages.length && !c.compactionSummary)) { toast('Nothing to export yet', 'info'); return; }
  const payload = { type: 'bubble.chat', version: 1, exportedAt: Date.now(), conversation: c };
  downloadFile(`${safeFilename(c.title)}.json`, JSON.stringify(payload, null, 2), 'application/json');
  toast('Exported JSON ✓');
}

function exportAllJSON() {
  if (!store.conversations.length) { toast('No conversations to export', 'info'); return; }
  const payload = { type: 'bubble.backup', version: 1, exportedAt: Date.now(), conversations: store.conversations };
  const stamp = new Date().toISOString().slice(0, 10);
  downloadFile(`bubble-backup-${stamp}.json`, JSON.stringify(payload, null, 2), 'application/json');
  toast(`Exported ${store.conversations.length} chats ✓`);
}

async function deleteAllChats() {
  const n = store.conversations.length;
  if (!n) { toast('No chats to delete', 'info'); return; }
  if (store.streaming) { toast('Wait for the current reply to finish first', 'error'); return; }
  if (!confirm(`Delete all ${n} chat${n === 1 ? '' : 's'}? This cannot be undone.`)) return;
  try {
    // Synced copies go first: if that fails, nothing local is touched, rather than
    // deleting here and having the next sync bring everything back.
    await deleteAllRemote();
    await store.deleteAllConversations();
    toggleSheet(false);
    toast(`Deleted ${n} chat${n === 1 ? '' : 's'}`);
    buzz(20);
  } catch (e) {
    toast(`Couldn't delete: ${(e as Error).message || e}`, 'error');
  }
}

async function importJSONFile(file: File) {
  try {
    const data: any = JSON.parse(await file.text());
    let raws: any[] = [];
    if (data?.type === 'bubble.backup' && Array.isArray(data.conversations)) raws = data.conversations;
    else if (data?.type === 'bubble.chat' && data.conversation) raws = [data.conversation];
    else if (Array.isArray(data)) raws = data;
    else if (data?.id && Array.isArray(data.messages)) raws = [data];
    else { toast('Unrecognized file — expected a Bubble export', 'error'); return; }

    let added = 0;
    for (const raw of raws) {
      if (await store.importConversation(raw)) added++;
    }
    toast(added ? `Imported ${added} chat${added === 1 ? '' : 's'} ✓` : 'Nothing importable in that file', added ? 'info' : 'error');
    buzz(20);
  } catch (e) {
    toast('Import failed: ' + (e as Error).message, 'error');
  }
}

// ─── Sheet / settings ───
// ─── The Transcribe page (🎙, or /transcribe) ───
// A recording goes in; a transcript comes out, and — if asked for — a document written
// from it (minutes, a summary, a translation). The page only gathers the pieces: the job
// then runs as a chat, where it can be watched, stopped, resumed and followed up on, and
// where the chat list doubles as the list of past jobs.
let tFiles: Attachment[] = [];
let tReading = 0;

function toggleTSheet(open: boolean) {
  $('#tsheet')!.classList.toggle('open', open);
  $('#scrim')!.classList.toggle('open', open);
}

function openTranscribe() {
  renderTranscribePage();
  toggleTSheet(true);
  // The model menu comes from the service; fetch it if this is the first look.
  if (!geminiModels.length) loadGeminiModels(true).then(() => renderTModel()).catch(() => {});
}

function renderTranscribePage() {
  const body = $<HTMLDivElement>('#tsheet-body')!;
  const s = store.settings;
  const orr = s.gemini_source === 'openrouter';
  // What is typed in the boxes outlives a redraw of the page.
  const ask = $<HTMLTextAreaElement>('#t-ask')?.value ?? s.transcribe_prompt;
  const notes = $<HTMLTextAreaElement>('#t-notes')?.value ?? s.transcribe_notes;
  body.innerHTML = `
    <div class="sect">
      <h3>Recording</h3>
      <div class="group">
        <div class="field">
          <div id="t-files"></div>
          <button class="btn-secondary" id="t-pick">＋ Choose a recording</button>
          <input type="file" id="t-file" multiple accept="audio/*,video/*,.mp3,.m4a,.wav,.aac,.ogg,.opus,.flac,.aiff,.amr,.mp4,.mov,.webm,.mkv" hidden />
          <div class="desc">MP3, WAV, M4A or MP4, any length. A long recording is cut into parts at pauses, sent part by part and stitched back together.</div>
        </div>
      </div>
    </div>

    <div class="sect">
      <h3>Model</h3>
      <div class="group">
        ${field('Gemini model', `Through ${orr ? 'OpenRouter' : 'Google'}. Thinking effort on this page is always the model's maximum.`, `<div style="display:flex;gap:8px;align-items:center"><div style="flex:1;min-width:0" id="t-model-slot"></div><button class="btn-secondary" id="t-refresh">Refresh</button></div>`)}
        ${geminiReady(s) ? '' : `<div class="field"><div class="desc" style="color:var(--danger)">No ${orr ? 'OpenRouter' : 'Gemini'} API key saved yet.</div><button class="btn-secondary" id="t-settings">Open Settings</button></div>`}
      </div>
    </div>

    <div class="sect">
      <h3>What you want back</h3>
      <div class="group">
        ${field('Write-up (optional)', 'Leave empty for the transcript alone. Otherwise the whole recording is transcribed first, and this is then applied once to all of it — so minutes come out as one document, not one per part. Remembered for next time.', `<textarea id="t-ask" rows="4" placeholder="e.g. Write meeting minutes (สรุป/บันทึกการประชุม) in Thai, headed 25/11/2026: attendees, what was discussed, decisions, action items.">${escHtml(ask)}</textarea>`)}
        ${field('Names and terms (optional)', 'People, companies, jargon — anything the transcript should spell right.', `<textarea id="t-notes" rows="2" placeholder="e.g. Khun Somchai (CFO), Anna, Project Lotus, EBITDA">${escHtml(notes)}</textarea>`)}
      </div>
    </div>

    <div class="sect">
      <button class="btn-primary" id="t-start" style="width:100%;padding:13px 16px">Start</button>
      <div style="text-align:center;margin-top:10px;font-size:12px;line-height:1.5;color:var(--text-faint)">Keep Bubble open while it works. If it stops for any reason, a Resume button carries on from the part it reached.</div>
    </div>
  `;
  renderTFiles();
  renderTModel();
  const input = $<HTMLInputElement>('#t-file')!;
  $<HTMLButtonElement>('#t-pick')!.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    const files = Array.from(input.files || []);
    input.value = '';
    tReading += files.length;
    renderTFiles();
    for (const f of files) {
      try {
        const att = await fileToAttachment(f, { media: true, transcribe: true });
        if (att.kind !== 'media') throw new Error('that is not an audio or video file.');
        tFiles.push(att);
        if (att.unsaved) toast(`${att.name} is too big for this device to keep a copy — it will still go, as long as Bubble stays open.`);
      } catch (e) {
        toast(`Couldn't use ${f.name || 'that file'}: ${(e as Error).message || 'it could not be read.'}`, 'error');
      }
      tReading--;
      renderTFiles();
    }
  });
  $<HTMLButtonElement>('#t-refresh')!.addEventListener('click', async () => {
    try {
      await loadGeminiModels(true);
      renderTModel();
      toast(geminiModels.length ? `${geminiModels.length} models loaded ✓` : 'The service returned no Gemini models', geminiModels.length ? 'info' : 'error');
    } catch (e) { toast((e as Error).message, 'error'); }
  });
  $<HTMLButtonElement>('#t-settings')?.addEventListener('click', () => { toggleTSheet(false); renderSettingsSheet(); toggleSheet(true); });
  $<HTMLButtonElement>('#t-start')!.addEventListener('click', startTranscribe);
}

// The model menu: Gemini models only, and the same choice Gemini chat uses.
function renderTModel() {
  const slot = $<HTMLDivElement>('#t-model-slot');
  if (!slot) return;
  const current = activeGeminiModel(store.settings);
  const options = geminiModelOptions();
  slot.innerHTML = `<select id="t-model">${(options.includes(current) ? options : [current, ...options]).map(o => `<option value="${escHtml(o)}" ${o === current ? 'selected' : ''}>${escHtml(o)}</option>`).join('')}</select>`;
  slot.querySelector('select')!.addEventListener('change', async (e) => {
    await store.updateSettings({ [geminiModelKey()]: (e.target as HTMLSelectElement).value } as any);
    buzz();
  });
}

function renderTFiles() {
  const root = $<HTMLDivElement>('#t-files');
  if (!root) return;
  const inline = store.settings.gemini_source === 'openrouter';
  root.innerHTML = tFiles.map(a => {
    const parts = plannedParts(a, inline);
    const facts = [a.duration ? clock(a.duration) : '', a.duration ? (parts > 1 ? `${parts} parts` : 'one piece') : '', formatBytes(a.size)].filter(Boolean).join(' · ');
    return `<div class="t-file"><span>${a.mime.startsWith('video/') ? '🎬' : '🎧'}</span><span class="name">${escHtml(a.name)}</span><span class="facts">${facts}</span><button class="x" data-tx="${a.id}" aria-label="Remove">✕</button></div>`;
  }).join('') + '<div class="t-file busy"><span class="spin"></span><span class="name">Reading the recording…</span></div>'.repeat(tReading);
  root.querySelectorAll<HTMLButtonElement>('[data-tx]').forEach(btn => {
    btn.addEventListener('click', () => {
      dropBlob(btn.dataset.tx!).catch(() => {});
      tFiles = tFiles.filter(a => a.id !== btn.dataset.tx);
      renderTFiles();
    });
  });
  const pick = $<HTMLButtonElement>('#t-pick');
  if (pick) pick.textContent = tFiles.length || tReading ? '＋ Add another' : '＋ Choose a recording';
}

async function startTranscribe() {
  if (replyInFlight()) return;
  if (tReading) { toast('Still reading the recording — one moment…'); return; }
  if (!tFiles.length) { toast('Choose a recording first'); return; }
  if (!geminiReady(store.settings)) { toast('Paste your API key in Settings → Gemini first', 'error'); return; }
  const ask = ($<HTMLTextAreaElement>('#t-ask')?.value || '').trim();
  const notes = ($<HTMLTextAreaElement>('#t-notes')?.value || '').trim();
  await store.updateSettings({ transcribe_prompt: ask, transcribe_notes: notes });
  toggleTSheet(false);
  // Each job is its own chat, named after the recording.
  if (!store.current || store.current.messages.length) await store.newConversation();
  const recordings = tFiles;
  tFiles = [];
  await store.appendMessage({
    id: newId(), role: 'user', content: notes, attachments: recordings, createdAt: Date.now(),
    transcribe: { notes: notes || undefined, ask: ask || undefined },
  });
  store.current!.title = (recordings.length > 1 ? `${recordings[0].name} + ${recordings.length - 1} more` : recordings[0].name).slice(0, 60);
  await store.saveCurrent();
  renderChat();
  buzz();
  await streamAndAppend();
}

function toggleSheet(open: boolean) {
  $('#sheet')!.classList.toggle('open', open);
  $('#scrim')!.classList.toggle('open', open);
}

// ─── Settings are edited as a draft ───
// Nothing typed or picked in a Settings field is stored until "Save changes" is pressed.
// Saving on every keystroke meant one slip (cut instead of copy on a long prompt)
// was written to disk, and to sync, before it could be noticed.
const drafts = new Map<keyof Settings, any>();
// And for when the slip gets saved anyway: the previous text of each prompt is kept.
// Filed under the setting's name, or for a user style under `style:` + its id.
type PromptHistory = Record<string, { at: number; text: string }[]>;
let promptHistory: PromptHistory = {};
const PROMPT_KEYS: (keyof Settings)[] = ['system_prompt', 'gemini_system_prompt'];
const HISTORY_KEEP = 30;
const styleKey = (id: string) => `style:${id}`;
// The two styles that used to be fixed slots had their versions filed under the slot.
function adoptHistory(h: PromptHistory): PromptHistory {
  for (const n of [1, 2]) {
    const old = h[`userstyle${n}`];
    if (!old) continue;
    h[styleKey(`style${n}`)] = [...(h[styleKey(`style${n}`)] || []), ...old].slice(0, HISTORY_KEEP);
    delete h[`userstyle${n}`];
  }
  return h;
}

// ─── User styles: a list, edited as one draft ───
// The draft of the list (drafts 'userstyles') is the whole list as it would be saved:
// styles added, removed, renamed, rewritten and reordered, none of it stored until Save.
// A style taken off the list is not thrown away by Save either — it goes on a short list
// of removed styles, to be brought back whole.
type RemovedStyle = { at: number; style: UserStyle };
let removedStyles: RemovedStyle[] = [];
const REMOVED_KEEP = 20;
// Removed since the last Save: shown as "will be removed", each with an Undo.
let goneStyles: { style: UserStyle; at: number }[] = [];
// Which style cards are folded open. Unless said otherwise: all of them, up to three styles.
const styleOpen = new Map<string, boolean>();
// The stored list as it stood when the current draft of it was begun (see mergedStyles).
let styleBase: UserStyle[] | null = null;

function draftStyles(): UserStyle[] {
  return (drafts.get('userstyles') as UserStyle[] | undefined) ?? store.settings.userstyles;
}
function setDraftStyles(next: UserStyle[]) {
  if (!drafts.has('userstyles')) styleBase = store.settings.userstyles;
  // Back to what is stored = no longer a change.
  if (sameStyles(next, store.settings.userstyles)) drafts.delete('userstyles'); else drafts.set('userstyles', next);
  updateSaveBar();
}
// The list to store when a draft is saved. Normally the draft itself. But the stored list
// can change under an open draft — sync brings in what another device did — and then the
// draft, being a copy of the whole list, would quietly undo that. So: what was changed
// here is kept as drafted; what was left alone here is taken as it stands now; and a
// style that turned up in the meantime stays.
function mergedStyles(base: UserStyle[], draft: UserStyle[], now: UserStyle[]): UserStyle[] {
  if (sameStyles(base, now)) return draft;
  const out: UserStyle[] = [];
  for (const d of draft) {
    const b = base.find(x => x.id === d.id);
    const untouched = !!b && b.name === d.name && b.body === d.body && b.enabled === d.enabled;
    if (!untouched) { out.push(d); continue; }
    const cur = now.find(x => x.id === d.id);
    if (cur) out.push(cur);   // and if it is gone now, it was removed elsewhere: stay gone
  }
  for (const cur of now) if (!base.some(x => x.id === cur.id) && !out.some(x => x.id === cur.id)) out.push(cur);
  return out;
}
// How many styles a draft of the list adds, removes or alters. (Only reordered: one.)
function styleChanges(draft: UserStyle[]): number {
  const stored = store.settings.userstyles;
  let n = stored.filter(o => !draft.some(d => d.id === o.id)).length;
  for (const d of draft) {
    const o = stored.find(x => x.id === d.id);
    if (!o || o.name !== d.name || o.body !== d.body || o.enabled !== d.enabled) n++;
  }
  return n || 1;
}

// Settings as they would be if the draft were saved — for actions inside the sheet
// (Refresh models) that should use the key just pasted, saved or not.
function draftSettings(): Settings {
  return { ...store.settings, ...Object.fromEntries(drafts) } as Settings;
}
// A style added and removed again without a save in between changes nothing stored, but
// what was typed in it is still waiting on Save (kept, to be brought back) or Discard.
const unsaved = () => drafts.size > 0 || goneStyles.length > 0;
function updateSaveBar() {
  let n = 0;
  for (const [key, val] of drafts) n += key === 'userstyles' ? styleChanges(val as UserStyle[]) : 1;
  n ||= goneStyles.length;
  $('#save-bar')?.classList.toggle('hidden', !unsaved());
  const lbl = $('#save-bar-label');
  if (lbl) lbl.textContent = `${n} unsaved change${n === 1 ? '' : 's'}`;
}
async function saveDrafts() {
  if (!unsaved()) return;
  const patch = Object.fromEntries(drafts) as Partial<Settings>;
  let kept = false;
  const file = (key: string, old: string, now: string | undefined) => {
    if (!old?.trim() || old === now) return;
    promptHistory[key] = [{ at: Date.now(), text: old }, ...(promptHistory[key] || []).filter(v => v.text !== old)].slice(0, HISTORY_KEEP);
    kept = true;
  };
  for (const key of PROMPT_KEYS) if (key in patch) file(key, store.settings[key] as string, patch[key] as string);

  const stored = store.settings.userstyles;
  if (patch.userstyles) patch.userstyles = mergedStyles(styleBase ?? stored, patch.userstyles, stored);
  const next = patch.userstyles ?? stored;
  // Styles this save takes off the list — each as it read when Remove was pressed, which
  // can be a later text than the one last saved.
  const gone = new Map<string, UserStyle>();
  for (const st of stored) if (!next.some(x => x.id === st.id)) gone.set(st.id, st);
  for (const g of goneStyles) if (!next.some(x => x.id === g.style.id)) gone.set(g.style.id, g.style);
  for (const old of stored) file(styleKey(old.id), old.body, (next.find(x => x.id === old.id) ?? gone.get(old.id))?.body);
  let bin = removedStyles;
  if (gone.size || removedStyles.some(r => next.some(x => x.id === r.style.id))) {
    bin = [
      ...[...gone.values()].filter(st => st.body.trim()).map(style => ({ at: Date.now(), style })),
      // …and one that has been brought back is no longer a removed style.
      ...removedStyles.filter(r => !gone.has(r.style.id) && !next.some(x => x.id === r.style.id)),
    ].slice(0, REMOVED_KEEP);
  }
  try {
    if (kept) await setKv('promptHistory', promptHistory);
    if (bin !== removedStyles) await setKv('removedStyles', bin);
    if (drafts.size) await store.updateSettings(patch);
  } catch (e) {
    toast(`Couldn't save: ${(e as Error).message || e}`, 'error');
    return;
  }
  removedStyles = bin;
  goneStyles = [];
  drafts.clear();
  redrawSheet();
  toast('Saved ✓');
  buzz();
}
// Rebuild the sheet where it stands. A rebuild on its own throws the view back to the
// top — after Save, that was a long scroll back down to the style being worked on.
function redrawSheet() {
  const body = $<HTMLDivElement>('#sheet-body');
  const top = body?.scrollTop ?? 0;
  renderSettingsSheet();
  if (body) body.scrollTop = top;
}
function closeSheet() {
  if (unsaved() && $('#sheet')!.classList.contains('open')) {
    toast('Unsaved changes — Save or Discard first');
    const bar = $('#save-bar')!;
    bar.classList.remove('nudge'); void (bar as HTMLElement).offsetWidth; bar.classList.add('nudge');
    return;
  }
  toggleSheet(false);
}

function field(label: string, desc: string | null, control: string) {
  return `<div class="field"><label>${escHtml(label)}</label>${desc ? `<div class="desc">${escHtml(desc)}</div>` : ''}${control}</div>`;
}
function rowField(label: string, desc: string | null, control: string) {
  return `<div class="field row"><div class="col"><label>${escHtml(label)}</label>${desc ? `<div class="desc">${escHtml(desc)}</div>` : ''}</div>${control}</div>`;
}
function sliderField(key: string, label: string, value: number, min: number, max: number, step: number) {
  return `<div class="slider-field"><div class="top"><label>${escHtml(label)}</label><span class="val" data-val-for="${key}">${value}</span></div><input type="range" data-bind="${key}" min="${min}" max="${max}" step="${step}" value="${value}" /></div>`;
}
function toggleControl(key: string, on: boolean) {
  return `<div class="toggle ${on ? 'on' : ''}" data-toggle="${key}"></div>`;
}
function selectControl(key: string, value: string, options: string[]) {
  // A value this build doesn't list (a model synced from a newer build or from
  // SillyTavern) must still show as selected — otherwise the menu displays its first
  // entry while a different model is actually in use.
  if (value && !options.includes(value)) options = [value, ...options];
  return `<select data-bind="${key}">${options.map(o => `<option value="${escHtml(o)}" ${o === value ? 'selected' : ''}>${escHtml(o)}</option>`).join('')}</select>`;
}
function textInput(key: string, value: string, type = 'text', extraAttrs = '') {
  return `<input type="${type}" data-bind="${key}" value="${escHtml(String(value ?? ''))}" ${extraAttrs} />`;
}
// Passwords and keys are shown as plain text on purpose (owner's call: this is a
// one-person app, and a masked key can't be checked for a bad paste).
// Mobile keyboards autocapitalize/autocorrect by default — fatal for URLs, emails
// and passwords. Stamp these off so the typed value is exactly what the user sees.
const NO_MANGLE = 'autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false"';
function numberInput(key: string, value: number) {
  return `<input type="number" data-bind="${key}" value="${value}" />`;
}
const whenText = (at: number) => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
// The menu of a prompt's earlier versions (nothing, when it has none).
function historySelect(key: string, attr = 'data-history') {
  const versions = promptHistory[key] || [];
  if (!versions.length) return '';
  return `<select class="history" ${attr}="${escHtml(key)}"><option value="">↩ Earlier versions (${versions.length})…</option>${versions.map((v, i) =>
    `<option value="${i}">${escHtml(whenText(v.at))} · ${v.text.length.toLocaleString()} chars · ${escHtml(v.text.slice(0, 40).replace(/\s+/g, ' '))}…</option>`).join('')}</select>`;
}
function textAreaInput(key: string, value: string, rows = 4) {
  return `<textarea data-bind="${key}" rows="${rows}">${escHtml(String(value ?? ''))}</textarea>${historySelect(key)}`;
}

// The list of user styles inside the Settings sheet. Redrawn on its own when a style is
// added, removed or moved — typing never redraws it, so the cursor stays where it is.
function renderStyles() {
  const slot = $<HTMLDivElement>('#styles-slot');
  if (!slot) return;
  const list = draftStyles();
  const peek = (body: string) => body.trim() ? body.trim().replace(/\s+/g, ' ').slice(0, 300) : 'Nothing written yet';
  const cardOf = (id: string) => slot.querySelector<HTMLDivElement>(`.style-card[data-style="${CSS.escape(id)}"]`);
  slot.innerHTML = `
    ${list.map((st, i) => {
      const open = styleOpen.get(st.id) ?? list.length <= 3;
      styleOpen.set(st.id, open);   // from here on it stays as it is until its arrow is pressed
      return `
      <div class="group style-card ${open ? '' : 'shut'}" data-style="${escHtml(st.id)}">
        <div class="field row">
          <button class="fold" data-style-fold aria-expanded="${open}" aria-label="Show or hide this style's text" title="Show or hide the text">▾</button>
          <input type="text" class="style-name" data-style-field="name" value="${escHtml(st.name)}" placeholder="Style ${i + 1}" aria-label="Style name" />
          <div class="toggle ${st.enabled ? 'on' : ''}" data-style-toggle title="On = sent along with every message"></div>
        </div>
        <button class="style-peek" data-style-fold title="Show the text">${escHtml(peek(st.body))}</button>
        <div class="field style-body">
          <textarea data-style-field="body" rows="6" placeholder="What this style tells the model: tone, format, rules…">${escHtml(st.body)}</textarea>
          ${historySelect(styleKey(st.id), 'data-style-history')}
          <div class="style-actions">
            <button class="mini" data-style-move="-1" ${i === 0 ? 'disabled' : ''} aria-label="Move up" title="Move up — styles are sent, and shown above the message box, in this order">↑</button>
            <button class="mini" data-style-move="1" ${i === list.length - 1 ? 'disabled' : ''} aria-label="Move down" title="Move down">↓</button>
            <span class="grow"></span>
            <button class="mini danger" data-style-remove>Remove</button>
          </div>
        </div>
      </div>`;
    }).join('')}
    ${goneStyles.map((g, i) => `
      <div class="style-gone"><span>“${escHtml(styleName(g.style, g.at))}” will be removed when you save</span><button class="mini" data-style-undo="${i}">Undo</button></div>`).join('')}
    <div class="style-foot">
      <button class="btn-secondary" id="style-add">＋ Add style</button>
      ${removedStyles.length ? `<select id="style-restore" aria-label="Bring back a removed style"><option value="">↩ Bring back a removed style (${removedStyles.length})…</option>${removedStyles.map((r, i) =>
        `<option value="${i}">${escHtml(r.style.name.trim() || 'Unnamed')} · removed ${escHtml(whenText(r.at))} · ${r.style.body.length.toLocaleString()} chars</option>`).join('')}</select>` : ''}
    </div>`;

  slot.querySelectorAll<HTMLDivElement>('.style-card').forEach(card => {
    const id = card.dataset.style!;
    const edit = (patch: Partial<UserStyle>) => setDraftStyles(draftStyles().map(st => st.id === id ? { ...st, ...patch } : st));
    card.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-style-field]').forEach(el => {
      el.addEventListener('input', () => edit({ [el.dataset.styleField as 'name' | 'body']: el.value }));
    });
    card.querySelectorAll<HTMLButtonElement>('[data-style-fold]').forEach(btn => {
      btn.addEventListener('click', () => {
        const open = card.classList.contains('shut');
        styleOpen.set(id, open);
        card.classList.toggle('shut', !open);
        card.querySelector('.fold')!.setAttribute('aria-expanded', String(open));
        const ta = card.querySelector<HTMLTextAreaElement>('textarea')!;
        card.querySelector('.style-peek')!.textContent = peek(ta.value);
        if (open && btn.classList.contains('style-peek')) ta.focus();
      });
    });
    card.querySelector<HTMLDivElement>('[data-style-toggle]')!.addEventListener('click', async (e) => {
      const el = e.currentTarget as HTMLDivElement;
      const next = !el.classList.contains('on');
      el.classList.toggle('on', next);
      const set = (l: UserStyle[]) => l.map(st => st.id === id ? { ...st, enabled: next } : st);
      const draft = drafts.get('userstyles') as UserStyle[] | undefined;
      if (draft) drafts.set('userstyles', set(draft));
      // Like every other switch in Settings, this one takes effect at once — unless the
      // style itself has not been saved yet, when it waits for Save with the rest of it.
      if (store.settings.userstyles.some(st => st.id === id)) await store.updateSettings({ userstyles: set(store.settings.userstyles) });
      const now = drafts.get('userstyles') as UserStyle[] | undefined;
      if (now) setDraftStyles(now); else updateSaveBar();
      buzz();
    });
    card.querySelectorAll<HTMLButtonElement>('[data-style-move]').forEach(btn => {
      btn.addEventListener('click', () => {
        const dir = Number(btn.dataset.styleMove);
        const next = draftStyles().slice();
        const i = next.findIndex(st => st.id === id), j = i + dir;
        if (i < 0 || j < 0 || j >= next.length) return;
        [next[i], next[j]] = [next[j], next[i]];
        setDraftStyles(next);
        renderStyles();
        cardOf(id)?.querySelector<HTMLButtonElement>(`[data-style-move="${dir}"]`)?.focus();
      });
    });
    card.querySelector<HTMLButtonElement>('[data-style-remove]')!.addEventListener('click', () => {
      const now = draftStyles();
      const at = now.findIndex(st => st.id === id);
      if (at < 0) return;
      // Nothing to bring back in a style that was added a moment ago and left blank.
      if (store.settings.userstyles.some(st => st.id === id) || now[at].body.trim()) goneStyles.push({ style: now[at], at });
      setDraftStyles(now.filter(st => st.id !== id));
      renderStyles();
      buzz();
    });
    // Picking an earlier version loads it into the box as a draft, as for any prompt.
    card.querySelector<HTMLSelectElement>('[data-style-history]')?.addEventListener('change', (e) => {
      const sel = e.currentTarget as HTMLSelectElement;
      const v = promptHistory[styleKey(id)]?.[Number(sel.value)];
      if (sel.value === '' || !v) return;
      card.querySelector<HTMLTextAreaElement>('textarea')!.value = v.text;
      edit({ body: v.text });
      sel.value = '';
      toast('Earlier version loaded — Save changes to keep it');
    });
  });

  slot.querySelectorAll<HTMLButtonElement>('[data-style-undo]').forEach(btn => {
    btn.addEventListener('click', () => {
      const g = goneStyles.splice(Number(btn.dataset.styleUndo), 1)[0];
      if (!g) return;
      const next = draftStyles().slice();
      next.splice(Math.min(g.at, next.length), 0, g.style);
      setDraftStyles(next);
      renderStyles();
    });
  });
  const arrive = (st: UserStyle) => {
    styleOpen.set(st.id, true);
    setDraftStyles([...draftStyles(), st]);
    renderStyles();
    const card = cardOf(st.id);
    card?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    return card;
  };
  $<HTMLButtonElement>('#style-add')!.addEventListener('click', () => {
    // Off to begin with: a style still being written should not start steering replies.
    arrive({ id: newId(), name: '', body: '', enabled: false })?.querySelector<HTMLInputElement>('.style-name')?.focus({ preventScroll: true });
    buzz();
  });
  $<HTMLSelectElement>('#style-restore')?.addEventListener('change', (e) => {
    const sel = e.currentTarget as HTMLSelectElement;
    const r = removedStyles[Number(sel.value)];
    if (sel.value === '' || !r) return;
    const taken = draftStyles().some(st => st.id === r.style.id) || goneStyles.some(g => g.style.id === r.style.id);
    arrive({ ...r.style, id: taken ? newId() : r.style.id, enabled: false });
    toast('Style brought back — Save changes to keep it');
  });
  updateSaveBar();
}

function renderSettingsSheet() {
  const body = $<HTMLDivElement>('#sheet-body')!;
  const s = store.settings;
  const orr = s.gemini_source === 'openrouter';
  body.innerHTML = `
    <div class="sect">
      <h3>Mode</h3>
      <div class="group">
        ${rowField('Chat mode', 'Casual keeps it chill — no auto "save as document" prompts. Work surfaces them when a reply looks like a doc or table. (The manual "Save ▾" button stays in both.)', `<div class="seg-control" id="mode-control">${
          (['casual', 'work'] as const).map(t =>
            `<button class="seg ${s.chat_mode === t ? 'on' : ''}" data-mode-pick="${t}">${t[0].toUpperCase() + t.slice(1)}</button>`
          ).join('')
        }</div>`)}
        ${rowField('Explain declined replies', 'When the API declines a reply, say so (and why) under it. Off = the reply just stops.', toggleControl('show_decline_notices', s.show_decline_notices))}
      </div>
    </div>

    <div class="sect">
      <h3>Gemini ✦</h3>
      <div class="group">
        ${rowField('Engine', 'Same as typing /gemini or /claude in the chat box.', `<div class="seg-control" id="engine-control">${
          ([['claude', 'Claude'], ['gemini', 'Gemini']] as const).map(([v, l]) =>
            `<button class="seg ${s.app_mode === v ? 'on' : ''}" data-engine-pick="${v}">${l}</button>`
          ).join('')
        }</div>`)}
        ${rowField('Source', orr ? 'OpenRouter: one key for everything, but recordings ride inside the request — fine up to ~40 MB.' : 'Google: your AI Studio key, straight to the Gemini API. Recordings up to 2 GB.', `<div class="seg-control" id="gsource-control">${
          ([['google', 'Google'], ['openrouter', 'OpenRouter']] as const).map(([v, l]) =>
            `<button class="seg ${s.gemini_source === v ? 'on' : ''}" data-gsource-pick="${v}">${l}</button>`
          ).join('')
        }</div>`)}
        ${orr
          ? field('OpenRouter API URL', 'Already filled in — leave it unless you know you need another.', textInput('openrouter_url', s.openrouter_url, 'url', NO_MANGLE + ' placeholder="https://openrouter.ai/api/v1"'))
            + field('OpenRouter API key', 'From openrouter.ai → Keys. Stays on this device.', textInput('openrouter_api_key', s.openrouter_api_key, 'text', NO_MANGLE + ' placeholder="sk-or-v1-…"'))
          : field('Gemini API URL', 'Already filled in — leave it unless you know you need another.', textInput('gemini_url', s.gemini_url, 'url', NO_MANGLE + ' placeholder="https://generativelanguage.googleapis.com/v1beta"'))
            + field('Gemini API key', 'From aistudio.google.com → Get API key. Stays on this device.', textInput('gemini_api_key', s.gemini_api_key, 'text', NO_MANGLE + ' placeholder="AIzaSy…"'))}
        ${field('Model', 'Refresh pulls the current list from the service, newest first.', `<div style="display:flex;gap:8px;align-items:center"><div style="flex:1;min-width:0" id="gmodel-slot">${selectControl(geminiModelKey(), activeGeminiModel(s), geminiModelOptions())}</div><button class="btn-secondary" id="set-gmodels">Refresh</button></div>`)}
        ${field('Transcript instructions', 'How 🎙 Transcribe writes a transcript: speakers, timestamps, how literal. Regular Gemini chat uses Active Prompts + the chips above the chat box.', textAreaInput('gemini_system_prompt', s.gemini_system_prompt, 5))}
      </div>
    </div>

    <div class="sect">
      <h3>Appearance</h3>
      <div class="group">
        ${rowField('Theme', 'Auto follows your system setting', `<div class="seg-control" id="theme-control">${
          (['auto', 'light', 'dark'] as const).map(t =>
            `<button class="seg ${s.theme === t ? 'on' : ''}" data-theme-pick="${t}">${t[0].toUpperCase() + t.slice(1)}</button>`
          ).join('')
        }</div>`)}
      </div>
    </div>

    <div class="sect">
      <h3>Thinking</h3>
      <div class="group">
        ${field('Extended thinking', 'Off = fastest (minimal thinking, no Thoughts block). Higher = deeper reasoning before answering, shown in a collapsible "Thoughts" block.', `<div class="seg-control wide" id="effort-control">${
          ([['off', 'Off'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High'], ['max', 'Ultra']] as const).map(([v, l]) =>
            `<button class="seg ${s.thinking_effort === v ? 'on' : ''}" data-effort-pick="${v}">${l}</button>`
          ).join('')
        }</div>`)}
      </div>
    </div>

    <div class="sect">
      <h3>API Connections</h3>
      <div class="group">
        ${field('Chat Completion Source', null, selectControl('chat_completion_source', s.chat_completion_source, ['claude','openai','custom']))}
        ${field('Reverse Proxy URL', '/chat/completions appended automatically', textInput('reverse_proxy', s.reverse_proxy, 'url'))}
        ${field('Proxy Password', 'Sent as Bearer token', textInput('proxy_password', s.proxy_password, 'text', NO_MANGLE))}
        ${field('Claude Model (primary)', null, selectControl('claude_model', s.claude_model, CLAUDE_MODELS))}
        ${field('Claude Model (alt)', 'Quick-swap target in the topbar popover', selectControl('claude_alt_model', s.claude_alt_model, CLAUDE_MODELS))}
        ${field('Compact Model', 'Used by /compact (long context recommended)', selectControl('compact_model', s.compact_model, CLAUDE_MODELS))}
        ${field('Custom Model', 'Used when source = custom', textInput('custom_model', s.custom_model))}
        ${field('Custom URL', 'Used when source = custom', textInput('custom_url', s.custom_url, 'url'))}
      </div>
    </div>

    <div class="sect">
      <h3>Active Prompts</h3>
      <div class="group">
        ${rowField('System Prompt — On', 'Toggle inline above the composer too', toggleControl('system_prompt_enabled', s.system_prompt_enabled))}
        ${field('System Prompt body', null, textAreaInput('system_prompt', s.system_prompt, 6))}
      </div>
    </div>

    <div class="sect">
      <h3>User styles</h3>
      <div class="sect-note">As many as you like. Each gets a switch above the message box; the ones that are on are sent with every message, in this order, to Claude or Gemini alike (never to 🎙 Transcribe).</div>
      <div id="styles-slot"></div>
    </div>

    <div class="sect">
      <h3>SillyTavern Sync</h3>
      <div class="group">
        ${field('SillyTavern URL', null, textInput('st_url', s.st_url, 'url'))}
        ${field('Basic Auth User', null, textInput('st_basic_user', s.st_basic_user))}
        ${field('Basic Auth Password', null, textInput('st_basic_pass', s.st_basic_pass, 'text', NO_MANGLE))}
      </div>
    </div>

    <details class="sect adv">
      <summary><h3 style="display:inline;">Advanced</h3><span class="caret">▾</span></summary>

      <div class="sub">
        <h4>Sampling</h4>
        <div class="group">
          ${sliderField('temp_openai', 'Temperature', s.temp_openai, 0, 2, 0.01)}
          ${sliderField('top_p_openai', 'Top P', s.top_p_openai, 0, 1, 0.01)}
          ${sliderField('top_k_openai', 'Top K', s.top_k_openai, 0, 200, 1)}
          ${sliderField('freq_pen_openai', 'Frequency Penalty', s.freq_pen_openai, -2, 2, 0.01)}
          ${sliderField('pres_pen_openai', 'Presence Penalty', s.pres_pen_openai, -2, 2, 0.01)}
          ${sliderField('repetition_penalty_openai', 'Repetition Penalty', s.repetition_penalty_openai, 0.5, 2, 0.01)}
          ${sliderField('min_p_openai', 'Min P', s.min_p_openai, 0, 1, 0.001)}
          ${sliderField('top_a_openai', 'Top A', s.top_a_openai, 0, 1, 0.001)}
        </div>
      </div>

      <div class="sub">
        <h4>Limits</h4>
        <div class="group">
          ${rowField('Max Response Tokens', null, numberInput('openai_max_tokens', s.openai_max_tokens))}
          ${rowField('Max Context Tokens', null, numberInput('openai_max_context', s.openai_max_context))}
          ${rowField('Max Context Unlocked', null, toggleControl('max_context_unlocked', s.max_context_unlocked))}
          ${rowField('Seed', '-1 = random', numberInput('seed', s.seed))}
          ${rowField('n (completions)', null, numberInput('n', s.n))}
        </div>
      </div>

      <div class="sub">
        <h4>Behavior</h4>
        <div class="group">
          ${rowField('Streaming', null, toggleControl('stream_openai', s.stream_openai))}
          ${rowField('Reasoning Effort', null, selectControl('reasoning_effort', s.reasoning_effort, ['auto','low','medium','high']))}
          ${rowField('Show Thoughts', null, toggleControl('show_thoughts', s.show_thoughts))}
          ${rowField('Squash System Messages', null, toggleControl('squash_system_messages', s.squash_system_messages))}
          ${rowField('Use System Prompt', null, toggleControl('use_sysprompt', s.use_sysprompt))}
          ${rowField('Names Behavior', '0=none, 1=user only, 2=all', numberInput('names_behavior', s.names_behavior))}
          ${rowField('Verbosity', null, selectControl('verbosity', s.verbosity, ['auto','low','medium','high']))}
          ${rowField('Tool Reasoning Mode', null, selectControl('tool_reasoning_mode', s.tool_reasoning_mode, ['disabled','auto','always']))}
          ${rowField('Function Calling', null, toggleControl('function_calling', s.function_calling))}
          ${rowField('Web Search', null, toggleControl('enable_web_search', s.enable_web_search))}
          ${rowField('Bypass Status Check', null, toggleControl('bypass_status_check', s.bypass_status_check))}
          ${rowField('Show External Models', null, toggleControl('show_external_models', s.show_external_models))}
        </div>
      </div>

      <div class="sub">
        <h4>Other Prompts</h4>
        <div class="group">
          ${field('Assistant Prefill', null, textAreaInput('assistant_prefill', s.assistant_prefill, 3))}
          ${field('Assistant Impersonation', null, textAreaInput('assistant_impersonation', s.assistant_impersonation, 3))}
          ${rowField('Continue Prefill', null, toggleControl('continue_prefill', s.continue_prefill))}
          ${field('Continue Postfix', null, textInput('continue_postfix', s.continue_postfix))}
          ${field('Continue Nudge Prompt', null, textAreaInput('continue_nudge_prompt', s.continue_nudge_prompt, 2))}
          ${field('New Chat Prompt', null, textAreaInput('new_chat_prompt', s.new_chat_prompt, 2))}
          ${field('New Example Chat Prompt', null, textAreaInput('new_example_chat_prompt', s.new_example_chat_prompt, 2))}
          ${field('New Group Chat Prompt', null, textAreaInput('new_group_chat_prompt', s.new_group_chat_prompt, 2))}
          ${field('Impersonation Prompt', null, textAreaInput('impersonation_prompt', s.impersonation_prompt, 4))}
          ${field('Group Nudge Prompt', null, textAreaInput('group_nudge_prompt', s.group_nudge_prompt, 2))}
          ${field('Personality Format', null, textInput('personality_format', s.personality_format))}
          ${field('Scenario Format', null, textInput('scenario_format', s.scenario_format))}
          ${field('WI Format', null, textInput('wi_format', s.wi_format))}
          ${field('Send if Empty', null, textInput('send_if_empty', s.send_if_empty))}
        </div>
      </div>
    </details>

    <div class="sect">
      <h3>Sync across devices</h3>
      <div class="group">
        ${rowField('Enable sync', 'Mirror chats & settings to your PocketBase (proxy password stays on this device)', toggleControl('sync_enabled', s.sync_enabled))}
        ${field('PocketBase URL', 'e.g. https://bubble-pb.up.railway.app', textInput('sync_url', s.sync_url, 'url', NO_MANGLE))}
        ${field('Account email', null, textInput('sync_email', s.sync_email, 'email', NO_MANGLE))}
        ${field('Account password', 'Your PocketBase user login (device-local)', textInput('sync_password', s.sync_password, 'text', NO_MANGLE))}
        ${rowField('Status', null, '<button class="btn-secondary" id="set-sync-now">Connect &amp; sync now</button>')}
        <div class="field"><div class="desc" id="sync-status">—</div></div>
      </div>
    </div>

    <div class="sect">
      <h3>Data</h3>
      <div class="group">
        ${rowField('Export all chats', 'Download a JSON backup of every conversation', '<button class="btn-secondary" id="set-export-all">Export all</button>')}
        ${rowField('Import chats', 'Restore from a Bubble JSON backup or a single exported chat', '<button class="btn-secondary" id="set-import">Import…</button>')}
        ${rowField('Current chat → Markdown', 'Human-readable transcript of the open conversation', '<button class="btn-secondary" id="set-export-md">Markdown</button>')}
        ${rowField('Delete all chats', 'Removes every conversation from this device, and from sync if it is on. Cannot be undone.', '<button class="btn-secondary" id="set-delete-all" style="color:var(--danger)">Delete all</button>')}
      </div>
      <input type="file" id="import-file-input" accept="application/json,.json" hidden />
    </div>

    <div class="sect" style="text-align:center;color:var(--text-faint);font-size:11px;padding:12px 0 0;">
      Bubble · settings stored locally in your browser<br>
      <span style="opacity:.7">build ${escHtml(__BUILD_ID__)}</span>
    </div>
  `;

  // Fields edit the draft (see `drafts`). A re-render mid-edit puts the draft back.
  body.querySelectorAll<HTMLElement>('[data-bind]').forEach(el => {
    const key = (el as any).dataset.bind as keyof Settings;
    if (drafts.has(key)) (el as HTMLInputElement).value = String(drafts.get(key));
    el.addEventListener('input', () => draftFromControl(el, key));
    el.addEventListener('change', () => draftFromControl(el, key));
  });
  // Picking an earlier version loads it into the box as a draft; Save makes it current
  // (and files the text it replaces as a version in turn).
  body.querySelectorAll<HTMLSelectElement>('[data-history]').forEach(sel => {
    sel.addEventListener('change', () => {
      const key = sel.dataset.history!;
      const v = promptHistory[key]?.[Number(sel.value)];
      const ta = body.querySelector<HTMLTextAreaElement>(`textarea[data-bind="${key}"]`);
      if (sel.value === '' || !v || !ta) return;
      ta.value = v.text;
      draftFromControl(ta, key as keyof Settings);
      sel.value = '';
      toast('Earlier version loaded — Save changes to keep it');
    });
  });
  renderStyles();
  updateSaveBar();
  body.querySelectorAll<HTMLDivElement>('[data-toggle]').forEach(el => {
    const key = el.dataset.toggle as keyof Settings;
    el.addEventListener('click', async () => {
      const next = !el.classList.contains('on');
      el.classList.toggle('on', next);
      await store.updateSettings({ [key]: next } as any);
      buzz();
    });
  });

  // Gemini: engine, source, model list
  const redraw = redrawSheet;
  body.querySelectorAll<HTMLButtonElement>('[data-engine-pick]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const pick = btn.dataset.enginePick as Settings['app_mode'];
      if (pick === store.settings.app_mode) return;
      applyMode(pick);
      await store.updateSettings({ app_mode: pick });
      redraw();
      buzz();
    });
  });
  body.querySelectorAll<HTMLButtonElement>('[data-gsource-pick]').forEach(btn => {
    btn.addEventListener('click', async () => {
      await store.updateSettings({ gemini_source: btn.dataset.gsourcePick as Settings['gemini_source'] });
      await loadGeminiModels(false).catch(() => {});
      redraw();
      buzz();
    });
  });
  // Swaps in just the model menu. Never the whole sheet: a list that arrives while a key
  // is being typed or pasted must not rebuild the field under the cursor.
  const fillModels = () => {
    const slot = $<HTMLDivElement>('#gmodel-slot');
    if (!slot) return;
    slot.innerHTML = selectControl(geminiModelKey(), activeGeminiModel(store.settings), geminiModelOptions());
    const sel = slot.querySelector<HTMLSelectElement>('select')!;
    if (drafts.has(geminiModelKey())) sel.value = String(drafts.get(geminiModelKey()));
    sel.addEventListener('change', () => draftFromControl(sel, geminiModelKey()));
  };
  $<HTMLButtonElement>('#set-gmodels')?.addEventListener('click', async () => {
    try {
      const before = new Set(geminiModelOptions());
      await loadGeminiModels(true, draftSettings());
      const fresh = geminiModels.map(m => m.id).filter(id => !before.has(id));
      if (!geminiModels.length) { toast(store.settings.gemini_source === 'google' && !draftSettings().gemini_api_key ? 'Paste your API key first' : 'The service returned no Gemini models', 'error'); return; }
      fillModels();
      toast(`${geminiModels.length} models loaded ✓${fresh.length && fresh.length < geminiModels.length ? ` — new: ${fresh.slice(0, 3).join(', ')}${fresh.length > 3 ? '…' : ''}` : ''}`);
    } catch (e) { toast((e as Error).message, 'error'); }
  });
  // First open with a key but no list yet: fetch it quietly and fill the menu in.
  if (!geminiModels.length) loadGeminiModels(true).then(fillModels).catch(() => {});

  // Theme segmented control
  body.querySelectorAll<HTMLButtonElement>('[data-theme-pick]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const pick = btn.dataset.themePick as ThemePref;
      await store.updateSettings({ theme: pick });
      applyTheme(pick);
      body.querySelectorAll<HTMLButtonElement>('[data-theme-pick]').forEach(b => b.classList.toggle('on', b === btn));
      buzz();
    });
  });

  // Chat mode segmented control (Work shows the proactive doc-offer bar; Casual hides it)
  body.querySelectorAll<HTMLButtonElement>('[data-mode-pick]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const pick = btn.dataset.modePick as Settings['chat_mode'];
      await store.updateSettings({ chat_mode: pick });  // emit() re-renders the chat → offer bars update
      body.querySelectorAll<HTMLButtonElement>('[data-mode-pick]').forEach(b => b.classList.toggle('on', b === btn));
      buzz();
    });
  });

  // Thinking effort segmented control
  body.querySelectorAll<HTMLButtonElement>('[data-effort-pick]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const pick = btn.dataset.effortPick as Settings['thinking_effort'];
      await store.updateSettings({ thinking_effort: pick });
      body.querySelectorAll<HTMLButtonElement>('[data-effort-pick]').forEach(b => b.classList.toggle('on', b === btn));
      buzz();
    });
  });

  // Sync
  const fmtStatus = (st: SyncStatus): string => {
    const when = st.at ? new Date(st.at).toLocaleTimeString() : '';
    if (st.state === 'synced') return `✓ Synced ${when}`;
    if (st.state === 'connecting') return '… Connecting';
    if (st.state === 'error') return `⚠ ${st.detail || 'error'}`;
    return store.settings.sync_enabled ? 'Idle' : 'Off';
  };
  const renderStatus = (st: SyncStatus) => { const el = $<HTMLDivElement>('#sync-status'); if (el) el.textContent = fmtStatus(st); };
  renderStatus(getStatus());
  onStatus(renderStatus);
  $<HTMLButtonElement>('#set-sync-now')?.addEventListener('click', async () => {
    const el = $<HTMLDivElement>('#sync-status'); if (el) el.textContent = '… Connecting';
    try { await syncNowManual(); toast('Synced ✓'); } catch (e) { toast((e as Error).message, 'error'); }
  });
  $<HTMLDivElement>('[data-toggle="sync_enabled"]')?.addEventListener('click', () => {
    setTimeout(() => { if (store.settings.sync_enabled) startSync().catch(() => {}); else renderStatus(getStatus()); }, 60);
  });

  // Data: export / import
  $<HTMLButtonElement>('#set-export-all')?.addEventListener('click', exportAllJSON);
  $<HTMLButtonElement>('#set-delete-all')?.addEventListener('click', deleteAllChats);
  $<HTMLButtonElement>('#set-export-md')?.addEventListener('click', exportCurrentMarkdown);
  const importInput = $<HTMLInputElement>('#import-file-input');
  $<HTMLButtonElement>('#set-import')?.addEventListener('click', () => importInput?.click());
  importInput?.addEventListener('change', async () => {
    const f = importInput.files?.[0];
    importInput.value = '';
    if (f) await importJSONFile(f);
  });
}

function draftFromControl(el: HTMLElement, key: keyof Settings) {
  const tagName = el.tagName;
  let val: any;
  if (tagName === 'INPUT') {
    const inp = el as HTMLInputElement;
    if (inp.type === 'number' || inp.type === 'range') val = inp.value === '' ? 0 : Number(inp.value);
    else val = inp.value;
  } else if (tagName === 'SELECT') {
    val = (el as HTMLSelectElement).value;
  } else if (tagName === 'TEXTAREA') {
    val = (el as HTMLTextAreaElement).value;
  }
  // sync slider value display
  if ((el as HTMLInputElement).type === 'range') {
    const v = $(`[data-val-for="${key}"]`);
    if (v) v.textContent = String(val);
  }
  // Back to what is stored = no longer a change.
  if (val === store.settings[key]) drafts.delete(key); else drafts.set(key, val);
  updateSaveBar();
}

async function resyncFromST() {
  const s = store.settings;
  if (!s.st_url || !s.st_basic_user || !s.st_basic_pass) {
    toast('Fill SillyTavern URL + basic auth in Settings first', 'error');
    return;
  }
  toast('Syncing from SillyTavern…');
  const fetched = await fetchSettingsFromST(s.st_url, s.st_basic_user, s.st_basic_pass);
  if (!fetched) {
    toast('Sync failed (check creds & URL)', 'error');
    return;
  }
  await store.updateSettings(fetched);
  renderSettingsSheet();
  toast('Synced ✓');
  buzz(20);
}
