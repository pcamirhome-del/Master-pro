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

let dbPromise: Promise<IDBPDatabase<MediaSafeDB>> | null = null;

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
}

export async function getAllJobs(): Promise<DownloadJob[]> {
  const db = await getDb();
  const jobs = await db.getAll('jobs');
  return jobs.sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteJob(jobId: string): Promise<void> {
  const db = await getDb();
  await db.delete('jobs', jobId);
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
}

export async function getAllLibraryItems(): Promise<LibraryItem[]> {
  const db = await getDb();
  const items = await db.getAllFromIndex('library', 'by-createdAt');
  return items.reverse();
}

export async function deleteLibraryItem(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('library', id);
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
