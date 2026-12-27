// Every transcript kept on this device, newest first.

import { useEffect, useState } from "react";
import { dropDrafts } from "./drafts.tsx";
import { type Deleted, deleteDocs, isBlocked, restoreDocs, useDocs, useDocsReady } from "./engine/store.ts";
import { clock } from "./engine/time.ts";
import { dateTime, languageLabel, useLang } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { sync } from "./sync/switch.ts";
import { SyncPanel } from "./sync-panel.tsx";

export function History({ theme }: { theme: "system" | "light" | "dark" }) {
  const { t, lang } = useLang();
  const docs = useDocs();
  const ready = useDocsReady();
  const [gone, setGone] = useState<Deleted | null>(null);
  const remove = async (ids: string[]) => setGone(await deleteDocs(ids));
  const [asking, setAsking] = useState(false);
  /** Whether the storage has the last changes: what is deleted here is only there then. */
  const [sending, setSending] = useState<"on" | "done" | "failed">("on");
  // Again when they change meanwhile: nothing is deleted that was not sent.
  useEffect(() => {
    if (!asking) return;
    let isLast = true;
    setSending("on");
    void sync
      .load()
      .then(
        async ({ keep }) => (await keep.sync()).status === "done" && !keep.state.skipped.length,
        () => false,
      )
      .then((isSent) => isLast && setSending(isSent ? "done" : "failed"));
    return () => void (isLast = false);
  }, [asking, docs]);
  const [refused, setRefused] = useState(false);
  const [forgotten, setForgotten] = useState(0);
  /** What the sync keeps here of the transcripts, and its keys, go first, whether it is on or not. */
  const removeAll = async () => {
    setAsking(false);
    setRefused(false);
    const isSetUp = sync.isSetUp();
    try {
      await sync.forget();
    } catch {
      // Where nothing can be stored, there is nothing to forget.
      if (isSetUp || !(await isBlocked())) {
        setRefused(true);
        return;
      }
    }
    setForgotten((n) => n + 1);
    dropDrafts();
    await remove(docs.map((d) => d.id));
  };
  return (
    <div className="page">
      <div className="page-head">
        <h1>{t("History", "Historique")}</h1>
        <p className="note">{t("Transcripts stay in this browser, unless you set up a storage of your own below. The media files are never stored.", "Les transcriptions restent dans ce navigateur, sauf si vous configurez votre propre stockage ci-dessous. Les fichiers média ne sont jamais enregistrés.")}</p>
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
        {refused ? <p className="error-text">{t("Nothing was deleted: the browser refused to erase what is kept here for your storage. Reload the page, then try again.", "Rien n'a été supprimé : le navigateur a refusé d'effacer ce qui est gardé ici pour votre stockage. Rechargez la page, puis réessayez.")}</p> : null}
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
          {asking ? (
            <div className="proposal" role="group" aria-labelledby="erase-all">
              <p id="erase-all">
                {t(
                  "Every transcript goes from this browser, and so does its link to your storage. The copy there stays, and your other devices keep theirs. Only the setup code opens that copy again: copy it below first, if you have not.",
                  "Toutes les transcriptions partent de ce navigateur, ainsi que son lien avec votre stockage. La copie qui s'y trouve reste, et vos autres appareils gardent les leurs. Seul le code de configuration rouvre cette copie : copiez-le d'abord ci-dessous, si ce n'est pas fait.",
                )}
              </p>
              <p role="status" className={sending === "failed" ? "error-text" : "note"}>
                {sending === "on"
                  ? t("Sending your last changes there…", "Envoi de vos dernières modifications là-bas…")
                  : sending === "done"
                    ? t("The copy there has your last changes.", "La copie qui s'y trouve a vos dernières modifications.")
                    : t("Your last changes could not all be sent: the copy there may not have them.", "Vos dernières modifications n'ont pas toutes pu être envoyées : la copie qui s'y trouve ne les a peut-être pas.")}
              </p>
              <div className="row">
                <button type="button" className="secondary" disabled={sending === "on"} onClick={() => void removeAll()}>
                  {t("Delete them all here", "Tout supprimer ici")}
                </button>
                <button type="button" className="link" onClick={() => setAsking(false)}>
                  {t("Cancel", "Annuler")}
                </button>
              </div>
            </div>
          ) : (
            <button type="button" className="link danger" onClick={() => (sync.isSetUp() ? setAsking(true) : void removeAll())}>
              {t("Delete every transcript", "Supprimer toutes les transcriptions")}
            </button>
          )}
        </>
      ) : (
        <div className="empty">
          <p>{t("Nothing transcribed yet.", "Rien de transcrit pour l'instant.")}</p>
          <a className="button primary" href="#/">
            {t("Transcribe a file", "Transcrire un fichier")}
          </a>
        </div>
      )}
      <SyncPanel key={forgotten} theme={theme} />
    </div>
  );
}
