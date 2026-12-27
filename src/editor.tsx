// The work surface: the media and its graduated timeline on one side, the
// transcript set as a tracklist on the other. The segment that plays is the
// track that plays; the word that plays is underlined; clicking a word seeks.
// Words keep the model's timings; the words of a corrected segment take those
// of what was said (edl's syncWords), so it still plays and cuts word by word.

import { joinWords } from "llm-connect";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cutList, type Range, syncWords } from "./edl/index.ts";
import { isUnsure } from "./engine/confidence.ts";
import { type Correction, correct, revertCuts, without } from "./engine/corrections.ts";
import { Drafts, keepDraft } from "./drafts.tsx";
import { ExportPanel } from "./export-panel.tsx";
import { type Change, deletedElsewhere, getDoc, media, showing, updateDoc, useDocs, useDocsReady } from "./engine/store.ts";
import { clock } from "./engine/time.ts";
import type { Doc, TranscriptPiece } from "./engine/types.ts";
import { languageLabel, useLang } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { Montage } from "./montage.tsx";
import { Retranscribe } from "./retranscribe.tsx";
import { sync } from "./sync/switch.ts";
import { Timeline } from "./timeline.tsx";

const AiPanel = lazy(() => import("./ai-panel.tsx").then((m) => ({ default: memo(m.AiPanel) })));
// The page renders on every frame while the media plays; the panels do not depend on the time.
const MontagePanel = memo(Montage);
const Exports = memo(ExportPanel);
const NONE: never[] = [];

export interface EditorApi {
  doc: Doc;
  /** The words, following the corrections. */
  words: TranscriptPiece[];
  file: File | null;
  duration: number;
  seek: (t: number) => void;
  update: (fn: (d: Doc) => Doc) => void;
  /** Add ranges to the cuts (undoable). */
  addCuts: (ranges: Range[]) => void;
  setCuts: (ranges: Range[]) => void;
  undo: (() => void) | null;
  preview: boolean;
  setPreview: (on: boolean) => void;
}

/** First index whose start is after `t`, minus one: the piece playing at `t`, or -1. */
function at(pieces: TranscriptPiece[], t: number): number {
  let lo = 0;
  let hi = pieces.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pieces[mid]!.start <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found >= 0 && t <= pieces[found]!.end + 0.25 ? found : -1;
}

/** A model's **bold** and `code` as elements, never as HTML: everything else stays text. */
function inline(text: string): React.ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) =>
    part.startsWith("**") && part.endsWith("**") && part.length > 4 ? (
      <strong key={i}>{part.slice(2, -2)}</strong>
    ) : part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
      <code key={i}>{part.slice(1, -1)}</code>
    ) : (
      part
    ),
  );
}

/** No space before closing punctuation or after an apostrophe, as joinWords does. */
const glued = (word: string, prev: string) => /^[,.!?;:)…%]/.test(word) || /['’(]$/.test(prev);

const inCut = (cuts: Range[], a: number, b: number) => cuts.some(([x, y]) => a >= x - 0.01 && b <= y + 0.01);

/**
 * The field a text is corrected in. What was typed is kept however the field goes: left, or taken away with the page (the
 * browser's Back button). It goes to the text the field was opened on, whatever the page shows by then: a translation, or
 * a new transcription, may have come meanwhile.
 */
function TextField({ text, label, onSave, onClose }: { text: string; label: string; onSave: (value: string, was: string) => void; onClose: () => void }) {
  const [opened] = useState({ text, onSave });
  const typed = useRef(text);
  const save = () => {
    const value = typed.current.trim();
    typed.current = opened.text;
    if (value !== opened.text.trim()) opened.onSave(value, opened.text);
  };
  useEffect(() => save, []);
  return (
    <textarea
      className="track-edit"
      defaultValue={text}
      rows={Math.max(2, Math.ceil(text.length / 60))}
      aria-label={label}
      // oxlint-disable-next-line jsx-a11y/no-autofocus
      autoFocus
      onChange={(e) => (typed.current = e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          // Given up: leaving the field must not keep it.
          typed.current = opened.text;
          onClose();
        }
        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
      onBlur={() => {
        save();
        onClose();
      }}
    />
  );
}

/** The media's own length wins over the audio's: a video may run past its sound. */
const lasting = (d: Doc, seconds: number): Doc => (seconds > (d.transcript.duration ?? 0) ? { ...d, transcript: { ...d.transcript, duration: seconds } } : d);

const TABS = ["montage", "ai", "export"] as const;
type Tab = (typeof TABS)[number];

export function Editor({ id }: { id: string }) {
  const { t, lang } = useLang();
  const docs = useDocs();
  const ready = useDocsReady();
  const held = docs.find((d) => d.id === id);
  const deleted = held ? undefined : deletedElsewhere(id);
  /** The length of the media, longer than what is stored: with a sync, stored with the next change, as opening a file is none. */
  const [measured, setMeasured] = useState(0);
  useEffect(() => showing(id), [id]);
  const doc = useMemo(() => {
    const d = held ?? deleted;
    return d && lasting(d, measured);
  }, [held, deleted, measured]);
  const [file, setFile] = useState<File | null>(() => media.get(id) ?? null);
  const [time, setTime] = useState(0);
  const [tab, setTab] = useState<Tab>("montage");
  const [opened, setOpened] = useState<Set<Tab>>(new Set(["montage"]));
  const openTab = (k: Tab) => {
    setTab(k);
    setOpened((o) => new Set(o).add(k));
  };
  const onTabKey = (e: React.KeyboardEvent) => {
    const i = TABS.indexOf(tab);
    const to = { ArrowRight: (i + 1) % TABS.length, ArrowLeft: (i + TABS.length - 1) % TABS.length, Home: 0, End: TABS.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    openTab(TABS[to]!);
    document.getElementById(`tab-${TABS[to]}`)?.focus();
  };
  const [view, setView] = useState<string>("");
  const [editing, setEditing] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [hasSelection, setHasSelection] = useState(false);
  const [preview, setPreview] = useState(false);
  const history = useRef<{ before: Range[]; after: Range[] }[]>([]);
  const player = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const url = useMemo(() => (file ? URL.createObjectURL(file) : null), [file]);
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);

  // Another file than the one transcribed: its times, and its length, are not this transcript's.
  const mismatch = !!file && !!doc && (file.name !== doc.name || file.size !== doc.size);
  const attach = (f: File | undefined) => {
    if (!f) return;
    media.set(id, f);
    setFile(f);
  };
  // On the store's latest copy, not this render's: several updates may land before the next render.
  const update = useCallback((change: Change) => updateDoc(id, (d) => lasting(change(d), measured)), [id, measured]);

  const transcript = doc?.transcript;
  const segments = transcript?.segments ?? NONE;
  const words = useMemo(() => (transcript ? syncWords(transcript) : NONE), [transcript]);
  const duration = doc?.transcript.duration ?? segments.at(-1)?.end ?? 0;
  const cuts = (doc?.cuts ?? NONE) as Range[];
  const chapters = useMemo(() => [...(doc?.chapters ?? [])].sort((a, b) => a.start - b.start), [doc?.chapters]);
  const translation = view ? doc?.translations?.[view] : undefined;

  // Each segment's words, and whether its text is still theirs.
  const rows = useMemo(() => {
    let w = 0;
    return segments.map((s) => {
      while (w < words.length && words[w]!.start < s.start - 0.005) w++;
      const first = w;
      while (w < words.length && words[w]!.start < s.end - 0.005) w++;
      const own = words.slice(first, w);
      return { first, own, intact: own.length > 0 && joinWords(own.map((x) => x.text)) === s.text.trim() };
    });
  }, [segments, words]);

  const seek = useCallback((s: number) => {
    const p = player.current;
    const clamped = Math.min(Math.max(s, 0), duration);
    if (p) p.currentTime = clamped;
    setTime(clamped);
  }, [duration]);

  // "The last 3 seconds" counts from the real end.
  useEffect(() => {
    const p = player.current;
    if (!p || mismatch) return;
    const onMeta = () => {
      if (!Number.isFinite(p.duration) || p.duration <= duration + 0.05) return;
      if (sync.isSetUp()) setMeasured(p.duration);
      else update((d) => ({ ...d, transcript: { ...d.transcript, duration: p.duration } }));
    };
    p.addEventListener("loadedmetadata", onMeta);
    if (p.readyState >= 1) onMeta();
    return () => p.removeEventListener("loadedmetadata", onMeta);
  }, [url, mismatch, duration, update]);

  // Follow playback: smooth while playing, skipping the cuts in preview.
  useEffect(() => {
    const p = player.current;
    if (!p) return;
    let raf = 0;
    const tick = () => {
      let now = p.currentTime;
      if (preview) {
        const c = cuts.find(([a, b]) => now >= a && now < b - 0.05);
        if (c) {
          p.currentTime = c[1];
          now = c[1];
        }
      }
      setTime(now);
      if (!p.paused) raf = requestAnimationFrame(tick);
    };
    const start = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(tick);
    };
    p.addEventListener("play", start);
    // One loop at a time: another would go on with the box as it was, and nothing would stop it.
    p.addEventListener("seeked", start);
    // Already playing: the change came from the preview box or a new cut, and no "play" will follow.
    if (!p.paused) start();
    return () => {
      cancelAnimationFrame(raf);
      p.removeEventListener("play", start);
      p.removeEventListener("seeked", start);
    };
  }, [url, preview, cuts]);

  // The playing word and segment, marked without re-rendering the list.
  const playingWord = at(words, time);
  const playingSeg = at(segments, time);
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    el.querySelector(".w.now")?.classList.remove("now");
    if (playingWord >= 0) el.querySelector(`[data-w="${playingWord}"]`)?.classList.add("now");
  }, [playingWord]);
  const follow = useRef(true);
  useEffect(() => {
    if (playingSeg < 0 || !follow.current || player.current?.paused) return;
    list.current?.querySelector(`[data-s="${playingSeg}"]`)?.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [playingSeg]);

  // Reads the document's latest cuts, not this render's: two quick clicks must both count.
  const changeCuts = useCallback(
    (next: (old: Range[]) => Range[]) => {
      const before = (getDoc(id)?.cuts ?? []) as Range[];
      const after = cutList(next(before), duration).delete;
      // Nothing new to cut (the same button twice): nothing to undo either.
      if (JSON.stringify(after) === JSON.stringify(before)) return;
      history.current.push({ before, after });
      // Only the difference: a cut that another tab made meanwhile stays.
      update((d) => ({ ...d, cuts: revertCuts((d.cuts ?? []) as Range[], after, before, duration) }));
    },
    [id, duration, update],
  );
  const setCuts = useCallback((ranges: Range[]) => changeCuts(() => ranges), [changeCuts]);
  const addCuts = useCallback((ranges: Range[]) => changeCuts((old) => [...old, ...ranges]), [changeCuts]);
  const undoCut = useCallback(() => {
    const last = history.current.pop();
    // A second click before the button is gone: nothing left to undo, and no cut to lose.
    if (last) update((d) => ({ ...d, cuts: revertCuts((d.cuts ?? []) as Range[], last.before, last.after, duration) }));
  }, [duration, update]);
  const undo = history.current.length ? undoCut : null;

  const save = useCallback(
    (c: Correction) => {
      const attempt = (d: Doc | undefined): Doc | undefined => {
        const done = d ? correct(d, c) : null;
        if (done && "doc" in done) return done.doc;
        keepDraft(id, { ...c, now: done?.now });
        return undefined;
      };
      // Tried again on the stored copy, when another tab wrote that first.
      if (attempt(getDoc(id))) update((d) => attempt(d) ?? d);
    },
    [id, update],
  );

  /** The selected words as a range, or null. */
  const selectionRange = useCallback((): Range | null => {
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !list.current) return null;
    const pick = (n: Node | null) => (n instanceof Element ? n : n?.parentElement)?.closest<HTMLElement>("[data-w],[data-s]") ?? null;
    const a = pick(sel.anchorNode);
    const b = pick(sel.focusNode);
    if (!a || !b || !list.current.contains(a) || !list.current.contains(b)) return null;
    const span = (el: HTMLElement): Range => {
      if (el.dataset.w) {
        const w = words[Number(el.dataset.w)]!;
        return [w.start, w.end];
      }
      const s = segments[Number(el.dataset.s)]!;
      return [s.start, s.end];
    };
    const [x, y] = [span(a), span(b)];
    return [Math.min(x[0], y[0]), Math.max(x[1], y[1])];
  }, [words, segments]);

  useEffect(() => {
    const onSel = () => setHasSelection(selectionRange() !== null);
    document.addEventListener("selectionchange", onSel);
    return () => document.removeEventListener("selectionchange", onSel);
  }, [selectionRange]);

  const cutSelection = () => {
    const r = selectionRange();
    if (!r) return;
    addCuts([r]);
    getSelection()?.removeAllRanges();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest("input, textarea, select, [contenteditable]")) return;
      if ((e.key === "Delete" || e.key === "Backspace") && selectionRange()) {
        e.preventDefault();
        cutSelection();
      } else if ((e.metaKey || e.ctrlKey) && e.key === "z" && undo) {
        e.preventDefault();
        undo();
      } else if (e.key === " " && player.current && !target.closest("button, a, [role=slider]")) {
        e.preventDefault();
        if (player.current.paused) void player.current.play();
        else player.current.pause();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });

  const q = query.trim().toLowerCase();
  const language = transcript?.language;
  // Built once per change, not once per frame: an hour of speech is ten thousand words.
  const tracks = useMemo(() => {
    const chapterAt = (i: number) => chapters.filter((c) => c.start <= segments[i]!.start && (i === 0 || c.start > segments[i - 1]!.start));
    return segments.map((s, i) => {
      const row = rows[i]!;
      const text = translation?.[i] ?? s.text;
      const hidden = q && !text.toLowerCase().includes(q);
      const segCut = inCut(cuts, s.start, s.end);
      return (
        <li key={i} data-s={i} className={`track${i === playingSeg ? " playing" : ""}${segCut ? " cut" : ""}${hidden ? " dim" : ""}`} aria-current={i === playingSeg ? "true" : undefined}>
          {chapterAt(i).map((c) => (
            <h3 key={c.start} className="chapter-head">
              <button type="button" className="time num" onClick={() => seek(c.start)}>
                {clock(c.start)}
              </button>
              {c.title}
            </h3>
          ))}
          <div className="track-row">
            <span className="track-no num" aria-hidden="true">
              {i === playingSeg ? <Icon name="play" size={12} /> : i + 1}
            </span>
            <button type="button" className="time num" onClick={() => seek(s.start)} aria-label={t(`Play from ${clock(s.start)}`, `Lire depuis ${clock(s.start)}`)}>
              {clock(s.start)}
            </button>
            {editing === i ? (
              <TextField
                text={text}
                label={t(`Text of segment ${i + 1}`, `Texte du segment ${i + 1}`)}
                onSave={(value, was) => save({ i, asked: transcript!, into: translation ? view : "", was, value })}
                onClose={() => setEditing(null)}
              />
            ) : (
              <p className="track-text" lang={(translation && view) || language}>
                {!translation && row.intact
                  ? row.own.map((w, k) => {
                      const n = row.first + k;
                      return (
                        <span key={n} data-w={n} className={`w${!segCut && inCut(cuts, w.start, w.end) ? " cut" : ""}${q && w.text.toLowerCase().includes(q) ? " hit" : ""}`} onClick={() => getSelection()?.isCollapsed !== false && seek(w.start)}>
                          {k && !glued(w.text, row.own[k - 1]!.text) ? " " : ""}
                          {w.text}
                        </span>
                      );
                    })
                  : <span data-s={i} onClick={() => getSelection()?.isCollapsed !== false && seek(s.start)}>{text}</span>}
              </p>
            )}
            {isUnsure(s) && editing !== i ? <span className="unsure">{t("unsure", "incertain")}</span> : null}
            <div className="track-actions">
              <button type="button" className="icon-button" onClick={() => setEditing(i)} aria-label={t(`Correct segment ${i + 1}`, `Corriger le segment ${i + 1}`)}>
                <Icon name="edit" size={16} />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-pressed={segCut}
                onClick={() => (segCut ? setCuts(without(cuts, s.start, s.end)) : addCuts([[s.start, s.end]]))}
                aria-label={segCut ? t(`Keep segment ${i + 1}`, `Garder le segment ${i + 1}`) : t(`Cut segment ${i + 1}`, `Couper le segment ${i + 1}`)}
              >
                <Icon name={segCut ? "undo" : "cut"} size={16} />
              </button>
            </div>
          </div>
        </li>
      );
    });
  }, [transcript, segments, rows, translation, q, cuts, chapters, editing, playingSeg, view, language, t, seek, setCuts, addCuts, save]);
  const api: EditorApi | null = useMemo(
    () => (doc ? { doc, words, file, duration, seek, update, addCuts, setCuts, undo, preview, setPreview } : null),
    [doc, words, file, duration, seek, update, addCuts, setCuts, undo, preview],
  );

  if (!doc || !api) {
    // Not read yet is not missing.
    if (!ready) return <div className="page narrow" aria-busy="true" />;
    return (
      <div className="page narrow">
        <h1>{t("Transcript not found", "Transcription introuvable")}</h1>
        <Drafts id={id} />
        <p>
          <a href="#/history">{t("See the history", "Voir l'historique")}</a>
        </p>
      </div>
    );
  }

  const unsure = segments.flatMap((s, i) => (isUnsure(s) ? [i] : []));
  // The next one after where the media is, then back to the first.
  const hearUnsure = () => {
    const i = unsure.find((k) => segments[k]!.start > time + 0.05) ?? unsure[0]!;
    seek(segments[i]!.start);
    list.current?.querySelector(`[data-s="${i}"]`)?.scrollIntoView({ block: "center" });
  };
  const matches = q ? segments.filter((s, i) => (translation?.[i] ?? s.text).toLowerCase().includes(q)).length : 0;
  const isVideo = file ? file.type.startsWith("video/") || /\.(mp4|mov|webm|mkv)$/i.test(file.name) : false;
  const removed = cuts.reduce((n, [a, b]) => n + b - a, 0);

  return (
    <div className="editor">
      <div className="deck">
        <div className={`player${isVideo ? " video" : " audio"}`}>
          {url ? (
            isVideo ? (
              <video ref={player} src={url} controls playsInline preload="metadata" />
            ) : (
              <audio ref={player} src={url} controls preload="metadata" />
            )
          ) : (
            <label className="reattach">
              <span>{t(`Open ${doc.name} again to play it and render edits. Its transcript is kept; the file never was.`, `Rouvrez ${doc.name} pour le lire et exporter le montage. La transcription est conservée, le fichier ne l'a jamais été.`)}</span>
              <input
                type="file"
                accept="audio/*,video/*,.mkv,.mov,.m4a,.opus,.flac"
                onChange={(e) => attach(e.currentTarget.files?.[0])}
              />
            </label>
          )}
        </div>
        {mismatch ? (
          <p className="mismatch note" role="alert">
            <span className="warn">{t("This is not the same file: times may not match.", "Ce n'est pas le même fichier : les temps peuvent ne pas correspondre.")}</span>{" "}
            <button
              type="button"
              className="link"
              onClick={() => {
                media.delete(id);
                setFile(null);
              }}
            >
              {t("Choose another file", "Choisir un autre fichier")}
            </button>
          </p>
        ) : null}
        <Timeline duration={duration} time={time} cuts={cuts} chapters={chapters} onSeek={seek} />
        <p className="deck-meta num">
          {clock(time)} / {clock(duration)}
          {cuts.length ? <> · {t(`${clock(duration - removed)} after cuts`, `${clock(duration - removed)} après coupes`)}</> : null}
        </p>
        <div className="tabs" role="tablist" aria-label={t("Tools", "Outils")} onKeyDown={onTabKey}>
          {(
            [
              ["montage", t("Edit", "Montage")],
              ["ai", t("AI", "IA")],
              ["export", t("Export", "Exporter")],
            ] as const
          ).map(([k, label]) => (
            <button key={k} type="button" role="tab" id={`tab-${k}`} aria-selected={tab === k} aria-controls={`panel-${k}`} tabIndex={tab === k ? 0 : -1} onClick={() => openTab(k)}>
              {label}
            </button>
          ))}
        </div>
        {/* A panel left aside stays: an export or a translation under way keeps its progress and its Stop button. */}
        {TABS.filter((k) => k === tab || opened.has(k)).map((k) => (
          <div key={k} className="panel" role="tabpanel" id={`panel-${k}`} aria-labelledby={`tab-${k}`} hidden={k !== tab}>
            {k === "montage" ? <MontagePanel api={api} /> : null}
            {k === "ai" ? (
              <Suspense fallback={null}>
                <AiPanel api={api} onShow={setView} />
              </Suspense>
            ) : null}
            {k === "export" ? <Exports api={api} /> : null}
          </div>
        ))}
      </div>

      <section className="sheet" aria-labelledby="doc-title">
        <header className="sheet-head">
          <h1 id="doc-title">{doc.name}</h1>
          <p className="sheet-meta num">
            {clock(duration)}
            {doc.transcript.language ? ` · ${languageLabel(doc.transcript.language, lang)}` : ""} · {doc.engine} · {segments.length} {t("segments", "segments")}
          </p>
          <div role="status">
            {deleted ? (
              <p className="note">
                <span className="warn">{t("This transcript was deleted on another device, or in another tab. It is only on this page now.", "Cette transcription a été supprimée sur un autre appareil, ou dans un autre onglet. Elle n'est plus que sur cette page.")}</span>{" "}
                <button type="button" className="link" onClick={() => update((d) => d)}>
                  {t("Keep it", "La garder")}
                </button>
              </p>
            ) : null}
          </div>
          <Drafts id={id} onSave={save} />
          {unsure.length ? (
            <p className="unsure-note note">
              <span className="warn">
                {unsure.length === 1
                  ? t("The model was not sure of 1 segment, marked “unsure”.", "Le modèle n'était pas sûr d'un segment, marqué « incertain ».")
                  : t(`The model was not sure of ${unsure.length} segments, marked “unsure”.`, `Le modèle n'était pas sûr de ${unsure.length} segments, marqués « incertain ».`)}
              </span>{" "}
              {t("It may have written words nobody said: listen, then correct.", "Il a pu écrire des mots que personne n'a dits : écoutez, puis corrigez.")}{" "}
              <button type="button" className="link" onClick={hearUnsure}>
                {unsure.length === 1 ? t("Go to it", "Y aller") : t("Go to the next one", "Aller au suivant")}
              </button>
            </p>
          ) : null}
          <Retranscribe doc={doc} file={file} update={update} />
        </header>
        {doc.summary ? (
          <div className="liner-notes">
            <h2>{t("Summary", "Résumé")}</h2>
            {doc.summary.split(/\n+/).map((p, i) => (
              <p key={i}>{inline(p.replace(/^\s*[-*]\s+/, "– "))}</p>
            ))}
          </div>
        ) : null}
        <div className="sheet-tools">
          <label className="search">
            <Icon name="search" size={16} />
            <span className="visually-hidden">{t("Search the transcript", "Chercher dans la transcription")}</span>
            <input type="search" value={query} placeholder={t("Search", "Chercher")} onChange={(e) => setQuery(e.currentTarget.value)} />
          </label>
          {q ? <span className="num note">{t(`${matches} segment(s)`, `${matches} segment(s)`)}</span> : null}
          {Object.keys(doc.translations ?? {}).length ? (
            <label className="field inline">
              <span>{t("Text", "Texte")}</span>
              <select value={view} onChange={(e) => setView(e.currentTarget.value)}>
                <option value="">{t("Original", "Original")}</option>
                {Object.keys(doc.translations ?? {}).map((l) => (
                  <option key={l} value={l}>
                    {languageLabel(l, lang)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <button type="button" className="secondary small" disabled={!hasSelection} onPointerDown={(e) => e.preventDefault()} onClick={cutSelection} title={t("Select words in the transcript, then cut them (Delete key)", "Sélectionnez des mots, puis coupez-les (touche Suppr)")}>
            <Icon name="cut" size={16} /> {t("Cut selection", "Couper la sélection")}
          </button>
        </div>

        {segments.length ? (
          <ol className="tracklist" ref={list} onMouseEnter={() => (follow.current = false)} onMouseLeave={() => (follow.current = true)}>
            {tracks}
          </ol>
        ) : (
          <p className="empty">{t("No speech was found in this file.", "Aucune parole n'a été trouvée dans ce fichier.")}</p>
        )}
      </section>
    </div>
  );
}
