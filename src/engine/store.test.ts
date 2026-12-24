import { expect, test } from "bun:test";
import { ofSameText } from "./store.ts";
import type { Doc } from "./types.ts";

const doc = (text: string, language: string, corrected = text): Doc => ({
  id: "a",
  name: "a.mp4",
  mime: "video/mp4",
  size: 1,
  createdAt: 1,
  updatedAt: 1,
  engine: "Whisper",
  transcript: { text, language, duration: 2, segments: [{ text: corrected, start: 0, end: 2 }], words: [], wordTimings: "exact" },
});

test("what a model wrote from a text stays with that text", () => {
  const asked = doc("Leaping rice", "en");
  const summarize = ofSameText(asked, (d) => ({ ...d, summary: "About rice." }));
  expect(summarize(asked).summary).toBe("About rice.");
  // A word corrected meanwhile: still the same transcription.
  expect(summarize(doc("Leaping rice", "en", "Leaping prices")).summary).toBe("About rice.");
  // Transcribed again meanwhile, with as many segments at the same times.
  const again = doc("Le prix", "fr");
  expect(summarize(again)).toBe(again);
});

test("a translation is not kept on the same words cut into other segments", () => {
  const two = doc("Hello. Bye.", "en");
  two.transcript.segments = [{ text: "Hello.", start: 0, end: 1 }, { text: "Bye.", start: 1, end: 2 }];
  const again = doc("Hello. Bye.", "en");
  const translate = ofSameText(two, (d) => ({ ...d, translations: { fr: ["Bonjour.", "Au revoir."] } }));
  expect(translate(two).translations?.fr).toHaveLength(2);
  expect(translate(again)).toBe(again);
});
