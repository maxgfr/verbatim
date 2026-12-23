// Every transcript kept on this device, newest first.

import { useState } from "react";
import { type Deleted, deleteDocs, restoreDocs, useDocs, useDocsReady } from "./engine/store.ts";
import { clock } from "./engine/time.ts";
import { dateTime, languageLabel, useLang } from "./i18n.ts";
import { Icon } from "./icons.tsx";

export function History() {
  const { t, lang } = useLang();
  const docs = useDocs();
  const ready = useDocsReady();
  const [gone, setGone] = useState<Deleted | null>(null);
  const remove = async (ids: string[]) => setGone(await deleteDocs(ids));
  return (
    <div className="page">
      <div className="page-head">
        <h1>{t("History", "Historique")}</h1>
        <p className="note">{t("Transcripts stay in this browser. The media files are never stored.", "Les transcriptions restent dans ce navigateur. Les fichiers média ne sont jamais enregistrés.")}</p>
      </div>
      <div role="status">
        {gone?.docs.length ? (
          <p className="undo row">
            {gone.docs.length === 1 ? t(`${gone.docs[0]!.name} deleted.`, `${gone.docs[0]!.name} supprimé.`) : t(`${gone.docs.length} transcripts deleted.`, `${gone.docs.length} transcriptions supprimées.`)}
            <button
              type="button"
              className="link"
              onClick={() => {
                setGone(null);
                void restoreDocs(gone);
              }}
            >
              {t("Undo", "Annuler")}
            </button>
          </p>
        ) : null}
        {gone?.incomplete ? <p className="error-text">{t("The browser refused to delete the transcripts still listed below.", "Le navigateur a refusé de supprimer les transcriptions encore listées ci-dessous.")}</p> : null}
      </div>
      {!ready ? null : docs.length ? (
        <>
          <ol className="history">
            {docs.map((d, i) => (
              <li key={d.id}>
                <span className="track-no num" aria-hidden="true">
                  {i + 1}
                </span>
                <a href={`#/t/${d.id}`} className="history-name">
                  {d.name}
                </a>
                <span className="num note">
                  {clock(d.transcript.duration ?? 0)}
                  {d.transcript.language ? ` · ${languageLabel(d.transcript.language, lang)}` : ""} · {d.engine}
                  {d.cuts?.length ? ` · ${t(`${d.cuts.length} cut(s)`, `${d.cuts.length} coupe(s)`)}` : ""}
                </span>
                <span className="num note">{dateTime(d.updatedAt, lang)}</span>
                <button type="button" className="icon-button" onClick={() => void remove([d.id])} aria-label={t(`Delete ${d.name}`, `Supprimer ${d.name}`)}>
                  <Icon name="trash" size={16} />
                </button>
              </li>
            ))}
          </ol>
          <button type="button" className="link danger" onClick={() => void remove(docs.map((d) => d.id))}>
            {t("Delete every transcript", "Supprimer toutes les transcriptions")}
          </button>
        </>
      ) : (
        <div className="empty">
          <p>{t("Nothing transcribed yet.", "Rien de transcrit pour l'instant.")}</p>
          <a className="button primary" href="#/">
            {t("Transcribe a file", "Transcrire un fichier")}
          </a>
        </div>
      )}
    </div>
  );
}
