import { expect, test, type Page } from "@playwright/test";
import { withBuddy } from "./buddy-helpers";

async function sendTurn(page: Page): Promise<void> {
  await page.locator(".conversation").click({ position: { x: 8, y: 8 } });
  const response = page.waitForResponse(
    (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
  );
  await page.keyboard.down("Space");
  await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
  await page.keyboard.up("Space");
  await response;
}

test("[SD-031][SD-032][SD-033] показывает четыре критерия, оценку с примером и недостаток данных", async () => {
  test.setTimeout(60_000);
  await withBuddy("SD-031-032-033", async ({ page }) => {
    await sendTurn(page);
    await expect(page.locator(".message")).toHaveCount(2);
    const trigger = page.getByRole("button", { name: "Итоговый разбор" });
    await expect(trigger).toBeVisible();
    await trigger.click();

    const panel = page.locator(".review-panel");
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("heading", { name: "Критерии речи" })).toBeVisible();
    const cards = panel.locator(".criterion-card");
    await expect(cards).toHaveCount(4);

    await expect(cards.nth(0).locator("strong")).toHaveText("Грамматика");
    await expect(cards.nth(1).locator("strong")).toHaveText("Согласованность времён");
    await expect(cards.nth(2).locator("strong")).toHaveText("Словарный запас");
    await expect(cards.nth(3).locator("strong")).toHaveText("Связность речи");

    await expect(cards.nth(0).locator(".criterion-head span")).toHaveText("3 / 5");
    await expect(cards.nth(0).locator(".review-quote")).toHaveText("I like to practice English");
    await expect(cards.nth(0).locator(".review-explanation")).toContainText("ясно строится");

    for (const index of [1, 2, 3]) {
      await expect(cards.nth(index).locator(".criterion-head span")).toHaveText("Недостаточно данных");
      await expect(cards.nth(index).locator(".review-quote")).toHaveCount(0);
      await expect(cards.nth(index).locator(".review-explanation")).toHaveCount(0);
    }

    await expect(panel).not.toContainText("isufficient");
  });
});
