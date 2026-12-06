// A single walkthrough of every feature for the PR demo video. It is skipped
// unless BUDDY_E2E_TOUR=1: the scenario tests already check the behaviour, this
// file only shows it at a human pace. Record the X display while it runs, e.g.
//   BUDDY_E2E_TOUR=1 xvfb-run -a -s "-screen 0 1280x800x24" npx playwright test demo-tour
import { expect, test, type Page } from "@playwright/test";

import { withBuddy } from "./harness";

test.skip(process.env.BUDDY_E2E_TOUR !== "1", "demo walkthrough only");
test.setTimeout(240_000);

const lines = [
  "I like to practice English",
  "I like to practice English",
  "I usually watch films with my friends",
  "Let's practise ordering coffee",
  "Let's practise ordering coffee",
  "Yesterday I go to the park with my sister and we played football",
  "My sister won because she is much faster than me",
  "Yesterday I go to the cinema",
  "Yesterday I went to the cinema with my friends",
];

const pause = (page: Page, ms = 1400) => page.waitForTimeout(ms);

async function speak(page: Page, area = ".conversation") {
  await page.locator(area).first().click({ position: { x: 5, y: 5 } });
  await page.getByRole("button", { name: "Записать" }).click();
  await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
  await pause(page, 1200);
  await page.getByRole("button", { name: "Остановить и отправить" }).click();
  await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();
  await pause(page);
}

test("demo tour of Buddy features", async () => {
  await withBuddy("TOUR", { BUDDY_E2E_TRANSCRIPTS: lines.join("|") }, async (page) => {
    await pause(page, 2000);
    // Basic voice dialogue (MVP).
    await speak(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();

    // №2 Copy a message.
    await page.locator(".message.buddy").getByRole("button", { name: "Копировать" }).click();
    await pause(page);

    // №6 Speech level: switch to advanced without losing the history.
    await page.getByRole("button", { name: "Сложная" }).click();
    await pause(page, 800);
    await speak(page);
    await expect(page.getByText(/I vividly recall/)).toBeVisible();

    // №3 Export the conversation.
    await page.getByRole("button", { name: "Скачать .md" }).click();
    await pause(page, 1800);

    // №1 Warm-up topic.
    await page.getByRole("button", { name: "Новый разговор" }).click();
    await page.getByRole("button", { name: "Простая" }).click();
    await pause(page, 800);
    await page.getByRole("button", { name: "Предложить тему" }).click();
    await pause(page);
    await page.getByRole("button", { name: "Другая тема" }).click();
    await pause(page);
    await page.getByRole("button", { name: "Другая тема" }).click();
    await pause(page);
    await speak(page);
    await expect(page.getByText("Interesting answer! Tell me more about it.")).toBeVisible();

    // №8 Partners: barista and teacher answer in their roles.
    await page.getByRole("button", { name: "Новый разговор" }).click();
    await pause(page, 800);
    await page.getByRole("radio", { name: /Mia/ }).click();
    await pause(page);
    await speak(page);
    await expect(page.getByText(/What can I get you today/)).toBeVisible();
    await pause(page);
    await page.getByRole("button", { name: "Новый разговор" }).click();
    await page.getByRole("radio", { name: /Mr\. Clark/ }).click();
    await pause(page);
    await speak(page);
    await expect(page.getByText(/Let's practise this phrase/)).toBeVisible();
    await pause(page);

    // №13 + №15 Review with mistakes and criteria.
    await page.getByRole("button", { name: "Новый разговор" }).click();
    await page.getByRole("radio", { name: /Buddy/ }).click();
    await speak(page);
    await speak(page);
    await page.getByRole("button", { name: "Разбор разговора" }).click();
    const review = page.getByRole("region", { name: "Разбор разговора" });
    await expect(review).toBeVisible();
    await pause(page, 2500);
    await review.locator(".criteria").scrollIntoViewIfNeeded();
    await pause(page, 2500);

    // №17 Practice the marked difficulty.
    await review.locator(".mistake").scrollIntoViewIfNeeded();
    await review.getByRole("button", { name: "Потренировать" }).click();
    const practice = page.getByRole("region", { name: "Тренировка" });
    await expect(practice.locator(".task")).toBeVisible();
    await pause(page, 2000);
    await speak(page, ".practice h2");
    await expect(practice.locator(".verdict")).toBeVisible();
    await pause(page, 2000);
    await practice.getByRole("button", { name: "Ещё попытка" }).click();
    await pause(page, 800);
    await speak(page, ".practice h2");
    await expect(practice.getByText("Получилось", { exact: true })).toBeVisible();
    await pause(page, 2500);
  });
});
