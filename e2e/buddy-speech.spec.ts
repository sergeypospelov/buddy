import { expect, test, type Page } from "@playwright/test";
import { withBuddy } from "./buddy-helpers";

type SpeechEvents = { get: () => string[]; clear: () => void };

async function speechEvents(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    (window as unknown as { __buddySpeechEvents: SpeechEvents }).__buddySpeechEvents.get(),
  );
}

async function clearSpeechEvents(page: Page): Promise<void> {
  await page.evaluate(() =>
    (window as unknown as { __buddySpeechEvents: SpeechEvents }).__buddySpeechEvents.clear(),
  );
}

async function audioState(page: Page) {
  return page.locator("audio").evaluate((element) => {
    const audio = element as HTMLAudioElement;
    return {
      paused: audio.paused,
      currentTime: audio.currentTime,
      src: audio.getAttribute("src"),
      hidden: audio.hidden,
    };
  });
}

async function sendTurn(page: Page): Promise<void> {
  await page.locator(".conversation").click({ position: { x: 8, y: 8 } });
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

test("[SD-025][SD-026][SD-027] озвучивает реплику Buddy и останавливает звук перед записью", async () => {
  await withBuddy(
    "SD-025-SD-026-SD-027",
    async ({ page }) => {
      const reply = "That sounds great!";
      await sendTurn(page);
      const buddy = page.locator(".message.buddy");
      await expect(buddy.locator("p")).toHaveText(reply);
      await expect(buddy.getByRole("button", { name: "Озвучить реплику" })).toBeVisible();
      const audio = page.locator("audio");
      await expect(audio).toHaveCount(1);
      await expect(audio).toHaveAttribute("hidden", "");

      // The speech button requests synthesis of exactly this reply and plays it.
      const speechRequestPromise = page.waitForRequest(
        (request) =>
          request.url().endsWith("/v1/speech") && request.method() === "POST",
      );
      const speechResponsePromise = page.waitForResponse(
        (response) =>
          response.url().endsWith("/v1/speech") && response.status() === 200,
      );
      await buddy.getByRole("button", { name: "Озвучить реплику" }).click();
      const speechRequest = await speechRequestPromise;
      expect(speechRequest.postDataJSON()).toEqual({ text: reply });
      const speechResponse = await speechResponsePromise;
      expect(speechResponse.headers()["content-type"]).toBe("audio/wav");
      expect(speechResponse.headers()["cache-control"]).toBe("no-store");
      expect(parseInt(speechResponse.headers()["content-length"], 10)).toBeGreaterThan(1000);

      const stopButton = buddy.getByRole("button", {
        name: "Остановить озвучивание",
      });
      await expect(stopButton).toBeVisible();
      await expect(stopButton).toHaveText("Остановить");
      await expect(stopButton).toHaveAttribute("aria-pressed", "true");
      await expect(buddy.locator("p")).toHaveText(reply);
      await expect
        .poll(async () => (await audioState(page)).paused, { timeout: 5_000 })
        .toBe(false);

      // The audio element plays the WAV returned for this reply.
      const received = await page.evaluate(async () => {
        const audio = document.querySelector("audio") as HTMLAudioElement | null;
        if (!audio?.src) return null;
        const response = await fetch(audio.src);
        const bytes = new Uint8Array(await response.arrayBuffer());
        return {
          length: bytes.length,
          riff: String.fromCharCode(...bytes.slice(0, 4)),
          wave: String.fromCharCode(...bytes.slice(8, 12)),
        };
      });
      expect(received).not.toBeNull();
      expect(received!.length).toBeGreaterThan(1000);
      expect(received!.riff).toBe("RIFF");
      expect(received!.wave).toBe("WAVE");
      await expect
        .poll(async () => (await audioState(page)).currentTime, { timeout: 5_000 })
        .toBeGreaterThan(0.8);

      // Stopping pauses playback and resets the position to the beginning.
      const beforeStop = await audioState(page);
      expect(beforeStop.currentTime).toBeGreaterThan(0.8);
      await stopButton.click();
      const playButton = buddy.getByRole("button", { name: "Озвучить реплику" });
      await expect(playButton).toBeVisible();
      await expect(playButton).toHaveAttribute("aria-pressed", "false");
      const stopped = await audioState(page);
      expect(stopped.paused).toBe(true);
      expect(stopped.currentTime).toBe(0);
      expect(stopped.src).toBeNull();
      await expect(buddy.locator("p")).toHaveText(reply);

      // Starting again replays the same reply from the beginning.
      await clearSpeechEvents(page);
      const replayRequest = page.waitForRequest(
        (request) =>
          request.url().endsWith("/v1/speech") && request.method() === "POST",
      );
      const replayResponse = page.waitForResponse(
        (response) =>
          response.url().endsWith("/v1/speech") && response.status() === 200,
      );
      await playButton.click();
      expect((await replayRequest).postDataJSON()).toEqual({ text: reply });
      await replayResponse;
      await expect(stopButton).toBeVisible();
      await expect
        .poll(async () => (await audioState(page)).paused, { timeout: 5_000 })
        .toBe(false);
      const replayEvents = await speechEvents(page);
      const playEvent = replayEvents.find((event) => event.startsWith("play:"));
      expect(playEvent).toBe("play:0.000");
      const restarted = await audioState(page);
      expect(restarted.currentTime).toBeLessThan(beforeStop.currentTime);
      expect(restarted.hidden).toBe(true);

      // Starting the next recording stops playback synchronously before capture begins.
      const playingBeforeRecord = await audioState(page);
      expect(playingBeforeRecord.paused).toBe(false);
      await clearSpeechEvents(page);
      await page.getByRole("button", { name: "Записать", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      const recordStartEvents = await speechEvents(page);
      const pauseIndex = recordStartEvents.findIndex((event) => event.startsWith("pause:"));
      const gumIndex = recordStartEvents.findIndex((event) => event.startsWith("gum:"));
      expect(pauseIndex).toBeGreaterThanOrEqual(0);
      expect(gumIndex).toBeGreaterThan(pauseIndex);
      expect(recordStartEvents[gumIndex]).toBe("gum:stopped");
      expect(recordStartEvents[pauseIndex]).not.toContain("already");

      const duringRecording = await audioState(page);
      expect(duringRecording.paused).toBe(true);
      expect(duringRecording.currentTime).toBe(0);
      expect(duringRecording.src).toBeNull();
      await expect(
        buddy.getByRole("button", { name: "Озвучить реплику" }),
      ).toBeDisabled();
      await page.waitForTimeout(300);
      expect((await audioState(page)).paused).toBe(true);

      const nextTurn = page.waitForResponse(
        (response) =>
          response.url().endsWith("/v1/turns") && response.status() === 200,
      );
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      await nextTurn;
      await expect(page.locator(".message.user")).toHaveCount(2);
      const nextTranscript = page.locator(".message.user p").nth(1);
      await expect(nextTranscript).toHaveText("I like to practice English");
      expect(await nextTranscript.innerText()).not.toContain(reply);
      await expect(page.locator(".message.buddy p").nth(0)).toHaveText(reply);
      await expect(page.locator(".message.buddy p").nth(1)).toHaveText(
        "I remember your English practice.",
      );
      await expect(
        page.locator(".message.buddy").nth(0).getByRole("button", { name: "Озвучить реплику" }),
      ).toBeEnabled();
    },
    {
      initScript: () => {
        const events: string[] = [];
        const originalPlay = HTMLMediaElement.prototype.play;
        const originalPause = HTMLMediaElement.prototype.pause;
        HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
          events.push(`play:${this.currentTime.toFixed(3)}`);
          return originalPlay.apply(this);
        };
        HTMLMediaElement.prototype.pause = function (this: HTMLMediaElement) {
          events.push(`pause:${this.currentTime.toFixed(3)}:${this.paused ? "already" : "playing"}`);
          return originalPause.apply(this);
        };
        const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(
          navigator.mediaDevices,
        );
        Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
          configurable: true,
          value: async (...args: unknown[]) => {
            const audio = document.querySelector("audio");
            const playing = audio !== null && !(audio as HTMLAudioElement).paused;
            events.push(`gum:${playing ? "playing" : "stopped"}`);
            return originalGetUserMedia(
              ...(args as Parameters<MediaDevices["getUserMedia"]>),
            );
          },
        });
        Object.defineProperty(window, "__buddySpeechEvents", {
          value: {
            get: () => [...events],
            clear: () => {
              events.length = 0;
            },
          },
        });
      },
    },
  );
});
