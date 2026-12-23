// One transcription, from a file to a document: decode on the page, run the
// model in the worker (or the user's provider for "cloud"), then keep the
// result in the history.

import { decodeAudio, spokenLanguage } from "llm-connect/whisper";
import { tr } from "../i18n.ts";
import { scriptURL } from "../trusted.ts";
import { type Engine, engineLabel } from "./engines.ts";
import type { Doc, Transcript, TranscriptPiece } from "./types.ts";
import type { WorkerIn, WorkerOut } from "../worker.ts";

export type Stage =
  | { stage: "decode" }
  | { stage: "download"; ratio: number; loaded: number; total: number }
  /** `live`: the segments transcribed so far, on the file's timeline. */
  | { stage: "transcribe"; ratio: number | null; elapsed: number; duration: number; live: TranscriptPiece[] }
  | { stage: "upload" };

let worker: Worker | null = null;
const getWorker = () => (worker ??= new Worker(scriptURL("./worker.js"), { type: "module", name: "verbatim-speech" }));
function dropWorker() {
  worker?.terminate();
  worker = null;
}

export const newId = () => crypto.randomUUID();

const cancelled = () => new Error("cancelled");
const check = (signal: AbortSignal) => {
  if (signal.aborted) throw cancelled();
};

let last: Promise<unknown> = Promise.resolve();

/**
 * One file at a time, whatever asks (the queue, a new transcription of an open file): there is one
 * worker, and two runs in it would take each other's text. Aborting `signal` drops the run, the
 * worker and its model; the promise fails with "cancelled".
 */
export function transcribeFile(file: File, engine: Engine, language: string, onStage: (s: Stage) => void, signal: AbortSignal): Promise<Doc> {
  const run = last.then(() => transcribeNow(file, engine, language, onStage, signal));
  last = run.catch(() => {});
  return run;
}

/** The file's sound as the models hear it, or why there is none, in words. */
async function decode(file: File): Promise<Float32Array> {
  try {
    return await decodeAudio(file);
  } catch (e) {
    const name = (e as Error).name;
    if (name === "EncodingError") throw new Error(tr("The browser found no sound it can read in this file.", "Le navigateur n'a trouvé aucun son lisible dans ce fichier."));
    if (name === "RangeError" || name === "NotReadableError")
      throw new Error(tr("This file is too large for the browser's memory, or can no longer be read. The command line has no such limit: verbatim transcribe.", "Ce fichier est trop gros pour la mémoire du navigateur, ou n'est plus lisible. La ligne de commande n'a pas cette limite : verbatim transcribe."));
    throw e;
  }
}

/**
 * When the sound starts, for a file whose sound starts after its picture: decoding drops that
 * silence, and every time would be early by as much.
 */
async function soundStart(file: File, decoded: number): Promise<number> {
  try {
    const { ALL_FORMATS, BlobSource, Input } = await import("mediabunny");
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    try {
      const track = await input.getPrimaryAudioTrack();
      if (!track) return 0;
      const start = await track.getFirstTimestamp();
      const missing = (await track.computeDuration()) - decoded;
      // Not a browser that kept the silence. What the encoder put before the first sound (under a tenth
      // of a second) may be dropped with it: the end of both tells.
      return start > 0.05 && missing > start / 2 ? Math.min(Math.max(missing, start), start + 0.1) : 0;
    } finally {
      input.dispose();
    }
  } catch {
    return 0;
  }
}

const later = <P extends TranscriptPiece>(pieces: P[], by: number): P[] => (by ? pieces.map((p) => ({ ...p, start: p.start + by, end: p.end + by })) : pieces);

function runWorker(engine: Exclude<Engine, { kind: "cloud" }>, samples: Float32Array, lead: number, language: string | undefined, onStage: (s: Stage) => void, signal: AbortSignal): Promise<Transcript> {
  const duration = samples.length / 16_000;
  const started = performance.now();
  const w = getWorker();
  return new Promise<Transcript>((resolve, reject) => {
    let ratio: number | null = null;
    let transcribing = false;
    let live: TranscriptPiece[] = [];
    const report = () => onStage({ stage: "transcribe", ratio, elapsed: (performance.now() - started) / 1000, duration, live });
    const tick = setInterval(() => transcribing && report(), 500);
    const done = () => {
      clearInterval(tick);
      signal.removeEventListener("abort", stop);
    };
    const fail = (e: Error) => {
      done();
      reject(e);
    };
    const stop = () => {
      dropWorker();
      fail(cancelled());
    };
    signal.addEventListener("abort", stop);
    w.onmessage = (e: MessageEvent<WorkerOut>) => {
      const m = e.data;
      if (m.type === "load") onStage({ stage: "download", ratio: m.ratio, loaded: m.loaded, total: m.total });
      else if (m.type === "ready" || m.type === "progress") {
        transcribing = true;
        if (m.type === "progress") ratio = m.ratio;
        report();
      } else if (m.type === "partial") {
        transcribing = true;
        ratio = Math.min(1, m.upTo / m.duration);
        live = [...live, ...later(m.segments, lead)];
        report();
      } else if (m.type === "done") {
        done();
        resolve({ ...m.transcript, segments: later(m.transcript.segments, lead), words: later(m.transcript.words, lead) });
      } else fail(new Error(m.message));
    };
    w.onerror = (e) => {
      // It may never answer again: the next run starts a new one.
      dropWorker();
      fail(new Error(e.message || tr("The speech model stopped. Reload the page and try again.", "Le modèle de parole s'est arrêté. Rechargez la page et réessayez.")));
    };
    // Whisper does not detect the language: without one it listens for the browser's.
    const msg: WorkerIn = { type: "run", engine, samples, language: language ?? (engine.kind === "whisper" ? spokenLanguage() : undefined) };
    w.postMessage(msg, [samples.buffer]);
  });
}

async function transcribeNow(file: File, engine: Engine, language: string, onStage: (s: Stage) => void, signal: AbortSignal): Promise<Doc> {
  check(signal);
  const lang = language === "auto" ? undefined : language;
  let transcript: Transcript;
  if (engine.kind === "cloud") {
    onStage({ stage: "upload" });
    const { cloudTranscribe } = await import("../ai/byok.ts");
    transcript = await cloudTranscribe(file, lang, signal).catch((e) => {
      check(signal);
      throw e;
    });
  } else {
    onStage({ stage: "decode" });
    const samples = await decode(file);
    check(signal);
    const duration = samples.length / 16_000;
    const lead = await soundStart(file, duration);
    check(signal);
    transcript = await runWorker(engine, samples, lead, lang, onStage, signal);
    // The media's length, not where the speech ends: "the last 3 seconds" counts from the real end.
    transcript = { ...transcript, duration: duration + lead };
  }
  const now = Date.now();
  return { id: newId(), name: file.name, mime: file.type, size: file.size, createdAt: now, updatedAt: now, engine: engine.kind === "cloud" ? "Cloud" : engineLabel(engine), transcript };
}
