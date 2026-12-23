// The history: transcripts and their metadata in IndexedDB, on this device
// only. The media is never stored; it stays in memory for the session, and a
// transcript opened later asks for its file again to play it.

import { useSyncExternalStore } from "react";
import type { Doc } from "./types.ts";

const DB = "verbatim";
const STORE = "docs";

let db: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  return (db ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => {
      // The browser may close it (storage cleared, device short of space): the next call opens it again.
      req.result.onclose = () => (db = null);
      // A newer version of the page in another tab needs it: never hold it back.
      req.result.onversionchange = () => {
        req.result.close();
        db = null;
      };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  }).catch((e) => {
    db = null;
    throw e;
  }));
}

let writes = 0;
/** A change is on its way to the disk: closing the page now would drop it. */
export const isWriting = () => writes > 0;

async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const write = mode === "readwrite" ? 1 : 0;
  writes += write;
  try {
    const d = await open();
    return await new Promise<T>((resolve, reject) => {
      const t = d.transaction(STORE, mode);
      const req = run(t.objectStore(STORE));
      // Written once the transaction is complete: a full disk can still undo a request that succeeded.
      t.oncomplete = () => resolve(req.result);
      t.onabort = () => reject(t.error ?? req.error);
    });
  } finally {
    writes -= write;
  }
}

let docs: Doc[] = [];
let ready = false;
let loading: Promise<Doc[]> | null = null;
const listeners = new Set<() => void>();
const emit = () => {
  for (const fn of listeners) fn();
};
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
const newestFirst = (list: Doc[]) => list.sort((a, b) => b.updatedAt - a.updatedAt);

/** What is stored and what this session made: a transcript the storage refused is only here. */
export function mergeDocs(stored: Doc[], mine: Doc[]): Doc[] {
  const byId = new Map(stored.map((d) => [d.id, d]));
  for (const d of mine) if ((byId.get(d.id)?.updatedAt ?? 0) <= d.updatedAt) byId.set(d.id, d);
  return newestFirst([...byId.values()]);
}

export function loadDocs(): Promise<Doc[]> {
  return (loading ??= tx<Doc[]>("readonly", (s) => s.getAll())
    .then((stored) => {
      docs = mergeDocs(stored, docs);
    })
    .catch(() => {
      // Blocked or unreadable: the session goes on in memory, and the next page asks again.
      loading = null;
    })
    .then(() => {
      ready = true;
      emit();
      return docs;
    }));
}

// Another tab may have the same transcript open: it takes each change made here, so that its next
// change does not put the old text back.
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("verbatim-docs");
const tell = (id: string) => channel?.postMessage(id);
/** Takes what the other tabs stored, of one transcript or of all: only reads, so tabs never answer each other. */
async function refresh(id?: string): Promise<void> {
  if (!ready) return;
  const asked = docs;
  try {
    const stored = await tx<Doc[]>("readonly", (s) => s.getAll(id));
    const there = new Set(stored.map((d) => d.id));
    // Not there any more: deleted in the other tab, unless it was never stored or changed here meanwhile.
    const deleted = (d: Doc) => (id === undefined || d.id === id) && !there.has(d.id) && !failed.has(d.id) && asked.includes(d);
    docs = mergeDocs(stored, docs.filter((d) => !deleted(d)));
    emit();
  } catch {}
}
if (channel) channel.onmessage = (e: MessageEvent<string>) => void refresh(e.data);
// A tab still on an earlier version of the page writes without saying so: look again on coming back.
if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => void (document.visibilityState === "visible" && refresh()));

// The origin (maxgfr.github.io) is shared by every project page, and so is its
// quota: when another site has filled it, a write fails. The document stays in
// memory and `useUnsaved` says it will not survive a reload.
const failed = new Set<string>();
let unsaved = false;
const track = (id: string, ok: boolean) => {
  if (ok) failed.delete(id);
  else failed.add(id);
  if (unsaved === failed.size > 0) return;
  unsaved = failed.size > 0;
  emit();
};

async function put(next: Doc): Promise<void> {
  // Memory first, so an update made before the write lands builds on this one.
  docs = newestFirst([next, ...docs.filter((d) => d.id !== next.id)]);
  emit();
  try {
    await tx("readwrite", (s) => s.put(next));
  } catch (e) {
    track(next.id, false);
    throw e;
  }
  track(next.id, true);
  tell(next.id);
}

export const saveDoc = (doc: Doc): Promise<void> => put({ ...doc, updatedAt: Math.max(Date.now(), doc.updatedAt + 1) });

/** True while a document of this session could not be stored. */
export const useUnsaved = (): boolean => useSyncExternalStore(subscribe, () => unsaved);

/** What was deleted, for `restoreDocs`. */
export interface Deleted {
  docs: Doc[];
  media: [string, File][];
  /** The storage refused some: those are still there. */
  incomplete: boolean;
}

export async function deleteDocs(ids: string[]): Promise<Deleted> {
  const gone: Deleted = { docs: [], media: [], incomplete: false };
  for (const id of ids) {
    try {
      await tx("readwrite", (s) => s.delete(id));
    } catch {
      // Never stored: there is nothing to delete.
      if (!failed.has(id)) {
        gone.incomplete = true;
        continue;
      }
    }
    const doc = getDoc(id);
    const file = media.get(id);
    if (doc) gone.docs.push(doc);
    if (file) gone.media.push([id, file]);
    docs = docs.filter((d) => d.id !== id);
    media.delete(id);
    track(id, true);
    tell(id);
  }
  emit();
  return gone;
}

/** Undo a deletion, dates included. One that another tab brought back, or went on with, stays as it is there. */
export async function restoreDocs(gone: Deleted): Promise<void> {
  for (const [id, file] of gone.media) if (!media.has(id)) media.set(id, file);
  for (const d of gone.docs) {
    const [stored] = await tx<Doc[]>("readonly", (s) => s.getAll(d.id)).catch((): Doc[] => []);
    if (stored || getDoc(d.id)) await refresh(d.id);
    else await put(d).catch(() => {});
  }
}

export function useDocs(): Doc[] {
  return useSyncExternalStore(
    (fn) => {
      const stop = subscribe(fn);
      void loadDocs();
      return stop;
    },
    () => docs,
  );
}

/** False until the history has been read. */
export const useDocsReady = (): boolean => useSyncExternalStore(subscribe, () => ready);

export const getDoc = (id: string) => docs.find((d) => d.id === id);

/** This session's media, by document id. */
export const media = new Map<string, File>();
