/// <reference lib="webworker" />
// The speech models run here, off the page: Parakeet and Canary through
// onnxruntime-web, Whisper through transformers.js, both from llm-connect.
// The page sends 16 kHz mono samples; the worker keeps the last model loaded
// so the next file starts at once.

import { joinWords, wordsFromSegments } from "llm-connect";
import { loadNemo, type NemoTranscriber, type OrtRuntime, speechSpans } from "llm-connect/nemo";
import { loadWhisper, type Whisper } from "llm-connect/whisper";
import { type Heard, listenNemo, WhisperEar, type WhisperIds, withConfidence } from "./engine/confidence.ts";
import type { Engine } from "./engine/engines.ts";
import { collapseLoops } from "./engine/loops.ts";
import type { Segment, Transcript, TranscriptPiece } from "./engine/types.ts";

export type WorkerIn = { type: "run"; engine: Exclude<Engine, { kind: "cloud" }>; samples: Float32Array; language?: string };
export type WorkerOut =
  | { type: "load"; ratio: number; loaded: number; total: number }
  | { type: "ready"; device: string }
  | { type: "progress"; ratio: number }
  /** A stretch of the audio is done: its segments, on the file's timeline, and how far the run got. */
  | { type: "partial"; segments: Segment[]; upTo: number; duration: number }
  | { type: "done"; transcript: Transcript }
  | { type: "error"; message: string };

const RATE = 16_000;
type Progress = (p: { ratio: number; loaded: number; total: number }) => void;

const ctx = self as unknown as DedicatedWorkerGlobalScope;
const send = (m: WorkerOut) => ctx.postMessage(m);
// onnxruntime-web's .wasm files, served by this site (scripts/build.ts), never from a CDN.
const ORT = new URL("./ort/", ctx.location.href).href;

/** `heard`: the tokens of the samples just transcribed, and how sure the model was of each. */
let loaded: { key: string; nemo?: NemoTranscriber; whisper?: Whisper; heard: (samples: Float32Array) => Heard[] } | null = null;

/** Parakeet or Canary, with an ear on its decoder. */
async function nemo(model: "parakeet" | "canary", onProgress: Progress) {
  const ear = listenNemo((await import("onnxruntime-web")) as unknown as OrtRuntime);
  return {
    nemo: await loadNemo({ model, runtime: ear.runtime, wasmPaths: ORT, onProgress }),
    // The stretches llm-connect cuts for each model.
    heard: (samples: Float32Array) => ear.take(speechSpans(samples, RATE, model === "parakeet" ? { maxSeconds: 30 } : { maxSeconds: 12, minPause: 0.25 })),
  };
}

/** Whisper, with an ear on its decoder: llm-connect takes no logits processor, so the model's class adds it. */
let ears: { ear: WhisperEar; ids: WhisperIds }[] | null = null;
async function whisper(preset: "fast" | "balanced" | "accurate", onProgress: Progress) {
  if (!ears) {
    ears = [];
    const { LogitsProcessorList, WhisperForConditionalGeneration } = await import("@huggingface/transformers");
    type Options = { logits_processor?: InstanceType<typeof LogitsProcessorList> | null };
    type Model = { generation_config: { eos_token_id: number | number[]; no_timestamps_token_id: number } };
    const proto = WhisperForConditionalGeneration.prototype as unknown as { generate(this: Model, options: Options): Promise<unknown> };
    const generate = proto.generate;
    proto.generate = function (options) {
      const { eos_token_id: eos, no_timestamps_token_id: last } = this.generation_config;
      const ear = new WhisperEar();
      ears!.push({ ear, ids: { end: Array.isArray(eos) ? eos[0]! : eos, times: last + 1 } });
      const processors = options.logits_processor ?? new LogitsProcessorList();
      processors.push(((ids: bigint[][], logits: { data: Float32Array }) => {
        ear.listen(ids[0]!, logits.data);
        return logits;
      }) as unknown as Parameters<typeof processors.push>[0]);
      return generate.call(this, { ...options, logits_processor: processors });
    };
  }
  return {
    whisper: await loadWhisper({ preset, wasmPaths: ORT, onProgress }),
    heard: (samples: Float32Array) => {
      const [run, ...more] = ears!.splice(0);
      // One window of 30 s: each stretch fits in it.
      return run && !more.length ? run.ear.heard(run.ids, samples.length / RATE) : [];
    },
  };
}

async function model(engine: WorkerIn["engine"]) {
  const key = engine.kind === "nemo" ? engine.model : `whisper-${engine.preset}`;
  if (loaded?.key === key) return loaded;
  await loaded?.nemo?.dispose();
  await loaded?.whisper?.dispose();
  loaded = null;
  const onProgress: Progress = (p) => send({ type: "load", ...p });
  const load = async () => ({ key, ...(engine.kind === "nemo" ? await nemo(engine.model, onProgress) : await whisper(engine.preset, onProgress)) });
  // Hundreds of megabytes over one connection: a dropped stream is retried
  // twice; files already complete come from the cache.
  for (let attempt = 0; ; attempt++) {
    try {
      loaded = await load();
      break;
    } catch (e) {
      const network = e instanceof TypeError || /network|fetch|load failed/i.test(String((e as Error)?.message));
      if (!network || attempt >= 2) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  send({ type: "ready", device: loaded!.whisper?.device ?? "wasm" });
  return loaded!;
}

function shift<P extends TranscriptPiece>(pieces: P[], by: number): P[] {
  return pieces.map((p) => ({ ...p, start: p.start + by, end: p.end + by }));
}

ctx.onmessage = async (e: MessageEvent<WorkerIn>) => {
  const { engine, samples, language } = e.data;
  try {
    const m = await model(engine);
    const duration = samples.length / RATE;
    // Stretches of at most 30 s, cut at the quietest moment: each one's text is sent as soon as it
    // is ready, so the page shows the transcript growing instead of waiting for the end.
    const spans = speechSpans(samples, RATE, { maxSeconds: 30 });
    const segments: Segment[] = [];
    const words: TranscriptPiece[] = [];
    let detected: string | undefined;
    let timings: Transcript["wordTimings"] = "none";
    for (const span of spans) {
      const part = samples.subarray(Math.floor(span.start * RATE), Math.ceil(span.end * RATE));
      const t = m.nemo ? await m.nemo.transcribe(part, { language }) : await m.whisper!.transcribe(part, { language });
      detected ??= t.language;
      if (t.wordTimings !== "none") timings = t.wordTimings;
      let segs = shift(withConfidence(t.segments, m.heard(part)), span.start);
      let ws = shift(t.words, span.start);
      // Canary (phrases, estimated words) can loop: clean the phrase and spread its words again.
      if (t.wordTimings === "estimated" && segs.some((s) => collapseLoops(s.text) !== s.text.trim())) {
        segs = segs.map((s) => ({ ...s, text: collapseLoops(s.text) }));
        ws = wordsFromSegments(segs);
      }
      segments.push(...segs);
      words.push(...ws);
      send({ type: "partial", segments: segs, upTo: span.end, duration });
    }
    const transcript: Transcript = {
      text: joinWords(segments.map((s) => s.text)),
      ...(detected ? { language: detected } : language ? { language } : {}),
      duration,
      segments,
      words,
      wordTimings: segments.length ? timings : "none",
    };
    send({ type: "done", transcript });
  } catch (err) {
    send({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
