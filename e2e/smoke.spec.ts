import { expect, test } from "@playwright/test";
import { watch } from "./helpers.ts";

test("the home page states the cost and makes no request elsewhere", async ({ page }) => {
  const w = await watch(page);
  await page.goto("./");
  await expect(page.getByRole("heading", { name: /Drop a video or audio file|Déposez une vidéo/ })).toBeVisible();
  await expect(page.locator(".liner-cost")).toContainText(/Parakeet TDT 0\.6B v3/);
  await expect(page.locator(".liner-cost")).toContainText(/670/);
  await page.getByRole("link", { name: /Privacy|Confidentialité/ }).click();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "FR" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "fr");
  await w.assertClean();
});

test.describe("a French browser", () => {
  test.use({ locale: "fr-FR" });

  test("the app opens in English, and in French once it is picked", async ({ page }) => {
    await page.goto("./");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByRole("button", { name: "EN" })).toHaveAttribute("aria-pressed", "true");
    expect(await page.evaluate(() => localStorage.getItem("verbatim-lang"))).toBeNull();
    await page.getByRole("button", { name: "FR" }).click();
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await expect(page.getByRole("button", { name: "FR" })).toHaveAttribute("aria-pressed", "true");
  });
});
