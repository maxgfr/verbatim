// How sure the speech model was of what it wrote. The models give a probability to every token,
// and nothing downstream reports it: a short or unclear clip can come back as a sentence nobody
// said, worded as well as the others. The decoders are watched from outside (llm-connect runs
// them), and each segment gets the mean of its tokens.

import type { AudioSpan, OrtRuntime, OrtTensor } from "llm-connect/nemo";
import type { Segment, TranscriptPiece } from "./types.ts";

/** One token the model wrote: when, and the log of the probability it gave it. */
export interface Heard {
  start: number;
  end: number;
  logprob: number;
}

/**
 * Under this, a segment is shown as unsure. Measured with Whisper base on short English and French
 * clips: sentences nobody said got 0.02 to 0.26, speech garbled by the wrong language 0.20 to 0.43,
 * right sentences 0.56 to 0.98. Half misheard ones fall on both sides. The CLI has the same limit
 * (`UNSURE` in crates/edl/src/transcript.rs).
 */
export const UNSURE = 0.5;

export const isUnsure = (s: Segment) => s.confidence !== undefined && s.confidence < UNSURE;

/** The log-probability of `token` among the raw scores `from`..`to`. */
export function logProb(scores: ArrayLike<number>, token: number, from = 0, to = scores.length): number {
  let max = -Infinity;
  for (let i = from; i < to; i++) if (scores[i]! > max) max = scores[i]!;
  let sum = 0;
  for (let i = from; i < to; i++) sum += Math.exp(scores[i]! - max);
  return scores[from + token]! - max - Math.log(sum);
}

const mean = (heard: Heard[]) => Math.round(Math.exp(heard.reduce((sum, h) => sum + h.logprob, 0) / heard.length) * 1000) / 1000;

/**
 * The segments of one stretch with their confidence, 0 to 1: the geometric mean of the probabilities
 * of the tokens said in them. On noise Whisper times its words anywhere, past the end of the audio
 * too: a token goes to the nearest segment, and a segment left without any takes the whole stretch's.
 */
export function withConfidence(segments: TranscriptPiece[], heard: Heard[]): Segment[] {
  const known = heard.filter((h) => Number.isFinite(h.logprob));
  if (!known.length) return segments;
  const own: Heard[][] = segments.map(() => []);
  for (const h of known) {
    const middle = (h.start + h.end) / 2;
    const away = segments.map((s) => Math.max(0, s.start - middle, middle - s.end));
    own[away.indexOf(Math.min(...away))]?.push(h);
  }
  return segments.map((s, i) => ({ ...s, confidence: mean(own[i]!.length ? own[i]! : known) }));
}

/** Tokens whose own time is unknown, side by side from `start` to `end`. */
function spread(logprobs: number[], start: number, end: number): Heard[] {
  const step = (end - start) / logprobs.length;
  return logprobs.map((logprob, i) => ({ logprob, start: start + i * step, end: start + (i + 1) * step }));
}

function argmax(scores: ArrayLike<number>, from: number, to: number): number {
  let best = from;
  for (let i = from + 1; i < to; i++) if (scores[i]! > scores[best]!) best = i;
  return best - from;
}

/** Seconds of audio in one frame of Parakeet's encoder, and the durations (0 to 4 frames) it scores after the tokens. */
const FRAME = 0.08;
const DURATIONS = 5;

/**
 * onnxruntime for `loadNemo`, listening to the decoder. The models run one stretch of audio after
 * the other: `take` gives the tokens heard since the last call, given those stretches.
 */
export function listenNemo(ort: OrtRuntime): { runtime: OrtRuntime; take: (spans: AudioSpan[]) => Heard[] } {
  type Stretch = { at: number; emitted: number; tokens: { at: number; frames: number; logprob: number }[]; phrase: number[] };
  let stretches: Stretch[] = [];

  function listen(feeds: Record<string, OrtTensor>, out: Record<string, OrtTensor>) {
    if (feeds.audio_signal) {
      stretches.push({ at: 0, emitted: 0, tokens: [], phrase: [] });
      return;
    }
    const s = stretches.at(-1);
    if (!s) return;
    if (feeds.encoder_outputs && out.outputs) {
      // Parakeet, followed frame by frame the way llm-connect decodes it.
      const scores = out.outputs.data as Float32Array;
      const vocab = scores.length - DURATIONS;
      const token = argmax(scores, 0, vocab);
      const frames = argmax(scores, vocab, scores.length);
      const blank = token === vocab - 1;
      if (!blank) {
        s.emitted++;
        s.tokens.push({ at: s.at, frames: Math.max(1, frames), logprob: logProb(scores, token, 0, vocab) });
      }
      if (frames > 0 || blank || s.emitted >= 10) {
        s.at += Math.max(1, frames);
        s.emitted = 0;
      }
    } else if (feeds.input_ids && out.logits) {
      // Canary: the last position is the one that chooses the next token.
      const scores = out.logits.data as Float32Array;
      const from = scores.length - out.logits.dims.at(-1)!;
      s.phrase.push(logProb(scores, argmax(scores, from, scores.length), from));
    }
  }

  return {
    runtime: {
      Tensor: ort.Tensor,
      env: ort.env,
      InferenceSession: {
        async create(model, options) {
          const session = await ort.InferenceSession.create(model, options);
          return {
            async run(feeds) {
              const out = await session.run(feeds);
              listen(feeds, out);
              return out;
            },
            release: async () => session.release?.(),
          };
        },
      },
    },
    take(spans) {
      const done = stretches;
      stretches = [];
      // Not the stretches that were run: no telling which token is where.
      if (done.length !== spans.length) return [];
      return done.flatMap((s, i) => {
        const { start, speechStart, speechEnd } = spans[i]!;
        const timed = s.tokens.map((t) => ({ logprob: t.logprob, start: start + t.at * FRAME, end: start + (t.at + t.frames) * FRAME }));
        // The last token of a phrase is its end mark.
        const phrase = s.phrase.slice(0, -1);
        return [...timed, ...(phrase.length ? spread(phrase, speechStart, speechEnd) : [])];
      });
    },
  };
}

/** The ids that are not text: `end` and above, with the times from `times` on (0.02 s each). */
export interface WhisperIds {
  end: number;
  times: number;
}

/** A logits processor that changes nothing: it notes how likely each token Whisper then picks was. */
export class WhisperEar {
  private passes: { length: number; ids: number[]; logprobs: number[] }[] = [];
  private scores = new Float32Array(0);

  listen(inputIds: ArrayLike<bigint | number>, scores: Float32Array): void {
    const pass = this.passes.at(-1);
    if (!pass || inputIds.length <= pass.length) this.passes.push({ length: inputIds.length, ids: [], logprobs: [] });
    else {
      const id = Number(inputIds[inputIds.length - 1]);
      pass.length = inputIds.length;
      pass.ids.push(id);
      pass.logprobs.push(logProb(this.scores, id));
    }
    // Copied: the processors that come next write into it.
    this.scores = Float32Array.from(scores);
  }

  /** The text tokens, timed by the marks Whisper writes around each phrase. */
  heard({ end, times }: WhisperIds, duration: number): Heard[] {
    const out: Heard[] = [];
    let offset = 0;
    for (const { ids, logprobs } of this.passes) {
      const mark = (i: number) => ids[i] !== undefined && ids[i]! >= times;
      const pairs = ids.flatMap((_, i) => (mark(i) && mark(i + 1) ? [i] : []));
      // Two marks side by side end a phrase. What follows the last pair is listened to again in the
      // next pass, unless the pass went on to a closing mark.
      const closed = mark(ids.length - 1) && !mark(ids.length - 2);
      const last = pairs.at(-1);
      const kept = last !== undefined && !closed ? last + 1 : ids.length;
      let start = offset;
      let phrase: number[] = [];
      const flush = (to: number) => {
        if (phrase.length) out.push(...spread(phrase, start, Math.max(start, to)));
        phrase = [];
        start = to;
      };
      for (let i = 0; i < kept; i++) {
        if (mark(i)) flush(offset + (ids[i]! - times) * 0.02);
        else if (ids[i]! < end) phrase.push(logprobs[i]!);
      }
      flush(duration);
      if (last !== undefined && !closed) offset += (ids[last]! - times) * 0.02;
    }
    return out;
  }
}
