// The files to transcribe, one after the other. The queue belongs to the tab,
// not to the home page: reading another transcript meanwhile neither stops a
// run nor hides it.

import { useSyncExternalStore } from "react";
import type { Engine } from "./engines.ts";
import { type Stage, transcribeFile } from "./run.ts";
import { media, saveDoc } from "./store.ts";

export interface Job {
  key: string;
  file: File;
  engine: Engine;
  language: string;
  /** Who the user agreed to send it to. */
  to?: Promise<string | null>;
  /** "asking": it would be sent to the user's provider, and waits for their word (`answerUpload`). */
  state: "asking" | "waiting" | "running" | "done" | "error" | "cancelled";
  stage?: Stage;
  error?: string;
  docId?: string;
}

let jobs: Job[] = [];
let pumping = false;
let current: AbortController | null = null;
const listeners = new Set<() => void>();

function set(next: Job[]) {
  jobs = next;
  for (const fn of listeners) fn();
}
const patch = (key: string, p: Partial<Job>) => set(jobs.map((j) => (j.key === key ? { ...j, ...p } : j)));
const stateOf = (key: string) => jobs.find((j) => j.key === key)?.state;
/** Who a file sent now would go to. */
const provider = () => import("../ai/byok.ts").then((m) => m.provider(), () => null);
const atHome = () => /^#?\/?$/.test(location.hash);

async function pump() {
  if (pumping) return;
  pumping = true;
  for (let job = next(); job; job = next()) {
    const { key, file } = job;
    current = new AbortController();
    patch(key, { state: "running" });
    try {
      // Another provider was set up since they said yes: that was not for this one.
      if (job.engine.kind === "cloud" && (await job.to) !== (await provider())) {
        if (stateOf(key) === "running") patch(key, { state: "asking" });
        continue;
      }
      const doc = await transcribeFile(file, job.engine, job.language, (stage) => patch(key, { stage }), current.signal);
      media.set(doc.id, file);
      // Kept in memory even when the storage is full; the shell then says so.
      await saveDoc(doc).catch(() => {});
      patch(key, { state: "done", docId: doc.id });
      // A single file opens when it is ready, unless another page is being read.
      if (jobs.length === 1 && atHome()) location.hash = `/t/${doc.id}`;
    } catch (e) {
      if (stateOf(key) === "running") patch(key, { state: "error", error: (e as Error).message });
    }
  }
  current = null;
  pumping = false;
}
const next = () => jobs.find((j) => j.state === "waiting");

/** A file only leaves the device when the user says so for that file, not because of a choice made another day. */
const entry = (engine: Engine): Job["state"] => (engine.kind === "cloud" ? "asking" : "waiting");

export function enqueue(files: File[], engine: Engine, language: string) {
  set([...jobs.filter((j) => j.state !== "done" && j.state !== "cancelled"), ...files.map((file) => ({ key: crypto.randomUUID(), file, engine, language, state: entry(engine) }))]);
  void pump();
}

/** What to do with the files that wait for a word: send them, run them with an engine of this device, or drop them (null). */
export function answerUpload(engine: Engine | null, language: string) {
  const to = engine?.kind === "cloud" ? provider() : undefined;
  set(jobs.map((j) => (j.state !== "asking" ? j : engine ? { ...j, state: "waiting", engine, language, to } : { ...j, state: "cancelled" })));
  void pump();
}

/** Run a failed file again, with the settings of now. */
export function retry(key: string, engine: Engine, language: string) {
  // One already sent is sent again without asking twice, to the same provider (`pump`).
  const sent = jobs.find((j) => j.key === key)?.engine.kind === "cloud";
  patch(key, { state: sent ? "waiting" : entry(engine), error: undefined, stage: undefined, engine, language });
  void pump();
}

export function cancelQueue() {
  set(jobs.map((j) => (j.state === "running" || j.state === "waiting" ? { ...j, state: "cancelled" } : j)));
  current?.abort();
}

export const useJobs = (): Job[] =>
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    () => jobs,
  );

export const isBusy = (list: Job[]) => list.some((j) => j.state === "running" || j.state === "waiting");
