// The transcripts on a storage that belongs to the user (GitHub, GitLab, Codeberg, S3, WebDAV or a
// folder), with localkeep, which encrypts them end to end. The page's Content Security Policy stays
// as it is: the network calls are made by a page of localkeep's own, in a hidden frame that is
// loaded once this is set up (localkeep.html, put in place by scripts/build.ts).

import { type Adapter, createKeep, type Keep, KeepError } from "localkeep";
import { readStored, writeSynced } from "../engine/store.ts";
import type { Doc } from "../engine/types.ts";
import { idOf, isKnown, isReadable, keyOf, mergeDoc, same } from "./records.ts";

export { mountPanel } from "localkeep/panel";

/** Left alone on both sides: what this version cannot read. For one sync: the next one may bring what it can. */
const unreadable = new Set<string>();
/** On this device, but not in a form that can be read: neither sent, nor taken for deleted. */
let damaged: ReadonlySet<string> = new Set();
/** Told how many of them a storage, or a backup file, did not get. */
let onLeftOut = (_count: number) => {};
export const watchLeftOut = (fn: (count: number) => void) => void (onLeftOut = fn);
/** A backup file is being made or imported: the user asked for all of it, where a sync passes over what it cannot read. */
let isFile = false;
const isLeftAlone = (key: string): boolean => unreadable.has(key) || damaged.has(key);

export const adapter: Adapter = {
  app: "verbatim",
  schema: 1,
  // `writeSynced` compares in the transaction that writes.
  atomic: true,
  // One left alone is not there, and was not deleted.
  owns: (key) => (isLeftAlone(key) ? undefined : isKnown(key)),
  skip: isLeftAlone,
  label: (_key, value) => (value as Doc | null)?.name,
  date: (_key, value) => (value as Doc | null)?.updatedAt,
  // From a later version, it is not merged: `apply` leaves it alone.
  merge: (key, base, mine, theirs) => (isReadable(key, theirs) ? mergeDoc(base as Doc | undefined, mine as Doc, theirs) : theirs),

  async read() {
    const records = new Map<string, Doc>();
    const broken = new Set<string>();
    for (const doc of await readStored()) {
      const key = keyOf(String(doc.id));
      if (isReadable(key, doc)) records.set(key, doc);
      else broken.add(key);
    }
    damaged = broken;
    onLeftOut(isFile || keep.state.target ? broken.size : 0);
    return records;
  },

  async apply({ put, remove, expected, signal, wrote }) {
    if (isFile && [...put].some(([key, doc]) => !isReadable(key, doc))) throw new KeepError("version");
    const keys = [...put.keys(), ...remove];
    let isDatedAnew = false;
    const isWritten = await writeSynced(keys.map(idOf), (stored) => {
      // Disconnected while this waited for its turn.
      if (signal?.aborted) throw new KeepError("stopped");
      if (!keys.every((key) => same(stored.get(idOf(key)), expected.get(key)))) return undefined;
      const next = new Map<string, Doc | undefined>();
      for (const key of remove) next.set(idOf(key), undefined);
      for (const [key, doc] of put) {
        if (!isReadable(key, doc)) {
          unreadable.add(key);
          continue;
        }
        const here = expected.get(key) as Doc | undefined;
        // An older version put back: the tabs that have the present one keep the most recent of the two.
        const isOlder = !!here && doc.updatedAt <= here.updatedAt && !same(doc, here);
        next.set(idOf(key), isOlder ? { ...doc, updatedAt: here.updatedAt + 1 } : doc);
        isDatedAnew ||= isOlder;
      }
      return next;
    });
    if (!isWritten || !isDatedAnew) return isWritten;
    wrote?.();
    return false;
  },
};

// Nothing to do in `onApplied`: `writeSynced` tells every tab of what it wrote.
export const keep: Keep = createKeep({ adapter, courier: new URL("./localkeep.html", document.baseURI) });
// The storage may hold another version of them by the next sync.
keep.subscribe(({ syncing }) => {
  if (!syncing) unreadable.clear();
});
const withFile =
  <A extends unknown[], T>(work: (...args: A) => Promise<T>) =>
  async (...args: A): Promise<T> => {
    isFile = true;
    try {
      return await work(...args);
    } finally {
      isFile = false;
    }
  };
keep.exportFile = withFile(keep.exportFile);
keep.importFile = withFile(keep.importFile);
