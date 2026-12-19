import { expect, test, type Page } from "@playwright/test";
import { withBuddy } from "./buddy-helpers";

type MicControl = {
  setGain: (value: number) => void;
  disconnect: () => void;
};

async function setMicGain(page: Page, value: number): Promise<void> {
  await page.evaluate((gain) => {
    (window as unknown as { __buddyMic: MicControl }).__buddyMic.setGain(gain);
  }, value);
}

async function disconnectMic(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __buddyMic: MicControl }).__buddyMic.disconnect();
  });
}

async function startButtonRecording(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Записать", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Остановить и отправить" }),
  ).toBeVisible();
}

async function stopRecordingAndWaitTurn(page: Page): Promise<void> {
  const response = page.waitForResponse(
    (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
  );
  await page.getByRole("button", { name: "Остановить и отправить" }).click();
  await response;
  await expect(
    page.getByRole("button", { name: "Записать", exact: true }),
  ).toBeVisible();
}

test("[SD-014][SD-015][SD-016][SD-017] показывает живую шкалу микрофона и сбрасывает её", async () => {
  await withBuddy(
    "SD-014-SD-017",
    async ({ page }) => {
      const meter = page.getByRole("meter", { name: "Уровень микрофона" });
      const meterLabel = page.locator(".meter-label");
      const level = async () => Number(await meter.getAttribute("aria-valuenow"));

      await expect(meter).toBeVisible();
      await expect(meter).toHaveAttribute("aria-valuemin", "0");
      await expect(meter).toHaveAttribute("aria-valuemax", "100");
      await expect(meter).toHaveAttribute("aria-valuenow", "0");
      await expect(meter).toHaveAttribute("data-active", "false");
      await expect(meterLabel).toHaveText("Неактивен");

      // A whisper produces a clearly lower level than full voice.
      await setMicGain(page, 0.03);
      await startButtonRecording(page);
      await expect(meter).toHaveAttribute("data-active", "true");
      await expect.poll(level, { timeout: 5_000 }).toBeGreaterThanOrEqual(6);
      await page.waitForTimeout(250);
      const whisperLevel = await level();
      expect(whisperLevel).toBeGreaterThanOrEqual(6);
      expect(whisperLevel).toBeLessThan(40);
      await expect(meterLabel).toHaveText(`${whisperLevel}%`);
      await expect(meter).toHaveAttribute("aria-valuetext", `${whisperLevel}%`);
      await stopRecordingAndWaitTurn(page);
      // Stopping recording returns the meter to its inactive state.
      await expect(meter).toHaveAttribute("aria-valuenow", "0");
      await expect(meter).toHaveAttribute("data-active", "false");
      await expect(meterLabel).toHaveText("Неактивен");

      await setMicGain(page, 0.4);
      await startButtonRecording(page);
      await expect.poll(level, { timeout: 5_000 }).toBeGreaterThanOrEqual(40);
      await page.waitForTimeout(250);
      const loudLevel = await level();
      expect(loudLevel).toBeGreaterThan(whisperLevel * 2);
      expect(loudLevel).toBeLessThanOrEqual(100);
      await stopRecordingAndWaitTurn(page);
      await expect(meter).toHaveAttribute("aria-valuenow", "0");
      await expect(meter).toHaveAttribute("data-active", "false");

      // A pause drops the level to zero while recording continues.
      await setMicGain(page, 0.25);
      await startButtonRecording(page);
      await expect.poll(level, { timeout: 5_000 }).toBeGreaterThanOrEqual(20);
      await setMicGain(page, 0);
      await expect.poll(level, { timeout: 5_000 }).toBe(0);
      await expect(meterLabel).toHaveText("Тишина");
      await expect(meter).toHaveAttribute("data-active", "true");
      await page.waitForTimeout(350);
      expect(await level()).toBe(0);
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await setMicGain(page, 0.25);
      await expect.poll(level, { timeout: 5_000 }).toBeGreaterThanOrEqual(20);
      await stopRecordingAndWaitTurn(page);

      // A disconnected microphone keeps the meter at zero.
      await setMicGain(page, 0.3);
      await startButtonRecording(page);
      await expect.poll(level, { timeout: 5_000 }).toBeGreaterThanOrEqual(20);
      await disconnectMic(page);
      await expect.poll(level, { timeout: 5_000 }).toBe(0);
      for (let sample = 0; sample < 5; sample += 1) {
        await page.waitForTimeout(80);
        expect(await level()).toBe(0);
      }
      if (
        await page
          .getByRole("button", { name: "Остановить и отправить" })
          .isVisible()
      ) {
        await stopRecordingAndWaitTurn(page);
      }
      await expect(
        page.getByRole("button", { name: "Записать", exact: true }),
      ).toBeVisible();
      await expect(meter).toHaveAttribute("aria-valuenow", "0");
      await expect(meter).toHaveAttribute("data-active", "false");
      await expect(meterLabel).toHaveText("Неактивен");
    },
    {
      initScript: () => {
        const control = {
          gain: 0,
          current: null as {
            context: AudioContext;
            gain: GainNode;
            destination: MediaStreamAudioDestinationNode;
          } | null,
        };
        Object.defineProperty(window, "__buddyMic", {
          value: {
            setGain(value: number) {
              control.gain = value;
              if (control.current) {
                control.current.gain.gain.value = value;
              }
            },
            disconnect() {
              control.current?.destination.stream
                .getTracks()
                .forEach((track) => track.stop());
            },
            getCalls() {
              return [] as string[];
            },
          },
        });
        navigator.mediaDevices.getUserMedia = async () => {
          if (control.current) {
            await control.current.context.close().catch(() => undefined);
          }
          const context = new AudioContext();
          const oscillator = context.createOscillator();
          oscillator.frequency.value = 220;
          const gain = context.createGain();
          gain.gain.value = control.gain;
          const destination = context.createMediaStreamDestination();
          oscillator.connect(gain);
          gain.connect(destination);
          oscillator.start();
          await context.resume();
          control.current = { context, gain, destination };
          return destination.stream;
        };
      },
    },
  );
});
