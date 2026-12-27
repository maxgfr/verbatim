import { beforeAll, describe, expect, test } from "bun:test";
import { AudioSample } from "mediabunny";
import { fillers, loadEdl, remap, syncWords } from "../edl/index.ts";
import { correct, newLines, replaceTexts, revertCuts } from "./corrections.ts";
import { exportDoc } from "./export.ts";
import { clip } from "./render.ts";
import { mergeDocs } from "./store.ts";
import type { Doc } from "./types.ts";

beforeAll(async () => {
  await loadEdl(await Bun.file(new URL("../edl/pkg/edl_bg.wasm", import.meta.url)).arrayBuffer());
});

const doc = (id: string, updatedAt: number, texts = ["Le pris, euh, des logiciels."]): Doc => ({
  id,
  name: `${id}.mp4`,
  mime: "video/mp4",
  size: 1,
  createdAt: 1,
  updatedAt,
  engine: "Parakeet",
  transcript: {
    text: texts.join(" "),
    language: "fr",
    duration: 3,
    segments: texts.map((text, i) => ({ text, start: i * 3, end: i * 3 + 2 })),
    words: [
      { text: "Le", start: 0, end: 0.2 },
      { text: "pris,", start: 0.2, end: 0.6 },
      { text: "euh,", start: 0.7, end: 1 },
      { text: "des", start: 1.1, end: 1.3 },
      { text: "logiciels.", start: 1.3, end: 2 },
    ],
    wordTimings: "exact",
  },
});

describe("the history", () => {
  test("reading the storage never drops what only this session holds", () => {
    const merged = mergeDocs([doc("old", 1), doc("both", 5)], [doc("new", 9), doc("both", 3)]);
    expect(merged.map((d) => [d.id, d.updatedAt])).toEqual([
      ["new", 9],
      ["both", 5],
      ["old", 1],
    ]);
  });

  test("a model's rewriting leaves alone what was corrected while it ran", () => {
    const d = doc("a", 1, ["un", "corrected by hand"]);
    expect(replaceTexts(d, ["un", "deux"], ["Un.", "Deux."]).transcript.segments.map((s) => s.text)).toEqual(["Un.", "corrected by hand"]);
  });
});

test("a translation made again leaves the lines changed while it ran", () => {
  expect(newLines(["Un.", "Deux."], ["Un.", "Deuxième."], ["Premier.", "Second."])).toEqual(["Premier.", "Deuxième."]);
  expect(newLines(undefined, undefined, ["Un.", "Deux."])).toEqual(["Un.", "Deux."]);
  // Another device made one meanwhile.
  expect(newLines(undefined, ["Un.", "Deux."], ["Premier.", "Second."])).toEqual(["Un.", "Deux."]);
});

test("a correction never replaces what changed since it was begun", () => {
  const d = doc("a", 1, ["un", "deux"]);
  const c = { i: 1, asked: d.transcript, into: "", was: "deux", value: "Deux." };
  const read = (done: ReturnType<typeof correct>) => (done && "doc" in done ? done.doc.transcript.segments.map((s) => s.text) : done);
  const with2 = (text: string, from = d) => ({ ...from, transcript: { ...from.transcript, segments: from.transcript.segments.map((s, i) => (i === 1 ? { ...s, text } : s)) } });
  expect(read(correct(d, c))).toEqual(["un", "Deux."]);
  expect(read(correct(with2("Deux."), c))).toEqual(["un", "Deux."]);
  expect(correct(with2("second"), c)).toEqual({ now: "second" });
  expect(correct({ ...d, translations: { fr: ["Un", "2"] } }, { ...c, into: "fr" })).toEqual({ now: "2" });
  expect(correct(d, { ...c, into: "fr" })).toBeNull();
  // Transcribed again: it goes with the text it was made on, while that is there.
  const again = { ...d, transcript: { ...d.transcript, text: "other" } };
  const { engine, transcript } = d;
  const done = correct({ ...again, previous: { engine, transcript } }, c);
  expect(done && "doc" in done && done.doc.previous?.transcript.segments[1]?.text).toBe("Deux.");
  expect(correct(again, c)).toBeNull();
});

test("undoing a cut takes back that cut only, not those made since", () => {
  expect(revertCuts([[0, 2], [5, 6]], [[0, 2]], [[0, 2], [5, 6]], 20)).toEqual([[0, 2]]);
  // Another tab cut 10–12 meanwhile.
  expect(revertCuts([[0, 2], [5, 6], [10, 12]], [[0, 2]], [[0, 2], [5, 6]], 20)).toEqual([[0, 2], [10, 12]]);
  // Taking back a removal.
  expect(revertCuts([[10, 12]], [[0, 2]], [], 20)).toEqual([[0, 2], [10, 12]]);
});

describe("a corrected segment", () => {
  const corrected = replaceTexts(doc("a", 1), ["Le pris, euh, des logiciels."], ["Le prix, euh, des logiciels libres."]);

  test("leaves with its correction everywhere in the JSON", () => {
    const { transcript } = exportDoc(corrected);
    expect(transcript.text).toBe("Le prix, euh, des logiciels libres.");
    expect(transcript.words.map((w) => w.text)).toEqual(["Le", "prix,", "euh,", "des", "logiciels", "libres."]);
    expect(transcript.words[1]).toEqual({ text: "prix,", start: 0.2, end: 0.6 });
  });

  test("keeps it in the subtitles of the edit", () => {
    const words = syncWords(corrected.transcript);
    const cuts = { version: 1, duration: 3, delete: fillers(words, "fr") };
    expect(remap(corrected.transcript, cuts).segments.map((s) => s.text)).toEqual(["Le prix, des logiciels libres."]);
  });
});

test("a sound sample is cut to the range, to the frame", () => {
  const sample = () => new AudioSample({ data: new Float32Array(1000).map((_, i) => i), format: "f32", numberOfChannels: 1, sampleRate: 1000, timestamp: 2 });
  const read = (s: AudioSample) => {
    const out = new Float32Array(s.numberOfFrames);
    s.copyTo(out, { planeIndex: 0, format: "f32" });
    return [s.timestamp, out[0], out.at(-1)];
  };
  expect(read(clip(sample(), 0, 10)!)).toEqual([2, 0, 999]);
  expect(read(clip(sample(), 2.25, 2.5)!)).toEqual([2.25, 250, 499]);
  expect(clip(sample(), 3, 4)).toBeNull();
});
