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
const demoSlowMo = process.env.BUDDY_E2E_DEMO === "1" ? 150 : 0;
const videoDir = process.env.BUDDY_E2E_VIDEO_DIR;

async function demoPause(): Promise<void> {
  if (demoSlowMo)
    await new Promise((resolvePause) => setTimeout(resolvePause, demoSlowMo));
}

async function closeBuddy(
  app: ElectronApplication | undefined,
  scenarioIds: string,
): Promise<void> {
  if (!app) return;
  const video = videoDir ? app.windows()[0]?.video() : undefined;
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

async function installClipAudioLog(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const log: Array<{ type: string; value: number }> = [];
    (
      window as unknown as {
        __clipAudioLog: Array<{ type: string; value: number }>;
      }
    ).__clipAudioLog = log;
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLMediaElement.prototype,
      "currentTime",
    );
    if (descriptor?.get && descriptor.set) {
      Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
        configurable: true,
        get: descriptor.get,
        set(value: number) {
          log.push({ type: "seek", value });
          descriptor.set!.call(this, value);
        },
      });
    }
    const originalPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      log.push({ type: "play", value: this.currentTime });
      return originalPlay.call(this);
    };
  });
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
    await page.locator(".conversation").click();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/reply")) turns.push(request.method());
    });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    expect(turns).toEqual([]);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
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
      if (request.url().endsWith("/v1/reply")) requests.push(request.method());
    });

    await page.locator(".conversation").click();
    const firstResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/reply") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    await page.keyboard.up("Space");
    await firstResponse;
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/reply") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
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
      if (request.url().endsWith("/v1/transcribe")) turns.push(request.method());
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/transcribe") && value.status() === 200,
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
      if (request.url().endsWith("/v1/transcribe")) turns.push(request.method());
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

test("[SD-007] keeps the transcript and retries only reply generation", async () => {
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
      if (response.url().endsWith("/v1/reply")) statuses.push(response.status());
    });
    const sendRecording = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
      await page.waitForTimeout(150);
      await page.keyboard.up("Space");
    };
    const transcript = page.getByText("I like to practice English", { exact: true });
    const firstReply = page.getByText("That sounds great!", { exact: true });
    await sendRecording();
    await expect(firstReply).toBeVisible();
    await sendRecording();
    const retry = page.getByRole("button", { name: "Повторить" });
    await expect(retry).toBeVisible();
    await expect(transcript).toHaveCount(2);
    await expect(firstReply).toHaveCount(1);
    await retry.click();
    // The Go fake only accepts the retry if the transcript and parsed history match.
    await expect(page.getByText("I remember your English practice.", { exact: true })).toHaveCount(1);
    await expect(transcript).toHaveCount(2);
    await expect(firstReply).toHaveCount(1);
    expect(statuses).toEqual([200, 504, 504, 504, 200]);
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
      if (request.url().endsWith("/v1/transcribe")) posts += 1;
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

test("[SD-009][SD-010] copies only the text of the selected message", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.locator(".conversation").click();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    await page.keyboard.up("Space");
    await response;
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const userCopy = page
      .locator(".message.user")
      .getByRole("button", { name: "Копировать реплику Вы" });
    await userCopy.click();
    await expect(userCopy).toHaveText("Скопировано");
    expect(
      await app.evaluate(({ clipboard }) => clipboard.readText()),
    ).toBe("I like to practice English");

    const buddyCopy = page
      .locator(".message.buddy")
      .getByRole("button", { name: "Копировать реплику Buddy" });
    await buddyCopy.click();
    await expect(buddyCopy).toHaveText("Скопировано");
    expect(
      await app.evaluate(({ clipboard }) => clipboard.readText()),
    ).toBe("That sounds great!");
  } finally {
    await closeBuddy(app, "SD-009-SD-010");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-013][SD-014] shows a live draft while recording and replaces it with the final transcript", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.route("**/v1/reply", async (route) => {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 400));
      await route.continue();
    });
    const replies: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/reply")) replies.push(request.method());
    });
    const draft = page.locator(".message.draft");
    const finalUserMessages = page.locator(".message.user:not(.draft)");
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(draft).toContainText("I like to practice English");
    await expect(draft).toContainText("черновик");
    await expect(finalUserMessages).toHaveCount(0);
    expect(replies).toEqual([]);

    // A pause while still recording must not submit the turn.
    await page.waitForTimeout(1000);
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(finalUserMessages).toHaveCount(0);
    expect(replies).toEqual([]);

    await page.keyboard.up("Space");
    await expect(page.getByText("Buddy готовит ответ")).toBeVisible();
    await expect(draft).toHaveCount(0);
    await expect(finalUserMessages).toHaveCount(1);
    await expect(finalUserMessages.first()).toContainText(
      "I like to practice English",
    );
    await expect(page.getByText("That sounds great!")).toHaveCount(1);
    expect(replies).toEqual(["POST"]);
  } finally {
    await closeBuddy(app, "SD-013-SD-014");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-015] cancelling a recording removes the live draft without a turn", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (
        request.url().endsWith("/v1/transcribe") ||
        request.url().endsWith("/v1/reply")
      )
        turns.push(request.url());
    });
    const draft = page.locator(".message.draft");
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(draft).toContainText("I like to practice English");

    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await page.keyboard.up("Space");
    await expect(
      page.getByText("Запись отменена: окно Buddy больше не активно."),
    ).toBeVisible();
    await expect(draft).toHaveCount(0);
    await page.waitForTimeout(500);
    await expect(page.locator(".message")).toHaveCount(0);
    expect(turns).toEqual([]);
  } finally {
    await closeBuddy(app, "SD-015");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-016][SD-017][SD-018] speaks Buddy's reply, stops it and restarts from the beginning", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.locator(".conversation").click();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    await page.keyboard.up("Space");
    await response;
    const buddyText = page.getByText("That sounds great!");
    await expect(buddyText).toBeVisible();

    const speak = page
      .locator(".message.buddy")
      .getByRole("button", { name: "Озвучить реплику Buddy" });
    const avatar = page.locator(".message.buddy .avatar");
    const mouth = async () =>
      Number(await avatar.getAttribute("data-mouth"));

    await speak.click();
    await expect(speak).toHaveText("Остановить");
    await expect(buddyText).toBeVisible();
    await expect.poll(mouth).toBeGreaterThan(0.2);

    await speak.click();
    await expect(speak).toHaveText("Озвучить");
    await expect(avatar).toHaveAttribute("data-mouth", "0.00");

    await speak.click();
    await expect(speak).toHaveText("Остановить");
    await expect.poll(mouth).toBeGreaterThan(0.2);

    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(speak).toHaveText("Озвучить");
    await expect(avatar).toHaveAttribute("data-mouth", "0.00");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await page.keyboard.up("Space");
  } finally {
    await closeBuddy(app, "SD-016-SD-017-SD-018");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-019][SD-020][SD-021] syncs the avatar mouth with the spoken audio", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.locator(".conversation").click();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    await page.keyboard.up("Space");
    await response;
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const speak = page
      .locator(".message.buddy")
      .getByRole("button", { name: "Озвучить реплику Buddy" });
    const avatar = page.locator(".message.buddy .avatar");
    const mouth = async () =>
      Number(await avatar.getAttribute("data-mouth"));

    await speak.click();
    await expect(speak).toHaveText("Остановить");
    // The fake WAV has a loud tone, an audible pause, then another loud tone.
    await expect.poll(mouth).toBeGreaterThan(0.2);
    await expect.poll(mouth).toBeLessThan(0.05);
    await expect(speak).toHaveText("Озвучить", { timeout: 5_000 });
    await expect(avatar).toHaveAttribute("data-mouth", "0.00");

    // Replaying starts both audio and mouth movement from the phrase beginning.
    await speak.click();
    await expect(speak).toHaveText("Остановить");
    await expect.poll(mouth).toBeGreaterThan(0.2);
    await speak.click();
    await expect(speak).toHaveText("Озвучить");
    await expect(avatar).toHaveAttribute("data-mouth", "0.00");
    await speak.click();
    await expect(speak).toHaveText("Остановить");
    await expect.poll(mouth).toBeGreaterThan(0.2);
    await speak.click();
  } finally {
    await closeBuddy(app, "SD-019-SD-020-SD-021");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-011][SD-012] shows live mic level while recording and resets after stop", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      const controlled = window as unknown as {
        __denyMic?: boolean;
        __setMicGain?: (value: number) => void;
      };
      Object.defineProperty(navigator, "mediaDevices", {
        value: {
          getUserMedia: async () => {
            if (controlled.__denyMic)
              throw new DOMException("denied", "NotAllowedError");
            const context = new AudioContext();
            const oscillator = context.createOscillator();
            oscillator.frequency.value = 440;
            const gain = context.createGain();
            gain.gain.value = 0;
            oscillator.connect(gain);
            const destination = context.createMediaStreamDestination();
            gain.connect(destination);
            oscillator.start();
            controlled.__setMicGain = (value: number) => {
              gain.gain.value = value;
            };
            await context.resume();
            return destination.stream;
          },
        },
      });
    });
    await page.reload();
    const meter = page.getByRole("meter", { name: "Уровень микрофона" });
    const readLevel = async () =>
      Number(await meter.getAttribute("aria-valuenow"));

    await expect(meter).toHaveAttribute("aria-valuenow", "0");
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();

    await page.evaluate(() =>
      (window as unknown as { __setMicGain: (v: number) => void }).__setMicGain(
        0.01,
      ),
    );
    await page.waitForTimeout(500);
    const quiet = await readLevel();
    expect(quiet).toBeGreaterThan(0);

    await page.evaluate(() =>
      (window as unknown as { __setMicGain: (v: number) => void }).__setMicGain(
        0.9,
      ),
    );
    await page.waitForTimeout(500);
    const loud = await readLevel();
    expect(loud).toBeGreaterThan(quiet + 20);

    await page.evaluate(() =>
      (window as unknown as { __setMicGain: (v: number) => void }).__setMicGain(
        0,
      ),
    );
    await expect.poll(readLevel).toBeLessThanOrEqual(2);
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(meter).toHaveAttribute("aria-valuenow", "0");
    await expect(meter).toHaveAttribute("aria-valuetext", "неактивна");
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();

    await page.evaluate(() => {
      (window as unknown as { __denyMic?: boolean }).__denyMic = true;
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByText(/Разрешите Buddy доступ/)).toBeVisible();
    await expect(meter).toHaveAttribute("aria-valuenow", "0");
    await expect(meter).toHaveAttribute("aria-valuetext", "неактивна");
  } finally {
    await closeBuddy(app, "SD-011-SD-012");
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

test("[SD-024] exports the open conversation as a markdown file", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let transcript = "From an earlier conversation";
    await page.route("**/v1/transcribe", (route) =>
      route.fulfill({ json: { transcript } }),
    );
    const sendTurn = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await page.waitForTimeout(150);
      await page.keyboard.up("Space");
    };

    const firstReply = page.waitForResponse(
      (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
    );
    await sendTurn();
    await firstReply;
    await expect(page.getByText("From an earlier conversation")).toBeVisible();

    // A reload starts a new conversation, so the earlier messages must not leak into the export.
    transcript = "Only the open conversation";
    await page.reload();
    await expect(
      page.getByText("Чтобы начать, скажите что-нибудь по-английски."),
    ).toBeVisible();
    const reply = page.waitForResponse(
      (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
    );
    await sendTurn();
    await reply;
    await expect(page.getByText("Only the open conversation")).toBeVisible();

    // Electron otherwise opens a native save dialog; the test picks the path itself.
    const exportPath = join(scratch, "buddy-conversation.md");
    await app.evaluate(({ session }, savePath) => {
      const state = globalThis as { __buddyDownloadName?: string };
      session.defaultSession.once("will-download", (_event, item) => {
        state.__buddyDownloadName = item.getFilename();
        item.setSavePath(savePath);
      });
    }, exportPath);
    const expected =
      "# Разговор Buddy\n\n**Вы:**\nOnly the open conversation\n\n**Buddy:**\nThat sounds great!\n";
    await page.getByRole("button", { name: "Скачать .md" }).click();
    await expect
      .poll(async () => readFile(exportPath, "utf8").catch(() => ""))
      .toBe(expected);
    expect(
      await app.evaluate(() =>
        (globalThis as { __buddyDownloadName?: string }).__buddyDownloadName,
      ),
    ).toBe("buddy-conversation.md");
    expect(await readFile(exportPath, "utf8")).not.toContain("From an earlier conversation");
  } finally {
    await closeBuddy(app, "SD-024");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-025][SD-026] switches speech complexity without clearing the conversation", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const replyBodies: Array<{
      transcript: string;
      complexity: string;
      character: string;
      history: Array<{ role: string; text: string }>;
    }> = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/reply"))
        replyBodies.push(request.postDataJSON());
    });
    const sendTurn = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await page.waitForTimeout(150);
      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
      );
      await page.keyboard.up("Space");
      await response;
    };

    const simple = page.getByRole("button", { name: "Простая речь" });
    const complex = page.getByRole("button", { name: "Сложная речь" });
    await expect(simple).toHaveAttribute("aria-pressed", "true");
    await sendTurn();
    await expect(page.getByText("That sounds great!")).toBeVisible();

    await complex.click();
    await expect(complex).toHaveAttribute("aria-pressed", "true");
    await expect(simple).toHaveAttribute("aria-pressed", "false");
    // Switching complexity must keep the already started conversation intact.
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.getByText("That sounds great!")).toBeVisible();

    await sendTurn();
    await expect(
      page.getByText("What a delightful way to keep honing your English!"),
    ).toBeVisible();
    expect(replyBodies).toHaveLength(2);
    expect(replyBodies[0]).toMatchObject({
      transcript: "I like to practice English",
      complexity: "simple",
      history: [],
    });
    expect(replyBodies[1]).toEqual({
      transcript: "I like to practice English",
      complexity: "complex",
      character: "buddy",
      history: [
        { role: "user", text: "I like to practice English" },
        { role: "buddy", text: "That sounds great!" },
      ],
    });

    await simple.click();
    await sendTurn();
    // The same question in simple mode again keeps all earlier turns and gets a short reply.
    await expect(page.locator(".message.user")).toHaveCount(3);
    await expect(page.getByText("That sounds great!")).toHaveCount(2);
    expect(replyBodies).toHaveLength(3);
    expect(replyBodies[2]).toMatchObject({
      transcript: "I like to practice English",
      complexity: "simple",
    });
    expect(replyBodies[2].history).toHaveLength(4);
  } finally {
    await closeBuddy(app, "SD-025-SD-026");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-027][SD-028] offers characters with distinct roles, names and avatars", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const replyBodies: Array<{ character: string; transcript: string }> = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/reply"))
        replyBodies.push(request.postDataJSON());
    });
    await page.route("**/v1/transcribe", (route) =>
      route.fulfill({ json: { transcript: "Let's practise ordering coffee" } }),
    );
    const sendTurn = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await page.waitForTimeout(150);
      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
      );
      await page.keyboard.up("Space");
      await response;
    };

    const options = page.locator(".characters .character");
    await expect(options).toHaveCount(3);
    const details = await options.evaluateAll((nodes) =>
      nodes.map((node) => ({
        name: node.querySelector(".character-name")?.textContent ?? "",
        description:
          node.querySelector(".character-description")?.textContent ?? "",
        avatar: node.querySelector(".avatar")?.getAttribute("data-character"),
      })),
    );
    expect(details.every((item) => item.name && item.description)).toBe(true);
    expect(new Set(details.map((item) => item.name)).size).toBe(3);
    expect(new Set(details.map((item) => item.description)).size).toBe(3);
    expect(new Set(details.map((item) => item.avatar)).size).toBe(3);

    const buddy = page.getByRole("button", { name: /^Buddy/ });
    const barista = page.getByRole("button", { name: /^Бариста/ });
    const teacher = page.getByRole("button", { name: /Преподаватель/ });
    await expect(buddy).toHaveAttribute("aria-pressed", "true");

    await sendTurn();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    const buddyMessage = page.locator(".message.buddy").last();
    await expect(buddyMessage.locator(".label")).toHaveText("Buddy");
    await expect(buddyMessage.locator(".avatar")).toHaveAttribute(
      "data-character",
      "buddy",
    );

    await barista.click();
    await expect(barista).toHaveAttribute("aria-pressed", "true");
    await sendTurn();
    await expect(
      page.getByText("Welcome! What can I get for you today?"),
    ).toBeVisible();
    const baristaMessage = page.locator(".message.buddy").last();
    await expect(baristaMessage.locator(".label")).toHaveText("Бариста");
    await expect(baristaMessage.locator(".avatar")).toHaveAttribute(
      "data-character",
      "barista",
    );

    await teacher.click();
    await expect(teacher).toHaveAttribute("aria-pressed", "true");
    await sendTurn();
    await expect(
      page.getByText("Great choice! Let's practise the phrase:", { exact: false }),
    ).toBeVisible();
    const teacherMessage = page.locator(".message.buddy").last();
    await expect(teacherMessage.locator(".label")).toHaveText("Преподаватель");
    await expect(teacherMessage.locator(".avatar")).toHaveAttribute(
      "data-character",
      "teacher",
    );

    expect(replyBodies.map((body) => body.character)).toEqual([
      "buddy",
      "barista",
      "teacher",
    ]);
    expect(replyBodies.map((body) => body.transcript)).toEqual([
      "Let's practise ordering coffee",
      "Let's practise ordering coffee",
      "Let's practise ordering coffee",
    ]);
  } finally {
    await closeBuddy(app, "SD-027-SD-028");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-029][SD-030] reviews the conversation on request without inventing mistakes", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const reviewBodies: Array<{
      history: Array<{ role: string; text: string }>;
    }> = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/review"))
        reviewBodies.push(request.postDataJSON());
    });
    const sendTurn = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await page.waitForTimeout(150);
      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
      );
      await page.keyboard.up("Space");
      await response;
    };

    await sendTurn();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    // Buddy neither interrupts the conversation with corrections nor reviews it unprompted.
    await expect(page.locator(".review")).toHaveCount(0);
    expect(reviewBodies).toHaveLength(0);

    const reviewResponse = page.waitForResponse(
      (value) => value.url().endsWith("/v1/review") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Разбор" }).click();
    await reviewResponse;
    const review = page.locator(".review");
    await expect(review).toBeVisible();
    await expect(review.getByRole("heading", { name: "Удачная фраза" })).toBeVisible();
    await expect(review.locator(".review-praise blockquote")).toHaveText(
      "I like to practice English",
    );
    await expect(review).toContainText("Простая и понятная фраза о своей практике.");
    await expect(review).toContainText("Ошибок не найдено.");
    await expect(review.locator(".review-mistake")).toHaveCount(0);
    expect(reviewBodies).toHaveLength(1);
    expect(reviewBodies[0].history).toEqual([
      { role: "user", text: "I like to practice English" },
      { role: "buddy", text: "That sounds great!" },
    ]);
  } finally {
    await closeBuddy(app, "SD-029-SD-030");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("shows quote, correction and explanation for a real mistake in the review", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let transcript = "I like to practice English";
    await page.route("**/v1/transcribe", (route) =>
      route.fulfill({ json: { transcript } }),
    );
    let reviewRequests = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/review")) reviewRequests += 1;
    });
    const sendTurn = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await page.waitForTimeout(150);
      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
      );
      await page.keyboard.up("Space");
      await response;
    };

    await sendTurn();
    transcript = "Yesterday I go to the cafe";
    await sendTurn();
    await expect(page.getByText("Yesterday I go to the cafe")).toBeVisible();
    await expect(page.locator(".review")).toHaveCount(0);
    expect(reviewRequests).toBe(0);

    const reviewResponse = page.waitForResponse(
      (value) => value.url().endsWith("/v1/review") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Разбор" }).click();
    await reviewResponse;
    const review = page.locator(".review");
    await expect(review.locator(".review-praise blockquote")).toHaveText(
      "Yesterday I go to the cafe",
    );
    await expect(review).toContainText("Понятная попытка высказаться.");
    const mistake = review.locator(".review-mistake");
    await expect(mistake).toHaveCount(1);
    await expect(mistake).toContainText("Исходная цитата:");
    await expect(mistake).toContainText("Yesterday I go to the cafe");
    await expect(mistake).toContainText("Вариант исправления:");
    await expect(mistake).toContainText("Yesterday I went to the cafe");
    await expect(mistake).toContainText("Объяснение:");
    await expect(mistake).toContainText("В прошедшем времени глагол go меняется на went.");
    await expect(review).not.toContainText("Ошибок не найдено.");
    expect(reviewRequests).toBe(1);
  } finally {
    await closeBuddy(app, "SD-030");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-031] links a review remark to the exact word occurrence and plays its millisecond interval", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installClipAudioLog(page);
    await page.route("**/v1/transcribe", (route) =>
      route.fulfill({
        json: {
          transcript: "I go to the cafe and I go home",
          uncertain: false,
          words: [
            { word: "I", startMs: 0, endMs: 40, reliable: true },
            { word: "go", startMs: 50, endMs: 100, reliable: true },
            { word: "to", startMs: 100, endMs: 130, reliable: true },
            { word: "the", startMs: 130, endMs: 160, reliable: true },
            { word: "cafe", startMs: 160, endMs: 230, reliable: true },
            { word: "and", startMs: 240, endMs: 270, reliable: true },
            { word: "I", startMs: 280, endMs: 290, reliable: true },
            { word: "go", startMs: 300, endMs: 420, reliable: true },
            { word: "home", startMs: 420, endMs: 480, reliable: true },
          ],
        },
      }),
    );
    await page.route("**/v1/review", (route) =>
      route.fulfill({
        json: {
          praise: {
            quote: "I go to the cafe and I go home",
            explanation: "Понятная фраза о походе в кафе.",
          },
          mistakes: [
            {
              quote: "I go home",
              word: "go",
              correction: "I went home",
              explanation: "Нужно прошедшее время went.",
            },
          ],
        },
      }),
    );
    await page.reload();
    const sendTurn = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await page.waitForTimeout(800);
      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
      );
      await page.keyboard.up("Space");
      await response;
    };

    await sendTurn();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await page.getByRole("button", { name: "Разбор" }).click();
    const review = page.locator(".review");
    await expect(review).toBeVisible();
    const mistake = review.locator(".review-mistake");
    await expect(mistake).toContainText("Реплика 1");
    await expect(mistake).toContainText("слово «go»");
    await expect(mistake).toContainText("0,3–0,42 с");
    const clip = mistake.getByRole("button", { name: "Прослушать слово" });
    await expect(clip).toHaveAttribute("data-start-ms", "300");
    await expect(clip).toHaveAttribute("data-end-ms", "420");
    await expect(clip).toHaveAttribute("data-word", "go");
    await expect(clip).toHaveAttribute("data-message-index", "0");

    await clip.click();
    await expect.poll(async () => page.evaluate(() => {
      const log = (
        window as unknown as {
          __clipAudioLog: Array<{ type: string; value: number }>;
        }
      ).__clipAudioLog;
      return (
        log.some((entry) => entry.type === "seek" && Math.abs(entry.value - 0.3) < 0.03) &&
        log.some((entry) => entry.type === "play" && Math.abs(entry.value - 0.3) < 0.03)
      );
    })).toBe(true);
    const audioLog = await page.evaluate(() => (
      window as unknown as {
        __clipAudioLog: Array<{ type: string; value: number }>;
      }
    ).__clipAudioLog);
    expect(audioLog.some((entry) => entry.type === "seek" && Math.abs(entry.value - 0.05) < 0.03)).toBe(false);
  } finally {
    await closeBuddy(app, "SD-031");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-032] falls back to the full reply for unreliable word bounds and labels uncertain recognition", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installClipAudioLog(page);
    await page.route("**/v1/transcribe", (route) =>
      route.fulfill({
        json: {
          transcript: "I goed to school",
          uncertain: true,
          words: [
            { word: "I", startMs: 0, endMs: 50, reliable: true },
            { word: "goed", startMs: 50, endMs: 120, reliable: false },
            { word: "to", startMs: 120, endMs: 150, reliable: true },
            { word: "school", startMs: 150, endMs: 300, reliable: true },
          ],
        },
      }),
    );
    await page.route("**/v1/review", (route) =>
      route.fulfill({
        json: {
          praise: {
            quote: "I goed to school",
            explanation: "Понятная фраза о школе.",
          },
          mistakes: [
            {
              quote: "I goed to school",
              word: "goed",
              correction: "I went to school",
              explanation: "Нужно прошедшее время went.",
            },
          ],
        },
      }),
    );
    await page.reload();
    const sendTurn = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await page.waitForTimeout(150);
      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
      );
      await page.keyboard.up("Space");
      await response;
    };

    await sendTurn();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await page.getByRole("button", { name: "Разбор" }).click();
    const review = page.locator(".review");
    await expect(review).toBeVisible();
    const mistake = review.locator(".review-mistake");
    await expect(mistake).toHaveCount(1);
    await expect(mistake).toContainText("Реплика 1");
    await expect(mistake).toContainText("слово «goed»");
    await expect(mistake).toContainText("границы слова ненадёжны");
    await expect(mistake).toContainText("Распознавание неуверенное");
    await expect(mistake).toContainText("возможно, это ошибка распознавания, а не произношения");
    await expect(mistake.getByRole("button", { name: "Прослушать слово" })).toHaveCount(0);
    const full = mistake.getByRole("button", { name: "Прослушать реплику" });
    await expect(full).toHaveAttribute("data-full-reply", "0");
    await expect(full).toHaveAttribute("data-message-index", "0");

    await full.click();
    await expect.poll(async () => page.evaluate(() => {
      const log = (
        window as unknown as {
          __clipAudioLog: Array<{ type: string; value: number }>;
        }
      ).__clipAudioLog;
      return log.some((entry) => entry.type === "play" && entry.value === 0);
    })).toBe(true);
    const audioLog = await page.evaluate(() => (
      window as unknown as {
        __clipAudioLog: Array<{ type: string; value: number }>;
      }
    ).__clipAudioLog);
    expect(audioLog.some((entry) => entry.type === "seek")).toBe(false);
  } finally {
    await closeBuddy(app, "SD-032");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-033] reviews only the latest user utterance after a new turn", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let transcript = "Yesterday I go to the cafe";
    await page.route("**/v1/transcribe", (route) =>
      route.fulfill({
        json: { transcript, uncertain: false, words: [] },
      }),
    );
    const sendTurn = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await page.waitForTimeout(150);
      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
      );
      await page.keyboard.up("Space");
      await response;
    };

    await sendTurn();
    await expect(page.getByText("Yesterday I go to the cafe")).toBeVisible();
    await page.getByRole("button", { name: "Разбор" }).click();
    await expect(page.locator(".review-mistake")).toContainText(
      "Yesterday I go to the cafe",
    );

    transcript = "I like to practice English";
    await sendTurn();
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.locator(".review")).toHaveCount(0);
    await page.getByRole("button", { name: "Разбор" }).click();
    const review = page.locator(".review");
    await expect(review).toBeVisible();
    await expect(review.locator(".review-praise blockquote")).toHaveText(
      "I like to practice English",
    );
    await expect(review).toContainText("Ошибок не найдено.");
    await expect(review.locator(".review-mistake")).toHaveCount(0);
    await expect(review).not.toContainText("Yesterday I go to the cafe");
  } finally {
    await closeBuddy(app, "SD-033");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-034] introduces itself as Buddy and never as Chat", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.route("**/v1/transcribe", (route) =>
      route.fulfill({
        json: { transcript: "What is your name?", uncertain: false, words: [] },
      }),
    );
    await page.reload();
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
    );
    await page.keyboard.up("Space");
    await response;
    await expect(page.getByText("My name is Buddy.")).toBeVisible();
    await expect(page.getByText("Chat", { exact: true })).toHaveCount(0);
  } finally {
    await closeBuddy(app, "SD-034");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("finds the question-word mistake in 'What is your favorite football player?'", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.route("**/v1/transcribe", (route) =>
      route.fulfill({
        json: {
          transcript: "What is your favorite football player?",
          uncertain: false,
          words: [],
        },
      }),
    );
    await page.reload();
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
    );
    await page.keyboard.up("Space");
    await response;
    await page.getByRole("button", { name: "Разбор" }).click();
    const mistake = page.locator(".review-mistake");
    await expect(mistake).toHaveCount(1);
    await expect(mistake).toContainText("What is your favorite football player?");
    await expect(mistake).toContainText("слово «What»");
    await expect(mistake).toContainText("Who is your favorite football player?");
    await expect(mistake).toContainText("О человеке спрашивают who, а не what.");
    await expect(page.locator(".review")).not.toContainText("Ошибок не найдено.");
  } finally {
    await closeBuddy(app, "player-question");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("formats review word intervals in seconds, minutes and hours", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.route("**/v1/transcribe", (route) =>
      route.fulfill({
        json: {
          transcript: "I go to school today",
          uncertain: false,
          words: [
            { word: "I", startMs: 300, endMs: 420, reliable: true },
            { word: "go", startMs: 65000, endMs: 72000, reliable: true },
            { word: "to", startMs: 3660000, endMs: 3780000, reliable: true },
            { word: "school", startMs: 3780000, endMs: 3790000, reliable: true },
            { word: "today", startMs: 3790000, endMs: 3800000, reliable: true },
          ],
        },
      }),
    );
    await page.route("**/v1/review", (route) =>
      route.fulfill({
        json: {
          praise: {
            quote: "I go to school today",
            explanation: "Понятная фраза.",
          },
          mistakes: [
            {
              quote: "I go",
              word: "I",
              correction: "I go",
              explanation: "Проверка секунд.",
            },
            {
              quote: "I go",
              word: "go",
              correction: "I go",
              explanation: "Проверка минут.",
            },
            {
              quote: "to school",
              word: "to",
              correction: "to school",
              explanation: "Проверка часов.",
            },
          ],
        },
      }),
    );
    await page.reload();
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/reply") && value.status() === 200,
    );
    await page.keyboard.up("Space");
    await response;
    await page.getByRole("button", { name: "Разбор" }).click();
    const mistakes = page.locator(".review-mistake");
    await expect(mistakes).toHaveCount(3);
    await expect(mistakes.nth(0)).toContainText("0,3–0,42 с");
    await expect(mistakes.nth(1)).toContainText("1,08–1,2 мин");
    await expect(mistakes.nth(2)).toContainText("1,02–1,05 ч");
  } finally {
    await closeBuddy(app, "interval-units");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});
