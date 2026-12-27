# verbatim

**Transcribe and edit video and audio on your own device.** Drop a file, get a transcript timed to the word, read it along the media, correct it, cut by time, by words or in plain language, and take away text, subtitles or the edited video. The media is not uploaded, unless you ask your own AI provider to transcribe it; the text leaves only for the AI provider or the storage you set up yourself.

→ [verbatim.maxgfr.fr](https://verbatim.maxgfr.fr/) · works offline · English and French · CLI: `brew install maxgfr/tap/verbatim`

[![CI](https://github.com/maxgfr/verbatim/actions/workflows/ci.yml/badge.svg)](https://github.com/maxgfr/verbatim/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/maxgfr/verbatim)](https://github.com/maxgfr/verbatim/releases)

[![Demo: in the transcript of a short talk, a wrong sentence is selected and deleted, long pauses go, and the shorter video is saved](docs/demo.webp)](https://verbatim.maxgfr.fr/)

## Why

Transcription services want your recording on their servers, and editing a talk usually means a timeline editor and an afternoon. verbatim runs NVIDIA's Parakeet (or Whisper) in the browser tab, shows the transcript as the thing you edit, and renders the cut video on the device. The same engine ships as a command-line tool for scripts and agents.

## In the browser

1. Drop a video or audio file. The page says which model will run and what it downloads, once (Parakeet TDT 0.6B v3, about 670 MB; Canary 215 MB; Whisper from 80 MB, or 210 MB with WebGPU, to 1.6 GB). Name the spoken language when you know it: English, French, German and Spanish then go to Canary, which is told the language, where Parakeet would guess it.
2. The transcript opens next to the media. The playing word is underlined; click any word to hear it. Correct a segment in place. A segment the model itself was not sure of is marked “unsure”: on a short or unclear clip it can write a sentence nobody said. Its text stays, for you to check by ear.
3. Cut: select words and press Delete, use a segment's scissors, remove hesitations or long pauses, or say it in any language (“supprime de 15:39 à 15:43 et les 5:42 dernières minutes”, “remove the part about pricing”) to your own AI model, whose plan is shown before it applies.
4. Play without the cuts, then export the edited file (MP4 or M4A, rendered with WebCodecs in the page), its subtitles, or the cut list and the matching `verbatim cut` command.

Exports: TXT (with or without times), SRT, VTT, Markdown, JSON, CSV, or all of them in a zip, in the original language or a translation.

| | |
|---|---|
| **Speech models** | Parakeet TDT 0.6B v3 (25 European languages, found by the model, exact word timings), Canary 180M Flash (EN, FR, DE, ES, smaller), Whisper base / small / large v3 turbo (WebGPU). Through [llm-connect](https://github.com/maxgfr/llm-models/tree/main/packages/llm-connect), on WebGPU or WebAssembly |
| **Editing** | Cuts by selection, by segment, hesitations, pauses, phrases said, or said in any language to your AI model; undo; preview without the cuts; frame-exact render in the page |
| **Optional AI, your key** | Summary, timestamped chapters, translation of every segment, cleanup, and edits described by content (“cut the part about pricing”), with OpenAI, Anthropic, Google, Mistral, Groq, OpenRouter, xAI or a model on your machine (Ollama, LM Studio, Jan). Cloud transcription too, when you pick it |
| **History** | Transcripts, corrections and cuts stay in this browser, unless you set up [a storage of your own](#your-own-storage-optional); the media is never stored |

## On the command line

```bash
brew install maxgfr/tap/verbatim        # pulls ffmpeg; macOS on Apple silicon, Linux x64 and arm64

verbatim info talk.mp4                                   # duration and streams, JSON
verbatim transcribe talk.mp4 --lang fr -o talk.srt       # or -f txt,vtt,md,json,csv -o out/
verbatim segments talk.mp4 --lang fr --grep pricing      # numbered, timed segments
verbatim cut talk.mp4 --delete 15:39-15:43 --delete-last 5:42 -o short.mp4 --dry-run
verbatim cut talk.mp4 --segments 41-47 --fillers --silences 1.5 --lang fr -o clean.mp4 --subtitles
verbatim plan talk.mp4 --fillers -o cuts.json && verbatim cut talk.mp4 --cuts cuts.json -o clean.mp4 --json

verbatim concat "Day A" "Day B" -o all.mp4 --chapters chapters.txt --subtitles --lang fr   # folders or files, a chapter each
verbatim chapters all.mp4 --check                        # 0:00 Title lines, and YouTube's rules
verbatim split all.mp4 --by-chapters --fast -o parts/    # or --at 1:30,4:00
verbatim frame all.mp4 --by-chapters -o thumbs/ --width 1280   # or --at 1:30 -o cover.jpg
verbatim loudness talk.mp4 -o louder.mp4                 # measure; with -o, bring to -14 LUFS (--target)
verbatim transcribe "Day A" --lang fr -f srt -o subs/    # every file of a folder
verbatim completions zsh                                 # bash, fish, powershell, elvish too
```

The CLI takes options, never sentences: ranges, first/last durations, transcript segments, phrases,
hesitations (with your own word list for any language), pauses, saved cut lists, plus cut shaping
(`--expand`, `--merge-gap`, `--min-cut`) and encoding (`--codec h264|h265`, `--crf`, `--preset`,
`--audio-bitrate`, `--no-audio`, `--fast`). It runs the same Parakeet and Canary exports as the site
through ONNX Runtime (downloaded once, pinned by revision and SHA-256; `--lang fr|de|es` uses Canary,
told the language, since Parakeet can mistake accented speech for English) and cuts with ffmpeg.
`verbatim --help` for everything. After Canary, the segments the model was not sure of are listed on
stderr, marked by `verbatim segments`, and carry their `confidence` (0 to 1) in the JSON; Parakeet's
runtime does not give it on the command line.

### Agent skill

```bash
npx skills add maxgfr/verbatim
```

Your agent (Claude Code, Codex, Cursor…) understands what you ask, in any language, reads the transcript when the request is about content, turns it into `verbatim` options, shows the plan, then applies it. `verbatim skill` prints the copy that matches the installed version.

## Privacy

The media is decoded and transcribed in the page, or on your machine with the CLI, and not uploaded. The only requests the site can make: the speech model from Hugging Face (once), and, only if you set one up and ask for something, your AI provider, which receives the transcript's text. The one exception is the “Your AI provider” engine: it sends the media itself to that provider, and the page asks before each upload, even when the engine was chosen another day. The page's Content Security Policy allows nothing else, and CI fails the build if the bundle names any other host (`bun run check:network`). API keys are encrypted in the browser under a non-extractable key.

If you set up a storage of your own, your transcripts go there too, encrypted first. The page's policy stays the same: a page of its own (`localkeep.html`, in a hidden frame that is not loaded before that) makes these requests, and is only given what is already encrypted and the storage's credentials.

## Your own storage (optional)

"Keep a copy", at the foot of the History page, keeps your transcripts on a storage of your own (GitHub, GitLab, Codeberg, S3, WebDAV, or a folder of yours, synced by Google Drive or iCloud for example), with [localkeep](https://github.com/maxgfr/localkeep), and shares them between your devices. It is off until you set it up: nothing of it is loaded before you open its panel, and nothing is sent before you connect.

- **Kept there:** each transcript with its corrections, cuts, summary, chapters, translations, and the text a new transcription replaced. **Not kept:** the media, your AI provider and its key, the speech models, and the choices of engine, language and theme.
- A transcript changed on two devices keeps both changes. When both changed the same thing, the most recent shows and the other can be put back from the panel. A file transcribed again on one device while another corrects it keeps the new text; the corrections are in the one you can go back to.
- A transcript deleted on one device goes from the others. One that is open then stays on screen and says so: change it, or press "Keep it", to store it again. What a sync, an import or a restore replaces or deletes stays in this browser as a safety copy, also once disconnected.
- "Delete every transcript" also forgets the storage, its key and the safety copies on this device; it first tries to send your last changes, and says if it could not. The copy there stays; only the setup code opens it again.
- The setup code connects another device, and is all it takes to read the copy: keep it like a password. For a folder, it holds the key alone: choose the folder there too.
- The panel also saves a backup file, with a passphrase if you want one. Importing it adds what is missing here and takes what is more recent in it, or replaces everything here; what other devices added meanwhile stays. It says when it leaves out a transcript it cannot read, and a file this version cannot read whole is refused.

## Develop

```bash
bun install
bun run dev          # builds the Rust engine to WebAssembly, then serves http://localhost:4317/
bun run test         # TypeScript tests (with the real WebAssembly engine)
bun run e2e          # Playwright: cut, render, export, no request elsewhere
cargo test --workspace
cargo run -p verbatim-cli -- --help
```

| Path | |
|---|---|
| `crates/edl` | The engine: cut lists, option values (ranges, durations), fillers, silences, transcript remapping, every export format, the site's AI plan prompt and parser |
| `crates/wasm` | The engine for the page (wasm-bindgen) |
| `crates/cli` | `verbatim`: Parakeet and Canary (ONNX Runtime), ffmpeg |
| `src/` | The site (React 19, Bun build, no framework CSS); the speech models run in `src/worker.ts` |
| `skills/verbatim` | The agent skill |

Releases follow Conventional Commits: CI green on `main` → semantic-release tags and drafts the release, the CLI is built for macOS on Apple silicon and Linux (x64, arm64), attested and attached, the release is published once every file is there, and the Homebrew tap updates from the release.

## License

MIT. Parakeet TDT 0.6B v3 and Canary are NVIDIA's (CC BY 4.0); Whisper is OpenAI's (MIT); the ONNX exports are istupakov's and onnx-community's. Hanken Grotesk is under the SIL Open Font License.
