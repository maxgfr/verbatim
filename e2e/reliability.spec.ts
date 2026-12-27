import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import { ALL_FORMATS, BufferSource, Input } from "mediabunny";
import { asksBeforeLeaving, fixture, seedDoc } from "./helpers.ts";

// What a user can lose: a correction, a transcript, the match between a file and its text, or
// between the sound and the picture of an edit. No speech model runs here: worker.js is a stub
// that says how long the sound it got is and when it starts.

test.use({ serviceWorkers: "block" });

const STUB = `
onmessage = async ({ data: { samples } }) => {
  const seconds = samples.length / 16000;
  let first = 0;
  while (first < samples.length && Math.abs(samples[first]) < 0.01) first++;
  postMessage({ type: "ready", device: "stub" });
  await new Promise((r) => setTimeout(r, 1200));
  const at = first / 16000;
  const piece = { text: "Sound of " + seconds.toFixed(0) + " s.", start: at, end: Math.max(at + 0.1, seconds) };
  postMessage({ type: "partial", segments: [piece], upTo: seconds, duration: seconds });
  postMessage({ type: "done", transcript: { text: piece.text, language: "en", duration: seconds, segments: [piece], words: [], wordTimings: "none" } });
};`;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("verbatim-lang", "en"));
  await page.route("**/worker.js", (r) => r.fulfill({ contentType: "text/javascript", body: STUB }));
});

/** A tone of `seconds`, as a WAV file. */
function wav(name: string, seconds: number) {
  const rate = 16_000;
  const data = Buffer.alloc(rate * seconds * 2);
  for (let i = 0; i < rate * seconds; i++) data.writeInt16LE(Math.round(9000 * Math.sin(i / 6)), i * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return { name, mimeType: "audio/wav", buffer: Buffer.concat([head, data]) };
}

async function openSeeded(page: Page) {
  await page.goto("./");
  const id = await seedDoc(page);
  await page.goto(`./#/t/${id}`);
  await expect(page.locator(".tracklist .track")).toHaveCount(6);
  return id;
}

const pick = (page: Page) => page.locator(".sleeve input[type=file]");
const row = (page: Page, i: number) => page.locator(`li[data-s="${i}"]`);

async function saved(page: Page, button: string | RegExp) {
  const [d] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), page.getByRole("button", { name: button, exact: typeof button === "string" }).click()]);
  return readFile(await d.path());
}

async function reload(page: Page) {
  await expect.poll(() => asksBeforeLeaving(page), "every change on the disk").toBe(false);
  await page.reload();
}

async function exported(page: Page) {
  await page.getByRole("tab", { name: "Export" }).click();
  return saved(page, "JSON");
}

async function importCuts(page: Page, ranges: [number, number][]) {
  await page.locator(".handoff input[type=file]").setInputFiles({ name: "cuts.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ delete: ranges })) });
}

test("a correction is kept by leaving the field, given up by Escape, and survives a reload and the edit", async ({ page }) => {
  await openSeeded(page);
  await page.getByRole("button", { name: "Correct segment 3" }).click({ force: true });
  await page.getByLabel("Text of segment 3").fill("Aujourd'hui nous allons discuter du prix des logiciels libres.");
  // A click elsewhere, as on a phone without an Enter key in reach.
  await page.getByRole("heading", { name: "talk.mp4" }).click();
  await expect(row(page, 2)).toContainText("discuter du prix des logiciels libres");
  await page.getByRole("button", { name: "Correct segment 4" }).click({ force: true });
  await page.getByLabel("Text of segment 4").fill("not this");
  await page.getByLabel("Text of segment 4").press("Escape");
  await expect(row(page, 3)).toContainText("Le premier point est simple.");

  await reload(page);
  await expect(row(page, 2)).toContainText("discuter du prix des logiciels libres");
  // A corrected segment still plays and cuts word by word.
  await expect(row(page, 2).locator(".w")).toHaveCount(9);
  await page.getByRole("button", { name: "Cut segment 1" }).click({ force: true });
  const srt = (await saved(page, "Subtitles of the edit")).toString();
  expect(srt).toContain("Aujourd'hui nous allons discuter du prix des logiciels libres.");
  expect(srt).not.toContain("parler");
});

test("files added while one is transcribed get their turn, and each its own text", async ({ page }) => {
  await page.goto("./");
  await pick(page).setInputFiles(wav("two.wav", 2));
  await expect(page.locator(".job.running")).toContainText("Transcribing");
  await pick(page).setInputFiles(wav("four.wav", 4));
  // Reading something else meanwhile neither stops the queue nor hides it.
  await page.getByRole("link", { name: "Privacy" }).click();
  await page.locator(".bar nav a").first().click();
  await expect(page.locator(".job")).toHaveCount(2);
  await pick(page).setInputFiles(wav("six.wav", 6));
  await expect(page.locator(".job:not(.done)")).toHaveCount(0);
  await page.getByRole("link", { name: "History" }).click();
  for (const [name, text] of [
    ["two.wav", "Sound of 2 s."],
    ["four.wav", "Sound of 4 s."],
    ["six.wav", "Sound of 6 s."],
  ] as const) {
    await page.getByRole("link", { name }).click();
    await expect(page.locator(".tracklist")).toContainText(text);
    await page.goBack();
  }
});

test("a transcript the storage refuses is still there to read and export", async ({ page }) => {
  await page.addInitScript(() => {
    IDBObjectStore.prototype.put = () => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    };
  });
  await page.goto("./");
  await pick(page).setInputFiles(wav("full.wav", 3));
  await expect(page.locator(".tracklist")).toContainText("Sound of 3 s.");
  await expect(page.getByRole("alert")).toContainText("Storage for this site is full");
});

test("sound that starts after the picture keeps its place on the timeline", async ({ page }) => {
  await page.goto("./");
  await pick(page).setInputFiles(fixture("late-sound.mp4"));
  await expect(page.locator(".tracklist")).toContainText("Sound of 2 s.");
  // The tone starts at 2 s in the file; decoding alone puts it at 0.
  const json = JSON.parse((await exported(page)).toString());
  expect(Math.abs(json.transcript.segments[0].start - 2)).toBeLessThan(0.1);
});

test("a correction made in one tab is not undone by the other", async ({ page, context }) => {
  const id = await openSeeded(page);
  const other = await context.newPage();
  await other.goto(`./#/t/${id}`);
  await expect(row(other, 0)).toContainText("Bonjour");
  await page.getByRole("button", { name: "Correct segment 1" }).click({ force: true });
  await page.getByLabel("Text of segment 1").fill("Bonsoir et bienvenue.");
  await page.getByLabel("Text of segment 1").press("Enter");
  await expect(row(other, 0)).toContainText("Bonsoir");
  await other.getByRole("button", { name: "Cut segment 6" }).click({ force: true });
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(1);
  await reload(page);
  await expect(row(page, 0)).toContainText("Bonsoir");
});

test("an edit keeps the picture upright and the sound in step after many cuts", async ({ page }) => {
  // The fixture, filmed upright: a quarter turn in the video track's header, as phones write it.
  const file = await readFile(fixture("talk.mp4"));
  const header = file.indexOf("tkhd");
  const matrix = header + 4 + (file[header + 4] === 1 ? 52 : 40);
  for (const [i, v] of [0, 0x10000, 0, -0x10000, 0, 0, 360 << 16, 0, 0x40000000].entries()) file.writeInt32BE(v, matrix + i * 4);
  const turned = await new Input({ source: new BufferSource(file), formats: ALL_FORMATS }).getPrimaryVideoTrack();
  expect(await turned!.getRotation()).toBe(90);

  await openSeeded(page);
  await page.locator(".reattach input[type=file]").setInputFiles({ name: "talk.mp4", mimeType: "video/mp4", buffer: file });
  await expect(page.locator(".deck-meta")).toContainText("0:14");
  // Forty cuts of 0.1 s, as removing hesitations and pauses makes.
  await importCuts(page, Array.from({ length: 40 }, (_, i) => [0.2 + i * 0.27, 0.3 + i * 0.27]));
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(40);
  const out = new Input({ source: new BufferSource(await saved(page, "Export the edited file")), formats: ALL_FORMATS });
  const video = (await out.getPrimaryVideoTrack())!;
  expect(await video.getRotation()).toBe(90);
  expect(await video.computeDuration()).toBeGreaterThan(9.8);
  const sound = (await (await out.getPrimaryAudioTrack())!.computeDuration()) - (12.07 - 4);
  expect(Math.abs(sound), `sound late by ${sound.toFixed(2)} s`).toBeLessThan(0.1);
});

test("another file than the one transcribed is said to be, and leaves the transcript alone", async ({ page }) => {
  await openSeeded(page);
  await page.locator(".reattach input[type=file]").setInputFiles(wav("other.wav", 20));
  await expect(page.getByRole("alert")).toContainText("This is not the same file");
  await expect(page.locator(".sheet-meta")).toContainText("0:12");
  await page.getByRole("button", { name: "Choose another file" }).click();
  await page.locator(".reattach input[type=file]").setInputFiles(fixture("talk.mp4"));
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.locator(".sheet-meta")).toContainText("0:14");
});

test("keeping one segment again leaves its neighbours cut", async ({ page }) => {
  await openSeeded(page);
  await importCuts(page, [[0, 6.4]]);
  await expect(page.locator(".track.cut")).toHaveCount(4);
  await page.getByRole("button", { name: "Keep segment 3" }).click({ force: true });
  await expect(page.locator(".track.cut")).toHaveCount(3);
  await expect(row(page, 2)).not.toHaveClass(/cut/);
});

test("a new transcription can be taken back, corrections included", async ({ page }) => {
  await openSeeded(page);
  await page.getByRole("button", { name: "Correct segment 1" }).click({ force: true });
  await page.getByLabel("Text of segment 1").fill("Bonsoir.");
  await page.getByLabel("Text of segment 1").press("Enter");
  await page.locator(".reattach input[type=file]").setInputFiles(fixture("talk.mp4"));
  await page.locator(".retranscribe summary").click();
  await page.getByRole("button", { name: /^Transcribe with/ }).click();
  await expect(page.locator(".tracklist .track")).toHaveCount(1);
  await page.getByRole("button", { name: "Go back to the text before" }).click();
  await expect(page.locator(".tracklist .track")).toHaveCount(6);
  await expect(row(page, 0)).toContainText("Bonsoir.");
});

test("a deleted transcript can be taken back", async ({ page }) => {
  await openSeeded(page);
  await page.getByRole("link", { name: "History" }).click();
  await page.getByRole("button", { name: "Delete every transcript" }).click();
  await expect(page.getByText("Nothing transcribed yet.")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator(".history li")).toHaveCount(1);
  await reload(page);
  await expect(page.locator(".history li")).toHaveCount(1);
});

test("the editor's tools are reached with the keyboard", async ({ page }) => {
  await openSeeded(page);
  await page.getByRole("tab", { name: "Edit" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "AI" })).toBeFocused();
  await page.keyboard.press("End");
  await expect(page.getByRole("button", { name: "SRT", exact: true })).toBeVisible();
});

test("two quick clicks on Undo take back one cut each, never more", async ({ page }) => {
  await openSeeded(page);
  await importCuts(page, [[0, 1]]);
  await reload(page);
  await page.getByRole("button", { name: "Cut segment 6" }).click({ force: true });
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(2);
  await page.locator(".cut-list-head button").evaluate((b: HTMLButtonElement) => (b.click(), b.click()));
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(1);
  await reload(page);
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(1);
});

test("a transcript the browser refuses to delete is not said to be deleted", async ({ page }) => {
  await openSeeded(page);
  await page.evaluate(() => {
    IDBObjectStore.prototype.delete = () => {
      throw new DOMException("Blocked", "UnknownError");
    };
  });
  await page.getByRole("link", { name: "History" }).click();
  await page.getByRole("button", { name: "Delete every transcript" }).click();
  await expect(page.getByText(/^The browser refused to delete/)).toBeVisible();
  await expect(page.locator(".history li")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
});

test("a change made by an earlier version of the page, in another tab, is taken on coming back", async ({ page, context }) => {
  const id = await openSeeded(page);
  const other = await context.newPage();
  await other.goto("./#/privacy");
  // As that version wrote: straight to the storage, telling no one.
  await other.evaluate(
    (id) =>
      new Promise<void>((done) => {
        indexedDB.open("verbatim", 1).onsuccess = (e) => {
          const store = (e.target as IDBOpenDBRequest).result.transaction("docs", "readwrite").objectStore("docs");
          store.get(id).onsuccess = (got) => {
            const doc = (got.target as IDBRequest).result;
            doc.transcript.segments[0].text = "Changed elsewhere.";
            doc.updatedAt = Date.now() + 1000;
            store.put(doc).onsuccess = () => done();
          };
        };
      }),
    id,
  );
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(row(page, 0)).toContainText("Changed elsewhere.");
});

test("a browser that blocks site data still opens the page and transcribes", async ({ page }) => {
  await page.addInitScript(() => {
    for (const name of ["indexedDB", "localStorage", "sessionStorage"])
      Object.defineProperty(window, name, {
        get() {
          throw new DOMException("The operation is insecure.", "SecurityError");
        },
      });
  });
  await page.goto("./");
  await pick(page).setInputFiles(wav("private.wav", 3));
  await expect(page.locator(".tracklist")).toContainText("Sound of 3 s.");
  await page.getByRole("link", { name: "History" }).click();
  await page.getByRole("button", { name: "Delete every transcript" }).click();
  await expect(page.getByText("Nothing transcribed yet.")).toBeVisible();
});

test("a browser without file handling opens the page and transcribes", async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, "launchQueue");
    Reflect.deleteProperty(Window.prototype, "launchQueue");
  });
  await page.goto("./");
  expect(await page.evaluate(() => "launchQueue" in window)).toBe(false);
  await pick(page).setInputFiles(wav("firefox.wav", 3));
  await expect(page.locator(".tracklist")).toContainText("Sound of 3 s.");
});

test("a correction still being typed is kept when the tab closes", async ({ page }) => {
  await openSeeded(page);
  await page.getByRole("button", { name: "Correct segment 1" }).click({ force: true });
  await page.getByLabel("Text of segment 1").fill("Bonsoir.");
  // The browser asks, which leaves the change the time to reach the disk.
  expect(await asksBeforeLeaving(page)).toBe(true);
  await reload(page);
  await expect(row(page, 0)).toContainText("Bonsoir.");
});

test("a recording opened from the system is not sent to the provider chosen another day", async ({ page }) => {
  const sent: string[] = [];
  await page.route("https://api.openai.com/**", (r) => {
    sent.push(r.request().url());
    return r.fulfill({ json: { text: "From the provider.", language: "english", duration: 2, words: ["From", "the", "provider."].map((word, i) => ({ word, start: i * 0.5, end: i * 0.5 + 0.4 })) } });
  });
  await page.addInitScript(() => {
    localStorage.setItem("verbatim-engine", "cloud");
    // The installed app's file handling: what the system opens goes to the consumer.
    Object.defineProperty(window, "launchQueue", { configurable: true, value: { setConsumer: (fn: unknown) => Object.assign(window, { opened: fn }) } });
  });
  await page.goto("./#/ai");
  await page.locator(".fields select").first().selectOption({ label: "OpenAI" });
  await page.locator("input[type=password]").fill("test-key-not-real");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toContainText("Saved.");
  await page.goto("./#/");
  const sound = wav("meeting.wav", 2).buffer.toString("base64");
  const open = () =>
    page.evaluate((sound) => {
      const bytes = Uint8Array.from(atob(sound), (c) => c.charCodeAt(0));
      const file = new File([bytes], "meeting.wav", { type: "audio/wav" });
      (window as unknown as { opened: (p: unknown) => void }).opened({ files: [{ getFile: () => Promise.resolve(file) }] });
    }, sound);

  await open();
  await page.waitForTimeout(1500);
  expect(sent).toEqual([]);
  await expect(page.getByRole("alert")).toContainText("Send this file to your AI provider?");
  await expect(page.locator(".sleeve")).not.toContainText("never leaves your device");
  // Said no: it is transcribed here.
  await page.getByRole("button", { name: "Transcribe on this device" }).click();
  await expect(page.locator(".tracklist")).toContainText("Sound of 2 s.");
  expect(sent).toEqual([]);

  // Said yes: it goes.
  await page.goto("./#/");
  await open();
  await page.getByRole("button", { name: "Send the file" }).click();
  await expect(page.locator(".tracklist")).toContainText("From the provider.");
  expect(sent).toHaveLength(1);
});

test("the cuts are skipped when the box is ticked while it plays", async ({ page }) => {
  await page.goto("./");
  await pick(page).setInputFiles(wav("long.wav", 12));
  await expect(page.locator(".tracklist")).toContainText("Sound of 12 s.");
  await importCuts(page, [[3, 10]]);
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(1);
  const player = page.locator("audio, video");
  await player.evaluate((p: HTMLMediaElement) => {
    p.muted = true;
    return p.play();
  });
  await page.getByLabel("Play without the cuts").check();
  // Played through, the cut would take seven seconds.
  await expect.poll(() => player.evaluate((p: HTMLMediaElement) => p.currentTime), { timeout: 6000 }).toBeGreaterThan(9.9);
});

async function correct(page: Page, segment: number, text: string) {
  await page.getByRole("button", { name: `Correct segment ${segment}` }).click({ force: true });
  await page.getByLabel(`Text of segment ${segment}`).fill(text);
  await page.getByLabel(`Text of segment ${segment}`).press("Enter");
}

/** From now on this page's storage refuses these operations; the other tabs' goes on. */
const refuse = (page: Page, ...operations: ("put" | "delete")[]) =>
  page.evaluate((operations) => {
    for (const name of operations)
      IDBObjectStore.prototype[name] = () => {
        throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      };
  }, operations);

test("a correction in one tab and a cut in the other, before either hears of it, are both kept", async ({ page, context }) => {
  // Without the channel between the tabs, neither ever hears of the other's change.
  await context.addInitScript(() => void Reflect.deleteProperty(window, "BroadcastChannel"));
  const id = await openSeeded(page);
  const other = await context.newPage();
  await other.goto(`./#/t/${id}`);
  await expect(row(other, 0)).toContainText("Bonjour");
  await correct(page, 1, "Bonsoir et bienvenue.");
  await expect.poll(() => asksBeforeLeaving(page)).toBe(false);
  await other.getByRole("button", { name: "Cut segment 6" }).click({ force: true });
  await expect(row(other, 0)).toContainText("Bonsoir");
  // The other way round, and a cut on each side.
  await page.getByRole("button", { name: "Cut segment 3" }).click({ force: true });
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(2);
  await reload(page);
  await expect(row(page, 0)).toContainText("Bonsoir");
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(2);
});

test("a correction the storage refused outlives a change made in another tab", async ({ page, context }) => {
  const id = await openSeeded(page);
  const other = await context.newPage();
  await other.goto(`./#/t/${id}`);
  await expect(row(other, 0)).toContainText("Bonjour");
  await page.evaluate(() => Object.assign(window, { put: IDBObjectStore.prototype.put }));
  await refuse(page, "put");
  await correct(page, 1, "Bonsoir et bienvenue.");
  await expect(page.getByRole("alert")).toContainText("Storage for this site is full");
  await other.getByRole("button", { name: "Cut segment 6" }).click({ force: true });
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(1);
  await expect(row(page, 0)).toContainText("Bonsoir");
  // Room again: the next change takes the refused one with it.
  await page.evaluate(() => void (IDBObjectStore.prototype.put = (window as unknown as { put: IDBObjectStore["put"] }).put));
  await page.getByRole("button", { name: "Cut segment 3" }).click({ force: true });
  await expect(page.getByRole("alert")).toHaveCount(0);
  await reload(page);
  await expect(row(page, 0)).toContainText("Bonsoir");
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(2);
});

test("a stored transcript is not said to be deleted because its last correction was refused", async ({ page }) => {
  await openSeeded(page);
  await refuse(page, "put", "delete");
  await correct(page, 1, "Bonsoir et bienvenue.");
  await expect(page.getByRole("alert")).toContainText("Storage for this site is full");
  await page.getByRole("link", { name: "History" }).click();
  await page.getByRole("button", { name: "Delete every transcript" }).click();
  await expect(page.getByText(/^The browser refused to delete/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
  // The correction is still there to export.
  await page.getByRole("link", { name: "talk.mp4", exact: true }).click();
  await expect(row(page, 0)).toContainText("Bonsoir");
});

/** As another tab does it: the file transcribed again, each segment at the same time, and what came from the old text gone. */
const transcribedAgain = (page: Page, id: string) =>
  page.evaluate(
    (id) =>
      new Promise<void>((done) => {
        indexedDB.open("verbatim", 1).onsuccess = (e) => {
          const t = (e.target as IDBOpenDBRequest).result.transaction("docs", "readwrite");
          t.oncomplete = () => {
            new BroadcastChannel("verbatim-docs").postMessage(id);
            done();
          };
          const store = t.objectStore("docs");
          store.get(id).onsuccess = (got) => {
            const { translations: _, ...doc } = (got.target as IDBRequest).result;
            const segments = doc.transcript.segments.map((s: object, i: number) => ({ ...s, text: `Heard anew ${i}.` }));
            store.put({ ...doc, updatedAt: Date.now() + 1000, transcript: { ...doc.transcript, text: "Heard anew.", segments, words: [] } });
          };
        };
      }),
    id,
  );

test("a field left open does not put the old text back on a new transcription", async ({ page }) => {
  const id = await openSeeded(page);
  await page.getByRole("button", { name: "Correct segment 1" }).click({ force: true });
  await transcribedAgain(page, id);
  await expect(row(page, 1)).toContainText("Heard anew 1.");
  await page.getByLabel("Text of segment 1").press("Enter");
  await expect(row(page, 0)).toContainText("Heard anew 0.");
});

test("a corrected translation never replaces the text of a new transcription", async ({ page }) => {
  const id = await openSeeded(page);
  await page.evaluate(
    (id) =>
      new Promise<void>((done) => {
        indexedDB.open("verbatim", 1).onsuccess = (e) => {
          const store = (e.target as IDBOpenDBRequest).result.transaction("docs", "readwrite").objectStore("docs");
          store.get(id).onsuccess = (got) => {
            const doc = (got.target as IDBRequest).result;
            store.put({ ...doc, updatedAt: Date.now() + 500, translations: { en: ["Hello.", "Um.", "Today.", "First.", "Second.", "Thanks."] } }).onsuccess = () => done();
          };
        };
      }),
    id,
  );
  await reload(page);
  await page.locator(".sheet-tools select").selectOption("en");
  await page.getByRole("button", { name: "Correct segment 1" }).click({ force: true });
  await page.getByLabel("Text of segment 1").fill("Good evening.");
  await transcribedAgain(page, id);
  await expect(row(page, 1)).toContainText("Heard anew 1.");
  await page.getByLabel("Text of segment 1").press("Enter");
  await expect(row(page, 0)).toContainText("Heard anew 0.");
});

test("a correction being typed is kept by the browser's Back button", async ({ page }) => {
  await openSeeded(page);
  await page.getByRole("link", { name: "History" }).click();
  await page.getByRole("link", { name: "talk.mp4", exact: true }).click();
  await page.getByRole("button", { name: "Correct segment 1" }).click({ force: true });
  await page.getByLabel("Text of segment 1").fill("Bonsoir.");
  await page.goBack();
  await page.getByRole("link", { name: "talk.mp4", exact: true }).click();
  await expect(row(page, 0)).toContainText("Bonsoir.");
});

test("the cuts are played once the box is unticked, even after moving in the media", async ({ page }) => {
  await page.goto("./");
  await pick(page).setInputFiles(wav("long.wav", 30));
  await expect(page.locator(".tracklist")).toContainText("Sound of 30 s.");
  await importCuts(page, [[1, 10], [12, 28]]);
  await page.getByLabel("Play without the cuts").check();
  const player = page.locator("audio, video");
  await player.evaluate((p: HTMLMediaElement) => {
    p.muted = true;
    return p.play();
  });
  const time = () => player.evaluate((p: HTMLMediaElement) => p.currentTime);
  await expect.poll(time).toBeGreaterThan(10);
  await page.getByLabel("Play without the cuts").uncheck();
  await page.waitForTimeout(3000);
  expect(await time()).toBeLessThan(20);
});

test("files agreed to be sent to one provider wait again when another one is set up", async ({ page }) => {
  const sent: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const heard = { text: "From the provider.", language: "english", duration: 2, words: ["From", "the", "provider."].map((word, i) => ({ word, start: i * 0.5, end: i * 0.5 + 0.4 })) };
  await page.route("https://api.openai.com/**", async (r) => {
    sent.push("OpenAI");
    await held;
    await r.fulfill({ json: heard });
  });
  await page.route("https://api.groq.com/**", (r) => {
    sent.push("Groq");
    return r.fulfill({ json: heard });
  });
  await page.addInitScript(() => localStorage.setItem("verbatim-engine", "cloud"));
  const use = async (provider: string) => {
    await page.goto("./#/ai");
    await page.locator(".fields select").first().selectOption({ label: provider });
    await page.locator("input[type=password]").fill("test-key-not-real");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status")).toContainText("Saved.");
    await page.goto("./#/");
  };
  await use("OpenAI");
  await pick(page).setInputFiles([wav("one.wav", 2), wav("two.wav", 2)]);
  await page.getByRole("button", { name: "Send the 2 files" }).click();
  await expect.poll(() => sent).toEqual(["OpenAI"]);
  await use("Groq");
  release();
  await expect(page.getByRole("alert")).toContainText("Send this file to your AI provider?");
  expect(sent).toEqual(["OpenAI"]);
  await page.getByRole("button", { name: "Send the file" }).click();
  await expect(page.locator(".job.done")).toHaveCount(2);
  expect(sent).toEqual(["OpenAI", "Groq"]);
});
