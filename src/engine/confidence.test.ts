import { describe, expect, test } from "bun:test";
import type { OrtRuntime, OrtTensor } from "llm-connect/nemo";
import { isUnsure, listenNemo, logProb, WhisperEar, withConfidence } from "./confidence.ts";
import { corrected } from "./corrections.ts";

/** Scores that give each listed token its probability, and share the rest. */
function scores(size: number, chances: Record<number, number>): Float32Array {
  const given = Object.values(chances).reduce((a, b) => a + b, 0);
  const rest = (1 - given) / (size - Object.keys(chances).length);
  // Raw scores, not log-probabilities: any constant may be added.
  return Float32Array.from({ length: size }, (_, i) => Math.log(chances[i] ?? rest) + 3);
}

describe("confidence", () => {
  test("a log-probability is read from raw scores, in a part of them", () => {
    expect(Math.exp(logProb(scores(10, { 4: 0.7 }), 4))).toBeCloseTo(0.7, 4);
    const joined = Float32Array.from([...scores(4, { 1: 0.9 }), 50, 60]);
    expect(Math.exp(logProb(joined, 1, 0, 4))).toBeCloseTo(0.9, 4);
  });

  test("a segment takes the tokens said in it, and loses its confidence once corrected", () => {
    const segments = [
      { text: "Hello.", start: 0, end: 1 },
      { text: "Thanks for watching.", start: 2, end: 3 },
    ];
    const at = (start: number, p: number) => ({ start, end: start + 0.2, logprob: Math.log(p) });
    const [sure, unsure] = withConfidence(segments, [at(0.1, 0.9), at(0.6, 0.9), at(2.1, 0.2), at(2.6, 0.4)]);
    expect(sure!.confidence).toBeCloseTo(0.9, 2);
    expect(unsure!.confidence).toBeCloseTo(Math.sqrt(0.08), 2);
    expect([sure!, unsure!].map(isUnsure)).toEqual([false, true]);
    expect(corrected(unsure!, "Thanks.")).toEqual({ text: "Thanks.", start: 2, end: 3 });
  });

  test("an invented segment is unsure even when it is timed outside the audio", () => {
    // What Whisper base gave for six seconds of noise, then for a clip of 0.8 s.
    const noise = [0, 2, 4].map((start) => ({ start, end: start + 2, logprob: Math.log(0.26) }));
    expect(withConfidence([{ text: "Thank you.", start: 21.86, end: 21.86 }], noise)).toEqual([
      { text: "Thank you.", start: 21.86, end: 21.86, confidence: 0.26 },
    ]);
    const short = withConfidence(
      [
        { text: "de", start: 3.36, end: 18 },
        { text: "la suite.", start: 18, end: 24.06 },
      ],
      [{ start: 0, end: 1, logprob: Math.log(0.09) }],
    );
    expect(short.map((s) => s.confidence)).toEqual([0.09, 0.09]);
    // Nothing heard: nothing to say.
    expect(withConfidence([{ text: "Hi.", start: 0, end: 1 }], [])).toEqual([{ text: "Hi.", start: 0, end: 1 }]);
  });

  test("the limit is between what was invented and what was said", () => {
    const segment = (confidence: number) => ({ text: "", start: 0, end: 1, confidence });
    // Measured: "Hello and welcome to the channel." (nobody said it), then "Good morning!" (said).
    expect([0.162, 0.557].map((c) => isUnsure(segment(c)))).toEqual([true, false]);
  });

  test("Whisper's tokens are timed by its marks, and what it listens to twice counts once", () => {
    const END = 90;
    const TIMES = 100;
    const mark = (seconds: number) => TIMES + Math.round(seconds / 0.02);
    const ear = new WhisperEar();
    /** One pass of the decoder: a prompt of three tokens, then each token with its probability. */
    const pass = (tokens: [number, number][]) => {
      const ids = [91, 92, 93];
      for (const [id, p] of [...tokens, [END, 0.99] as [number, number]]) {
        ear.listen(ids, scores(2000, { [id]: p }));
        ids.push(id);
      }
    };
    // Two phrases, the second cut short: Whisper goes back to the end of the first.
    pass([[mark(0), 0.9], [1, 0.8], [2, 0.8], [mark(4), 0.9], [mark(4), 0.9], [3, 0.1]]);
    pass([[mark(0), 0.9], [4, 0.5], [mark(2), 0.9]]);
    const heard = ear.heard({ end: END, times: TIMES }, 10);
    expect(heard.map((h) => [h.start, h.end, Number(Math.exp(h.logprob).toFixed(2))])).toEqual([
      [0, 2, 0.8],
      [2, 4, 0.8],
      [4, 6, 0.5],
    ]);
  });

  /** A runtime whose decoder answers with `answers`, one after the other. */
  function fakeRuntime(answers: Record<string, OrtTensor>[]): OrtRuntime {
    class Tensor {
      constructor(
        readonly type: string,
        readonly data: unknown,
        readonly dims: readonly number[],
      ) {}
    }
    return {
      Tensor,
      InferenceSession: { create: async () => ({ run: async (feeds) => (feeds.audio_signal ? {} : answers.shift()!) }) },
    };
  }
  const tensor = (data: Float32Array, dims: number[] = [data.length]): OrtTensor => ({ data, dims });
  const span = (start: number, end: number) => ({ start, end, speechStart: start, speechEnd: end });

  test("Parakeet's tokens are placed on their frames, its blanks left out", async () => {
    // Ten tokens (the last one is the blank), then the five durations.
    const step = (token: number, p: number, frames: number) => ({ outputs: tensor(Float32Array.from([...scores(10, { [token]: p }), ...scores(5, { [frames]: 0.9 })])) });
    const ear = listenNemo(fakeRuntime([step(9, 0.99, 2), step(3, 0.9, 0), step(4, 0.5, 3), step(9, 0.9, 1)]));
    const session = await ear.runtime.InferenceSession.create(new Uint8Array());
    await session.run({ audio_signal: tensor(new Float32Array(1)) });
    for (let i = 0; i < 4; i++) await session.run({ encoder_outputs: tensor(new Float32Array(1)) });
    const heard = ear.take([span(10, 12)]);
    expect(heard.map((h) => Number(h.start.toFixed(2)))).toEqual([10.16, 10.16]);
    expect(heard.map((h) => Number(Math.exp(h.logprob).toFixed(2)))).toEqual([0.9, 0.5]);
    // Taken once; other stretches than those that ran say nothing.
    expect(ear.take([span(0, 1)])).toEqual([]);
  });

  test("Canary's tokens are spread over their phrase, less its end mark", async () => {
    const step = (token: number, p: number) => ({ logits: tensor(Float32Array.from([...scores(8, {}), ...scores(8, { [token]: p })]), [1, 2, 8]) });
    const ear = listenNemo(fakeRuntime([step(1, 0.8), step(2, 0.4), step(7, 0.99), step(7, 0.99)]));
    const session = await ear.runtime.InferenceSession.create(new Uint8Array());
    const decode = () => session.run({ input_ids: tensor(new Float32Array(1)) });
    await session.run({ audio_signal: tensor(new Float32Array(1)) });
    for (let i = 0; i < 3; i++) await decode();
    // A phrase with nothing in it.
    await session.run({ audio_signal: tensor(new Float32Array(1)) });
    await decode();
    const heard = ear.take([span(0, 4), span(5, 6)]);
    expect(heard.map((h) => [h.start, h.end, Number(Math.exp(h.logprob).toFixed(2))])).toEqual([
      [0, 2, 0.8],
      [2, 4, 0.4],
    ]);
  });
});
