import { expect, test, type Page } from "@playwright/test";

import { withBuddy } from "./harness";

const drafts = "I like to|I like to practise|I like to practice";

async function startRecording(page: Page) {
  await page.getByRole("button", { name: "Записать" }).click();
  await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
}

test("[LIVE-001][LIVE-002][LIVE-003] shows a draft, updates it, and replaces it with the final transcript", async () => {
  await withBuddy(
    "LIVE-001-LIVE-002-LIVE-003",
    {
      BUDDY_E2E_DRAFTS: drafts,
      BUDDY_E2E_TRANSCRIPTS: "I like to practice English",
      BUDDY_E2E_REPLY_DELAY_MS: "600",
    },
    async (page) => {
      const turns: string[] = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/v1/turns")) turns.push(request.method());
      });

      await startRecording(page);
      const draft = page.locator(".draft");
      await expect(draft).toBeVisible();
      const firstDraft = await draft.innerText();
      await expect(draft).not.toHaveText(firstDraft);
      await expect(page.locator(".draft")).toHaveCount(1);

      // A pause in speech must not end the recording or send a turn.
      await page.waitForTimeout(900);
      expect(turns).toEqual([]);
      await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();

      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
      );
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      await expect(page.getByText("Buddy готовит ответ…")).toBeVisible();
      await response;

      await expect(page.locator(".draft")).toHaveCount(0);
      await expect(page.locator(".message.user p")).toHaveText("I like to practice English");
      await expect(page.locator(".message.buddy p")).toHaveText("That sounds great!");
      await expect(page.locator(".message")).toHaveCount(2);
    },
  );
});

test("[LIVE-004] canceling a recording removes the draft and never sends a turn", async () => {
  await withBuddy(
    "LIVE-004",
    { BUDDY_E2E_DRAFTS: drafts },
    async (page) => {
      const turns: string[] = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/v1/turns")) turns.push(request.method());
      });

      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
      await expect(page.locator(".draft")).toBeVisible();
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      await page.keyboard.up("Space");

      await expect(page.locator(".draft")).toHaveCount(0);
      await expect(page.getByText(/Запись отменена/)).toBeVisible();
      await expect(page.locator(".message")).toHaveCount(0);
      await page.waitForTimeout(500);
      expect(turns).toEqual([]);
    },
  );
});

test("[LIVE-005] keeps the transcript on reply failure and retries without duplicating it", async () => {
  await withBuddy(
    "LIVE-005",
    {
      BUDDY_E2E_DRAFTS: drafts,
      BUDDY_E2E_TRANSCRIPTS: "I like to practice English every day|I like to practice English every day",
      BUDDY_E2E_REPLY_FAIL_ONCE: "1",
    },
    async (page) => {
      await startRecording(page);
      await expect(page.locator(".draft")).toBeVisible();

      const failure = page.waitForResponse(
        (value) => value.url().endsWith("/v1/turns") && value.status() === 504,
      );
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      await failure;

      await expect(page.locator(".message.user p")).toHaveText("I like to practice English every day");
      await expect(page.locator(".message.buddy")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Повторить" })).toBeVisible();

      const success = page.waitForResponse(
        (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
      );
      await page.getByRole("button", { name: "Повторить" }).click();
      await success;

      await expect(page.locator(".message.user")).toHaveCount(1);
      await expect(page.locator(".message.user p")).toHaveText("I like to practice English every day");
      await expect(page.locator(".message.buddy")).toHaveCount(1);
      await expect(page.locator(".message.buddy p")).toHaveText("That sounds great!");
    },
  );
});
