import { expect, test, type Locator, type Page } from "@playwright/test";
import { withBuddy } from "./buddy-helpers";

async function expectImageLoaded(image: Locator) {
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(0);
}

async function sendTurn(page: Page) {
  await page.locator(".conversation").click({ position: { x: 8, y: 8 } });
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

test("[SD-022][SD-023][SD-024] выбирает собеседника с именем, аватаром и своим промптом", async () => {
  await withBuddy(
    "SD-022-SD-023-SD-024",
    async ({ page }) => {
      // At least two characters with distinct names, descriptions and loaded avatars.
      const picker = page.getByRole("radiogroup", { name: "Выбор собеседника" });
      await expect(picker).toBeVisible();
      const cards = picker.getByRole("radio");
      await expect(cards).toHaveCount(2);

      const emmaCard = cards.nth(0);
      const marcoCard = cards.nth(1);
      await expect(emmaCard).toContainText("Emma");
      await expect(emmaCard).toContainText("Преподаватель");
      await expect(marcoCard).toContainText("Marco");
      await expect(marcoCard).toContainText("Бариста");
      await expect(emmaCard).toHaveAttribute("aria-checked", "true");
      await expect(marcoCard).toHaveAttribute("aria-checked", "false");
      await expect(page.locator(".character-picker-head")).toContainText("Emma");

      const emmaDescription = (
        await emmaCard.locator(".character-description").innerText()
      ).trim();
      const marcoDescription = (
        await marcoCard.locator(".character-description").innerText()
      ).trim();
      expect(emmaDescription.length).toBeGreaterThan(10);
      expect(marcoDescription.length).toBeGreaterThan(10);
      expect(emmaDescription).not.toBe(marcoDescription);

      const emmaCardAvatar = emmaCard.locator("img");
      const marcoCardAvatar = marcoCard.locator("img");
      await expectImageLoaded(emmaCardAvatar);
      await expectImageLoaded(marcoCardAvatar);
      const emmaSrc = await emmaCardAvatar.getAttribute("src");
      const marcoSrc = await marcoCardAvatar.getAttribute("src");
      expect(emmaSrc).toBeTruthy();
      expect(marcoSrc).toBeTruthy();
      expect(emmaSrc).not.toBe(marcoSrc);

      // Teacher replies to the phrase and is shown as the author.
      await sendTurn(page);
      const teacherReply = "Great idea! Let's practise ordering coffee together. How would you like to begin?";
      const teacherMessage = page
        .locator(".message.buddy")
        .filter({ hasText: teacherReply });
      await expect(teacherMessage).toBeVisible();
      await expect(teacherMessage.locator(".label")).toHaveText(
        "Emma · Преподаватель",
      );
      await expect(teacherMessage.locator(".message-avatar")).toHaveAttribute(
        "src",
        emmaSrc!,
      );
      await expectImageLoaded(teacherMessage.locator(".message-avatar"));

      // Switching to the barista marks the new selection and keeps the old reply author.
      await marcoCard.click();
      await expect(marcoCard).toHaveAttribute("aria-checked", "true");
      await expect(emmaCard).toHaveAttribute("aria-checked", "false");
      await expect(page.locator(".character-picker-head")).toContainText("Marco");
      await expect(teacherMessage.locator(".label")).toHaveText(
        "Emma · Преподаватель",
      );

      // Barista answers the same phrase in character with own name/avatar.
      await sendTurn(page);
      const baristaReply = "Welcome to Buddy Café! What can I get for you today?";
      const baristaMessage = page
        .locator(".message.buddy")
        .filter({ hasText: baristaReply });
      await expect(baristaMessage).toBeVisible();
      await expect(baristaMessage.locator(".label")).toHaveText(
        "Marco · Бариста Buddy Café",
      );
      await expect(baristaMessage.locator(".message-avatar")).toHaveAttribute(
        "src",
        marcoSrc!,
      );
      await expectImageLoaded(baristaMessage.locator(".message-avatar"));
      expect(baristaReply).not.toBe(teacherReply);
      await expect(page.locator(".message.buddy")).toHaveCount(2);
      await expect(
        page.getByText("Let's practise ordering coffee", { exact: true }),
      ).toHaveCount(2);

      // Switching back to the teacher restores teacher prompts and keeps the barista reply.
      await emmaCard.click();
      await expect(emmaCard).toHaveAttribute("aria-checked", "true");
      await expect(baristaMessage.locator(".label")).toHaveText(
        "Marco · Бариста Buddy Café",
      );
      await sendTurn(page);
      await expect(page.locator(".message.buddy")).toHaveCount(3);
      const thirdBuddy = page.locator(".message.buddy").nth(2);
      await expect(thirdBuddy.locator(".label")).toHaveText(
        "Emma · Преподаватель",
      );
      await expect(thirdBuddy.locator("p")).toHaveText(teacherReply);
    },
    { env: { BUDDY_E2E_TRANSCRIPT: "Let's practise ordering coffee" } },
  );
});
