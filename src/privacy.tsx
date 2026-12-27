import { useLang } from "./i18n.ts";

export function Privacy() {
  const { t, lang } = useLang();
  return (
    <article className="page prose">
      <h1>{t("What stays here", "Ce qui reste ici")}</h1>
      <p>{t("verbatim runs in this tab. Your video or audio is decoded and transcribed by a speech model running on your device (WebGPU or WebAssembly). Unless you choose your own AI provider to transcribe it, the file is not uploaded. It is never stored: only the transcript, its corrections and its cuts are kept, in this browser's storage, until you delete them.", "verbatim tourne dans cet onglet. Votre vidéo ou votre audio est décodé et transcrit par un modèle de parole qui tourne sur votre appareil (WebGPU ou WebAssembly). Sauf si vous choisissez votre propre fournisseur d'IA pour le transcrire, le fichier n'est pas envoyé. Il n'est jamais enregistré : seuls la transcription, ses corrections et ses coupes sont gardées, dans le stockage de ce navigateur, jusqu'à ce que vous les supprimiez.")}</p>
      <h2>{t("What goes out, and when", "Ce qui sort, et quand")}</h2>
      <ul>
        <li>{t("The speech model, downloaded once from Hugging Face the first time you use it (80 MB to 1.6 GB), then served from the browser's cache.", "Le modèle de parole, téléchargé une fois depuis Hugging Face à la première utilisation (80 Mo à 1,6 Go), puis servi par le cache du navigateur.")}</li>
        <li>{t("Only if you set up an AI provider and ask for a summary, chapters, a translation, a cleanup or an edit it must interpret: the transcript's text, sent to that provider with your key. The media stays here.", "Seulement si vous configurez un fournisseur d'IA et demandez un résumé, des chapitres, une traduction, un nettoyage ou un montage à interpréter : le texte de la transcription, envoyé à ce fournisseur avec votre clé. Le média reste ici.")}</li>
        <li>{t("Only if you pick “Your AI provider” as the engine: the file itself, sent to that provider for transcription. The page asks for each file before it sends anything, even when the choice was made another day.", "Seulement si vous choisissez « Votre fournisseur d'IA » comme moteur : le fichier lui-même, envoyé à ce fournisseur pour la transcription. La page demande pour chaque fichier avant d'envoyer quoi que ce soit, même si le choix date d'un autre jour.")}</li>
        <li>{t("Only if you set up a storage of your own on the History page: your transcripts, encrypted here first, sent to that storage. The media is not in them.", "Seulement si vous configurez votre propre stockage dans la page Historique : vos transcriptions, d'abord chiffrées ici, envoyées à ce stockage. Le média n'y est pas.")}</li>
      </ul>
      <p>{t("Nothing else: no account, no analytics, no tracking. The page's Content Security Policy only allows the speech models and the AI providers. Your own storage is reached by a separate page (localkeep.html), loaded only once you set it up, which only gets what is already encrypted. The build fails if the code mentions any other destination.", "Rien d'autre : pas de compte, pas de mesure d'audience, pas de pistage. La politique de sécurité du contenu de la page n'autorise que les modèles de parole et les fournisseurs d'IA. Votre propre stockage est joint par une page à part (localkeep.html), chargée seulement une fois que vous l'avez configuré, qui ne reçoit que ce qui est déjà chiffré. La compilation échoue si le code mentionne une autre destination.")}</p>
      <p>{t("Your API key, like the credentials of your storage, is encrypted in this browser under a key the page itself cannot read out.", "Votre clé d'API, comme les identifiants de votre stockage, est chiffrée dans ce navigateur sous une clé que la page elle-même ne peut pas extraire.")}</p>
      <p>
        <a href="https://github.com/maxgfr/verbatim">{t("Source code", "Code source")}</a> · <a href={lang === "fr" ? "./about/fr/" : "./about/"}>{t("About verbatim", "À propos de verbatim")}</a>
      </p>
    </article>
  );
}
