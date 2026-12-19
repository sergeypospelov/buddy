import { expect, test, type Page } from "@playwright/test";
import { withBuddy } from "./buddy-helpers";

async function sendTurn(page: Page): Promise<void> {
  await page.locator(".conversation").click({ position: { x: 8, y: 8 } });
  const response = page.waitForResponse(
    (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
  );
  await page.keyboard.down("Space");
  await expect(
    page.getByRole("button", { name: "Остановить и отправить" }),
  ).toBeVisible();
  await page.keyboard.up("Space");
  await response;
}

test("[SD-028][SD-029][SD-030] показывает итоговый разбор с удачной фразой, ошибкой и без выдуманных ошибок", async () => {
  test.setTimeout(60_000);
  const transcript = "I like to practice English. Yesterday I goed to the park.";
  await withBuddy(
    "SD-028-029-030-review",
    async ({ page }) => {
      const reviewRequests: string[] = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/v1/review") && request.method() === "POST") {
          reviewRequests.push(request.postData() ?? "");
        }
      });
      await expect(
        page.getByRole("button", { name: "Итоговый разбор" }),
      ).toHaveCount(0);

      // A normal turn keeps the dialogue free of unsolicited corrections and review.
      await sendTurn(page);
      await expect(page.locator(".message.user p")).toHaveText(transcript);
      await expect(page.locator(".message.buddy p")).toHaveText(
        "That sounds great!",
      );
      await expect(page.locator(".message")).toHaveCount(2);
      await expect(page.locator(".message.buddy")).not.toContainText("went");
      await expect(page.locator(".review-panel")).toHaveCount(0);
      const trigger = page.getByRole("button", { name: "Итоговый разбор" });
      await expect(trigger).toBeVisible();
      expect(reviewRequests).toHaveLength(0);

      // The review is requested only after the explicit click.
      const requestPromise = page.waitForRequest(
        (request) =>
          request.url().endsWith("/v1/review") && request.method() === "POST",
      );
      const responsePromise = page.waitForResponse(
        (response) =>
          response.url().endsWith("/v1/review") && response.status() === 200,
      );
      await trigger.click();
      const request = await requestPromise;
      expect(request.postDataJSON()).toEqual({
        history: [
          { role: "user", text: transcript },
          { role: "buddy", text: "That sounds great!" },
        ],
      });
      const response = await responsePromise;
      const payload = (await response.json()) as {
        summary: string;
        strengths: { quote: string; explanation: string }[];
        errors: { quote: string; correction: string; explanation: string }[];
      };
      expect(payload.summary).toBe(
        "Разбор готов: есть удачная фраза и одна ошибка.",
      );
      expect(payload.strengths).toEqual([
        {
          quote: "I like to practice English",
          explanation:
            "Вы ясно выразили мысль: фраза звучит естественно и грамматически верно.",
        },
      ]);
      expect(payload.errors).toEqual([
        {
          quote: "Yesterday I goed to the park",
          correction: "Yesterday I went to the park",
          explanation:
            "В английском языке глагол go неправильный: в прошедшем времени используется форма went, а не goed.",
        },
      ]);

      const panel = page.locator(".review-panel");
      await expect(panel).toBeVisible();
      await expect(
        panel.getByRole("heading", { name: "Итоговый разбор" }),
      ).toBeVisible();
      await expect(panel.locator(".review-summary")).toHaveText(
        "Разбор готов: есть удачная фраза и одна ошибка.",
      );

      const strength = panel.locator(".review-strength");
      await expect(strength).toHaveCount(1);
      await expect(strength).toContainText("Удачная фраза");
      await expect(strength.locator(".review-quote")).toHaveText(
        "I like to practice English",
      );
      await expect(strength).toContainText("Что получилось");
      await expect(strength.locator(".review-explanation")).toContainText(
        "фраза звучит естественно и грамматически верно",
      );

      const error = panel.locator(".review-error");
      await expect(error).toHaveCount(1);
      await expect(error).toContainText("Исходная фраза");
      await expect(error.locator(".review-quote")).toHaveText(
        "Yesterday I goed to the park",
      );
      await expect(error).toContainText("Исправление");
      await expect(error.locator(".review-correction")).toHaveText(
        "Yesterday I went to the park",
      );
      await expect(error).toContainText("Объяснение");
      await expect(error.locator(".review-explanation")).toContainText(
        "используется форма went, а не goed",
      );
      expect(reviewRequests).toHaveLength(1);
    },
    { env: { BUDDY_E2E_TRANSCRIPT: transcript } },
  );

  // With no errors, the review states that explicitly and invents no examples.
  await withBuddy("SD-028-029-030-clean", async ({ page }) => {
    await sendTurn(page);
    await expect(page.locator(".message.user p")).toHaveText(
      "I like to practice English",
    );
    await expect(page.locator(".message.buddy p")).toHaveText(
      "That sounds great!",
    );
    await expect(page.locator(".review-panel")).toHaveCount(0);
    const trigger = page.getByRole("button", { name: "Итоговый разбор" });
    await expect(trigger).toBeVisible();
    await trigger.click();
    const panel = page.locator(".review-panel");
    await expect(panel).toBeVisible();
    await expect(panel.locator(".review-strength .review-quote")).toHaveText(
      "I like to practice English",
    );
    await expect(
      panel.getByRole("heading", { name: "Ошибки и исправления" }),
    ).toBeVisible();
    await expect(panel.locator(".review-no-errors")).toHaveText(
      "Ошибок не найдено.",
    );
    await expect(panel.locator(".review-error")).toHaveCount(0);
    await expect(panel).not.toContainText("Исходная фраза");
    await expect(panel).not.toContainText("Исправление");
    await expect(panel).not.toContainText("Yesterday I goed");
  });
});
