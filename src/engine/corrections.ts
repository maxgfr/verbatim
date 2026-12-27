import { cutList, type Range } from "../edl/index.ts";
import type { Doc, Segment } from "./types.ts";

/** A segment as someone corrected it: how sure the model was no longer matters. */
export function corrected(segment: Segment, text: string): Segment {
  const next = { ...segment, text };
  delete next.confidence;
  return next;
}

/** The text and what was made from it: what a new transcription replaces, and keeps as `previous`. */
export const textOf = ({ engine, transcript, summary, chapters, translations, cleanup }: Doc): NonNullable<Doc["previous"]> => ({ engine, transcript, summary, chapters, translations, cleanup });

/**
 * The text with segment `i` corrected: its translation into `into`, or the original. Nothing when that
 * translation is gone.
 */
export function withCorrection<T extends Pick<Doc, "transcript" | "translations">>(text: T, i: number, into: string, value: string): T {
  const shown = text.translations?.[into];
  const { segments } = text.transcript;
  if (into && !shown) return text;
  if (shown) return { ...text, translations: { ...text.translations, [into]: segments.map((s, j) => (j === i ? value : (shown[j] ?? s.text))) } };
  return { ...text, transcript: { ...text.transcript, segments: segments.map((s, j) => (j === i ? corrected(s, value) : s)) } };
}

/** The document with each segment that still reads `from[i]` now reading `to[i]`: what was typed since stays. */
export function replaceTexts(doc: Doc, from: string[], to: string[]): Doc {
  const segments = doc.transcript.segments.map((s, i) => (s.text === from[i] && to[i] !== undefined ? { ...s, text: to[i] } : s));
  return { ...doc, transcript: { ...doc.transcript, segments } };
}

/** The cuts, less `[from, to]`: what was cut around it stays cut. */
export const without = (cuts: Range[], from: number, to: number): Range[] =>
  cuts
    .flatMap(([a, b]): Range[] => (b <= from || a >= to ? [[a, b]] : [[a, from], [to, b]]))
    .filter(([a, b]) => b - a > 0.02);

const less = (cuts: Range[], gone: Range[]) => gone.reduce((left, [a, b]) => without(left, a, b), cuts);

/** `now` without the change that led from `before` to `after`: a cut made since, here or in another tab, stays. */
export function revertCuts(now: Range[], before: Range[], after: Range[], duration: number): Range[] {
  if (JSON.stringify(now) === JSON.stringify(after)) return before;
  return cutList([...less(now, less(after, before)), ...less(before, after)], duration).delete;
}
