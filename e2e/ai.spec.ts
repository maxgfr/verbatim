import { expect, type Page, type Route, test } from "@playwright/test";
import { seedDoc } from "./helpers.ts";

// The AI features through the real AI SDK and llm-connect, against a stubbed
// Anthropic API: the request never leaves the test, and its shape is checked
// (AI SDK 7 refuses system messages inside `messages`).

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("verbatim-lang", "en"));
});

const bodies: { system?: unknown; messages: { role: string; content: unknown }[] }[] = [];

function answer(text: string) {
  return async (route: Route) => {
    bodies.push(route.request().postDataJSON());
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 20 },
      }),
    });
  };
}

async function setUpAnthropic(page: Page) {
  await page.goto("./#/ai");
  await page.locator(".fields select").first().selectOption({ label: "Anthropic" });
  await page.locator("input[type=password]").fill("test-key-not-real");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toContainText("Saved.");
}

test("summary through the AI SDK sends the instructions apart from the messages", async ({ page }) => {
  bodies.length = 0;
  await page.route("https://api.anthropic.com/**", answer("A short French clip about software prices.\n- **Two points** are made, `lang` included."));
  await page.goto("./");
  const id = await seedDoc(page);
  await setUpAnthropic(page);
  await page.goto(`./#/t/${id}`);
  await page.getByRole("tab", { name: "AI" }).click();
  await expect(page.locator(".ai-panel")).toContainText("goes to Anthropic");
  await page.getByRole("button", { name: "Summarize" }).click();
  await expect(page.locator(".liner-notes")).toContainText("software prices");
  // Markdown emphasis renders as elements, never as raw asterisks.
  await expect(page.locator(".liner-notes strong")).toHaveText("Two points");
  await expect(page.locator(".liner-notes code")).toHaveText("lang");
  await expect(page.locator(".liner-notes")).not.toContainText("**");
  expect(bodies).toHaveLength(1);
  expect(JSON.stringify(bodies[0]!.system)).toContain("summarize transcripts");
  expect(bodies[0]!.messages.every((m) => m.role === "user")).toBe(true);
  expect(JSON.stringify(bodies[0]!.messages)).toContain("Bonjour et bienvenue.");
});

test("an edit described by content is planned by the model, shown, then applied", async ({ page }) => {
  bodies.length = 0;
  await page.route(
    "https://api.anthropic.com/**",
    answer('Here is the plan:\n{"edits":[{"op":"delete","span":"between","start":1.84,"end":4.72}],"fillers":true,"note":"Cut the sentence about software prices and the hesitations."}'),
  );
  await page.goto("./");
  const id = await seedDoc(page);
  await setUpAnthropic(page);
  await page.goto(`./#/t/${id}`);
  await page.getByLabel("Say what to cut").fill("enlève le passage sur le prix");
  await page.getByRole("button", { name: "Plan" }).click();
  await expect(page.locator(".proposal")).toContainText("Cut the sentence about software prices");
  await expect(page.locator(".proposal .cuts li")).toHaveCount(2);
  await page.getByRole("button", { name: /Apply 2 cut/ }).click();
  await expect(page.locator(".cut-list .cuts li")).toHaveCount(2);
  expect(JSON.stringify(bodies[0]!.system)).toContain("video editing instruction");
  expect(JSON.stringify(bodies[0]!.messages)).toContain("Instruction: enlève le passage sur le prix");
});

test("a summary of the old text is not put on a file transcribed again meanwhile", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked = false;
  await page.route("https://api.anthropic.com/**", async (route) => {
    asked = true;
    await held;
    await answer("A clip about the old text.")(route);
  });
  await page.goto("./");
  const id = await seedDoc(page);
  await setUpAnthropic(page);
  await page.goto(`./#/t/${id}`);
  await page.getByRole("tab", { name: "AI" }).click();
  await page.getByRole("button", { name: "Summarize" }).click();
  await expect.poll(() => asked).toBe(true);
  // Another tab transcribes the file again.
  await page.evaluate(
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
            const doc = (got.target as IDBRequest).result;
            const segments = doc.transcript.segments.map((s: object, i: number) => ({ ...s, text: `Heard anew ${i}.` }));
            store.put({ ...doc, updatedAt: doc.updatedAt + 1000, transcript: { ...doc.transcript, text: "Heard anew.", segments, words: [] } });
          };
        };
      }),
    id,
  );
  await expect(page.getByText("Heard anew 0.")).toBeVisible();
  release();
  await expect(page.locator(".ai-panel [role=status]")).toContainText("transcribed again meanwhile");
  await expect(page.getByText("A clip about the old text.")).toHaveCount(0);
});

/** The seeded transcript, `count` segments long, each of about a hundred characters. */
const lengthen = (page: Page, id: string, count: number) =>
  page.evaluate(
    ({ id, count }) =>
      new Promise<void>((done) => {
        indexedDB.open("verbatim", 1).onsuccess = (e) => {
          const t = (e.target as IDBOpenDBRequest).result.transaction("docs", "readwrite");
          t.oncomplete = () => done();
          const store = t.objectStore("docs");
          store.get(id).onsuccess = (got) => {
            const doc = (got.target as IDBRequest).result;
            const segments = Array.from({ length: count }, (_, i) => ({ text: `Segment number ${i}. ${"word ".repeat(20)}`, start: i * 3, end: i * 3 + 3 }));
            store.put({ ...doc, transcript: { ...doc.transcript, duration: count * 3, segments, words: [] } });
          };
        };
      }),
    { id, count },
  );

test("the summary and the chapters of a long recording cover it to the end", async ({ page }) => {
  bodies.length = 0;
  await page.route("https://api.anthropic.com/**", (route) => {
    // Each part is answered with a chapter at its first time.
    const text = JSON.stringify(route.request().postDataJSON().messages);
    const start = /\[([\d:]+)\] Segment/.exec(text)?.[1] ?? "0:00";
    return answer(JSON.stringify([{ start, title: `Chapter of ${start}` }]))(route);
  });
  await page.goto("./");
  const id = await seedDoc(page);
  await lengthen(page, id, 3300);
  await setUpAnthropic(page);
  await page.reload();
  await page.goto(`./#/t/${id}`);
  await page.getByRole("tab", { name: "AI" }).click();
  await page.getByRole("button", { name: "Chapters", exact: true }).click();
  await expect.poll(() => bodies.length).toBe(2);
  const asked = () => JSON.stringify(bodies.map((b) => b.messages));
  expect(asked()).toContain("Segment number 0.");
  expect(asked()).toContain("Segment number 3299.");
  await expect(page.locator(".chapter-head")).toHaveCount(2);
  bodies.length = 0;
  await page.getByRole("button", { name: "Summarize" }).click();
  // Two parts, then the summary of both.
  await expect.poll(() => bodies.length).toBe(3);
  expect(asked()).toContain("Segment number 3299.");
  expect(asked()).not.toContain("truncated");
  // An edit is planned in one question: what it could not hold is said.
  await page.route("https://api.anthropic.com/**", answer('{"edits":[{"op":"delete","span":"between","start":3,"end":6}],"note":"Cut the prices."}'));
  await page.getByRole("tab", { name: "Edit" }).click();
  await page.getByLabel("Say what to cut").fill("cut the part about pricing");
  await page.getByRole("button", { name: "Plan" }).click();
  await expect(page.locator(".proposal")).toContainText("Cut the prices.");
  await expect(page.locator(".proposal")).toContainText("its end was not looked at");
});

test("a correction being typed when a translation arrives goes to the text it was typed in", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("https://api.anthropic.com/**", async (route) => {
    await held;
    await answer('["Hello and welcome.", "Um.", "Today.", "First.", "Second.", "Thanks."]')(route);
  });
  await page.goto("./");
  const id = await seedDoc(page);
  await setUpAnthropic(page);
  await page.goto(`./#/t/${id}`);
  await page.getByRole("tab", { name: "AI" }).click();
  await page.getByRole("button", { name: "Translate", exact: true }).click();
  await page.getByRole("button", { name: "Correct segment 1" }).click({ force: true });
  await page.getByLabel("Text of segment 1").fill("Bonsoir et bienvenue.");
  release();
  await expect(page.locator('li[data-s="4"]')).toContainText("Second.");
  await page.getByLabel("Text of segment 1").press("Enter");
  await expect(page.locator('li[data-s="0"]')).toContainText("Hello and welcome.");
  await page.locator(".sheet-tools select").selectOption("");
  await expect(page.locator('li[data-s="0"]')).toContainText("Bonsoir et bienvenue.");
});
