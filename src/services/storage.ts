import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  DownloadChunkRecord,
  DownloadJob,
  LibraryItem,
} from '../types/media';

interface MediaSafeDB extends DBSchema {
  jobs: {
    key: string;
    value: DownloadJob;
  };
  chunks: {
    key: [string, number];
    value: DownloadChunkRecord;
    indexes: { 'by-jobId': string };
  };
  library: {
    key: string;
    value: LibraryItem;
    indexes: { 'by-createdAt': number };
  };
  preferences: {
    key: string;
    value: { key: string; value: unknown };
  };
}

export type StorageSyncEvent =
  | {
      scope: 'library';
      action: 'upsert' | 'delete';
      id: string;
      senderId: string;
      ts: number;
    }
  | {
      scope: 'jobs';
      action: 'upsert' | 'delete';
      id: string;
      senderId: string;
      ts: number;
    };

const SYNC_CHANNEL_NAME = 'mediasafe-pro-sync';
const STORAGE_FALLBACK_KEY = 'mediasafe-pro-sync-ping';
const TAB_INSTANCE_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

let dbPromise: Promise<IDBPDatabase<MediaSafeDB>> | null = null;
let sharedBroadcastChannel: BroadcastChannel | null = null;

function getSyncChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') {
    return null;
  }
  if (!sharedBroadcastChannel) {
    try {
      sharedBroadcastChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
    } catch {
      return null;
    }
  }
  return sharedBroadcastChannel;
}

function emitSyncEvent(
  event:
    | { scope: 'library'; action: 'upsert' | 'delete'; id: string }
    | { scope: 'jobs'; action: 'upsert' | 'delete'; id: string }
): void {
  const payload: StorageSyncEvent = {
    ...event,
    senderId: TAB_INSTANCE_ID,
    ts: Date.now(),
  };

  const channel = getSyncChannel();
  if (channel) {
    try {
      channel.postMessage(payload);
    } catch {
      // ignore closed channel edge cases
    }
  }

  try {
    localStorage.setItem(STORAGE_FALLBACK_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota or private mode restrictions
  }
}

export function subscribeStorageSync(
  onSync: (event: StorageSyncEvent) => void
): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }

  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(SYNC_CHANNEL_NAME);
      channel.onmessage = (msg: MessageEvent<StorageSyncEvent>) => {
        const data = msg.data;
        if (!data || data.senderId === TAB_INSTANCE_ID) return;
        onSync(data);
      };
    } catch {
      channel = null;
    }
  }

  const handleStorageEvent = (ev: StorageEvent) => {
    if (ev.key !== STORAGE_FALLBACK_KEY || !ev.newValue) return;
    try {
      const data = JSON.parse(ev.newValue) as StorageSyncEvent;
      if (!data || data.senderId === TAB_INSTANCE_ID) return;
      onSync(data);
    } catch {
      // ignore malformed storage payload
    }
  };

  window.addEventListener('storage', handleStorageEvent);

  return () => {
    window.removeEventListener('storage', handleStorageEvent);
    if (channel) {
      channel.onmessage = null;
      channel.close();
    }
  };
}

function getDb(): Promise<IDBPDatabase<MediaSafeDB>> {
  if (!dbPromise) {
    dbPromise = openDB<MediaSafeDB>('mediasafe-pro-db', 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('jobs')) {
          db.createObjectStore('jobs', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('chunks')) {
          const chunkStore = db.createObjectStore('chunks', {
            keyPath: ['jobId', 'index'],
          });
          chunkStore.createIndex('by-jobId', 'jobId');
        }
        if (!db.objectStoreNames.contains('library')) {
          const libStore = db.createObjectStore('library', { keyPath: 'id' });
          libStore.createIndex('by-createdAt', 'createdAt');
        }
        if (!db.objectStoreNames.contains('preferences')) {
          db.createObjectStore('preferences', { keyPath: 'key' });
        }
      },
    });
  }
  return dbPromise;
}

export async function saveJob(job: DownloadJob): Promise<void> {
  const db = await getDb();
  await db.put('jobs', job);
  emitSyncEvent({ scope: 'jobs', action: 'upsert', id: job.id });
}

export async function getJob(jobId: string): Promise<DownloadJob | undefined> {
  const db = await getDb();
  return db.get('jobs', jobId);
}

export async function getAllJobs(): Promise<DownloadJob[]> {
  const db = await getDb();
  const jobs = await db.getAll('jobs');
  return jobs.sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteJob(jobId: string): Promise<void> {
  const db = await getDb();
  await db.delete('jobs', jobId);
  emitSyncEvent({ scope: 'jobs', action: 'delete', id: jobId });
}

export async function appendChunk(
  jobId: string,
  index: number,
  data: Uint8Array
): Promise<void> {
  const db = await getDb();
  await db.put('chunks', { jobId, index, data });
}

export async function getChunksForJob(
  jobId: string
): Promise<DownloadChunkRecord[]> {
  const db = await getDb();
  const records = await db.getAllFromIndex('chunks', 'by-jobId', jobId);
  return records.sort((a, b) => a.index - b.index);
}

export async function deleteChunksForJob(jobId: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('chunks', 'readwrite');
  const index = tx.store.index('by-jobId');
  let cursor = await index.openCursor(jobId);
  while (cursor) {
    await cursor.delete();
    cursor = await cursor.continue();
  }
  await tx.done;
}

export async function saveLibraryItem(item: LibraryItem): Promise<void> {
  const db = await getDb();
  await db.put('library', item);
  emitSyncEvent({ scope: 'library', action: 'upsert', id: item.id });
}

export async function getLibraryItem(
  id: string
): Promise<LibraryItem | undefined> {
  const db = await getDb();
  return db.get('library', id);
}

export async function getAllLibraryItems(): Promise<LibraryItem[]> {
  const db = await getDb();
  const items = await db.getAllFromIndex('library', 'by-createdAt');
  return items.reverse();
}

export async function deleteLibraryItem(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('library', id);
  emitSyncEvent({ scope: 'library', action: 'delete', id });
}

export async function getPreference<T>(key: string, fallback: T): Promise<T> {
  const db = await getDb();
  const rec = await db.get('preferences', key);
  return rec ? (rec.value as T) : fallback;
}

export async function setPreference<T>(key: string, value: T): Promise<void> {
  const db = await getDb();
  await db.put('preferences', { key, value });
}
