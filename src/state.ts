import type { Settings, Conversation, Message, MessageVariant } from './types';
import { DEFAULT_SETTINGS, RETIRED_GEMINI } from './defaults';
import { withStyles, styleSlots } from './styles';
import {
  loadSettings, saveSettings,
  listConversations, getConversation, saveConversation, deleteConversation,
  getKv, setKv,
} from './db';

type Listener = () => void;

class Store {
  settings: Settings = { ...DEFAULT_SETTINGS };
  conversations: Conversation[] = [];
  current: Conversation | null = null;
  streaming = false;
  listeners = new Set<Listener>();
  // Set by sync.ts; called after any local mutation so it can push to PocketBase.
  syncHook: (() => void) | null = null;

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) fn();
  }

  async init() {
    const saved = await loadSettings();
    // `userstyles` is passed as stored — missing, if an older build wrote these settings —
    // so the default empty list cannot pass for "no styles" (styles.ts builds the real one).
    if (saved) this.settings = withStyles({ ...DEFAULT_SETTINGS, ...saved, userstyles: saved.userstyles });
    // A stored choice of a since-retired model would be silently rerouted by Google to a
    // different one; move it to the current default instead.
    this.settings.openrouter_model = (this.settings.openrouter_model || '').replace(/:batch$/, '') || DEFAULT_SETTINGS.openrouter_model;
    if (RETIRED_GEMINI.test(this.settings.gemini_model)) this.settings.gemini_model = DEFAULT_SETTINGS.gemini_model;
    if (RETIRED_GEMINI.test(this.settings.openrouter_model)) this.settings.openrouter_model = DEFAULT_SETTINGS.openrouter_model;
    this.conversations = await listConversations();
    const lastId = (await getKv<string>('lastConversationId')) || undefined;
    if (lastId) {
      const c = await getConversation(lastId);
      if (c) this.current = c;
    }
    this.emit();
  }

  async updateSettings(patch: Partial<Settings>, opts?: { syncedAt?: number }) {
    this.settings = { ...this.settings, ...patch };
    // The two old style slots are kept as a copy of the list, for older builds (styles.ts).
    if (patch.userstyles) this.settings = { ...this.settings, ...styleSlots(this.settings.userstyles) };
    await saveSettings(this.settings);
    if (opts?.syncedAt !== undefined) {
      // Applying remote settings — record their timestamp, don't echo back.
      await setKv('settingsUpdatedAt', opts.syncedAt);
    } else {
      await setKv('settingsUpdatedAt', Date.now());
      this.syncHook?.();
    }
    this.emit();
  }

  // Apply conversations + deletions pulled from the sync backend, preserving ids.
  // Writes directly to the db (NOT via saveCurrent) so it never re-triggers a push.
  async applyRemote(convs: Conversation[], deletedIds: string[]) {
    for (const c of convs) { if (c && c.id) await saveConversation(c); }
    for (const id of deletedIds) { await deleteConversation(id); }
    this.conversations = await listConversations();
    if (this.current) {
      if (deletedIds.includes(this.current.id)) {
        this.current = this.conversations[0] || null;
        if (this.current) await setKv('lastConversationId', this.current.id);
      } else if (!this.streaming) {
        const fresh = await getConversation(this.current.id);
        if (fresh) this.current = fresh;
      }
    }
    this.emit();
  }

  async newConversation(): Promise<Conversation> {
    const c: Conversation = {
      id: cryptoRandom(),
      title: 'New chat',
      messages: [],
      model: this.settings.app_mode === 'gemini'
        ? (this.settings.gemini_source === 'openrouter' ? this.settings.openrouter_model : this.settings.gemini_model)
        : this.settings.claude_model,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.conversations = [c, ...this.conversations];
    this.current = c;
    await saveConversation(c);
    await setKv('lastConversationId', c.id);
    this.syncHook?.();
    this.emit();
    return c;
  }

  async selectConversation(id: string) {
    const c = await getConversation(id);
    if (c) {
      this.current = c;
      await setKv('lastConversationId', id);
      this.emit();
    }
  }

  async deleteCurrentConversation(id: string) {
    await deleteConversation(id);
    // Remember the deletion for sync. A chat that is gone here but still on the backend
    // looks exactly like one this device has never seen, and would be downloaded again.
    if (this.settings.sync_enabled) {
      await setKv('pendingDeletes', [...((await getKv<string[]>('pendingDeletes')) || []), id]);
    }
    this.conversations = this.conversations.filter(c => c.id !== id);
    if (this.current?.id === id) {
      this.current = this.conversations[0] || null;
      if (this.current) await setKv('lastConversationId', this.current.id);
      else await setKv('lastConversationId', '');
    }
    this.syncHook?.();
    this.emit();
  }

  // A second chat that starts out as a copy of this one: all of it (a duplicate), or
  // everything up to and including one message (a branch). The original is not touched,
  // and the copy becomes the open chat.
  async copyConversation(sourceId: string, upToMessageId?: string): Promise<Conversation | null> {
    const src = this.current?.id === sourceId ? this.current : await getConversation(sourceId);
    if (!src) return null;
    let msgs = src.messages;
    if (upToMessageId) {
      const at = msgs.findIndex(m => m.id === upToMessageId);
      if (at === -1) return null;
      msgs = msgs.slice(0, at + 1);
    }
    const now = Date.now();
    const copy: Conversation = {
      ...deepCopy({ ...src, messages: [] }),
      id: cryptoRandom(),
      title: `${upToMessageId ? 'Branch' : 'Copy'} of ${src.title || 'Untitled'}`.slice(0, 80),
      // A branch is the conversation as it reads on screen up to that point. A duplicate
      // is everything, the other versions of edited and regenerated messages included.
      messages: copyMessages(msgs, !upToMessageId),
      createdAt: now,
      updatedAt: now,
    };
    await saveConversation(copy);
    this.conversations = await listConversations();
    this.current = copy;
    await setKv('lastConversationId', copy.id);
    this.syncHook?.();
    this.emit();
    return copy;
  }

  // Wipe every conversation on this device. The caller removes the synced copies first
  // (sync.ts), otherwise the next sync would simply download them all again.
  async deleteAllConversations() {
    for (const c of await listConversations()) await deleteConversation(c.id);
    this.conversations = [];
    this.current = null;
    await setKv('lastConversationId', '');
    this.emit();
  }

  async appendMessage(m: Message) {
    if (!this.current) await this.newConversation();
    this.current!.messages.push(m);
    this.current!.updatedAt = Date.now();
    if (this.current!.messages.length === 1 && m.role === 'user') {
      this.current!.title = (m.content || m.attachments?.[0]?.name || '(message)').slice(0, 60);
    }
    await this.saveCurrent();
  }

  async updateMessage(id: string, patch: Partial<Message>) {
    if (!this.current) return;
    const i = this.current.messages.findIndex(m => m.id === id);
    if (i === -1) return;
    this.current.messages[i] = { ...this.current.messages[i], ...patch };
    this.current.updatedAt = Date.now();
    await this.saveCurrent();
  }

  // Edit a message's content: archive its current state + everything downstream
  // as a variant on this message, then update content + truncate downstream.
  async forkAtMessage(id: string, newPatch: Partial<Message>): Promise<number> {
    if (!this.current) return -1;
    const i = this.current.messages.findIndex(m => m.id === id);
    if (i === -1) return -1;
    const m = this.current.messages[i];
    const downstream = this.current.messages.slice(i + 1).map(snapshotMessage);

    if (!m.variants) m.variants = [];
    // Capture current state as a variant (the "old" version).
    fileCurrent(m, {
      content: m.content,
      thinking: m.thinking,
      attachments: m.attachments,
      webSources: m.webSources,
      transcripts: m.transcripts,
      webSearchQueries: m.webSearchQueries,
      offerDismissed: m.offerDismissed,
      createdAt: m.createdAt,
      error: m.error,
      downstreamSnapshot: downstream,
    });
    // Apply the new (edit) patch as the new live state, with empty downstream snapshot.
    m.variants.push({
      content: newPatch.content ?? m.content,
      thinking: newPatch.thinking ?? undefined,
      attachments: newPatch.attachments ?? m.attachments,
      webSources: undefined,
      transcripts: undefined,
      webSearchQueries: undefined,
      offerDismissed: undefined,
      createdAt: Date.now(),
      error: undefined,
      downstreamSnapshot: [],
    });
    m.activeVariant = m.variants.length - 1;
    Object.assign(m, m.variants[m.activeVariant]);
    delete (m as any).downstreamSnapshot;
    // Truncate live conversation to this message
    this.current.messages = this.current.messages.slice(0, i + 1);
    this.current.updatedAt = Date.now();
    await this.saveCurrent();
    return i;
  }

  // Switch which variant of a message is active. Archives the current downstream,
  // restores the picked variant's downstream snapshot.
  async switchVariant(id: string, newIndex: number) {
    if (!this.current) return;
    const i = this.current.messages.findIndex(m => m.id === id);
    if (i === -1) return;
    const m = this.current.messages[i];
    if (!m.variants || newIndex < 0 || newIndex >= m.variants.length) return;
    const oldIndex = m.activeVariant ?? 0;
    if (oldIndex === newIndex) return;
    // Capture live downstream into the currently-active variant
    const liveDownstream = this.current.messages.slice(i + 1).map(snapshotMessage);
    m.variants[oldIndex] = {
      ...m.variants[oldIndex],
      content: m.content,
      thinking: m.thinking,
      attachments: m.attachments,
      webSources: m.webSources,
      transcripts: m.transcripts,
      webSearchQueries: m.webSearchQueries,
      offerDismissed: m.offerDismissed,
      error: m.error,
      downstreamSnapshot: liveDownstream,
    };
    // Switch in the picked variant
    const v = m.variants[newIndex];
    m.activeVariant = newIndex;
    m.content = v.content;
    m.thinking = v.thinking;
    m.attachments = v.attachments;
    m.webSources = v.webSources;
    m.transcripts = v.transcripts;
    m.webSearchQueries = v.webSearchQueries;
    m.offerDismissed = v.offerDismissed;
    m.error = v.error;
    this.current.messages = [...this.current.messages.slice(0, i + 1), ...(v.downstreamSnapshot || []).map(restoreSnapshot)];
    this.current.updatedAt = Date.now();
    await this.saveCurrent();
  }

  // Regenerate: archive current assistant message + downstream as variant, drop
  // the assistant message so a fresh stream produces a new sibling.
  // Returns true if a fork was prepared.
  async forkForRegenerate(id: string): Promise<boolean> {
    if (!this.current) return false;
    const i = this.current.messages.findIndex(m => m.id === id);
    if (i === -1 || this.current.messages[i].role !== 'assistant') return false;
    const m = this.current.messages[i];
    const downstream = this.current.messages.slice(i + 1).map(snapshotMessage);
    if (!m.variants) m.variants = [];
    fileCurrent(m, {
      content: m.content,
      thinking: m.thinking,
      attachments: m.attachments,
      webSources: m.webSources,
      transcripts: m.transcripts,
      webSearchQueries: m.webSearchQueries,
      offerDismissed: m.offerDismissed,
      createdAt: m.createdAt,
      error: m.error,
      downstreamSnapshot: downstream,
    });
    // Mark this message as "regen-pending" — content cleared, will be replaced.
    m.activeVariant = m.variants.length;  // will become latest after streaming completes
    m.content = '';
    m.thinking = undefined;
    m.webSources = undefined;
    m.transcripts = undefined;
    m.webSearchQueries = undefined;
    m.offerDismissed = undefined;
    m.error = undefined;
    // Truncate downstream
    this.current.messages = this.current.messages.slice(0, i + 1);
    this.current.updatedAt = Date.now();
    await this.saveCurrent();
    return true;
  }

  // After a regen finishes, capture the current state into the activeVariant slot
  async finalizeRegenVariant(id: string) {
    if (!this.current) return;
    const m = this.current.messages.find(m => m.id === id);
    if (!m || !m.variants) return;
    const idx = m.activeVariant ?? m.variants.length;
    m.variants[idx] = {
      content: m.content,
      thinking: m.thinking,
      attachments: m.attachments,
      webSources: m.webSources,
      transcripts: m.transcripts,
      webSearchQueries: m.webSearchQueries,
      offerDismissed: m.offerDismissed,
      createdAt: m.createdAt,
      error: m.error,
      downstreamSnapshot: [],
    };
    m.activeVariant = idx;
    await this.saveCurrent();
  }

  async saveCurrent() {
    if (!this.current) return;
    await saveConversation(this.current);
    // Also re-sort conversations list
    this.conversations = await listConversations();
    this.syncHook?.();
    this.emit();
  }

  // Import a conversation (from a Bubble export). A fresh id is assigned so
  // re-importing never clobbers an existing chat. Each message is validated and
  // normalized so a hand-edited/third-party file can't corrupt the renderer.
  async importConversation(raw: any): Promise<boolean> {
    if (!raw || !Array.isArray(raw.messages)) return false;
    const seen = new Set<string>();
    const messages: Message[] = [];
    for (const rm of raw.messages) {
      if (!rm || typeof rm !== 'object') continue;
      const role: Message['role'] =
        rm.role === 'assistant' || rm.role === 'system' ? rm.role : rm.role === 'user' ? 'user' : 'user';
      let id = typeof rm.id === 'string' && rm.id ? rm.id : cryptoRandom();
      if (seen.has(id)) id = cryptoRandom();
      seen.add(id);
      messages.push({
        ...rm,
        id,
        role,
        content: typeof rm.content === 'string' ? rm.content : String(rm.content ?? ''),
        createdAt: typeof rm.createdAt === 'number' ? rm.createdAt : Date.now(),
      });
    }
    if (!messages.length && !raw.compactionSummary) return false;
    const c: Conversation = {
      id: cryptoRandom(),
      title: String(raw.title || 'Imported chat').slice(0, 80),
      messages,
      model: raw.model || this.settings.claude_model,
      systemPromptOverride: raw.systemPromptOverride,
      compactionSummary: raw.compactionSummary,
      compactedAt: raw.compactedAt,
      compactedTokenCount: raw.compactedTokenCount,
      createdAt: raw.createdAt || Date.now(),
      updatedAt: Date.now(),
    };
    await saveConversation(c);
    this.conversations = await listConversations();
    this.syncHook?.();
    this.emit();
    return true;
  }
}

// File a message's current state among its variants before it is replaced. The version on
// show usually has a slot already (it was filed when it was made): refresh that slot. Only
// a version that was never filed gets a new one. Pushing every time — as this used to —
// left a duplicate behind on each Regenerate or Edit after the first, so three attempts
// read "4 / 4".
function fileCurrent(m: Message, state: MessageVariant) {
  const at = m.activeVariant;
  if (at !== undefined && at >= 0 && at < m.variants!.length) m.variants![at] = state;
  else m.variants!.push(state);
}

function deepCopy<T>(v: T): T {
  return typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v));
}
// Messages for a copied chat. Each gets an id of its own: the screen keeps one element per
// message id, and two chats sharing ids would be shown each other's text once either was
// edited. (Attachments keep theirs — that is how a copy finds its recording, see db.ts.)
function copyMessages(msgs: Message[], keepVariants: boolean): Message[] {
  const ids = new Map<string, string>();
  const fresh = (id: string) => ids.get(id) ?? (ids.set(id, cryptoRandom()), ids.get(id)!);
  const copy = (m: Message): Message => {
    const out: Message = { ...m, id: fresh(m.id) };
    if (!keepVariants) { delete out.variants; delete out.activeVariant; }
    else if (out.variants) out.variants = out.variants.map(v => ({ ...v, downstreamSnapshot: v.downstreamSnapshot?.map(copy) }));
    return out;
  };
  return deepCopy(msgs).map(copy);
}

function snapshotMessage(m: Message): Message {
  // Deep-ish clone for variant storage
  return JSON.parse(JSON.stringify(m));
}
function restoreSnapshot(m: Message): Message {
  return { ...m };
}

function cryptoRandom() {
  return crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export const store = new Store();
export const newId = cryptoRandom;
