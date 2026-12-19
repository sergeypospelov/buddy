import { expect, test, type Page } from "@playwright/test";
import { withBuddy } from "./buddy-helpers";

async function sendTurn(page: Page): Promise<void> {
  await page.locator(".conversation").click();
  const responsePromise = page.waitForResponse(
    (response) =>
      response.url().endsWith("/v1/turns") && response.status() === 200,
  );
  await page.keyboard.down("Space");
  await expect(
    page.getByRole("button", { name: "Остановить и отправить" }),
  ).toBeVisible();
  await page.keyboard.up("Space");
  await responsePromise;
}

test("[SD-020][SD-021] переключает сложность речи и сохраняет историю", async () => {
  await withBuddy("SD-020-SD-021", async ({ page }) => {
    const select = page.getByRole("combobox", { name: "Сложность речи" });
    await expect(select).toBeVisible();
    await expect(select).toHaveValue("simple");

    await sendTurn(page);
    await expect(page.locator(".message")).toHaveCount(2);
    const simpleReply = "That sounds great!";
    await expect(
      page.getByText(simpleReply, { exact: true }),
    ).toBeVisible();

    // Switching to complex keeps the existing history intact.
    await select.selectOption("complex");
    await expect(select).toHaveValue("complex");
    await expect(page.locator(".message")).toHaveCount(2);
    await expect(
      page.getByText(simpleReply, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("I like to practice English", { exact: true }),
    ).toBeVisible();

    await sendTurn(page);
    await expect(page.locator(".message")).toHaveCount(4);
    const complexReply = page
      .locator(".message.buddy p")
      .filter({ hasText: "fascinating perspective" });
    await expect(complexReply).toBeVisible();
    const complexText = await complexReply.innerText();
    expect(complexText).not.toBe(simpleReply);
    expect(complexText.split(/\s+/).length).toBeGreaterThan(
      simpleReply.split(/\s+/).length + 5,
    );
    expect(complexText.length).toBeGreaterThan(simpleReply.length * 3);
    const complexWords = new Set(
      complexText.toLowerCase().match(/[a-z']+/g) ?? [],
    );
    expect(complexWords.size).toBeGreaterThan(10);
    await expect(
      page.getByText(simpleReply, { exact: true }),
    ).toBeVisible();

    // Switching back also preserves history and returns to short replies.
    await select.selectOption("simple");
    await expect(select).toHaveValue("simple");
    await expect(page.locator(".message")).toHaveCount(4);
    await expect(complexReply).toBeVisible();
    await expect(
      page.getByText("I like to practice English", { exact: true }),
    ).toHaveCount(2);

    await sendTurn(page);
    await expect(page.locator(".message")).toHaveCount(6);
    const buddyReplies = page.locator(".message.buddy p");
    await expect(buddyReplies).toHaveCount(3);
    expect(await buddyReplies.nth(0).innerText()).toBe(simpleReply);
    expect(await buddyReplies.nth(1).innerText()).toBe(complexText);
    expect(await buddyReplies.nth(2).innerText()).toBe(simpleReply);
    await expect(
      page.getByText("I like to practice English", { exact: true }),
    ).toHaveCount(3);
  });
});
