import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const root = resolve(import.meta.dirname, "..");
const webDir = join(root, "desktop", "out");
const electronDir = join(root, "desktop", "node_modules", "electron");
const wav = join(import.meta.dirname, "fixtures", "speech.wav");
const origin = "http://127.0.0.1:8080";
const demoMode = process.env.BUDDY_E2E_DEMO === "1";
const demoSlowMo = demoMode ? 500 : 0;
const demoPauseMs = demoMode ? 1_500 : 0;
const videoDir = process.env.BUDDY_E2E_VIDEO_DIR;

async function demoPause(): Promise<void> {
  if (demoMode)
    await new Promise((resolvePause) => setTimeout(resolvePause, demoPauseMs));
}

async function closeBuddy(
  app: ElectronApplication | undefined,
  scenarioIds: string,
): Promise<void> {
  if (!app) return;
  const video = videoDir ? app.windows()[0]?.video() : undefined;
  await demoPause();
  await app.close();
  if (videoDir && video) {
    await video.saveAs(join(videoDir, `e2e-${scenarioIds}.webm`));
    await video.delete();
  }
}

function electronExecutable(): string {
  return process.platform === "darwin"
    ? join(electronDir, "dist", "Electron.app", "Contents", "MacOS", "Electron")
    : join(electronDir, "dist", "electron");
}

async function portIsFree(): Promise<boolean> {
  return new Promise((resolveFree) => {
    const socket = createConnection({ host: "127.0.0.1", port: 8080 });
    socket.once("connect", () => {
      socket.destroy();
      resolveFree(false);
    });
    socket.once("error", () => resolveFree(true));
  });
}

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/healthz`);
      if (response.ok) return;
    } catch {
      /* The process is still starting. */
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error("Go service did not become ready within 8 seconds");
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveExit();
    }, 2_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

async function startGo(scratch: string): Promise<ChildProcess> {
  if (!(await portIsFree()))
    throw new Error("127.0.0.1:8080 is already in use");
  const binary = join(scratch, "buddy-server");
  execFileSync("go", ["build", "-tags", "e2e", "-o", binary, "."], {
    cwd: join(root, "server"),
    stdio: "pipe",
  });
  const child = spawn(binary, ["-web", webDir], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.setEncoding("utf8");
  try {
    await waitForHealth();
    return child;
  } catch (error) {
    await stopProcess(child);
    throw error;
  }
}

async function launchBuddy(userDataDir: string): Promise<ElectronApplication> {
  const app = await electron.launch({
    executablePath: electronExecutable(),
    slowMo: demoSlowMo,
    args: [
      join(root, "desktop"),
      "--enable-sandbox",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `--use-file-for-fake-audio-capture=${wav}`,
      `--user-data-dir=${userDataDir}`,
    ],
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "0" },
    ...(videoDir
      ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 720 } } }
      : {}),
  });
  const args = app.process().spawnargs;
  expect(args, "Electron must run with sandbox enabled").toContain(
    "--enable-sandbox",
  );
  expect(args.join(" ")).not.toMatch(/--(?:no|disable)-sandbox/);
  await demoPause();
  return app;
}

test("[SD-001][SD-002][SD-005] sends one voice turn after Space keyup through Go", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");
    await expect(
      page.getByText("Чтобы начать, скажите что-нибудь по-английски."),
    ).toBeVisible();

    await expect(
      page.getByText(
        "Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.",
      ),
    ).toBeVisible();
    await page.locator(".brand").click();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) turns.push(request.method());
    });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    expect(turns).toEqual([]);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.keyboard.up("Space");
    await response;
    expect(turns).toEqual(["POST"]);
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    const conversationText = await page.locator(".conversation").innerText();
    expect(conversationText.indexOf("I like to practice English")).toBeLessThan(
      conversationText.indexOf("That sounds great!"),
    );
  } finally {
    await closeBuddy(app, "SD-001-SD-002-SD-005");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-006] sends ordered history on the second voice turn", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const requests: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) requests.push(request.method());
    });

    await page.locator(".brand").click();
    const firstResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await firstResponse;
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    const secondResult = await secondResponse;

    expect(requests).toHaveLength(2);
    expect(await secondResult.headerValue("x-e2e-history")).toBe(
      JSON.stringify([
        { role: "user", text: "I like to practice English" },
        { role: "buddy", text: "That sounds great!" },
      ]),
    );
    await expect(
      page.getByText("I remember your English practice."),
    ).toBeVisible();
    await expect(page.getByText("I like to practice English")).toHaveCount(2);
    const conversationText = await page.locator(".conversation").innerText();
    expect(conversationText.indexOf("I like to practice English")).toBeLessThan(
      conversationText.indexOf("That sounds great!"),
    );
    expect(conversationText.indexOf("That sounds great!")).toBeLessThan(
      conversationText.indexOf("I remember your English practice."),
    );
  } finally {
    await closeBuddy(app, "SD-006");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-003] sends a non-empty recording from the screen button", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) turns.push(request.method());
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    expect(turns).toEqual(["POST"]);
  } finally {
    await closeBuddy(app, "SD-003");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-004] rejects no-byte recording without POST", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      class EmptyRecorder {
        state = "inactive";
        mimeType = "audio/webm";
        stream: MediaStream;
        onstop: (() => void) | null = null;
        constructor(stream: MediaStream) {
          this.stream = stream;
        }
        start() {
          this.state = "recording";
        }
        stop() {
          this.state = "inactive";
          this.onstop?.();
        }
      }
      (
        window as unknown as { MediaRecorder: typeof EmptyRecorder }
      ).MediaRecorder = EmptyRecorder;
    });
    await page.reload();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) turns.push(request.method());
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(
      page.getByText("Не удалось записать звук. Попробуйте ещё раз."),
    ).toBeVisible();
    expect(turns).toEqual([]);
  } finally {
    await closeBuddy(app, "SD-004");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-007] retries the same failed turn without duplicating history", async () => {
  process.env.BUDDY_E2E_RETRY_SECOND = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const statuses: number[] = [];
    page.on("response", (response) => {
      if (response.url().endsWith("/v1/turns")) statuses.push(response.status());
    });
    const sendRecording = async () => {
      await page.locator(".brand").click();
      await page.keyboard.down("Space");
      await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
      await page.keyboard.up("Space");
    };
    const transcript = page.getByText("I like to practice English", { exact: true });
    const firstReply = page.getByText("That sounds great!", { exact: true });
    await sendRecording();
    await expect(firstReply).toBeVisible();
    await sendRecording();
    const retry = page.getByRole("button", { name: "Повторить" });
    await expect(retry).toBeVisible();
    await expect(transcript).toHaveCount(1);
    await expect(firstReply).toBeVisible();
    await retry.click();
    // The Go fake only accepts the retry if the audio digest and parsed history match.
    await expect(page.getByText("I remember your English practice.", { exact: true })).toHaveCount(1);
    await expect(transcript).toHaveCount(2);
    await expect(firstReply).toHaveCount(1);
    expect(statuses).toEqual([200, 504, 200]);
  } finally {
    delete process.env.BUDDY_E2E_RETRY_SECOND;
    await closeBuddy(app, "SD-007");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-008] offers a new recording for an empty transcript", async () => {
  process.env.BUDDY_E2E_EMPTY_TRANSCRIPT = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let posts = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) posts += 1;
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(
      page.getByText("Не удалось разобрать запись. Запишите реплику заново."),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Записать заново" }),
    ).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(0);
    expect(posts).toBe(1);
  } finally {
    delete process.env.BUDDY_E2E_EMPTY_TRANSCRIPT;
    await closeBuddy(app, "SD-008");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-009][SD-010] offers and replaces an optional English warm-up topic", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Записать" })).toBeVisible();
    await page.getByRole("button", { name: "Предложить тему" }).click();

    const topic = page.locator(".topic-suggestion");
    await expect(topic).toBeVisible();
    await expect(topic).toHaveAttribute("lang", "en");
    await expect(topic).toContainText("?");
    const firstTopic = await topic.textContent();
    await page.getByRole("button", { name: "Другая тема" }).click();
    await expect(topic).toBeVisible();
    expect(await topic.textContent()).not.toBe(firstTopic);
    await expect(page.getByRole("button", { name: "Записать" })).toBeVisible();
  } finally {
    await closeBuddy(app, "SD-009-SD-010");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-011] records an own topic without adding the suggestion to history", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Предложить тему" }).click();
    const topic = page.locator(".topic-suggestion");
    const suggestedTopic = await topic.textContent();
    expect(suggestedTopic).toBeTruthy();

    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    expect(await (await response).headerValue("x-e2e-history")).toBe("[]");
    await expect(page.getByText("I like to practice English", { exact: true })).toBeVisible();
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(2);
    await expect(page.locator(".conversation")).not.toContainText(suggestedTopic!);
    await expect(topic).toHaveCount(0);
  } finally {
    await closeBuddy(app, "SD-011");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-012][SD-013] copies only the selected user or Buddy message", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    const userMessage = page.locator(".message.user");
    const buddyMessage = page.locator(".message.buddy");
    await expect(userMessage).toContainText("I like to practice English");
    await expect(buddyMessage).toContainText("That sounds great!");

    await userMessage.getByRole("button", { name: "Копировать" }).click();
    await expect.poll(() => app!.evaluate(({ clipboard }) => clipboard.readText())).toBe("I like to practice English");
    await expect(page.getByText("Реплика скопирована.", { exact: true })).toBeVisible();

    await buddyMessage.getByRole("button", { name: "Копировать" }).click();
    await expect.poll(() => app!.evaluate(({ clipboard }) => clipboard.readText())).toBe("That sounds great!");
    await expect(page.locator(".message")).toHaveCount(2);
  } finally {
    await closeBuddy(app, "SD-012-SD-013");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-014][SD-015] downloads the current dialogue as ordered Markdown", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    await expect(page.locator(".message")).toHaveCount(2);

    const downloadPath = join(scratch, "buddy-dialogue.md");
    const downloaded = app.evaluate(({ session }, savePath) => new Promise<string>((resolveDownload, rejectDownload) => {
      session.defaultSession.once("will-download", (_event, item) => {
        item.setSavePath(savePath);
        item.once("done", (_downloadEvent, state) => {
          if (state === "completed") resolveDownload(item.getFilename());
          else rejectDownload(new Error(`Download finished with state: ${state}`));
        });
      });
    }), downloadPath);
    await page.getByRole("button", { name: "Скачать .md" }).click();
    await expect(page.getByText("Разговор сохранён в buddy-dialogue.md.", { exact: true })).toBeVisible();
    expect(await downloaded).toBe("buddy-dialogue.md");
    const markdown = await readFile(downloadPath, "utf8");
    expect(markdown).toBe("# Диалог Buddy\n\n## Вы\n\nI like to practice English\n\n## Buddy\n\nThat sounds great!\n");
  } finally {
    await closeBuddy(app, "SD-014-SD-015");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

async function peakMicrophoneLevel(page: Page): Promise<number> {
  let peak = 0;
  for (let sample = 0; sample < 12; sample += 1) {
    const value = await page.getByRole("meter", { name: "Уровень микрофона" }).getAttribute("aria-valuenow");
    peak = Math.max(peak, Number(value ?? 0));
    await page.waitForTimeout(50);
  }
  return peak;
}

async function mockAnalyserAmplitude(page: Page, amplitude: number): Promise<void> {
  await page.addInitScript((level) => {
    class FakeAudioContext {
      state: AudioContextState = "running";
      async resume() { this.state = "running"; }
      async close() { this.state = "closed"; }
      createAnalyser() {
        return {
          fftSize: 256,
          getByteTimeDomainData(samples: Uint8Array) {
            for (let index = 0; index < samples.length; index += 1) {
              samples[index] = 128 + (index % 2 === 0 ? level : -level);
            }
          },
        } as AnalyserNode;
      }
      createMediaStreamSource() {
        return { connect: () => undefined } as unknown as MediaStreamAudioSourceNode;
      }
    }
    window.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
  }, amplitude);
  await page.reload();
}

test("[SD-016][SD-018] measures loudness and resets after recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let quietApp: ElectronApplication | undefined;
  let loudApp: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);

    quietApp = await launchBuddy(join(scratch, "quiet-profile"));
    const quietPage = await quietApp.firstWindow();
    await mockAnalyserAmplitude(quietPage, 4);
    await quietPage.getByRole("button", { name: "Записать" }).click();
    await expect(quietPage.getByRole("meter", { name: "Уровень микрофона" })).toBeVisible();
    const quietLevel = await peakMicrophoneLevel(quietPage);
    await closeBuddy(quietApp, "SD-016-quiet");
    quietApp = undefined;

    loudApp = await launchBuddy(join(scratch, "loud-profile"));
    const loudPage = await loudApp.firstWindow();
    await mockAnalyserAmplitude(loudPage, 24);
    await loudPage.getByRole("button", { name: "Записать" }).click();
    const loudLevel = await peakMicrophoneLevel(loudPage);
    expect(loudLevel).toBeGreaterThan(quietLevel);

    const response = loudPage.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await loudPage.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    await expect(loudPage.getByRole("meter", { name: "Уровень микрофона" })).toHaveAttribute("aria-valuenow", "0");
  } finally {
    await closeBuddy(quietApp, "SD-016-quiet");
    await closeBuddy(loudApp, "SD-016-SD-018");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-017] stays inactive for silence and an unavailable microphone", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await mockAnalyserAmplitude(page, 0);
    const meter = page.getByRole("meter", { name: "Уровень микрофона" });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(meter).toBeVisible();
    expect(await peakMicrophoneLevel(page)).toBe(0);

    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "mediaDevices", {
        value: {
          enumerateDevices: async () => [],
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          getUserMedia: async () => {
            throw new DOMException("denied", "NotAllowedError");
          },
        },
      });
    });
    await page.reload();
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByText(/Разрешите Buddy доступ/)).toBeVisible();
    await expect(meter).toHaveAttribute("aria-valuenow", "0");
  } finally {
    await closeBuddy(app, "SD-017");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-019][SD-020] selects the microphone used by the next recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      const mediaDevices = navigator.mediaDevices;
      const getUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);
      const requests: string[] = [];
      Object.assign(window, { __microphoneRequests: requests });
      Object.defineProperty(navigator, "mediaDevices", {
        value: {
          enumerateDevices: async () => [
            { deviceId: "builtin", kind: "audioinput", label: "Встроенный микрофон", groupId: "internal" },
            { deviceId: "headset", kind: "audioinput", label: "Гарнитура", groupId: "usb" },
          ],
          getUserMedia: async (constraints: MediaStreamConstraints) => {
            const audio = constraints.audio as MediaTrackConstraints | undefined;
            const deviceId = audio?.deviceId as { exact?: string } | undefined;
            requests.push(deviceId?.exact ?? "default");
            return getUserMedia({ audio: true, video: false });
          },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      });
    });
    await mockAnalyserAmplitude(page, 24);
    const select = page.getByLabel("Микрофон", { exact: true });
    await expect(select).toBeVisible();
    await expect(page.getByRole("option", { name: "Встроенный микрофон" })).toHaveCount(1);
    await expect(page.getByRole("option", { name: "Гарнитура" })).toHaveCount(1);
    expect(await select.inputValue()).toBe("");

    const record = async () => {
      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
      );
      await page.getByRole("button", { name: "Записать" }).click();
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      await response;
    };
    await record();
    await expect(page.locator(".message")).toHaveCount(2);
    await select.selectOption("headset");
    await expect(select).toHaveValue("headset");
    await record();
    await expect(page.locator(".message")).toHaveCount(4);
    await expect(page.getByText("That sounds great!", { exact: true })).toHaveCount(1);
    expect(await page.evaluate(() => (window as unknown as { __microphoneRequests: string[] }).__microphoneRequests)).toEqual(["default", "headset"]);
  } finally {
    await closeBuddy(app, "SD-019-SD-020");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("denial and early keyup leave recording inactive", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "mediaDevices", {
        value: {
          enumerateDevices: async () => [],
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          getUserMedia: async () => {
            throw new DOMException("denied", "NotAllowedError");
          },
        },
      });
    });
    await page.reload();
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByText(/Разрешите Buddy доступ/)).toBeVisible();
    await page.keyboard.down("Space");
    await page.keyboard.up("Space");
    await expect(page.getByRole("button", { name: "Записать" })).toBeVisible();
  } finally {
    if (app) await app.close();
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});
