// Summary, chapters, translation and cleanup with the user's own model. Only
// the transcript's text is sent; the panel says so and names the provider.

import { useLlmSettings } from "llm-connect/react";
import { useEffect, useRef, useState } from "react";
import { llm, loadLlm } from "./ai/byok.ts";
import type { EditorApi } from "./editor.tsx";
import { newLines, replaceTexts } from "./engine/corrections.ts";
import { type Change, getDoc, ofSameText, sameText, updateLive } from "./engine/store.ts";
import type { Doc } from "./engine/types.ts";
import { languageLabel, useLang } from "./i18n.ts";

const TARGETS = ["en", "fr", "de", "es", "it", "pt", "nl", "pl", "uk", "ja", "zh", "ar"];

export function AiPanel({ api, onShow }: { api: EditorApi; onShow: (lang: string) => void }) {
  const { t, lang } = useLang();
  const s = useLlmSettings(llm);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState("");
  const [target, setTarget] = useState<string>(lang === "fr" && api.doc.transcript.language !== "en" ? "en" : lang);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => {
    void loadLlm();
  }, []);

  const saved = s.saved;
  if (!saved) {
    return (
      <div className="ai-panel">
        <p>{t("Summary, chapters, translation and cleanup use an AI provider you choose, with your own key, or a model on your machine (Ollama, LM Studio).", "Résumé, chapitres, traduction et nettoyage passent par le fournisseur d'IA de votre choix, avec votre clé, ou un modèle sur votre machine (Ollama, LM Studio).")}</p>
        <a className="button secondary" href="#/ai">
          {t("Set up a provider", "Configurer un fournisseur")}
        </a>
      </div>
    );
  }

  async function run(kind: string, job: (signal: AbortSignal) => Promise<void>) {
    abort.current = new AbortController();
    setBusy(kind);
    setProgress(0);
    setStatus("");
    try {
      await job(abort.current.signal);
    } catch (e) {
      if ((e as Error).name !== "AbortError") setStatus((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  /** Keep what the model made of `asked`, unless the file was transcribed again while it worked. */
  function keep(asked: Doc, change: Change, made?: "summary" | "chapters") {
    const now = getDoc(asked.id);
    if (now && !sameText(now, asked)) {
      throw new Error(t("The file was transcribed again meanwhile, and this was made from the old text: it was not kept.", "Le fichier a été retranscrit entre-temps, et ceci venait de l'ancien texte : rien n'a été gardé."));
    }
    if (now && made && JSON.stringify(now[made]) !== JSON.stringify(asked[made])) {
      throw new Error(t("Another one came meanwhile, from another device or tab: it was left in place. Ask again to replace it.", "Un autre est arrivé entre-temps, d'un autre appareil ou onglet : il est resté en place. Redemandez pour le remplacer."));
    }
    if (!updateLive(asked.id, ofSameText(asked, change))) {
      throw new Error(t("The transcript was deleted meanwhile: nothing was kept.", "La transcription a été supprimée entre-temps : rien n'a été gardé."));
    }
  }

  const ai = () => import("./ai/byok.ts");
  const custom = !!saved.customEndpoint;
  const provider = custom ? saved.customEndpoint : (saved.providerName ?? saved.providerId);
  const modelName = custom ? saved.customModel : saved.model;

  return (
    <div className="ai-panel">
      <p className="note">
        {t(`The transcript's text goes to ${provider} (${modelName}). The media stays here.`, `Le texte de la transcription part chez ${provider} (${modelName}). Le média reste ici.`)}
      </p>
      <div className="ai-actions">
        <button
          type="button"
          className="secondary"
          disabled={!!busy}
          onClick={() =>
            void run("summary", async (signal) => {
              const summary = await (await ai()).summarize(api.doc, lang, signal);
              keep(api.doc, (d) => ({ ...d, summary }), "summary");
            })
          }
        >
          {busy === "summary" ? t("Summarizing…", "Résumé…") : api.doc.summary ? t("Summarize again", "Refaire le résumé") : t("Summarize", "Résumer")}
        </button>
        <button
          type="button"
          className="secondary"
          disabled={!!busy}
          onClick={() =>
            void run("chapters", async (signal) => {
              const chapters = await (await ai()).chapters(api.doc, lang, signal);
              keep(api.doc, (d) => ({ ...d, chapters }), "chapters");
            })
          }
        >
          {busy === "chapters" ? t("Finding chapters…", "Chapitrage…") : t("Chapters", "Chapitres")}
        </button>
        <button
          type="button"
          className="secondary"
          disabled={!!busy}
          onClick={() =>
            void run("cleanup", async (signal) => {
              const before = api.doc.transcript.segments.map((x) => x.text);
              const after = await (await ai()).cleanUp(api.doc, setProgress, signal);
              keep(api.doc, (d) => ({ ...replaceTexts(d, before, after), cleanup: { before, after } }));
            })
          }
        >
          {busy === "cleanup" ? t(`Cleaning up… ${Math.round(progress * 100)} %`, `Nettoyage… ${Math.round(progress * 100)} %`) : t("Clean up the text", "Nettoyer le texte")}
        </button>
        {api.doc.cleanup && !busy ? (
          <button
            type="button"
            className="link"
            onClick={() => {
              api.update((d) => (d.cleanup ? { ...replaceTexts(d, d.cleanup.after, d.cleanup.before), cleanup: undefined } : d));
            }}
          >
            {t("Undo the cleanup", "Annuler le nettoyage")}
          </button>
        ) : null}
      </div>
      <div className="row">
        <label className="field inline">
          <span>{t("Translate into", "Traduire en")}</span>
          <select value={target} onChange={(e) => setTarget(e.currentTarget.value)}>
            {TARGETS.map((l) => (
              <option key={l} value={l}>
                {languageLabel(l, lang)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="secondary"
          disabled={!!busy || target === api.doc.transcript.language}
          onClick={() =>
            void run("translate", async (signal) => {
              const lines = await (await ai()).translate(api.doc, target, setProgress, signal);
              keep(api.doc, (d) => ({ ...d, translations: { ...d.translations, [target]: newLines(api.doc.translations?.[target], d.translations?.[target], lines) } }));
              onShow(target);
            })
          }
        >
          {busy === "translate" ? t(`Translating… ${Math.round(progress * 100)} %`, `Traduction… ${Math.round(progress * 100)} %`) : t("Translate", "Traduire")}
        </button>
      </div>
      {busy ? (
        <button type="button" className="link" onClick={() => abort.current?.abort()}>
          {t("Stop", "Arrêter")}
        </button>
      ) : null}
      <p className="note" role="status">
        {status}
      </p>
    </div>
  );
}
