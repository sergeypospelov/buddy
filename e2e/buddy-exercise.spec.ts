import { expect, test, type Page } from "@playwright/test";
import { withBuddy } from "./buddy-helpers";

async function sendTurn(page: Page): Promise<void> {
  await page.locator(".conversation").click({ position: { x: 8, y: 8 } });
  const response = page.waitForResponse((value) => value.url().endsWith("/v1/turns") && value.status() === 200);
  await page.keyboard.down("Space");
  await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
  await page.keyboard.up("Space");
  await response;
}

test("[SD-034][SD-035] начинает упражнение по прошедшему времени и повторяет его с обратной связью", async () => {
  test.setTimeout(60_000);
  const transcript = "I like to practice English. Yesterday I goed to the park.";
  await withBuddy("SD-034-035", async ({ page }) => {
    await sendTurn(page);
    await page.getByRole("button", { name: "Итоговый разбор" }).click();
    const panel = page.locator(".review-panel");
    await expect(panel).toBeVisible();
    await expect(panel.locator(".review-error")).toHaveCount(1);

    await panel.locator(".review-error").getByRole("button", { name: "Упражнение" }).click();
    await expect(page.locator(".exercise-panel")).toBeVisible();
    await expect(page.locator(".exercise-panel h2")).toHaveText("Практика прошедшего времени");
    await expect(page.locator(".exercise-prompt")).toHaveText("Расскажите, что вы делали вчера, используя прошедшее время.");

    const answer = page.locator(".exercise-answer textarea");
    await answer.fill("Yesterday I go to the park.");
    await page.getByRole("button", { name: "Отправить ответ" }).click();
    await expect(page.locator(".exercise-feedback")).toContainText("Попробуйте ещё раз");
    await expect(page.locator(".exercise-feedback")).toContainText("went");
    await expect(page.locator(".exercise-panel h2")).toHaveText("Практика прошедшего времени");

    await answer.fill("Yesterday I went to the park.");
    await page.getByRole("button", { name: "Отправить ответ" }).click();
    await expect(page.locator(".exercise-feedback.passed")).toContainText("Хорошая попытка");
    await expect(page.locator(".exercise-feedback.passed")).toContainText("прошедшее время");
    await expect(page.locator(".exercise-panel h2")).toHaveText("Практика прошедшего времени");
  }, { env: { BUDDY_E2E_TRANSCRIPT: transcript } });
});
