// Not the right text (a language guessed wrong, a weaker model)? Transcribe
// the same file again with the language named, watching it come in. The cuts
// are kept (they are times); what was made from the old text goes with it, and
// both can be taken back.

import { useRef, useState } from "react";
import { textOf } from "./engine/corrections.ts";
import { engineLabel, LANGUAGES, resolveEngine } from "./engine/engines.ts";
import { type Stage, transcribeFile } from "./engine/run.ts";
import { getDoc, sameText, updateLive } from "./engine/store.ts";
import { clock } from "./engine/time.ts";
import type { Doc } from "./engine/types.ts";
import { languageLabel, useLang } from "./i18n.ts";
import { sync } from "./sync/switch.ts";

const EMPTY = { summary: undefined, chapters: undefined, translations: undefined, cleanup: undefined };

export function Retranscribe({ doc, file, update }: { doc: Doc; file: File | null; update: (fn: (d: Doc) => Doc) => void }) {
  const { t, lang } = useLang();
  const [language, setLanguage] = useState(() => doc.transcript.language ?? (lang === "fr" ? "fr" : "en"));
  const [stage, setStage] = useState<Stage | null>(null);
  const [error, setError] = useState("");
  const abort = useRef<AbortController | null>(null);
  const engine = resolveEngine("auto", language);

  async function run() {
    if (!file) return;
    setError("");
    setStage({ stage: "decode" });
    abort.current = new AbortController();
    try {
      const fresh = await transcribeFile(file, engine, language, setStage, abort.current.signal);
      // With a sync, another device may have done it too: the text before it, and its corrections, would go.
      const now = getDoc(doc.id);
      if (sync.isSetUp() && now && !sameText(now, doc)) {
        setError(t("The file was transcribed again meanwhile, on another device or in another tab: that text was left in place.", "Le fichier a été retranscrit entre-temps, sur un autre appareil ou dans un autre onglet : ce texte est resté en place."));
        return;
      }
      const done = updateLive(doc.id, (d) => ({
        ...d,
        ...EMPTY,
        engine: fresh.engine,
        transcript: { ...fresh.transcript, duration: Math.max(fresh.transcript.duration ?? 0, d.transcript.duration ?? 0) },
        previous: textOf(d),
      }));
      if (!done) setError(t("The transcript was deleted meanwhile: nothing was kept.", "La transcription a été supprimée entre-temps : rien n'a été gardé."));
    } catch (e) {
      if ((e as Error).message !== "cancelled") setError((e as Error).message);
    } finally {
      setStage(null);
    }
  }

  const live = stage?.stage === "transcribe" ? stage.live : [];
  const ratio = stage?.stage === "transcribe" ? stage.ratio : stage?.stage === "download" ? stage.ratio : null;

  return (
    <>
    {doc.previous && !stage ? (
      <p className="note">
        <button type="button" className="link" onClick={() => update((d) => (d.previous ? { ...d, ...EMPTY, ...d.previous, previous: textOf(d) } : d))}>
          {t("Go back to the text before the last transcription", "Revenir au texte d'avant la dernière transcription")}
        </button>
      </p>
    ) : null}
    <details className="retranscribe">
      <summary>{t("Not the right text? Transcribe again", "Pas le bon texte ? Retranscrire")}</summary>
      {file ? (
        <div className="retranscribe-body">
          <div className="row">
            <label className="field inline">
              <span>{t("Spoken language", "Langue parlée")}</span>
              <select value={language} disabled={!!stage} onChange={(e) => setLanguage(e.currentTarget.value)}>
                {LANGUAGES.map((code) => (
                  <option key={code} value={code}>
                    {code === "auto" ? t("Detect", "Détecter") : languageLabel(code, lang)}
                  </option>
                ))}
              </select>
            </label>
            {stage ? (
              <button type="button" className="link" onClick={() => abort.current?.abort()}>
                {t("Cancel", "Annuler")}
              </button>
            ) : (
              <button type="button" className="secondary small" onClick={() => void run()}>
                {t(`Transcribe with ${engineLabel(engine)}`, `Transcrire avec ${engineLabel(engine)}`)}
              </button>
            )}
          </div>
          <p className="note">{t("Cuts are kept; the old text goes, with its corrections, summary, chapters and translations. You can go back to it.", "Les coupes sont gardées ; l'ancien texte s'en va, avec ses corrections, son résumé, ses chapitres et ses traductions. Vous pourrez y revenir.")}</p>
          {stage ? (
            <div className="meter" role="progressbar" aria-label={t("Transcription", "Transcription")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={ratio === null ? undefined : Math.round(ratio * 100)}>
              <span style={ratio === null ? undefined : { inlineSize: `${ratio * 100}%` }} className={ratio === null ? "indeterminate" : undefined} />
            </div>
          ) : null}
          {live.length ? (
            <ol className="live" aria-label={t("Transcript so far", "Transcription en cours")}>
              {live.slice(-5).map((s) => (
                <li key={s.start}>
                  <span className="num">{clock(s.start)}</span> {s.text}
                </li>
              ))}
            </ol>
          ) : null}
          {error ? <p className="error-text">{error}</p> : null}
        </div>
      ) : (
        <p className="note">{t("Open the file again above to transcribe it again.", "Rouvrez le fichier ci-dessus pour le retranscrire.")}</p>
      )}
    </details>
    </>
  );
}
