import { openDB, type IDBPDatabase } from 'idb';
import type { Conversation, Message, Settings } from './types';

const DB_NAME = 'bubble';
const DB_VERSION = 2;

let dbPromise: Promise<IDBPDatabase> | null = null;

function getDb() {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('conversations')) {
          const store = db.createObjectStore('conversations', { keyPath: 'id' });
          store.createIndex('updatedAt', 'updatedAt');
        }
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv');
        }
        // Audio/video attachments, keyed by attachment id. Kept out of the conversation
        // record so a 60 MB recording isn't rewritten on every save or pushed to sync.
        if (!db.objectStoreNames.contains('blobs')) {
          db.createObjectStore('blobs');
        }
      },
    });
  }
  return dbPromise;
}

export async function listConversations(): Promise<Conversation[]> {
  const db = await getDb();
  const all = await db.getAllFromIndex('conversations', 'updatedAt');
  return all.reverse();
}

export async function getConversation(id: string): Promise<Conversation | undefined> {
  const db = await getDb();
  return db.get('conversations', id);
}

export async function saveConversation(c: Conversation): Promise<void> {
  const db = await getDb();
  await db.put('conversations', c);
}

// The recordings a chat points at, wherever in it they sit.
function mediaIds(msgs: Message[] = []): string[] {
  return msgs.flatMap(m => [
    ...(m.attachments || []).filter(a => a.kind === 'media').map(a => a.id),
    ...(m.variants || []).flatMap(v => [
      ...(v.attachments || []).filter(a => a.kind === 'media').map(a => a.id),
      ...mediaIds(v.downstreamSnapshot),
    ]),
  ]);
}

export async function deleteConversation(id: string): Promise<void> {
  const db = await getDb();
  // Its recordings go with it — unless another chat points at them too. A copy or a
  // branch of a chat shares the original's recordings rather than storing a 100 MB file
  // twice, so a recording goes only with the last chat that uses it.
  const c: Conversation | undefined = await db.get('conversations', id);
  const mine = new Set(mediaIds(c?.messages));
  if (mine.size) {
    for (const other of (await db.getAll('conversations')) as Conversation[]) {
      if (other.id !== id) for (const used of mediaIds(other.messages)) mine.delete(used);
    }
  }
  for (const blobId of mine) await db.delete('blobs', blobId);
  await db.delete('conversations', id);
}

// The picked file is also held here for as long as the app stays open. A phone can refuse
// to store a 600 MB recording (storage quota) — that must not stop it being sent now.
const liveBlobs = new Map<string, Blob>();

// A part cut from a recording: wanted for one upload, never worth writing to disk.
export function holdBlob(id: string, blob: Blob): void { liveBlobs.set(id, blob); }
export function releaseBlob(id: string): void { liveBlobs.delete(id); }
// A recording that was picked and then taken off again before anything was sent.
export async function dropBlob(id: string): Promise<void> {
  liveBlobs.delete(id);
  const db = await getDb();
  await db.delete('blobs', id);
}

// → false when the device would not store it: usable this session, gone after a restart.
export async function putBlob(id: string, blob: Blob): Promise<boolean> {
  liveBlobs.set(id, blob);
  try {
    const db = await getDb();
    await db.put('blobs', blob, id);
    return true;
  } catch {
    return false;
  }
}

export async function getBlob(id: string): Promise<Blob | undefined> {
  const live = liveBlobs.get(id);
  if (live) return live;
  const db = await getDb();
  return db.get('blobs', id);
}

export async function loadSettings(): Promise<Settings | undefined> {
  const db = await getDb();
  return db.get('kv', 'settings');
}

export async function saveSettings(s: Settings): Promise<void> {
  const db = await getDb();
  await db.put('kv', s, 'settings');
}

export async function getKv<T = unknown>(key: string): Promise<T | undefined> {
  const db = await getDb();
  return db.get('kv', key);
}

export async function setKv(key: string, val: unknown): Promise<void> {
  const db = await getDb();
  await db.put('kv', val, key);
}
