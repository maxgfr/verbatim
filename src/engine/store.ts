// The history: transcripts and their metadata in IndexedDB, on this device
// only. The media is never stored; it stays in memory for the session, and a
// transcript opened later asks for its file again to play it.

import { useSyncExternalStore } from "react";
import { sync } from "../sync/switch.ts";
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
      t.onabort = () => reject(t.error ?? req.error ?? new Error("The browser refused the change."));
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

/** A change to a document. It is made here at once, and made again on the stored copy when another tab wrote that first. */
export type Change = (d: Doc) => Doc;
/** Both hold the same transcription, corrected or not: a correction changes the segments, never the text as first heard nor where they start. */
export const sameText = (a: Pick<Doc, "transcript">, b: Pick<Doc, "transcript">): boolean => {
  const [x, y] = [a.transcript, b.transcript];
  return x.text === y.text && x.language === y.language && x.segments.length === y.segments.length && x.segments.every((s, i) => s.start === y.segments[i]!.start);
};
/** A change made from the text of `asked`: nothing once the file was transcribed again, here or in another tab. */
export const ofSameText = (asked: Doc, change: Change): Change => (d) => (sameText(d, asked) ? change(d) : d);
/** The changes made here that are not on the disk: on their way, or refused. */
const pending = new Map<string, Change[]>();
/** When each document was last changed, as this tab last saw it on the disk. None: it never got there. */
const onDisk = new Map<string, number>();
/**
 * With a sync: what was deleted on another device, or in another tab, while it was on screen here.
 * The page says so and keeps it until it is left; a change made there stores it again.
 */
const gone = new Map<string, Doc>();
let onScreen: string | undefined;
/** The page shows this document. Returns what to call when it is left. */
export function showing(id: string): () => void {
  onScreen = id;
  return () => {
    onScreen = undefined;
    // Once the field being typed in, which goes with the page, has saved its text.
    queueMicrotask(() => gone.delete(id));
  };
}
export const deletedElsewhere = (id: string): Doc | undefined => gone.get(id);

const apply = (d: Doc, change: Change): Doc => ({ ...change(d), updatedAt: Math.max(Date.now(), d.updatedAt + 1) });
const replay = (d: Doc): Doc => (pending.get(d.id) ?? []).reduce((now, change) => apply(now, change), d);

/** The documents of this tab with what the disk holds: another tab's changes, under those made here and not stored yet. */
function withStored(stored: Doc[], mine: Doc[]): Doc[] {
  const theirs = new Set(stored.filter((d) => pending.has(d.id) && onDisk.get(d.id) !== d.updatedAt).map((d) => d.id));
  for (const d of stored) {
    onDisk.set(d.id, d.updatedAt);
    gone.delete(d.id);
  }
  return mergeDocs(
    stored.map((d) => (theirs.has(d.id) ? replay(d) : d)),
    mine.filter((d) => !theirs.has(d.id)),
  );
}

export function loadDocs(): Promise<Doc[]> {
  return (loading ??= tx<Doc[]>("readonly", (s) => s.getAll())
    .then((stored) => {
      docs = withStored(stored, docs);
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

/** The browser lets nothing be stored: what is here is in memory only. */
export const isBlocked = (): Promise<boolean> => loadDocs().then(() => !loading);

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
    const missing = new Set(asked.filter((d) => (id === undefined || d.id === id) && !there.has(d.id)));
    for (const d of missing) onDisk.delete(d.id);
    // With a sync, a change on its way brings it back, and it is not lost from under the eyes.
    const isKept = (d: Doc) => !missing.has(d) || failed.has(d.id) || (sync.isSetUp() && pending.has(d.id));
    if (sync.isSetUp()) for (const d of docs) if (d.id === onScreen && !isKept(d)) gone.set(d.id, d);
    docs = withStored(stored, docs.filter(isKept));
    emit();
  } catch {}
}
if (channel) channel.onmessage = (e: MessageEvent<string>) => void refresh(e.data);
// A tab still on an earlier version of the page writes without saying so: look again on coming back.
if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => void (document.visibilityState === "visible" && refresh()));

// The quota belongs to the origin, and to every site on it wherever the origin
// is shared (as on github.io): when it is full, a write fails. The document
// stays in memory and `useUnsaved` says it will not survive a reload.
const failed = new Set<string>();
let unsaved = false;
const track = (id: string, ok: boolean) => {
  if (ok) failed.delete(id);
  else failed.add(id);
  if (unsaved === failed.size > 0) return;
  unsaved = failed.size > 0;
  emit();
};

function show(next: Doc) {
  gone.delete(next.id);
  docs = newestFirst([next, ...docs.filter((d) => d.id !== next.id)]);
  emit();
}

/**
 * Put a document on the disk. Another tab may have changed the stored one since this tab read it:
 * then the changes made here are made again on that one, in the same transaction.
 */
async function write(id: string): Promise<void> {
  const out: { doc?: Doc; made: number; theirs: boolean } = { made: 0, theirs: false };
  try {
    await tx("readwrite", (s) => {
      const got: IDBRequest<Doc | undefined> = s.get(id);
      got.onsuccess = () => {
        const stored = got.result;
        out.made = pending.get(id)?.length ?? 0;
        out.theirs = !!stored && stored.updatedAt !== onDisk.get(id);
        out.doc = stored && out.theirs ? replay(stored) : held(id);
        try {
          if (out.doc) s.put(out.doc);
        } catch {
          s.transaction.abort();
        }
      };
      return got;
    });
  } catch (e) {
    track(id, false);
    throw e;
  }
  const left = pending.get(id)?.slice(out.made) ?? [];
  if (left.length) pending.set(id, left);
  else pending.delete(id);
  // Deleted here meanwhile.
  if (!out.doc) return;
  onDisk.set(id, out.doc.updatedAt);
  if (out.theirs && held(id)) show(replay(out.doc));
  track(id, true);
  tell(id);
  sync.changed();
}

/** Keep a new document. It is in memory first, so that a change made before the write lands builds on it. */
export function saveDoc(doc: Doc): Promise<void> {
  show(doc);
  return write(doc.id);
}

/** Change a document: here at once, then on the disk. What it was and what it became, or null when it is gone. */
export function updateDoc(id: string, change: Change): { before: Doc; after: Doc } | null {
  const before = getDoc(id);
  if (!before) return null;
  const after = apply(before, change);
  pending.set(id, [...(pending.get(id) ?? []), change]);
  show(after);
  void write(id).catch(() => {});
  return { before, after };
}

/** What took a while to come, a model's answer say: it does not bring back a document deleted meanwhile. */
export const updateLive = (id: string, change: Change) => (held(id) ? updateDoc(id, change) : null);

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
  const deleted: Deleted = { docs: [], media: [], incomplete: false };
  for (const id of ids) {
    try {
      await tx("readwrite", (s) => s.delete(id));
    } catch {
      // Never stored: there is nothing to delete. A refused change is another matter: what it changed is still there.
      if (onDisk.has(id)) {
        deleted.incomplete = true;
        continue;
      }
    }
    const doc = held(id);
    const file = media.get(id);
    if (doc) deleted.docs.push(doc);
    if (file) deleted.media.push([id, file]);
    docs = docs.filter((d) => d.id !== id);
    media.delete(id);
    onDisk.delete(id);
    pending.delete(id);
    track(id, true);
    tell(id);
    sync.changed();
  }
  emit();
  return deleted;
}

/** Undo a deletion, dates included. One that another tab brought back, or went on with, stays as it is there. */
export async function restoreDocs(deleted: Deleted): Promise<void> {
  for (const [id, file] of deleted.media) if (!media.has(id)) media.set(id, file);
  for (const d of deleted.docs) {
    const [stored] = await tx<Doc[]>("readonly", (s) => s.getAll(d.id)).catch((): Doc[] => []);
    if (stored || held(d.id)) await refresh(d.id);
    else await saveDoc(d).catch(() => {});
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

const held = (id: string) => docs.find((d) => d.id === id);
/** A document as the page shows it: also one deleted elsewhere since. */
export const getDoc = (id: string) => held(id) ?? gone.get(id);

/**
 * Everything on the disk, the changes made here included. Rejects when the storage refused some:
 * what is there is then not what this tab shows.
 */
export async function readStored(): Promise<Doc[]> {
  const stored = await tx<Doc[]>("readonly", (s) => s.getAll());
  if (failed.size) throw new DOMException("Some changes could not be stored.", "QuotaExceededError");
  return stored;
}

/**
 * Writes what a sync brings, in one go, as one more tab would: this one and the others then take it,
 * under the changes made here and not stored yet. `change` is given what is stored under `ids` and
 * returns what to write (undefined: to delete), or nothing to leave it all. False when it did.
 */
export async function writeSynced(ids: string[], change: (stored: Map<string, unknown>) => Map<string, Doc | undefined> | undefined): Promise<boolean> {
  let isWritten = false;
  let failure: unknown;
  try {
    await tx("readwrite", (s) => {
      const got = ids.map((id): IDBRequest<unknown> => s.get(id));
      const last = got.at(-1)!;
      // They are answered in order.
      last.onsuccess = () => {
        try {
          const next = change(new Map(ids.map((id, i) => [id, got[i]!.result])));
          for (const [id, doc] of next ?? []) {
            if (doc) s.put(doc);
            else s.delete(id);
          }
          isWritten = !!next;
        } catch (e) {
          failure = e;
          s.transaction.abort();
        }
      };
      return last;
    });
  } catch (e) {
    throw failure ?? e;
  }
  if (!isWritten) return false;
  // Being read for the first time, maybe as they were before.
  await loading;
  await Promise.all(ids.map((id) => refresh(id)));
  for (const id of ids) tell(id);
  return true;
}

/** This session's media, by document id. */
export const media = new Map<string, File>();
