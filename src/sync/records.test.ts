import { beforeAll, describe, expect, test } from "bun:test";
import { loadEdl } from "../edl/index.ts";
import { corrected } from "../engine/corrections.ts";
import type { Doc } from "../engine/types.ts";
import { idOf, isReadable, keyOf, mergeDoc, same } from "./records.ts";

beforeAll(async () => {
  await loadEdl(await Bun.file(new URL("../edl/pkg/edl_bg.wasm", import.meta.url)).arrayBuffer());
});

const heard = (texts: string[], language = "en"): Doc["transcript"] => ({
  text: texts.join(" "),
  language,
  duration: 30,
  segments: texts.map((text, i) => ({ text, start: i * 10, end: i * 10 + 8, ...(i === 1 && { confidence: 0.2 }) })),
  words: [],
  wordTimings: "none",
});
const base: Doc = { id: "a", name: "talk.mp4", mime: "video/mp4", size: 5, createdAt: 1, updatedAt: 10, engine: "Parakeet", transcript: heard(["One.", "Two.", "Three."]) };
const at = (updatedAt: number, changes: Partial<Doc>, from = base): Doc => ({ ...from, ...changes, updatedAt });
const fix = (i: number, text: string, d = base): Pick<Doc, "transcript"> => ({
  transcript: { ...d.transcript, segments: d.transcript.segments.map((s, j) => (j === i ? corrected(s, text) : s)) },
});
const texts = (d?: { transcript: Doc["transcript"] }) => d?.transcript.segments.map((s) => s.text);

/** The same whichever device merges. */
function merged(mine: Doc, theirs: Doc, from: Doc | null = base) {
  const both = mergeDoc(from ?? undefined, mine, theirs);
  expect(mergeDoc(from ?? undefined, theirs, mine)).toEqual(both!);
  return both;
}

describe("a transcript changed on two devices", () => {
  test("keeps the corrections of both, what was made from the text, and the cuts", () => {
    const mine = at(20, { ...fix(0, "First."), summary: "Numbers.", cuts: [[0, 8]], translations: { fr: ["Un.", "Deux.", "Trois."] } });
    const theirs = at(30, { ...fix(1, "Second."), chapters: [{ start: 0, title: "Start" }], cuts: [[20, 28]] });
    const both = merged(mine, theirs);
    expect(texts(both)).toEqual(["First.", "Second.", "Three."]);
    expect(both?.transcript.segments[1]).not.toHaveProperty("confidence");
    expect(both).toMatchObject({ summary: "Numbers.", chapters: [{ title: "Start" }], cuts: [[0, 8], [20, 28]], translations: { fr: ["Un.", "Deux.", "Trois."] } });
    // Neither device had it: no tab may take it for the version it has.
    expect(both?.updatedAt).toBe(31);
  });

  test("a cut taken back on one side stays taken back, whatever was cut on the other", () => {
    const from = at(10, { cuts: [[0, 8], [20, 28]] });
    expect(merged(at(20, { cuts: [[20, 28]] }), at(30, { cuts: [[0, 8], [12, 15], [20, 28]] }), from)?.cuts).toEqual([[12, 15], [20, 28]]);
    // One made longer there, and shorter here, at its other end.
    expect(merged(at(20, { cuts: [[2, 8], [20, 28]] }), at(30, { cuts: [[0, 9], [20, 28]] }), from)?.cuts).toEqual([[2, 9], [20, 28]]);
  });

  test("a translation is corrected line by line", () => {
    const from = at(10, { translations: { fr: ["Un.", "Deux.", "Trois."] } });
    const both = merged(at(20, { translations: { fr: ["Premier.", "Deux.", "Trois."] } }), at(30, { translations: { fr: ["Un.", "Deux.", "Troisième."], de: ["Eins.", "Zwei.", "Drei."] } }), from);
    expect(both?.translations).toEqual({ fr: ["Premier.", "Deux.", "Troisième."], de: ["Eins.", "Zwei.", "Drei."] });
  });

  test("keeps the first translations of both", () => {
    const both = merged(at(20, { translations: { de: ["Eins.", "Zwei.", "Drei."] } }), at(30, { translations: { it: ["Uno.", "Due.", "Tre."] } }));
    expect(both?.translations).toEqual({ de: ["Eins.", "Zwei.", "Drei."], it: ["Uno.", "Due.", "Tre."] });
    expect(merged(at(20, { translations: { de: ["Eins.", "Zwei.", "Drei."] } }), at(30, { translations: { de: ["Ein.", "Zwei.", "Drei."] } }))).toBeUndefined();
  });

  test("is left to the user when both changed the same thing, or when nobody knows from what", () => {
    expect(merged(at(20, fix(0, "First.")), at(30, fix(0, "Premier.")))).toBeUndefined();
    expect(merged(at(20, { summary: "A." }), at(30, { summary: "B." }))).toBeUndefined();
    expect(merged(at(20, fix(0, "First.")), at(30, fix(1, "Second.")), null)).toBeUndefined();
  });

  test("is one of the two when it holds nothing more", () => {
    const theirs = at(30, fix(0, "First."));
    expect(merged(base, theirs)).toBe(theirs);
    expect(merged(at(20, fix(0, "First.")), theirs, null)).toBe(theirs);
    // The older one has everything: a page that shows the most recent must still take it.
    const older = at(20, { ...fix(0, "First."), summary: "S." });
    expect(merged(older, theirs)).toEqual({ ...older, updatedAt: 31 });
  });
});

describe("a file transcribed again on one device", () => {
  const again = heard(["Eins, zwei.", "Drei."], "de");
  const previous = { engine: base.engine, transcript: base.transcript };

  test("keeps the new text, the cuts of both, and in the old one what was corrected meanwhile", () => {
    const mine = at(30, { engine: "Canary", transcript: again, previous, cuts: [[0, 2]] });
    const both = merged(mine, at(20, { ...fix(0, "First."), summary: "S.", cuts: [[20, 28]] }));
    expect(texts(both)).toEqual(["Eins, zwei.", "Drei."]);
    expect(both).toMatchObject({ engine: "Canary", cuts: [[0, 2], [20, 28]], previous: { engine: "Parakeet", summary: "S." } });
    expect(both).not.toHaveProperty("summary");
    expect(texts(both?.previous)).toEqual(["First.", "Two.", "Three."]);
  });

  test("back to the text before, with what was corrected in it meanwhile", () => {
    const from = at(10, { engine: "Canary", transcript: again, previous });
    const back = at(30, { ...previous, previous: { engine: "Canary", transcript: again } }, from);
    const correctedThere = at(20, { previous: { ...previous, ...fix(0, "First.") } }, from);
    const both = merged(back, correctedThere, from);
    expect(texts(both)).toEqual(["First.", "Two.", "Three."]);
    expect(texts(both?.previous)).toEqual(["Eins, zwei.", "Drei."]);
    // Corrected on both sides, or transcribed once more: neither correction is lost.
    expect(merged({ ...back, ...fix(0, "Premier.") }, correctedThere, from)).toBeUndefined();
    const more = at(30, { transcript: heard(["Un, deux, trois."], "fr"), previous: { engine: "Canary", transcript: again } }, from);
    expect(merged(more, correctedThere, from)).toBeUndefined();
  });

  test("twice, the old text is gone: the corrections are set aside rather than lost", () => {
    const twice = at(30, { transcript: heard(["Un, deux, trois."], "fr"), previous: { engine: "Canary", transcript: again } });
    expect(merged(twice, at(20, fix(0, "First.")))).toBeUndefined();
    expect(texts(merged(twice, at(20, { cuts: [[1, 2]] })))).toEqual(["Un, deux, trois."]);
  });

  test("on both devices, never mixes two transcriptions", () => {
    const other = { ...base.transcript, segments: base.transcript.segments.map((s) => ({ ...s, start: s.start + 0.5 })) };
    expect(merged(at(20, { transcript: again, previous }), at(30, { transcript: other, previous }))).toBeUndefined();
    expect(merged(at(20, { transcript: again, previous, summary: "S." }), at(30, { transcript: again, previous }))).toMatchObject({ summary: "S.", transcript: again });
  });
});

test("only what the page can show is read, whatever a later version adds to it", () => {
  expect(idOf(keyOf("a/b"))).toBe("a/b");
  const key = keyOf("a");
  expect(isReadable(key, base)).toBe(true);
  expect(isReadable(key, { ...base, speakers: ["Ann"], summary: undefined })).toBe(true);
  for (const damage of [{ id: 7 }, { id: "b" }, { transcript: undefined }, { transcript: { ...base.transcript, segments: [{ text: "One." }] } }, { cuts: [[1]] }, { translations: { fr: "Un." } }, { previous: {} }])
    expect(isReadable(key, { ...base, ...damage })).toBe(false);
  expect(isReadable(key, null)).toBe(false);
});

test("a field of a later version goes through a merge", () => {
  const from = { ...base, speakers: ["Ann"] } as Doc;
  expect(merged(at(20, fix(0, "First."), from), at(30, { speakers: ["Bea"] } as Partial<Doc>, from), from)).toMatchObject({ speakers: ["Bea"] });
});

test("compares by value: no order of the fields, `undefined` is none", () => {
  expect(same({ a: 1, b: undefined }, { a: 1 })).toBe(true);
  expect(same({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })).toBe(false);
  expect(same([], {})).toBe(false);
});
