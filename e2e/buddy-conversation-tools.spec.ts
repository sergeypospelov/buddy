import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { withBuddy } from "./buddy-helpers";

async function sendTurn(page: import("@playwright/test").Page): Promise<void> {
  await page.locator(".conversation").click();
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

test("[SD-012] копирует только текст выбранной реплики", async () => {
  await withBuddy("SD-012", async ({ page, app }) => {
    await page.locator(".conversation").click();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await response;
    const userMessage = page.locator(".message.user");
    const buddyMessage = page.locator(".message.buddy");
    await expect(userMessage).toContainText("I like to practice English");
    await expect(buddyMessage).toContainText("That sounds great!");

    await userMessage.getByRole("button", { name: "Скопировать реплику" }).click();
    await expect(userMessage.getByRole("button", { name: "Скопировать реплику" })).toHaveText("Скопировано");
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(
      "I like to practice English",
    );

    await buddyMessage.getByRole("button", { name: "Скопировать реплику" }).click();
    await expect(buddyMessage.getByRole("button", { name: "Скопировать реплику" })).toHaveText("Скопировано");
    const copied = await app.evaluate(({ clipboard }) => clipboard.readText());
    expect(copied).toBe("That sounds great!");
    expect(copied).not.toContain("Вы");
    expect(copied).not.toContain("Buddy");
    expect(copied).not.toContain("I like to practice English");
  });
});

test("[SD-013] экспортирует только текущий разговор в Markdown", async () => {
  await withBuddy("SD-013", async ({ page, app, scratch }) => {
    await sendTurn(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await sendTurn(page);
    await expect(page.getByText("I remember your English practice.")).toBeVisible();

    await page.getByRole("button", { name: "Новый разговор" }).click();
    await expect(page.locator(".message")).toHaveCount(0);
    await sendTurn(page);
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(2);

    const savePath = join(scratch, "exported-conversation.md");
    const downloadHandled = app.evaluate(
      ({ session }, target) =>
        new Promise<void>((resolveDownload) => {
          session.defaultSession.once("will-download", (_event, item) => {
            (globalThis as { __buddyDownloadName?: string }).__buddyDownloadName = item.getFilename();
            item.setSavePath(target);
            resolveDownload();
          });
        }),
      savePath,
    );
    await page.getByRole("button", { name: /Скачать разговор/ }).click();
    await downloadHandled;
    const suggestedName = await app.evaluate(
      () => (globalThis as { __buddyDownloadName?: string }).__buddyDownloadName ?? "",
    );
    expect(suggestedName).toMatch(/\.md$/);
    await expect
      .poll(async () => {
        try {
          return await readFile(savePath, "utf8");
        } catch {
          return "";
        }
      })
      .toContain("## Buddy");
    const markdown = await readFile(savePath, "utf8");
    expect(markdown).toContain("# Разговор с Buddy");
    expect(markdown).toContain("## Вы\n\nI like to practice English");
    expect(markdown).toContain("## Buddy\n\nThat sounds great!");
    expect(markdown.indexOf("## Вы")).toBeLessThan(markdown.indexOf("## Buddy"));
    expect((markdown.match(/## Вы/g) ?? []).length).toBe(1);
    expect((markdown.match(/## Buddy/g) ?? []).length).toBe(1);
    expect((markdown.match(/I like to practice English/g) ?? []).length).toBe(1);
    expect(markdown).not.toContain("I remember your English practice.");
  });
});
