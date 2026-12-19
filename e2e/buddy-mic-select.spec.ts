import { expect, test, type Page } from "@playwright/test";
import { withBuddy } from "./buddy-helpers";

async function micCalls(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    (
      window as unknown as {
        __buddyMicSelect: { getCalls: () => string[] };
      }
    ).__buddyMicSelect.getCalls(),
  );
}

test("[SD-018][SD-019] показывает список микрофонов и использует выбранный источник", async () => {
  await withBuddy(
    "SD-018-SD-019",
    async ({ page }) => {
      const meter = page.getByRole("meter", { name: "Уровень микрофона" });
      const level = async () => Number(await meter.getAttribute("aria-valuenow"));
      const select = page.getByRole("combobox", { name: "Микрофон" });

      await expect(select).toBeVisible();
      await expect
        .poll(() => select.locator("option").allTextContents(), { timeout: 5_000 })
        .toEqual(["Встроенный микрофон", "Гарнитура"]);
      await expect(select).toHaveValue("builtin-mic");
      expect(await micCalls(page)).toEqual([]);

      // The built-in microphone is quiet; the meter reflects its signal.
      await page.getByRole("button", { name: "Записать", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await expect(select).toBeDisabled();
      await expect.poll(level, { timeout: 5_000 }).toBeGreaterThanOrEqual(6);
      await page.waitForTimeout(250);
      const builtinLevel = await level();
      expect(builtinLevel).toBeLessThan(40);
      expect(await micCalls(page)).toEqual(["builtin-mic"]);
      const firstResponse = page.waitForResponse(
        (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
      );
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      await firstResponse;
      await expect(
        page.getByRole("button", { name: "Записать", exact: true }),
      ).toBeVisible();
      await expect(select).toBeEnabled();

      // Switching to the headset changes the current selection and next source.
      await select.selectOption({ label: "Гарнитура" });
      await expect(select).toHaveValue("headset-mic");
      await page.getByRole("button", { name: "Записать", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await expect.poll(level, { timeout: 5_000 }).toBeGreaterThanOrEqual(40);
      await page.waitForTimeout(250);
      const headsetLevel = await level();
      expect(headsetLevel).toBeGreaterThan(builtinLevel * 2);
      expect(await micCalls(page)).toEqual(["builtin-mic", "headset-mic"]);
      const secondResponse = page.waitForResponse(
        (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
      );
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      await secondResponse;
      await expect(
        page.getByRole("button", { name: "Записать", exact: true }),
      ).toBeVisible();
      await expect(meter).toHaveAttribute("aria-valuenow", "0");
      await expect(meter).toHaveAttribute("data-active", "false");
    },
    {
      initScript: () => {
        const gains: Record<string, number> = {
          "builtin-mic": 0.03,
          "headset-mic": 0.4,
        };
        const calls: string[] = [];
        let current: {
          context: AudioContext;
          destination: MediaStreamAudioDestinationNode;
        } | null = null;
        const devices = [
          {
            deviceId: "builtin-mic",
            kind: "audioinput",
            label: "Встроенный микрофон",
            groupId: "builtin",
          },
          {
            deviceId: "headset-mic",
            kind: "audioinput",
            label: "Гарнитура",
            groupId: "headset",
          },
        ];
        Object.defineProperty(navigator.mediaDevices, "enumerateDevices", {
          configurable: true,
          value: async () => devices,
        });
        Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
          configurable: true,
          value: async (constraints: {
            audio?: true | { deviceId?: string | { exact?: string } };
          }) => {
            const audio = constraints.audio;
            let deviceId = "";
            if (audio && typeof audio === "object" && audio.deviceId) {
              deviceId =
                typeof audio.deviceId === "string"
                  ? audio.deviceId
                  : (audio.deviceId.exact ?? "");
            }
            calls.push(deviceId);
            if (current) {
              await current.context.close().catch(() => undefined);
            }
            const context = new AudioContext();
            const oscillator = context.createOscillator();
            oscillator.frequency.value = 220;
            const gain = context.createGain();
            gain.gain.value = gains[deviceId] ?? 0.1;
            const destination = context.createMediaStreamDestination();
            oscillator.connect(gain);
            gain.connect(destination);
            oscillator.start();
            await context.resume();
            current = { context, destination };
            return destination.stream;
          },
        });
        Object.defineProperty(window, "__buddyMicSelect", {
          value: { getCalls: () => [...calls] },
        });
      },
    },
  );
});
