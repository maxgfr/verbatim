import { expect, test } from "bun:test";
import { batches, jsonArray, parseChapters, parseLines, timedParts } from "./parse.ts";

test("finds the JSON array inside prose and fences", () => {
  expect(jsonArray('Here:\n```json\n["a", "b"]\n```')).toEqual(["a", "b"]);
  expect(jsonArray("no array")).toBeNull();
  expect(jsonArray("[not json]")).toBeNull();
});

test("chapters: times as m:ss or seconds, sorted, inside the media, no duplicates", () => {
  const text = '[{"start":"2:00","title":"Prix"},{"start":0,"title":"Accueil"},{"start":"0:00.4","title":"Doublon"},{"start":"9:99","title":"x"},{"start":900,"title":"Trop tard"},{"start":30,"title":"  "}]';
  expect(parseChapters(text, 600)).toEqual([
    { start: 0, title: "Accueil" },
    { start: 120, title: "Prix" },
  ]);
});

test("lines must match the segment count", () => {
  expect(parseLines('["un", "deux"]', 2)).toEqual(["un", "deux"]);
  expect(parseLines('["un"]', 2)).toBeNull();
  expect(parseLines('["un", 2]', 2)).toBeNull();
});

test("timed lines and batches", () => {
  expect(timedParts([{ text: " Bonjour ", start: 65, end: 66 }])).toEqual(["[1:05] Bonjour\n"]);
  expect(timedParts([])).toEqual([""]);
  expect(batches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
});

test("a transcript too long for one question is asked about in parts, to its last word", () => {
  const segments = Array.from({ length: 3000 }, (_, i) => ({ text: `${i} ${"x".repeat(100)}`, start: i * 3, end: i * 3 + 3 }));
  const parts = timedParts(segments);
  expect(parts.length).toBe(2);
  expect(parts.every((p) => p.length <= 300_000)).toBe(true);
  expect(parts.join("").trimEnd().split("\n").length).toBe(3000);
  expect(parts[1]).toContain("] 2999 x");
  // One segment longer than a part is still whole.
  expect(timedParts([{ text: "a".repeat(50), start: 0, end: 1 }], 10)).toEqual([`[0:00] ${"a".repeat(50)}\n`]);
});
