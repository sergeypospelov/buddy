import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { sendVoiceTurn, withBuddy } from "./harness";

const transcript = "I like to practice English";
const reply = "That sounds great!";

async function clipboardText(app: ElectronApplication): Promise<string> {
  return app.evaluate(({ clipboard }) => clipboard.readText());
}

function message(page: Page, text: string) {
  return page.locator(".message").filter({ has: page.getByText(text, { exact: true }) });
}

async function optionsOf(response: Awaited<ReturnType<typeof sendVoiceTurn>>) {
  return JSON.parse((await response.headerValue("x-e2e-options")) ?? "{}") as {
    partner: string;
    level: string;
    opener?: string;
  };
}

// ---------- №2 Копирование реплики ----------

test("[CPY-001][CPY-002] copies only the text of one message", async () => {
  await withBuddy("CPY-001-CPY-002", {}, async (page, app) => {
    await sendVoiceTurn(page);
    await expect(page.getByText(reply, { exact: true })).toBeVisible();
    await app.evaluate(({ clipboard }) => clipboard.writeText("stale"));

    await message(page, reply).getByRole("button", { name: /Копировать/ }).click();
    await expect(message(page, reply).getByRole("button", { name: /Скопировано/ })).toBeVisible();
    await expect.poll(() => clipboardText(app)).toBe(reply);

    await message(page, transcript).getByRole("button", { name: /Копировать/ }).click();
    await expect.poll(() => clipboardText(app)).toBe(transcript);
    // Pasting gives exactly one line: no author label, no neighbour message.
    const pasted = await clipboardText(app);
    expect(pasted).not.toContain("Вы");
    expect(pasted).not.toContain("Buddy");
    expect(pasted).not.toContain(reply);
  });
});

// ---------- №3 Экспорт разговора ----------

async function useDownloads(app: ElectronApplication, scratch: string): Promise<string> {
  const dir = join(scratch, "Downloads");
  await mkdir(dir, { recursive: true });
  await app.evaluate(({ app: electronApp }, path) => electronApp.setPath("downloads", path), dir);
  return dir;
}

async function downloadedFile(dir: string): Promise<string> {
  let files: string[] = [];
  await expect.poll(async () => (files = (await readdir(dir)).filter((name) => name.endsWith(".md"))).length).toBe(1);
  return join(dir, files[0]);
}

test("[EXP-001] downloads the open conversation as a .md file", async () => {
  await withBuddy("EXP-001", {}, async (page, app, scratch) => {
    const dir = await useDownloads(app, scratch);
    await expect(page.getByRole("button", { name: "Скачать .md" })).toHaveCount(0);
    await sendVoiceTurn(page);
    await expect(page.getByText(reply, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Скачать .md" }).click();
    const file = await downloadedFile(dir);
    expect(file).toMatch(/buddy-conversation-\d{4}-\d{2}-\d{2}-\d{4}\.md$/);
    await expect(page.getByText(/Разговор сохранён в папку «Загрузки»: buddy-conversation-/)).toBeVisible();
  });
});

test("[EXP-002] export keeps order and authors of the current conversation only", async () => {
  await withBuddy(
    "EXP-002",
    { BUDDY_E2E_TRANSCRIPTS: "Old conversation line|First new line|Second new line" },
    async (page, app, scratch) => {
      const dir = await useDownloads(app, scratch);
      await sendVoiceTurn(page);
      await expect(page.getByText("Old conversation line")).toBeVisible();
      await page.getByRole("button", { name: "Новый разговор" }).click();
      await expect(page.locator(".message")).toHaveCount(0);

      await sendVoiceTurn(page);
      await expect(page.getByText("First new line")).toBeVisible();
      await sendVoiceTurn(page);
      await expect(page.getByText("Second new line")).toBeVisible();
      await page.getByRole("button", { name: "Скачать .md" }).click();

      const markdown = await readFile(await downloadedFile(dir), "utf8");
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

// ---------- №1 Первая тема ----------

test("[TOP-001][TOP-002] suggests a warm-up question and a different one on request", async () => {
  await withBuddy("TOP-001-TOP-002", {}, async (page) => {
    await page.getByRole("button", { name: "Предложить тему" }).click();
    const question = page.locator(".message.buddy p");
    await expect(question).toHaveCount(1);
    let previous = await question.innerText();
    expect(previous).toMatch(/^[A-Za-z][A-Za-z ,'.]+\?$/);
    for (let i = 0; i < 5; i++) {
      await page.getByRole("button", { name: "Другая тема" }).click();
      await expect(question).not.toHaveText(previous);
      await expect(page.locator(".message")).toHaveCount(1);
      previous = await question.innerText();
    }
  });
});

test("[TOP-003] answering the warm-up question continues from it", async () => {
  await withBuddy("TOP-003", {}, async (page) => {
    await page.getByRole("button", { name: "Предложить тему" }).click();
    const question = await page.locator(".message.buddy p").innerText();
    const response = await sendVoiceTurn(page);
    expect((await optionsOf(response)).opener).toBe(question);
    await expect(page.getByText("Interesting answer! Tell me more about it.")).toBeVisible();
    await expect(page.locator(".message p")).toHaveText([question, transcript, "Interesting answer! Tell me more about it."]);
    await expect(page.getByRole("button", { name: "Другая тема" })).toHaveCount(0);
  });
});

test("[TOP-004] recording on your own topic needs no suggested question", async () => {
  await withBuddy("TOP-004", {}, async (page) => {
    await expect(page.getByRole("button", { name: "Предложить тему" })).toBeVisible();
    const response = await sendVoiceTurn(page);
    expect((await optionsOf(response)).opener).toBeUndefined();
    await expect(page.locator(".message p")).toHaveText([transcript, reply]);
  });
});

// ---------- №6 Сложность речи ----------

test("[LVL-001] switching speech level keeps the conversation", async () => {
  await withBuddy("LVL-001", {}, async (page) => {
    await expect(page.getByRole("button", { name: "Простая" })).toHaveAttribute("aria-pressed", "true");
    expect((await optionsOf(await sendVoiceTurn(page))).level).toBe("simple");
    await expect(page.getByText(reply, { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Сложная" }).click();
    await expect(page.getByRole("button", { name: "Сложная" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".message")).toHaveCount(2);

    const second = await sendVoiceTurn(page);
    expect((await optionsOf(second)).level).toBe("advanced");
    expect(await second.headerValue("x-e2e-history")).toBe(
      JSON.stringify([{ role: "user", text: transcript }, { role: "buddy", text: reply }]),
    );
    await expect(page.locator(".message p")).toHaveText([
      transcript,
      reply,
      transcript,
      "I vividly recall your enthusiasm for honing your English, and it's genuinely inspiring.",
    ]);
  });
});

test("[LVL-002] the same question gets a simple or a richer answer", async () => {
  await withBuddy("LVL-002", {}, async (page) => {
    await sendVoiceTurn(page);
    const simple = await page.locator(".message.buddy p").last().innerText();
    await page.getByRole("button", { name: "Новый разговор" }).click();
    await page.getByRole("button", { name: "Сложная" }).click();
    const response = await sendVoiceTurn(page);
    expect((await optionsOf(response)).level).toBe("advanced");
    await expect(page.locator(".message.buddy p")).toHaveCount(1);
    const advanced = await page.locator(".message.buddy p").last().innerText();
    expect(simple).toBe(reply);
    expect(advanced).toBe("That's a splendid pursuit; what sparked your enthusiasm for it?");
  });
});

// ---------- №8 Выбор собеседника ----------

test("[PER-001] offers several partners with names, descriptions and avatars", async () => {
  await withBuddy("PER-001", {}, async (page) => {
    const cards = page.getByRole("radio");
    await expect(cards).toHaveCount(3);
    const names = await page.locator(".partner-name").allInnerTexts();
    const descriptions = await page.locator(".partner-description").allInnerTexts();
    const avatars = await page.locator("button.partner img").evaluateAll((images) => images.map((image) => (image as HTMLImageElement).src));
    for (const list of [names, descriptions, avatars]) expect(new Set(list).size).toBe(3);
    await expect(page.getByRole("radio", { name: /Buddy/ })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("radio", { name: /Mia/ }).click();
    await expect(page.getByRole("radio", { name: /Mia/ })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("radio", { name: /Buddy/ })).toHaveAttribute("aria-checked", "false");
  });
});

test("[PER-002] the chosen partner's name and avatar are shown in the dialogue", async () => {
  await withBuddy("PER-002", {}, async (page) => {
    await page.getByRole("radio", { name: /Mia/ }).click();
    const response = await sendVoiceTurn(page);
    expect((await optionsOf(response)).partner).toBe("barista");
    const badge = page.getByLabel("Собеседник", { exact: true });
    await expect(badge).toHaveText("Mia");
    await expect(badge.locator("img")).toHaveAttribute("src", "/partners/mia.svg");
    const answer = page.locator(".message.buddy");
    await expect(answer.locator(".label")).toHaveText("Mia");
    await expect(answer.locator(".label img")).toHaveAttribute("src", "/partners/mia.svg");
  });
});

test("[PER-003] each partner answers in its own role", async () => {
  await withBuddy("PER-003", { BUDDY_E2E_TRANSCRIPTS: "Let's practise ordering coffee" }, async (page) => {
    await page.getByRole("radio", { name: /Mia/ }).click();
    expect((await optionsOf(await sendVoiceTurn(page))).partner).toBe("barista");
    await expect(page.getByText(/What can I get you today\?/)).toBeVisible();

    await page.getByRole("button", { name: "Новый разговор" }).click();
    await page.getByRole("radio", { name: /Mr\. Clark/ }).click();
    expect((await optionsOf(await sendVoiceTurn(page))).partner).toBe("teacher");
    await expect(page.getByText(/Let's practise this phrase: "Could I have a latte, please\?"/)).toBeVisible();
    await expect(page.locator(".message.buddy .label")).toHaveText("Mr. Clark");
  });
});

test("[PER-004] changing the partner starts a new conversation", async () => {
  await withBuddy("PER-004", {}, async (page) => {
    await page.getByRole("radio", { name: /Mr\. Clark/ }).click();
    await sendVoiceTurn(page);
    await expect(page.locator(".message")).toHaveCount(2);
    await expect(page.getByRole("radio")).toHaveCount(0);

    await page.getByRole("button", { name: "Новый разговор" }).click();
    await expect(page.locator(".message")).toHaveCount(0);
    await expect(page.getByRole("radio")).toHaveCount(3);
    await page.getByRole("radio", { name: /Buddy/ }).click();
    await expect(page.getByLabel("Собеседник", { exact: true })).toHaveText("Buddy");
  });
});

// ---------- №13 Итоговый разбор ----------

const openReview = async (page: Page) => {
  await page.getByRole("button", { name: "Разбор разговора" }).click();
  const panel = page.getByRole("region", { name: "Разбор разговора" });
  await expect(panel).toBeVisible();
  return panel;
};

test("[REV-001][REV-002] review is available on request after the user speaks", async () => {
  await withBuddy("REV-001-REV-002", {}, async (page) => {
    await expect(page.getByRole("button", { name: "Разбор разговора" })).toHaveCount(0);
    await page.getByRole("button", { name: "Предложить тему" }).click();
    await expect(page.getByRole("button", { name: "Разбор разговора" })).toBeDisabled();

    await sendVoiceTurn(page);
    await expect(page.getByText("Interesting answer! Tell me more about it.")).toBeVisible();
    const before = await page.locator(".message p").allInnerTexts();
    const panel = await openReview(page);
    await expect(panel.getByRole("heading", { name: "Что получилось" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Записать" })).toBeDisabled();

    await panel.getByRole("button", { name: "Вернуться к разговору" }).click();
    await expect(page.locator(".message p")).toHaveText(before);
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();
  });
});

test("[REV-003] review quotes a phrase that went well", async () => {
  await withBuddy("REV-003", {}, async (page) => {
    await sendVoiceTurn(page);
    const panel = await openReview(page);
    const highlight = panel.locator(".highlight");
    await expect(highlight.locator("q")).toHaveText(transcript);
    await expect(highlight.locator("p")).not.toBeEmpty();
  });
});

test("[REV-004] review shows the quote, a correction and an explanation", async () => {
  await withBuddy("REV-004", { BUDDY_E2E_TRANSCRIPTS: "Yesterday I go to the park" }, async (page) => {
    await sendVoiceTurn(page);
    const panel = await openReview(page);
    const mistakes = panel.locator(".mistake");
    await expect(mistakes).toHaveCount(1);
    await expect(mistakes.locator("del")).toHaveText("I go");
    await expect(mistakes.locator("ins")).toHaveText("I went");
    await expect(mistakes.locator("p")).toContainText("Past Simple");
    // The fake model also returned an invented quote; it must not be shown.
    await expect(panel.getByText("I has went")).toHaveCount(0);
  });
});

test("[REV-005] review does not invent mistakes", async () => {
  await withBuddy("REV-005", {}, async (page) => {
    await sendVoiceTurn(page);
    const panel = await openReview(page);
    await expect(panel.getByText("Ошибок не найдено.")).toBeVisible();
    await expect(panel.locator(".mistake")).toHaveCount(0);
    await expect(panel.getByText("I has went")).toHaveCount(0);
  });
});

test("[REV-006] a failed review can be retried without losing the conversation", async () => {
  await withBuddy("REV-006", { BUDDY_E2E_REVIEW_FAIL_FIRST: "1" }, async (page) => {
    await sendVoiceTurn(page);
    await page.getByRole("button", { name: "Разбор разговора" }).click();
    await expect(page.getByText("Не удалось получить разбор. Разговор сохранён, попробуйте ещё раз.")).toBeVisible();
    await expect(page.locator(".message p")).toHaveText([transcript, reply]);
    await page.getByRole("button", { name: "Повторить разбор" }).click();
    await expect(page.getByRole("region", { name: "Разбор разговора" })).toBeVisible();
  });
});

// ---------- №15 Оценки по критериям ----------

const criteriaNames = ["Грамматика", "Согласованность времён", "Словарный запас", "Связность речи"];

test("[CRT-001] each score comes with an example and an explanation", async () => {
  const lines = ["Yesterday I went to the park with my sister and we played football together", "My sister won because she is much faster than me"];
  await withBuddy("CRT-001", { BUDDY_E2E_TRANSCRIPTS: lines.join("|") }, async (page) => {
    await sendVoiceTurn(page);
    await sendVoiceTurn(page);
    await expect(page.getByText(lines[1])).toBeVisible();
    const panel = await openReview(page);
    const criteria = panel.locator(".criterion");
    await expect(criteria).toHaveCount(4);
    for (const [index, name] of criteriaNames.entries()) {
      const criterion = criteria.nth(index);
      await expect(criterion).toContainText(name);
      await expect(criterion.locator("strong")).toHaveText(/^[1-5] из 5$/);
      const example = await criterion.locator("q").innerText();
      expect(lines.some((line) => line.includes(example))).toBe(true);
      await expect(criterion.locator("p")).not.toBeEmpty();
    }
  });
});

test("[CRT-002] too little speech gives «Недостаточно данных»", async () => {
  await withBuddy("CRT-002", {}, async (page) => {
    await sendVoiceTurn(page);
    const panel = await openReview(page);
    const criteria = panel.locator(".criterion");
    await expect(criteria).toHaveCount(4);
    for (const [index, name] of criteriaNames.entries()) {
      await expect(criteria.nth(index)).toContainText(name);
      await expect(criteria.nth(index)).toContainText("Недостаточно данных");
      await expect(criteria.nth(index).locator("q")).toHaveCount(0);
    }
  });
});

// ---------- №17 Упражнение по замечанию ----------

async function sendPracticeAttempt(page: Page) {
  await page.getByRole("heading", { name: "Тренировка" }).click();
  const response = page.waitForResponse(
    (value) => value.url().endsWith("/v1/practice/attempt") && value.status() === 200,
  );
  await page.keyboard.down("Space");
  await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
  await page.keyboard.up("Space");
  return response;
}

const practiceTranscripts = ["Yesterday I go to the park", "Yesterday I go to the cinema", "Yesterday I went to the cinema with friends"];

async function startPractice(page: Page) {
  await sendVoiceTurn(page);
  await expect(page.getByText(practiceTranscripts[0])).toBeVisible();
  const panel = await openReview(page);
  await panel.locator(".mistake").getByRole("button", { name: "Потренировать" }).click();
  const practice = page.getByRole("region", { name: "Тренировка" });
  await expect(practice).toBeVisible();
  return practice;
}

test("[DRL-001] an exercise targets the marked difficulty", async () => {
  await withBuddy("DRL-001", { BUDDY_E2E_TRANSCRIPTS: practiceTranscripts.join("|") }, async (page) => {
    const practice = await startPractice(page);
    await expect(practice.locator("del")).toHaveText("I go");
    await expect(practice.locator("ins")).toHaveText("I went");
    await expect(practice.locator(".task")).toHaveText("Tell me about what you did yesterday. Use the past tense in every sentence.");
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();
  });
});

test("[DRL-002][DRL-003] feedback on the difficulty and a retry on the same task", async () => {
  await withBuddy("DRL-002-DRL-003", { BUDDY_E2E_TRANSCRIPTS: practiceTranscripts.join("|") }, async (page) => {
    const practice = await startPractice(page);
    const task = await practice.locator(".task").innerText();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) turns.push(request.url());
    });

    const first = await sendPracticeAttempt(page);
    await expect(practice.locator(".attempt")).toHaveText(practiceTranscripts[1]);
    await expect(practice.locator(".verdict strong")).toHaveText("Пока не получилось");
    await expect(practice.locator(".verdict p")).toContainText("I went");

    await practice.getByRole("button", { name: "Ещё попытка" }).click();
    await expect(practice.locator(".attempt")).toHaveCount(0);
    await expect(practice.locator(".task")).toHaveText(task);
    const second = await sendPracticeAttempt(page);
    await expect(practice.locator(".attempt")).toHaveText(practiceTranscripts[2]);
    await expect(practice.locator(".verdict strong")).toHaveText("Получилось");

    // The retry went to the same task and difficulty, and nothing reached the conversation.
    for (const response of [first, second]) {
      expect(JSON.parse((await response.headerValue("x-e2e-practice")) ?? "{}")).toEqual({ task, correction: "I went" });
    }
    expect(turns).toEqual([]);
    await practice.getByRole("button", { name: "Вернуться к разбору" }).click();
    await page.getByRole("button", { name: "Вернуться к разговору" }).click();
    await expect(page.locator(".message p")).toHaveText([practiceTranscripts[0], reply]);
  });
});
