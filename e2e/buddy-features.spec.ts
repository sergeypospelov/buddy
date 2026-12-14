import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  optionsOf,
  readClipboard,
  sendPracticeTurn,
  sendVoiceTurn,
  useDownloads,
  withBuddy,
} from "./harness";

const transcript = "I like to practice English";
const reply = "That sounds great!";

function message(page: Page, text: string) {
  return page.locator(".message").filter({ has: page.getByText(text, { exact: true }) });
}

function parsedOptions(value: string | null) {
  return JSON.parse(value ?? "{}") as { partner?: string; level?: string; opener?: string };
}

async function waitForMarkdown(dir: string): Promise<string> {
  let files: string[] = [];
  await expect.poll(async () => {
    files = (await readdir(dir)).filter((name) => name.endsWith(".md"));
    return files.length;
  }).toBe(1);
  return join(dir, files[0]);
}

// ---------- №1 Первая тема ----------

test("[TOP-001][TOP-002][TOP-004] suggests warm-up questions and allows a free start", async () => {
  await withBuddy("TOP-001-TOP-002-TOP-004", {}, async (page) => {
    await expect(page.getByRole("button", { name: "Предложить тему" })).toBeVisible();
    await page.getByRole("button", { name: "Предложить тему" }).click();
    const question = page.locator(".message.buddy p");
    await expect(question).toHaveCount(1);
    let previous = await question.innerText();
    expect(previous).toMatch(/^[A-Za-z][A-Za-z ,'.]+\?$/);

    for (let index = 0; index < 3; index += 1) {
      await page.getByRole("button", { name: "Другая тема" }).click();
      await expect(question).not.toHaveText(previous);
      await expect(page.locator(".message")).toHaveCount(1);
      previous = await question.innerText();
    }

    await page.getByRole("button", { name: "Новый разговор" }).click();
    await expect(page.locator(".message")).toHaveCount(0);
    const response = await sendVoiceTurn(page);
    expect(parsedOptions(await optionsOf(response)).opener).toBeUndefined();
    await expect(page.locator(".message p")).toHaveText([transcript, reply]);
  });
});

test("[TOP-003] answering the warm-up question continues from it", async () => {
  await withBuddy("TOP-003", {}, async (page) => {
    await page.getByRole("button", { name: "Предложить тему" }).click();
    const question = await page.locator(".message.buddy p").innerText();
    const response = await sendVoiceTurn(page);
    expect(parsedOptions(await optionsOf(response)).opener).toBe(question);
    await expect(page.getByText("Interesting answer! Tell me more about it.")).toBeVisible();
    await expect(page.locator(".message p")).toHaveText([
      question,
      transcript,
      "Interesting answer! Tell me more about it.",
    ]);
    await expect(page.getByRole("button", { name: "Другая тема" })).toHaveCount(0);
  });
});

// ---------- №6 Сложность речи ----------

test("[LVL-001][LVL-002] switching the speech level keeps history and changes style", async () => {
  await withBuddy("LVL-001-LVL-002", {}, async (page) => {
    await expect(page.getByRole("button", { name: "Простая" })).toHaveAttribute("aria-pressed", "true");
    const first = await sendVoiceTurn(page);
    expect(parsedOptions(await optionsOf(first)).level).toBe("simple");
    await expect(page.getByText(reply, { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Сложная" }).click();
    await expect(page.getByRole("button", { name: "Сложная" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".message")).toHaveCount(2);

    const second = await sendVoiceTurn(page);
    expect(parsedOptions(await optionsOf(second)).level).toBe("complex");
    expect(await second.headerValue("x-e2e-history")).toBe(
      JSON.stringify([
        { role: "user", text: transcript },
        { role: "buddy", text: reply },
      ]),
    );
    await expect(page.locator(".message p")).toHaveText([
      transcript,
      reply,
      transcript,
      "That's a splendid pursuit; what sparked your enthusiasm for it?",
    ]);
  });
});

// ---------- №8 Собеседник ----------

test("[PER-001][PER-002][PER-003][PER-004] chooses partners with distinct roles", async () => {
  await withBuddy(
    "PER-001-PER-002-PER-003-PER-004",
    { BUDDY_E2E_TRANSCRIPTS: "Let's practise ordering coffee|Let's practise ordering coffee" },
    async (page) => {
      const cards = page.getByRole("radio");
      await expect(cards).toHaveCount(3);
      const names = await page.locator(".partner-name").allInnerTexts();
      const descriptions = await page.locator(".partner-description").allInnerTexts();
      const avatars = await page.locator("button.partner img").evaluateAll((images) => (
        images.map((image) => (image as HTMLImageElement).src)
      ));
      for (const values of [names, descriptions, avatars]) expect(new Set(values).size).toBe(3);
      await expect(page.getByRole("radio", { name: /Buddy/ })).toHaveAttribute("aria-checked", "true");

      await page.getByRole("radio", { name: /Mia/ }).click();
      await expect(page.getByRole("radio", { name: /Mia/ })).toHaveAttribute("aria-checked", "true");
      const first = await sendVoiceTurn(page);
      expect(parsedOptions(await optionsOf(first)).partner).toBe("barista");
      const badge = page.getByLabel("Собеседник", { exact: true });
      await expect(badge).toContainText("Mia");
      await expect(badge.locator("img")).toHaveAttribute("src", "/partners/mia.svg");
      const firstAnswer = page.locator(".message.buddy").last();
      await expect(firstAnswer.locator(".label")).toContainText("Mia");
      await expect(firstAnswer.locator(".label img")).toHaveAttribute("src", "/partners/mia.svg");
      await expect(page.getByText("What can I get for you today?")).toBeVisible();

      await page.getByRole("button", { name: "Новый разговор" }).click();
      await expect(page.locator(".message")).toHaveCount(0);
      await expect(page.getByRole("radio")).toHaveCount(3);
      await page.getByRole("radio", { name: /Mr\. Clark/ }).click();
      const second = await sendVoiceTurn(page);
      expect(parsedOptions(await optionsOf(second)).partner).toBe("teacher");
      await expect(page.getByText(/Let's practise this phrase: "Could I have a latte, please\?"/)).toBeVisible();
      await expect(page.locator(".message.buddy .label")).toContainText("Mr. Clark");
    },
  );
});

// ---------- №2 Копирование и №3 экспорт ----------

test("[CPY-001][CPY-002][EXP-001][EXP-002] copies one message and exports the current conversation", async () => {
  await withBuddy(
    "CPY-001-CPY-002-EXP-001-EXP-002",
    { BUDDY_E2E_TRANSCRIPTS: "Old conversation line|First new line|Second new line" },
    async (page, app, scratch) => {
      const downloads = await useDownloads(app, scratch);
      await expect(page.getByRole("button", { name: "Скачать .md" })).toHaveCount(0);

      await sendVoiceTurn(page);
      await expect(page.getByText("Old conversation line")).toBeVisible();
      await page.getByRole("button", { name: "Новый разговор" }).click();
      await sendVoiceTurn(page);
      await sendVoiceTurn(page);
      await expect(page.locator(".message")).toHaveCount(4);

      await app.evaluate(({ clipboard }) => clipboard.writeText("stale"));
      await page.locator(".message.buddy").last().getByRole("button", { name: "Копировать" }).click();
      await expect.poll(() => readClipboard(app)).toBe(reply);
      await expect(page.locator(".message.buddy").last().getByRole("button", { name: "Скопировано" })).toBeVisible();

      const userMessage = page.locator(".message.user").last();
      await userMessage.getByRole("button", { name: "Копировать" }).click();
      await expect.poll(() => readClipboard(app)).toBe("Second new line");
      const pasted = await readClipboard(app);
      expect(pasted).not.toContain("Вы");
      expect(pasted).not.toContain("Buddy");
      expect(pasted).not.toContain(reply);

      await page.getByRole("button", { name: "Скачать .md" }).click();
      const file = await waitForMarkdown(downloads);
      expect(file).toMatch(/buddy-conversation-\d{4}-\d{2}-\d{2}-\d{4}\.md$/);
      await expect(page.getByText(/Разговор сохранён в папку «Загрузки»: buddy-conversation-/)).toBeVisible();

      const markdown = await readFile(file, "utf8");
      expect(markdown).not.toContain("Old conversation line");
      const headings = [...markdown.matchAll(/^### (\d+)\. (.+)$/gm)].map((match) => `${match[1]}. ${match[2]}`);
      expect(headings).toEqual(["1. Вы", "2. Buddy", "3. Вы", "4. Buddy"]);
      const order = ["First new line", reply, "Second new line", reply];
      let from = 0;
      for (const text of order) {
        const at = markdown.indexOf(text, from);
        expect(at, text).toBeGreaterThan(-1);
        from = at + text.length;
      }
    },
  );
});

// ---------- №13 Итоговый разбор и №15 критерии ----------

const richTranscript = "Yesterday I go to the park with my friends and we eat sandwiches and drink tea together";
const secondTranscript = "I see many birds and we eat lunch near the lake";

test("[REV-001][REV-002][REV-003][REV-004][CRT-001] shows a grounded review with criteria", async () => {
  await withBuddy(
    "REV-001-REV-002-REV-003-REV-004-CRT-001",
    { BUDDY_E2E_TRANSCRIPTS: `${richTranscript}|${secondTranscript}` },
    async (page) => {
      await expect(page.getByRole("button", { name: "Разбор разговора" })).toHaveCount(0);
      await sendVoiceTurn(page);
      await sendVoiceTurn(page);
      await expect(page.locator(".message")).toHaveCount(4);

      await page.getByRole("button", { name: "Разбор разговора" }).click();
      const panel = page.getByRole("region", { name: "Разбор разговора" });
      await expect(panel).toBeVisible();
      await expect(panel.getByRole("heading", { name: "Разбор разговора" })).toBeVisible();
      await expect(page.locator(".message")).toHaveCount(4);

      await expect(panel.locator(".review-item.highlight q")).toHaveText(richTranscript);
      await expect(panel.locator(".review-item.highlight p")).not.toBeEmpty();
      await expect(panel.locator(".review-item.mistake del")).toHaveText("I go");
      await expect(panel.locator(".review-item.mistake ins")).toHaveText("I went");
      await expect(panel.locator(".review-item.mistake p")).not.toBeEmpty();

      const criteria = panel.locator(".criterion");
      await expect(criteria).toHaveCount(4);
      for (let index = 0; index < 4; index += 1) {
        await expect(criteria.nth(index).locator("strong")).toHaveText("4 из 5");
        await expect(criteria.nth(index).locator("q")).toHaveText(richTranscript);
        await expect(criteria.nth(index).locator("p")).not.toBeEmpty();
      }
    },
  );
});

test("[REV-005] a conversation without mistakes has no invented corrections", async () => {
  await withBuddy(
    "REV-005",
    { BUDDY_E2E_TRANSCRIPTS: "I really enjoy learning English with new people every day" },
    async (page) => {
      await sendVoiceTurn(page);
      await page.getByRole("button", { name: "Разбор разговора" }).click();
      const panel = page.getByRole("region", { name: "Разбор разговора" });
      await expect(panel.getByText("Ошибок не найдено.")).toBeVisible();
      await expect(panel.locator("ins")).toHaveCount(0);
    },
  );
});

test("[REV-006] drops a mistake whose quote the learner never said", async () => {
  await withBuddy(
    "REV-006",
    {
      BUDDY_E2E_INVENTED_REVIEW: "1",
      BUDDY_E2E_TRANSCRIPTS: "I really enjoy learning English with new people every day",
    },
    async (page) => {
      await sendVoiceTurn(page);
      await page.getByRole("button", { name: "Разбор разговора" }).click();
      const panel = page.getByRole("region", { name: "Разбор разговора" });
      await expect(panel.getByText("Ошибок не найдено.")).toBeVisible();
      await expect(panel.getByText("This sentence was never said")).toHaveCount(0);
      await expect(panel.locator("ins")).toHaveCount(0);
    },
  );
});

test("[REV-007] keeps the feed and offers a retry after a review failure", async () => {
  await withBuddy(
    "REV-007",
    { BUDDY_E2E_REVIEW_FAIL: "1", BUDDY_E2E_TRANSCRIPTS: "I really enjoy learning English with new people every day" },
    async (page) => {
      await sendVoiceTurn(page);
      await page.getByRole("button", { name: "Разбор разговора" }).click();
      await expect(page.locator(".review-error")).toContainText("Не удалось получить разбор");
      await expect(page.getByRole("button", { name: "Повторить разбор" })).toBeVisible();
      await expect(page.locator(".message")).toHaveCount(2);
    },
  );
});

test("[CRT-002] marks every criterion as insufficient for one short phrase", async () => {
  await withBuddy(
    "CRT-002",
    { BUDDY_E2E_TRANSCRIPTS: "I like tea" },
    async (page) => {
      await sendVoiceTurn(page);
      await page.getByRole("button", { name: "Разбор разговора" }).click();
      const panel = page.getByRole("region", { name: "Разбор разговора" });
      await expect(panel.getByText("Недостаточно данных")).toHaveCount(4);
      await expect(panel.locator(".criterion q")).toHaveCount(0);
    },
  );
});

test("[CRT-003] drops a scored criterion whose example is not in the conversation", async () => {
  await withBuddy(
    "CRT-003",
    {
      BUDDY_E2E_CRITERIA_INVENTED: "1",
      BUDDY_E2E_TRANSCRIPTS: "Yesterday I go to the park with my friends and we eat sandwiches and drink tea together",
    },
    async (page) => {
      await sendVoiceTurn(page);
      await page.getByRole("button", { name: "Разбор разговора" }).click();
      const panel = page.getByRole("region", { name: "Разбор разговора" });
      await expect(panel.getByText("Недостаточно данных")).toHaveCount(4);
      await expect(panel.locator(".criterion q")).toHaveCount(0);
      await expect(panel.getByText("This example was never said by the learner")).toHaveCount(0);
    },
  );
});

// ---------- №17 Тренировка трудности ----------

test("[DRL-001][DRL-002][DRL-003] practices the exact reviewed difficulty and retries it", async () => {
  await withBuddy(
    "DRL-001-DRL-002-DRL-003",
    {
      BUDDY_E2E_TRANSCRIPTS: [
        richTranscript,
        "Yesterday I go to the park again",
        "Yesterday I went to the park",
      ].join("|"),
    },
    async (page) => {
      await sendVoiceTurn(page);
      await page.getByRole("button", { name: "Разбор разговора" }).click();
      await page.getByRole("button", { name: "Потренировать" }).click();
      const practice = page.getByRole("region", { name: "Тренировка" });
      await expect(practice).toBeVisible();
      await expect(practice.getByText("Tell me about three things you did yesterday.")).toBeVisible();
      await expect(page.locator(".conversation .message")).toHaveCount(2);

      await sendPracticeTurn(page);
      await expect(practice.getByText("Пока не получилось", { exact: true })).toBeVisible();
      await expect(practice.locator("q.attempt")).toHaveText("Yesterday I go to the park again");
      await expect(page.locator(".conversation .message")).toHaveCount(2);

      await page.getByRole("button", { name: "Ещё попытка" }).click();
      await sendPracticeTurn(page);
      await expect(practice.getByText("Получилось", { exact: true })).toBeVisible();
      await expect(practice.locator("q.attempt")).toHaveText("Yesterday I went to the park");
      await expect(practice.getByText("Tell me about three things you did yesterday.")).toBeVisible();
      await expect(page.locator(".conversation .message")).toHaveCount(2);
    },
  );
});
