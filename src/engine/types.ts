import type { Transcript } from "llm-connect";

export type { Transcript, TranscriptPiece } from "llm-connect";

export interface Chapter {
  start: number;
  title: string;
}

/** One transcribed file, as kept in the history. The media itself is never stored. */
export interface Doc {
  id: string;
  name: string;
  mime: string;
  size: number;
  createdAt: number;
  updatedAt: number;
  /** The engine that produced it, as shown to the user ("Parakeet", "Whisper (fast)", "OpenAI"…). */
  engine: string;
  transcript: Transcript;
  summary?: string;
  chapters?: Chapter[];
  /** Ranges to cut, in seconds, sorted and merged (the montage). */
  cuts?: [number, number][];
  /** The segment texts before and after the model's cleanup, to undo it. */
  cleanup?: { before: string[]; after: string[] };
  /** What a new transcription of the same file replaced. */
  previous?: Pick<Doc, "engine" | "transcript" | "summary" | "chapters" | "translations" | "cleanup">;
  /** Segment texts in another language, keyed by language code, aligned with transcript.segments. */
  translations?: Record<string, string[]>;
}
