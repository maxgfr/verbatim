// A copy on a storage of the user's own: localkeep's panel, in verbatim's colours (styles.css).
// Nothing of it is loaded before it is asked for.

import { useEffect, useRef, useState } from "react";
import { useLang } from "./i18n.ts";
import { sync } from "./sync/switch.ts";

export function SyncPanel({ theme }: { theme: "system" | "light" | "dark" }) {
  const { t, lang } = useLang();
  const [open, setOpen] = useState(sync.isSetUp);
  const [failed, setFailed] = useState(false);
  const [panel, setPanel] = useState<Element | null>(null);
  /** What this device cannot read, and that the storage does not get. */
  const [leftOut, setLeftOut] = useState(0);
  const parent = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    let unmount = () => {};
    sync.load().then(
      ({ countDamaged, keep, mountPanel }) => {
        if (!live || !parent.current) return;
        const remove = mountPanel(parent.current, keep, { heading: 3 });
        const leave = keep.subscribe(({ syncing, target }) => {
          if (!syncing) setLeftOut(target ? countDamaged() : 0);
        });
        setPanel(parent.current.lastElementChild);
        unmount = () => {
          remove();
          leave();
        };
      },
      () => {
        if (!live) return;
        setFailed(true);
        setOpen(false);
      },
    );
    return () => {
      live = false;
      unmount();
    };
  }, [open]);

  // Changed in place: what is typed in the panel stays.
  useEffect(() => {
    panel?.setAttribute("lang", lang);
    if (theme === "system") panel?.removeAttribute("theme");
    else panel?.setAttribute("theme", theme);
  }, [panel, lang, theme]);

  return (
    <section className="sync" aria-labelledby="sync-title">
      <h2 id="sync-title">{t("Keep a copy", "Garder une copie")}</h2>
      <p>
        {t(
          "Your transcripts, with their corrections and cuts, can also be kept on a storage of your own: GitHub, GitLab, Codeberg, S3, WebDAV, or a folder of yours, synced by Google Drive or iCloud for example. They are encrypted here first, and your other devices can share them. It is off until you set it up.",
          "Vos transcriptions, avec leurs corrections et leurs coupes, peuvent aussi être gardées sur votre propre stockage : GitHub, GitLab, Codeberg, S3, WebDAV, ou un dossier à vous, synchronisé par Google Drive ou iCloud par exemple. Elles sont d'abord chiffrées ici, et vos autres appareils peuvent les partager. C'est désactivé tant que vous ne le configurez pas.",
        )}
      </p>
      <p className="note">
        {t(
          "The media files are not in this copy, nor are your AI provider and its key. To play a transcript on another device, open its file there.",
          "Les fichiers média ne sont pas dans cette copie, ni votre fournisseur d'IA et sa clé. Pour lire une transcription sur un autre appareil, ouvrez-y son fichier.",
        )}
      </p>
      {open ? null : (
        <button
          type="button"
          className="secondary"
          onClick={() => {
            setFailed(false);
            setOpen(true);
          }}
        >
          {t("Set up your storage", "Configurer votre stockage")}
        </button>
      )}
      {failed ? (
        <p className="error-text" role="alert">
          {t("This part of verbatim could not be loaded. Check the connection, or reload the page.", "Cette partie de verbatim n'a pas pu être chargée. Vérifiez la connexion, ou rechargez la page.")}
        </p>
      ) : null}
      {leftOut ? (
        <p className="error-text" role="status">
          {leftOut === 1
            ? t("1 transcript of this device could not be read, and is left out: another version of verbatim may have saved it.", "1 transcription de cet appareil n'a pas pu être lue, et n'est pas copiée : une autre version de verbatim l'a peut-être enregistrée.")
            : t(`${leftOut} transcripts of this device could not be read, and are left out: another version of verbatim may have saved them.`, `${leftOut} transcriptions de cet appareil n'ont pas pu être lues, et ne sont pas copiées : une autre version de verbatim les a peut-être enregistrées.`)}
        </p>
      ) : null}
      <div ref={parent} />
    </section>
  );
}
