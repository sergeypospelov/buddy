import { expect, test } from "@playwright/test";
import { withBuddy } from "./buddy-helpers";

test("[SD-009][SD-010][SD-011] предлагает тему для разминки и не мешает говорить на свою", async () => {
  await withBuddy("SD-009-SD-010-SD-011", async ({ page }) => {
    await expect(
      page.getByText("Чтобы начать, скажите что-нибудь по-английски."),
    ).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(0);

    const topicRequest = page.waitForRequest(
      (request) =>
        request.url().endsWith("/v1/topics") && request.method() === "POST",
    );
    const topicResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/topics") && response.status() === 200,
    );
    await page.getByRole("button", { name: "Предложить тему" }).click();
    await topicRequest;
    await topicResponse;
    const question = page.locator(".topic-question");
    await expect(question).toBeVisible();
    const firstQuestion = (await question.innerText()).trim();
    expect(firstQuestion.length).toBeGreaterThan(10);
    expect(firstQuestion).toMatch(/[a-z]/i);
    await expect(page.locator(".message")).toHaveCount(0);

    const secondRequestPromise = page.waitForRequest(
      (request) =>
        request.url().endsWith("/v1/topics") && request.method() === "POST",
    );
    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/topics") && response.status() === 200,
    );
    await page.getByRole("button", { name: "Другая тема" }).click();
    const secondRequest = await secondRequestPromise;
    await secondResponse;
    expect(secondRequest.postDataJSON()).toEqual({ exclude: [firstQuestion] });
    await expect
      .poll(async () => (await question.innerText()).trim())
      .not.toBe(firstQuestion);
    const secondQuestion = (await question.innerText()).trim();
    expect(secondQuestion.length).toBeGreaterThan(10);
    expect(secondQuestion).not.toBe(firstQuestion);

    await page.locator(".conversation").click();
    const turnResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await turnResponse;
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(2);
    await expect(page.locator(".topic-question")).toHaveCount(0);
  });
});
