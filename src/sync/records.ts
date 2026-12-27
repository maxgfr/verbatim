// What devices share: each transcript of the history as a record of its own, merged one by one. The
// media is not in it (it is never stored), nor what belongs to a device: the AI provider and its
// key, the speech models, the engine, the languages and the theme picked.

import { cutList, type Range } from "../edl/index.ts";
import { revertCuts, textOf } from "../engine/corrections.ts";
import { sameText } from "../engine/store.ts";
import type { Doc, Segment, Transcript } from "../engine/types.ts";

const DOCS = "docs/";
export const keyOf = (id: string): string => DOCS + id;
export const idOf = (key: string): string => key.slice(DOCS.length);
export const isKnown = (key: string): boolean => key.startsWith(DOCS);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Equal once stored: whatever the order of the fields, and `undefined` is none. */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (!isObject(a) || !isObject(b)) return false;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => same(a[k], b[k]));
}

type Test = (v: unknown) => boolean;
const isText: Test = (v) => typeof v === "string";
const isNumber: Test = (v) => typeof v === "number" && Number.isFinite(v);
const maybe = (test: Test): Test => (v) => v === undefined || test(v);
const listOf = (test: Test): Test => (v) => Array.isArray(v) && v.every(test);
const shape = (fields: Record<string, Test>): Test => (v) => isObject(v) && Object.entries(fields).every(([k, test]) => test(v[k]));

const isPiece = shape({ text: isText, start: isNumber, end: isNumber, confidence: maybe(isNumber) });
const TEXT = {
  engine: isText,
  transcript: shape({ text: isText, language: maybe(isText), duration: maybe(isNumber), segments: listOf(isPiece), words: listOf(isPiece), wordTimings: maybe(isText) }),
  summary: maybe(isText),
  chapters: maybe(listOf(shape({ start: isNumber, title: isText }))),
  cleanup: maybe(shape({ before: listOf(isText), after: listOf(isText) })),
  translations: maybe((v) => isObject(v) && Object.values(v).every(listOf(isText))),
};
const isDoc = shape({
  id: isText,
  name: isText,
  mime: isText,
  size: isNumber,
  createdAt: isNumber,
  updatedAt: isNumber,
  ...TEXT,
  cuts: maybe(listOf((v) => Array.isArray(v) && v.length === 2 && v.every(isNumber))),
  previous: maybe(shape(TEXT)),
});

/** Whether the page can show it. Fields it does not know are fine: a change to a document keeps them. */
export const isReadable = (key: string, value: unknown): value is Doc => isDoc(value) && keyOf((value as Doc).id) === key;

class Conflict extends Error {}

/** The side that changed it since `base`. */
function either<T>(base: T, mine: T, theirs: T): T {
  if (same(mine, theirs) || same(theirs, base)) return mine;
  if (same(mine, base)) return theirs;
  throw new Conflict();
}

/** Item by item, for lists of as many items: those of the same transcription. */
function lines<T>(base: T[], mine: T[], theirs: T[]): T[] {
  if (mine.length !== base.length || theirs.length !== base.length) return either(base, mine, theirs);
  return mine.map((x, i) => either(base[i]!, x, theirs[i]!));
}

type How = (base: any, mine: any, theirs: any) => unknown;
/** Field by field: those named in `how` in their own way, the others as a whole. */
function fields<T extends object>(base: T, mine: T, theirs: T, how: Partial<Record<keyof T, How>>): T {
  const out: Partial<T> = {};
  for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)]) as Set<keyof T & string>) {
    const [b, m, t] = [base[k], mine[k], theirs[k]];
    const own = m !== undefined && t !== undefined ? how[k] : undefined;
    const value = own ? own(b, m, t) : either(b, m, t);
    // Never `undefined`: what the disk gives back would then differ from it.
    if (value !== undefined) out[k] = value as T[typeof k];
  }
  return out as T;
}

type Heard = ReturnType<typeof textOf>;
const mergeLines: How = (b: Record<string, string[]> = {}, m: Record<string, string[]>, t: Record<string, string[]>) =>
  fields(b, m, t, Object.fromEntries(Object.keys(b).map((lang) => [lang, lines])));
/** The corrections of one transcription, and what was made from it. */
const mergeText = (base: Heard, mine: Heard, theirs: Heard): Heard =>
  fields(base, mine, theirs, {
    transcript: (b: Transcript, m: Transcript, t: Transcript) =>
      fields(b, m, t, {
        segments: (x: Segment[], y: Segment[], z: Segment[]) => lines(x, y, z),
        // Measured, never typed: the media may run past its sound.
        duration: (_: number, y: number, z: number) => Math.max(y, z),
      }),
    translations: mergeLines,
  });

const lengthOf = (d: Doc) => Math.max(d.transcript.duration ?? d.transcript.segments.at(-1)?.end ?? 0, ...(d.cuts ?? []).map(([, b]) => b));

function mergeCuts(base: Doc, mine: Doc, theirs: Doc): Doc["cuts"] {
  try {
    return either(base.cuts, mine.cuts, theirs.cuts);
  } catch {
    const length = Math.max(lengthOf(mine), lengthOf(theirs));
    const of = (d: Doc) => cutList((d.cuts ?? []) as Range[], length).delete;
    // Theirs, with what was cut and uncut here since.
    return revertCuts(of(theirs), of(mine), of(base), length);
  }
}

const MERGED_APART = ["engine", "transcript", "summary", "chapters", "cleanup", "translations", "previous", "cuts", "updatedAt"] as const;
function rest(d: Doc): object {
  const others: Partial<Doc> = { ...d };
  for (const k of MERGED_APART) delete others[k];
  return others;
}

function both(base: Doc, mine: Doc, theirs: Doc): Omit<Doc, "updatedAt"> {
  const isAnother = (d: Doc) => !sameText(d, base);
  const common = { ...(rest(base) as Doc), ...(fields(rest(base), rest(mine), rest(theirs), {}) as Doc) };
  const cuts = mergeCuts(base, mine, theirs);
  const done = (text: Heard, previous: Doc["previous"]) => Object.fromEntries(Object.entries({ ...common, ...text, cuts, previous }).filter(([, v]) => v !== undefined)) as unknown as Doc;
  if (isAnother(mine) === isAnother(theirs)) {
    // Another one on both sides is the same one, or neither is left out in silence.
    const text = isAnother(mine) ? fields(textOf(base), textOf(mine), textOf(theirs), {}) : mergeText(textOf(base), textOf(mine), textOf(theirs));
    return done(text, either(base.previous, mine.previous, theirs.previous));
  }
  // Transcribed again on one side: what the other one corrected meanwhile goes with the text that this replaced.
  const [next, other] = isAnother(mine) ? [mine, theirs] : [theirs, mine];
  let text = textOf(next);
  if (!same(other.previous, base.previous)) {
    // Corrected there in the text before, which is the one that was gone back to.
    if (!base.previous || !other.previous || !sameText(base.previous, next) || !sameText(base.previous, other.previous)) throw new Conflict();
    text = mergeText(base.previous, text, other.previous);
  }
  if (same(textOf(other), textOf(base))) return done(text, next.previous);
  if (!next.previous || !sameText(next.previous, base)) throw new Conflict();
  return done(text, mergeText(textOf(base), textOf(other), next.previous));
}

/**
 * A transcript changed on two devices, with what each one changed since `base`. Undefined when both
 * changed the same thing, or when `base` is not known: the most recent then shows, and the other is
 * set aside. One that neither device had is dated after both, the same on each: a tab that has one
 * of them must not take it for its own.
 */
export function mergeDoc(base: Doc | undefined, mine: Doc, theirs: Doc): Doc | undefined {
  const last = theirs.updatedAt > mine.updatedAt ? theirs : mine;
  const undated = (d: Doc) => ({ ...d, updatedAt: 0 });
  if (same(undated(mine), undated(theirs))) return last;
  if (!base) return undefined;
  try {
    const doc = { ...both(base, mine, theirs), updatedAt: Math.max(mine.updatedAt, theirs.updatedAt) + 1 };
    if (mine.updatedAt !== theirs.updatedAt && same(undated(doc), undated(last))) return last;
    return isReadable(keyOf(mine.id), doc) ? doc : undefined;
  } catch (e) {
    if (e instanceof Conflict) return undefined;
    throw e;
  }
}
