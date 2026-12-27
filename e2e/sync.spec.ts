// The transcripts on a storage of the user's own (localkeep, on a GitHub repository in memory):
// nothing is lost, nothing is asked of the network while it is off, and nothing readable leaves the
// device. The page's policy does not change: its own CSP violations are looked for all along.
import { readFileSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { connectGithub, copySetupCode, dumpStorage, enterSetupCode, eraseBrowserData, expectConnected, type FakeGithub, fakeGithub, panel, requestsOutside, serveGithub, syncNow } from "./fake-github.ts";
import { asksBeforeLeaving, fixture, siteURL, watch } from "./helpers.ts";

interface Row {
  id: string;
  name: string;
  updatedAt: number;
  transcript: { segments: { text: string }[] };
  cuts?: [number, number][];
  previous?: unknown;
}
/**
 * What the version before this one stored, written by its own build: a talk of six segments, one
 * corrected, one cut, one the model was not sure of; and a memo, corrected then transcribed again.
 */
const BEFORE = JSON.parse(readFileSync(fixture("storage-before-sync.json"), "utf8")) as { docs: [Row, Row]; localStorage: Record<string, string> };
const [MEMO, TALK] = BEFORE.docs;
const FILE = "localkeep/verbatim.lk";

// A service worker hides the requests from the fake.
test.use({ serviceWorkers: "block" });

let github: FakeGithub;
test.beforeEach(async ({ context }) => {
  github = fakeGithub();
  await serveGithub(context, github);
});

/** Stores documents as they are, then opens the page. */
async function store(page: Page, docs: unknown[], local: Record<string, string> = BEFORE.localStorage) {
  await page.goto("./robots.txt");
  await page.evaluate(
    async ({ docs, local }) => {
      for (const [key, value] of Object.entries(local)) localStorage.setItem(key, value);
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("verbatim", 1);
        req.onupgradeneeded = () => req.result.createObjectStore("docs", { keyPath: "id" });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const tx = db.transaction("docs", "readwrite");
      for (const d of docs) tx.objectStore("docs").put(d);
      await new Promise((resolve) => (tx.oncomplete = resolve));
      db.close();
    },
    { docs, local },
  );
  await page.goto("./");
}
const openBefore = (page: Page) => store(page, BEFORE.docs);

const stored = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<Row[]>((resolve) => {
        indexedDB.open("verbatim").onsuccess = (e) => {
          const db = (e.target as IDBOpenDBRequest).result;
          const all = db.transaction("docs").objectStore("docs").getAll();
          all.onsuccess = () => {
            db.close();
            resolve(all.result);
          };
        };
      }),
  );
const talkOf = async (page: Page) => (await stored(page)).find((d) => d.id === TALK.id);

const go = (page: Page, hash: string) => page.evaluate((to) => void (location.hash = to), hash);
const row = (page: Page, i: number) => page.locator(`li[data-s="${i}"]`);
const field = (page: Page, segment: number) => page.getByLabel(`Text of segment ${segment}`);
async function openTalk(page: Page) {
  await go(page, `#/t/${TALK.id}`);
  await expect(page.locator(".tracklist .track")).toHaveCount(6);
}
async function type(page: Page, segment: number, text: string) {
  await page.getByRole("button", { name: `Correct segment ${segment}` }).click({ force: true });
  await field(page, segment).fill(text);
}
async function correct(page: Page, segment: number, text: string) {
  await type(page, segment, text);
  await field(page, segment).press("Enter");
  await expect(row(page, segment - 1)).toContainText(text);
}

/** Transcribed again, as the page does it: another text, whose first segment starts at the same time. */
const hearAnew = (page: Page) =>
  page.evaluate(
    (id) =>
      new Promise<void>((done) => {
        indexedDB.open("verbatim").onsuccess = (e) => {
          const tx = (e.target as IDBOpenDBRequest).result.transaction("docs", "readwrite");
          tx.objectStore("docs").get(id).onsuccess = (got) => {
            const { engine, transcript, ...doc } = (got.target as IDBRequest).result;
            const segments = transcript.segments.map((s: object, i: number) => ({ ...s, text: `Heard anew ${i}.` }));
            tx.objectStore("docs").put({ ...doc, updatedAt: Date.now(), engine: "Canary", transcript: { ...transcript, text: "Heard anew.", segments, words: [] }, previous: { engine, transcript } });
          };
          tx.oncomplete = () => done();
        };
      }),
    TALK.id,
  );

async function openPanel(page: Page) {
  await go(page, "#/history");
  const open = page.getByRole("button", { name: "Set up your storage" });
  await expect(open.or(panel(page))).toBeVisible();
  if (await open.isVisible()) await open.click();
  await expect(panel(page)).toBeVisible();
}
/** Reads a backup file made on `page`; the panel is open. */
async function exportFile(page: Page): Promise<string> {
  await openPanel(page);
  if (!(await panel(page).getByRole("button", { name: "Export" }).first().isVisible())) await panel(page).getByText("Backup file").first().click();
  const download = page.waitForEvent("download");
  await panel(page).getByRole("button", { name: "Export" }).first().click();
  return (await download).path();
}
async function replaceAll(page: Page, file: string) {
  await openPanel(page);
  if (!(await panel(page).getByLabel("Replace everything").isVisible())) await panel(page).getByText("Backup file").first().click();
  await panel(page).locator("input[type=file]").setInputFiles(file);
  await panel(page).getByLabel("Replace everything").check();
  await panel(page).getByRole("button", { name: "Import the file" }).click();
  await panel(page).getByRole("button", { name: "Replace everything" }).click();
}
async function sync(page: Page) {
  await openPanel(page);
  await syncNow(page);
  await expect(panel(page).getByRole("alert")).toBeEmpty();
}
async function connect(page: Page): Promise<string> {
  await openPanel(page);
  await connectGithub(page);
  await expectConnected(page);
  return copySetupCode(page);
}
/** Another browser that reaches the same storage. */
async function secondDevice(browser: Browser, code: string, prepare?: (page: Page) => unknown) {
  const context = await browser.newContext({ baseURL: siteURL, serviceWorkers: "block" });
  await serveGithub(context, github);
  const phone = await context.newPage();
  if (prepare) await prepare(phone);
  else await phone.goto("./");
  await openPanel(phone);
  await enterSetupCode(phone, code);
  await expectConnected(phone);
  return phone;
}

test("off, nothing is asked of the network nor loaded", async ({ page, context }) => {
  const w = await watch(page);
  const outside = requestsOutside(context, siteURL);
  await openBefore(page);
  const loaded: string[] = [];
  context.on("request", (request) => loaded.push(request.url()));
  await openTalk(page);
  await correct(page, 1, "Bonsoir.");
  await go(page, "#/history");
  await expect(page.getByText("It is off until you set it up.")).toBeVisible();
  await page.getByRole("button", { name: "Delete memo.wav" }).click();
  await page.getByRole("button", { name: "Undo" }).click();
  await page.getByRole("button", { name: "Delete every transcript" }).click();
  await expect(page.getByText("2 transcripts deleted.")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator(".history li")).toHaveCount(2);
  expect(loaded.filter((url) => !url.includes("/fonts/"))).toEqual([]);
  const databases = await page.evaluate(() => indexedDB.databases());
  expect(databases.map(({ name }) => name)).not.toContain("localkeep:verbatim");
  await page.getByRole("button", { name: "Set up your storage" }).click();
  await expect(panel(page).getByText(/^Off\./)).toBeVisible();
  expect(loaded.filter((url) => url.includes("localkeep"))).toEqual([]);
  expect(outside).toEqual([]);
  await w.assertClean();
});

test.describe("with the service worker", () => {
  test.use({ serviceWorkers: "allow" });

  test("nothing of the sync is kept for offline use, and its page is never the app's", async ({ page }) => {
    await page.goto("./");
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    const cached = await page.evaluate(async () => {
      const urls: string[] = [];
      for (const name of await caches.keys()) for (const r of await (await caches.open(name)).keys()) urls.push(r.url);
      return urls;
    });
    expect(cached.length).toBeGreaterThan(5);
    const code = await Promise.all(cached.filter((url) => url.endsWith(".js")).map(async (url) => (await page.request.get(url)).text()));
    expect(cached.filter((url) => /localkeep/.test(url))).toEqual([]);
    expect(code.filter((text) => text.includes("api.github.com"))).toEqual([]);
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.src = "./localkeep.html";
      document.body.append(frame);
    });
    await expect.poll(() => page.frames()[1]?.title()).toBe("localkeep");
  });
});

test("what the version before stored opens, and stays as it was", async ({ page }) => {
  await openBefore(page);
  await go(page, "#/history");
  await expect(page.locator(".history li")).toHaveCount(2);
  await openTalk(page);
  await expect(row(page, 2)).toContainText("discuter du prix des logiciels libres");
  await expect(row(page, 1).locator(".unsure")).toBeVisible();
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(1);
  await go(page, `#/t/${MEMO.id}`);
  await expect(page.getByText("Go back to the text before")).toBeVisible();
  await page.waitForTimeout(500);
  expect(await stored(page)).toEqual(BEFORE.docs);
  expect(await page.evaluate(() => ({ ...localStorage }))).toEqual(BEFORE.localStorage);
});

test("erased with the browser's data, the transcripts come back with the setup code", async ({ page }) => {
  await watch(page);
  await openBefore(page);
  const code = await connect(page);
  expect(github.files.get(FILE)?.bytes.toString("latin1")).not.toMatch(/logiciels|talk\.mp4/);
  // The requests are the courier page's: the app's own policy still refuses them.
  expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
  expect(page.frames().map((f) => new URL(f.url()).pathname)).toContain("/localkeep.html");
  expect(await page.evaluate(() => fetch("https://api.github.com/repos/me/data").then(() => "reached", () => "refused"))).toBe("refused");

  await page.goto("./robots.txt");
  await eraseBrowserData(page);
  await page.goto("./#/history");
  await expect(page.getByText("Nothing transcribed yet.")).toBeVisible();
  await openPanel(page);
  await enterSetupCode(page, code);
  await expectConnected(page);
  await expect(page.locator(".history li")).toHaveCount(2);
  expect(await stored(page)).toEqual(BEFORE.docs);
  await openTalk(page);
  await expect(row(page, 2)).toContainText("discuter du prix des logiciels libres");

  // It goes on by itself after a reload, without its panel: at once, then a minute after at the soonest.
  await page.clock.install();
  const { length } = github.calls;
  await page.reload();
  await expect.poll(() => github.calls.length).toBeGreaterThan(length);
  await page.waitForTimeout(1000);
  const { sha } = github.files.get(FILE)!;
  await correct(page, 1, "Bonsoir.");
  await expect
    .poll(
      async () => {
        await page.clock.fastForward(15_000);
        return github.files.get(FILE)?.sha;
      },
      { intervals: [1000], timeout: 20_000 },
    )
    .not.toBe(sha);
});

test("two devices that changed the same transcript keep both changes, and what is being typed", async ({ page, browser }) => {
  await openBefore(page);
  const phone = await secondDevice(browser, await connect(page));
  await openTalk(phone);
  await correct(phone, 1, "Bonsoir.");
  await phone.getByRole("button", { name: "Cut segment 3" }).click({ force: true });
  await sync(phone);

  // Changed here too, and more is being typed while the phone's comes, by a sync of another tab.
  await openTalk(page);
  await correct(page, 4, "Le premier est simple.");
  await type(page, 5, "Le second, moins.");
  const other = await page.context().newPage();
  await other.goto("./");
  await sync(other);
  await expect(row(page, 0)).toContainText("Bonsoir.");
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(2);
  await expect(field(page, 5)).toHaveValue("Le second, moins.");
  await field(page, 5).press("Enter");
  await expect(row(page, 4)).toContainText("Le second, moins.");
  // Taking back a cut made before all of that takes back nothing else.
  await page.getByRole("button", { name: "Keep segment 6" }).click({ force: true });
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(1);

  await sync(other);
  await sync(phone);
  for (const device of [page, phone]) {
    const talk = await talkOf(device);
    expect(talk?.transcript.segments.map((s) => s.text)).toEqual(["Bonsoir.", TALK.transcript.segments[1]!.text, TALK.transcript.segments[2]!.text, "Le premier est simple.", "Le second, moins.", TALK.transcript.segments[5]!.text]);
    expect(talk?.cuts).toHaveLength(1);
  }
  expect(await talkOf(phone)).toEqual(await talkOf(page));
  await phone.context().close();
});

test("the same segment corrected on both: the other version can be put back, and stays", async ({ page, browser }) => {
  await openBefore(page);
  const phone = await secondDevice(browser, await connect(page));
  await openTalk(phone);
  await correct(phone, 1, "From the phone.");
  await sync(phone);
  await openTalk(page);
  await correct(page, 1, "From here.");
  await sync(page);
  expect((await talkOf(page))?.transcript.segments[0]?.text).toBe("From here.");
  await expect(panel(page).getByText("One version was kept")).toBeVisible();
  await panel(page).getByRole("button", { name: /^Put back talk\.mp4/ }).first().click();
  await expect.poll(async () => (await talkOf(page))?.transcript.segments[0]?.text).toBe("From the phone.");
  // The page had the other one, more recent: its next change must not bring that back.
  await openTalk(page);
  await expect(row(page, 0)).toContainText("From the phone.");
  await correct(page, 4, "Simple.");
  await sync(page);
  await sync(phone);
  for (const device of [page, phone]) expect((await talkOf(device))?.transcript.segments.map((s) => s.text)).toEqual(expect.arrayContaining(["From the phone.", "Simple."]));
  await phone.context().close();
});

test("a segment corrected elsewhere while it is being corrected here is not replaced unseen", async ({ page, browser }) => {
  await openBefore(page);
  const phone = await secondDevice(browser, await connect(page));
  await openTalk(page);
  await type(page, 1, "From here.");
  await openTalk(phone);
  await correct(phone, 1, "From the phone.");
  await sync(phone);
  const other = await page.context().newPage();
  await other.goto("./");
  await sync(other);
  // Closing the tab now would lose it.
  expect(await asksBeforeLeaving(page)).toBe(true);
  const draft = page.getByRole("alert").filter({ hasText: "changed elsewhere" });
  await expect(draft).toContainText("It now reads: “From the phone.”. You typed: “From here.”");
  await expect(row(page, 0)).toContainText("From the phone.");
  expect((await talkOf(page))?.transcript.segments[0]?.text).toBe("From the phone.");
  await draft.getByRole("button", { name: "Use mine" }).click();
  await expect(draft).toHaveCount(0);
  await expect(row(page, 0)).toContainText("From here.");
  await expect.poll(() => asksBeforeLeaving(page)).toBe(false);
  await phone.context().close();
});

test("a draft survives the import that replaces its transcript, sync off", async ({ page }) => {
  await openBefore(page);
  await go(page, "#/history");
  await page.getByRole("button", { name: "Delete talk.mp4" }).click();
  const file = await exportFile(page);
  await page.getByRole("button", { name: "Undo" }).click();
  await openTalk(page);
  await type(page, 1, "Typed for a while.");
  const other = await page.context().newPage();
  await other.goto("./");
  await replaceAll(other, file);
  await expect(other.locator(".history li")).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Transcript not found" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Typed for a while.");
});

test("opening the media stores its length, sync off", async ({ page }) => {
  await store(page, [{ ...TALK, transcript: { ...TALK.transcript, duration: 11 } }]);
  await openTalk(page);
  await page.locator(".reattach input").setInputFiles(fixture("talk.mp4"));
  await expect.poll(async () => (await talkOf(page))?.transcript).toMatchObject({ duration: 14 });
});

test("with a sync, opening the media is not an edit: its length waits for one", async ({ page }) => {
  const short = { ...TALK, transcript: { ...TALK.transcript, duration: 11 } };
  await store(page, [short]);
  await connect(page);
  await openTalk(page);
  await page.locator(".reattach input").setInputFiles(fixture("talk.mp4"));
  await expect(page.locator(".deck-meta")).toContainText("/ 0:14");
  await page.waitForTimeout(500);
  expect(await stored(page)).toEqual([short]);
  await correct(page, 1, "Bonsoir.");
  await expect.poll(async () => (await talkOf(page))?.transcript).toMatchObject({ duration: 14 });
});

test("an answer of the AI replaces no line corrected meanwhile, and brings nothing back", async ({ page }) => {
  let release = () => {};
  let asked = 0;
  let text = "";
  await page.context().route("https://api.anthropic.com/**", async (route) => {
    asked++;
    await new Promise<void>((resolve) => (release = resolve));
    await route.fulfill({ json: { id: "msg_test", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  });
  const lines = (word: string) => TALK.transcript.segments.map((_, i) => `${word} ${i}`);
  await store(page, [MEMO, { ...TALK, translations: { en: lines("Old") } }]);
  await connect(page);
  await go(page, "#/ai");
  await page.locator(".fields select").first().selectOption({ label: "Anthropic" });
  await page.locator("input[type=password]").fill("test-key-not-real");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toContainText("Saved.");
  await openTalk(page);
  await page.getByRole("tab", { name: "AI" }).click();
  await page.getByLabel("Translate into").selectOption("en");
  text = JSON.stringify(lines("New"));
  await page.getByRole("button", { name: "Translate", exact: true }).click();
  await expect.poll(() => asked).toBe(1);
  const other = await page.context().newPage();
  await other.goto("./");
  await openTalk(other);
  await other.locator("select").filter({ hasText: "Original" }).selectOption("en");
  await correct(other, 2, "By hand");
  release();
  await expect(row(page, 0)).toContainText("New 0");
  await expect(row(page, 1)).toContainText("By hand");

  text = "A summary.";
  await page.getByRole("button", { name: "Summarize" }).click();
  await expect.poll(() => asked).toBe(2);
  await go(other, "#/history");
  await other.getByRole("button", { name: "Delete talk.mp4" }).click();
  await expect(page.getByText("This transcript was deleted on another device")).toBeVisible();
  release();
  await expect(page.locator(".ai-panel [role=status]")).toContainText("was deleted meanwhile");
  expect(await talkOf(page)).toBeUndefined();
});

test("a transcript deleted elsewhere while it is on screen says so, and only a change brings it back", async ({ page, browser }) => {
  await openBefore(page);
  const phone = await secondDevice(browser, await connect(page));
  const deleteThere = async () => {
    await go(phone, "#/history");
    await phone.getByRole("button", { name: "Delete talk.mp4" }).click();
    await expect(phone.locator(".history li")).toHaveCount(1);
    await sync(phone);
  };
  await deleteThere();

  await openTalk(page);
  // Opened, and nothing typed.
  await page.getByRole("button", { name: "Correct segment 1" }).click({ force: true });
  const other = await page.context().newPage();
  await other.goto("./");
  await sync(other);
  const notice = page.getByText("This transcript was deleted on another device");
  await expect(notice).toBeVisible();
  await expect(field(page, 1)).toBeFocused();
  await field(page, 1).press("Enter");
  await page.locator(".reattach input").setInputFiles(fixture("talk.mp4"));
  await expect(page.locator("video")).toBeVisible();
  await page.waitForTimeout(500);
  expect(await talkOf(page)).toBeUndefined();
  await expect(notice).toBeVisible();
  await sync(other);
  await sync(phone);
  expect(await talkOf(phone)).toBeUndefined();

  await page.getByRole("button", { name: "Keep it" }).click();
  await expect(notice).toHaveCount(0);
  await expect.poll(() => talkOf(page)).toBeTruthy();
  await sync(other);
  await sync(phone);
  expect(await talkOf(phone)).toEqual(await talkOf(page));

  // Typed, not saved yet: the draft stays, and saving it stores the transcript again.
  await type(page, 1, "Bonsoir.");
  await deleteThere();
  await sync(other);
  await expect(notice).toBeVisible();
  await expect(field(page, 1)).toHaveValue("Bonsoir.");
  await field(page, 1).press("Enter");
  await expect(notice).toHaveCount(0);
  await sync(other);
  await sync(phone);
  expect((await talkOf(phone))?.transcript.segments[0]?.text).toBe("Bonsoir.");
  await go(page, "#/history");
  await expect(page.locator(".history li")).toHaveCount(2);

  // Not on screen: gone.
  await deleteThere();
  await sync(other);
  await expect(page.locator(".history li")).toHaveCount(1);
  await go(page, `#/t/${TALK.id}`);
  await expect(page.getByRole("heading", { name: "Transcript not found" })).toBeVisible();
  await phone.context().close();
});

test("transcribed again elsewhere while it is here too, that text stays, and the corrected one behind it", async ({ page }) => {
  await openBefore(page);
  await connect(page);
  const { promise: heard, resolve: hear } = Promise.withResolvers<void>();
  await page.route("**/worker.js", async (route) => {
    await heard;
    const transcript = { text: "Heard here.", language: "fr", duration: 14, segments: [{ text: "Heard here.", start: 0, end: 1 }], words: [], wordTimings: "none" };
    await route.fulfill({ contentType: "text/javascript", body: `onmessage = () => { postMessage({ type: "ready", device: "stub" }); postMessage(${JSON.stringify({ type: "done", transcript })}); }` });
  });
  await openTalk(page);
  await correct(page, 1, "Bonsoir.");
  await page.locator(".reattach input").setInputFiles(fixture("talk.mp4"));
  await page.locator(".retranscribe summary").click();
  await page.getByRole("button", { name: /^Transcribe with/ }).click();
  await hearAnew(page);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(row(page, 1)).toContainText("Heard anew 1.");
  hear();
  await expect(page.locator(".retranscribe .error-text")).toContainText("transcribed again meanwhile");
  await expect(row(page, 0)).toContainText("Heard anew 0.");
  await page.getByRole("button", { name: "Go back to the text before" }).click();
  await expect(row(page, 0)).toContainText("Bonsoir.");
});

test("transcribed again elsewhere, a correction being typed goes to the text it was made on", async ({ page, browser }) => {
  await openBefore(page);
  const phone = await secondDevice(browser, await connect(page));
  await openTalk(page);
  await type(page, 1, "Bonsoir.");
  await hearAnew(phone);
  await sync(phone);
  const other = await page.context().newPage();
  await other.goto("./");
  await sync(other);
  await expect(row(page, 1)).toContainText("Heard anew 1.");
  await field(page, 1).press("Enter");
  await expect(row(page, 0)).toContainText("Heard anew 0.");
  await page.getByRole("button", { name: "Go back to the text before" }).click();
  await expect(row(page, 0)).toContainText("Bonsoir.");
  await phone.context().close();
});

test("what cannot be read is counted and left alone, here and on the other devices", async ({ page, browser }) => {
  await openBefore(page);
  const code = await connect(page);
  // Stored by something else than this version.
  const later = { ...TALK, id: "later", name: "later.mp4", mime: { type: "video/mp4" } };
  const phone = await secondDevice(browser, code, async (device) => {
    // The later version: it reads another `mime`.
    await device.context().route("**/assets/sync-*.js", async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(/name:([\w$]+),mime:\1,/, (_, test: string) => `name:${test},mime:()=>true,`);
      await route.fulfill({ response, body });
    });
    await store(device, [later], {});
  });
  expect(await stored(phone)).toHaveLength(3);
  await expect(phone.getByText("could not be read")).toHaveCount(0);
  // Nor imported, and nothing here goes for it.
  await replaceAll(page, await exportFile(phone));
  await expect(panel(page).getByRole("alert")).toContainText("newer version");
  expect(await stored(page)).toEqual(BEFORE.docs);
  for (const text of ["First.", "Second."]) {
    await openTalk(page);
    await correct(page, 1, text);
    await sync(page);
    expect(await stored(page)).toHaveLength(2);
  }
  await sync(phone);
  expect((await stored(phone)).find((d) => d.id === "later")).toEqual(later);
  expect((await talkOf(phone))?.transcript.segments[0]?.text).toBe("Second.");

  // Damaged here: neither sent nor taken for deleted.
  await page.evaluate(
    (id) =>
      new Promise<void>((done) => {
        indexedDB.open("verbatim").onsuccess = (e) => {
          const tx = (e.target as IDBOpenDBRequest).result.transaction("docs", "readwrite");
          tx.objectStore("docs").get(id).onsuccess = (got) => void tx.objectStore("docs").put({ ...(got.target as IDBRequest).result, size: "damaged" });
          tx.oncomplete = () => done();
        };
      }),
    MEMO.id,
  );
  await sync(page);
  await expect(page.getByText("1 transcript of this device could not be read")).toBeVisible();
  await sync(phone);
  expect(await stored(phone)).toHaveLength(3);
  expect((await stored(phone)).find((d) => d.id === MEMO.id)).toEqual(MEMO);
  expect((await stored(page)).find((d) => d.id === MEMO.id)).toMatchObject({ size: "damaged" });
  // A backup file says it too, without a storage.
  await panel(page).getByRole("button", { name: "Disconnect" }).first().click();
  const sure = panel(page).getByRole("button", { name: "Disconnect" });
  if (await sure.first().isVisible()) await sure.first().click();
  await expect(panel(page).getByText(/^Off\./)).toBeVisible();
  await page.reload();
  await openPanel(page);
  await expect(page.getByText("could not be read")).toHaveCount(0);
  await exportFile(page);
  await expect(page.getByText("1 transcript of this device could not be read")).toBeVisible();
  await phone.context().close();
});

test("a change the storage of this browser refused stops the sync, and goes with it once there is room", async ({ page }) => {
  await openBefore(page);
  await connect(page);
  const { sha } = github.files.get(FILE)!;
  await openTalk(page);
  await page.evaluate(() => {
    Object.assign(window, { put: IDBObjectStore.prototype.put });
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: [unknown, IDBValidKey?]) {
      if (this.name === "docs") throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      return (window as unknown as { put: IDBObjectStore["put"] }).put.apply(this, args);
    };
  });
  await correct(page, 1, "Bonsoir.");
  await expect(page.locator("main > .error-text")).toContainText("Storage for this site is full");
  await openPanel(page);
  await syncNow(page);
  await expect(panel(page).getByText("This browser has no room left").first()).toBeVisible();
  expect(github.files.get(FILE)?.sha).toBe(sha);
  await page.evaluate(() => void (IDBObjectStore.prototype.put = (window as unknown as { put: IDBObjectStore["put"] }).put));
  await openTalk(page);
  await expect(row(page, 0)).toContainText("Bonsoir.");
  await correct(page, 4, "Simple.");
  await sync(page);
  expect(github.files.get(FILE)?.sha).not.toBe(sha);
  expect((await talkOf(page))?.transcript.segments[0]?.text).toBe("Bonsoir.");
});

test("a backup file imported here brings back a deleted transcript, and leaves a newer one", async ({ page }) => {
  await openBefore(page);
  await openPanel(page);
  await panel(page).getByText("Backup file").first().click();
  const download = page.waitForEvent("download");
  await panel(page).getByRole("button", { name: "Export" }).first().click();
  const file = await (await download).path();
  await openTalk(page);
  await correct(page, 1, "Newer.");
  await go(page, "#/history");
  await page.getByRole("button", { name: "Delete memo.wav" }).click();
  await expect(page.locator(".history li")).toHaveCount(1);
  await openPanel(page);
  await panel(page).locator("input[type=file]").setInputFiles(file);
  await panel(page).getByRole("button", { name: "Import the file" }).click();
  await expect(panel(page).getByText(/1 added, 0 replaced/)).toBeVisible();
  await expect(page.locator(".history li")).toHaveCount(2);
  expect((await stored(page)).find((d) => d.id === MEMO.id)).toEqual(MEMO);
  expect((await talkOf(page))?.transcript.segments[0]?.text).toBe("Newer.");
});

test("deleting everything here says what stays, and leaves nothing of the sync", async ({ page }) => {
  await openBefore(page);
  const code = await connect(page);
  await openTalk(page);
  await correct(page, 1, "Bonsoir.");
  await go(page, "#/history");
  const everything = page.getByRole("button", { name: "Delete every transcript" });
  await everything.click();
  await expect(page.getByText("The copy there stays, and your other devices keep theirs.")).toBeVisible();
  await expect(page.getByText("The copy there has your last changes.")).toBeVisible();
  // What changes after that is sent too, before anything can be deleted.
  const { promise: sent, resolve: send } = Promise.withResolvers<void>();
  await page.context().route("https://api.github.com/**", async (route) => {
    await sent;
    await route.fallback();
  });
  const other = await page.context().newPage();
  await other.goto("./");
  await openTalk(other);
  await correct(other, 4, "Simple.");
  await expect(page.getByText("Sending your last changes there…")).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete them all here" })).toBeDisabled();
  send();
  await expect(page.getByText("The copy there has your last changes.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete them all here" })).toBeEnabled();
  await other.close();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator(".history li")).toHaveCount(2);
  await page.context().route("https://api.github.com/**", (route) => route.abort());
  await everything.click();
  await expect(page.getByText("Your last changes could not all be sent")).toBeVisible();
  await page.context().unroute("https://api.github.com/**");
  await serveGithub(page.context(), github);
  await page.getByRole("button", { name: "Delete them all here" }).click();
  await expect(page.getByText("2 transcripts deleted.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Set up your storage" })).toBeVisible();
  const left = await dumpStorage(page);
  expect(left).not.toMatch(/logiciels|memo\.wav|me\/data/);
  expect(left).not.toContain("localkeep:verbatim\"");

  await openPanel(page);
  await expect(panel(page).getByText(/^Off\./)).toBeVisible();
  await enterSetupCode(page, code);
  await expectConnected(page);
  await expect(page.locator(".history li")).toHaveCount(2);
  expect((await talkOf(page))?.transcript.segments.map((s) => s.text)).toEqual(expect.arrayContaining(["Bonsoir.", "Simple."]));
});

test("the panel follows the language and the theme of the page", async ({ page }) => {
  await openBefore(page);
  await openPanel(page);
  await expect(panel(page)).toHaveAttribute("theme", "dark");
  await panel(page).getByLabel("Private repository").fill("me/half-typed");
  await page.getByRole("button", { name: "FR", exact: true }).click();
  await page.getByRole("button", { name: "Thème clair" }).click();
  await expect(panel(page)).toHaveAttribute("theme", "light");
  await expect(panel(page).getByLabel("Dépôt privé")).toHaveValue("me/half-typed");
});
