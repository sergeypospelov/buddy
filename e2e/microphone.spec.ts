import { expect, test, type Page } from "@playwright/test";

import { withBuddy } from "./harness";
import {
  installMediaMock,
  micCalls,
  muteCurrent,
  setCurrentGain,
  setNextGain,
} from "./media-mock";

async function meterLevel(page: Page): Promise<number> {
  return Number(await page.locator(".meter").getAttribute("data-level"));
}

async function record(page: Page) {
  await page.getByRole("button", { name: "Записать" }).click();
  await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
}

async function stopAndWait(page: Page) {
  const response = page.waitForResponse(
    (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
  );
  await page.getByRole("button", { name: "Остановить и отправить" }).click();
  await response;
}

test("[MIC-001][MIC-002] chooses an input device and uses it for the next recording", async () => {
  await withBuddy("MIC-001-MIC-002", {}, async (page) => {
    await installMediaMock(page);
    await page.reload();

    await page.getByRole("button", { name: "Выбрать микрофон" }).click();
    const list = page.getByRole("listbox", { name: "Доступные микрофоны" });
    await expect(list.getByRole("option", { name: "Встроенный микрофон" })).toBeVisible();
    await expect(list.getByRole("option", { name: "Гарнитура" })).toBeVisible();
    await expect(list.getByRole("option", { name: "Системный по умолчанию" })).toHaveAttribute("aria-selected", "true");

    await list.getByRole("option", { name: "Гарнитура" }).click();
    await expect(page.getByRole("button", { name: "Выбрать микрофон" })).toContainText("Гарнитура");

    await record(page);
    await expect.poll(async () => (await micCalls(page)).at(-1)).toBe("headset");
    await expect.poll(() => meterLevel(page)).toBeGreaterThan(20);
    await stopAndWait(page);

    await page.getByRole("button", { name: "Выбрать микрофон" }).click();
    await page.getByRole("option", { name: "Встроенный микрофон" }).click();
    await expect(page.getByRole("button", { name: "Выбрать микрофон" })).toContainText("Встроенный микрофон");

    await record(page);
    await expect.poll(async () => (await micCalls(page)).at(-1)).toBe("builtin");
    await expect.poll(() => meterLevel(page)).toBeGreaterThan(0);
    await stopAndWait(page);
  });
});

test("[MET-001][MET-002][MET-003][MET-004] shows a live meter that follows the selected signal", async () => {
  await withBuddy("MET-001-MET-002-MET-003-MET-004", {}, async (page) => {
    await installMediaMock(page);
    await page.reload();

    await setNextGain(page, 0.02);
    await record(page);
    await expect.poll(() => meterLevel(page)).toBeGreaterThan(5);
    const quiet = await meterLevel(page);
    await stopAndWait(page);
    await expect(page.locator(".meter")).toHaveAttribute("data-active", "false");
    await expect(page.locator(".meter")).toHaveAttribute("data-level", "0");

    await setNextGain(page, 0.6);
    await record(page);
    await expect.poll(() => meterLevel(page)).toBeGreaterThan(quiet + 20);
    const loud = await meterLevel(page);

    await setCurrentGain(page, 0);
    await expect.poll(() => meterLevel(page)).toBeLessThan(loud);
    await expect.poll(() => meterLevel(page)).toBe(0);
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();

    await setCurrentGain(page, 0.6);
    await expect.poll(() => meterLevel(page)).toBeGreaterThan(10);
    await muteCurrent(page);
    await expect.poll(() => meterLevel(page)).toBe(0);
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();

    await stopAndWait(page);
    await expect(page.locator(".meter")).toHaveAttribute("data-active", "false");
    await expect(page.locator(".meter")).toHaveAttribute("data-level", "0");
  });
});
