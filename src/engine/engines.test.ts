import { expect, test } from "bun:test";
import { engineProblem, engineSize, resolveEngine } from "./engines.ts";

test("auto picks Parakeet for its languages and Whisper beyond them", () => {
  expect(resolveEngine("auto", "auto")).toEqual({ kind: "nemo", model: "parakeet" });
  // A named language Canary knows is forced through Canary; Parakeet would guess it.
  expect(resolveEngine("auto", "fr")).toEqual({ kind: "nemo", model: "canary" });
  expect(resolveEngine("auto", "it")).toEqual({ kind: "nemo", model: "parakeet" });
  // English is Parakeet's strength; the misreading goes the other way.
  expect(resolveEngine("auto", "en")).toEqual({ kind: "nemo", model: "parakeet" });
  expect(resolveEngine("auto", "ja")).toEqual({ kind: "whisper", preset: "balanced" });
  expect(resolveEngine("whisper-fast", "fr")).toEqual({ kind: "whisper", preset: "fast" });
});

test("sizes and language problems", () => {
  expect(engineSize({ kind: "nemo", model: "parakeet" }, true)).toBeGreaterThan(600);
  expect(engineSize({ kind: "cloud" }, true)).toBe(0);
  // What the browser really fetches: 206 MB of Whisper base with WebGPU, 77 MB of it without.
  expect(engineSize({ kind: "whisper", preset: "fast" }, true)).toBe(210);
  expect(engineSize({ kind: "whisper", preset: "fast" }, false)).toBe(80);
  expect(engineProblem({ kind: "nemo", model: "canary" }, "it")).toBe("canary-language");
  expect(engineProblem({ kind: "nemo", model: "canary" }, "fr")).toBeNull();
  expect(engineProblem({ kind: "whisper", preset: "fast" }, "auto")).toBe("whisper-auto");
});
