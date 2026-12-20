import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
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
  if (process.platform === "darwin")
    return join(electronDir, "dist", "Electron.app", "Contents", "MacOS", "Electron");
  return join(
    electronDir,
    "dist",
    process.platform === "win32" ? "electron.exe" : "electron",
  );
}

async function removeScratch(path: string): Promise<void> {
  try {
    await rm(path, {
      recursive: true,
      force: true,
      maxRetries: process.platform === "win32" ? 1 : 10,
      retryDelay: 100,
    });
  } catch (error) {
    // Windows keeps Electron profile handles open briefly after the app closes.
    if (process.platform !== "win32") throw error;
  }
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
  const binary = join(
    scratch,
    process.platform === "win32" ? "buddy-server.exe" : "buddy-server",
  );
  execFileSync("go", ["build", "-tags", "e2e", "-o", binary, "."], {
    cwd: join(root, "server"),
    stdio: "pipe",
  });
  const child = spawn(binary, ["-web", webDir, "-data", join(scratch, "data")], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, BUDDY_DEV_AUTH: "1" },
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
  // On Windows Playwright launches Electron through cmd.exe, so spawnargs is
  // one command line instead of a list of separate arguments.
  const commandLine = args.join(" ");
  expect(commandLine, "Electron must run with sandbox enabled").toContain(
    "--enable-sandbox",
  );
  expect(commandLine).not.toMatch(/--(?:no|disable)-sandbox/);
  const page = await app.firstWindow();
  // Wait for React hydration so the first click or key press is handled.
  await page.waitForSelector('main[data-ready="true"]');
  await demoPause();
  return app;
}

async function login(page: Page, email = "learner@example.com"): Promise<void> {
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  await page.getByLabel("Электронная почта").fill(email);
  await page.getByRole("button", { name: "Локальный вход" }).click();
  await expect(page.getByRole("button", { name: "Выйти" })).toBeVisible();
}

async function recordTurn(page: Page): Promise<void> {
  await page.locator(".conversation").click();
  await page.keyboard.down("Space");
  await expect(
    page.getByRole("button", { name: "Остановить и отправить" }),
  ).toBeVisible();
  const response = page.waitForResponse(
    (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
  );
  await page.waitForTimeout(220);
  await page.keyboard.up("Space");
  await response;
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
    await removeScratch(scratch);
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

    await page.locator(".conversation").click();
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
    await removeScratch(scratch);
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
    await removeScratch(scratch);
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
    await removeScratch(scratch);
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
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
      await page.waitForTimeout(220);
      await page.keyboard.up("Space");
    };
    const transcript = page
      .locator('.message.user p[lang="en"]')
      .filter({ hasText: "I like to practice English" });
    const firstReply = page.getByText("That sounds great!", { exact: true });
    await sendRecording();
    await expect(firstReply).toBeVisible();
    await sendRecording();
    const retry = page.getByRole("button", { name: "Повторить" });
    await expect(retry).toBeVisible();
    // The recognized text stays visible after the reply fails, without adding
    // a second user message or asking for a new recording.
    await expect(page.getByTestId("failed-transcript")).toContainText("I like to practice English");
    await expect(transcript).toHaveCount(1);
    await expect(firstReply).toBeVisible();
    await retry.click();
    // The Go fake only accepts the retry if the audio digest and parsed history match.
    await expect(page.getByText("I remember your English practice.", { exact: true })).toHaveCount(1);
    await expect(page.getByTestId("failed-transcript")).toHaveCount(0);
    await expect(transcript).toHaveCount(2);
    await expect(firstReply).toHaveCount(1);
    expect(statuses).toEqual([200, 504, 200]);
  } finally {
    delete process.env.BUDDY_E2E_RETRY_SECOND;
    await closeBuddy(app, "SD-007");
    await stopProcess(server);
    await removeScratch(scratch);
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
    await removeScratch(scratch);
  }
});

test("[SD-009] suggests a different practice topic on request", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const suggest = page.getByRole("button", { name: "Предложить тему" });
    await expect(suggest).toBeVisible();
    await suggest.click();
    await expect(page.getByText("What did you do last weekend?")).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(0);
    const another = page.getByRole("button", { name: "Другая тема" });
    await expect(another).toBeVisible();
    await another.click();
    await expect(
      page.getByText("What are you planning for your next day off?"),
    ).toBeVisible();
    await expect(page.getByText("What did you do last weekend?")).toHaveCount(0);

    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await response;
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.getByText("That sounds great!")).toBeVisible();
  } finally {
    await closeBuddy(app, "SD-009");
    await stopProcess(server);
    await removeScratch(scratch);
  }
});

test("[SD-010][SD-011] copies one message and exports the conversation", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      const capture = window as unknown as {
        __buddyDownloads: string[];
        __buddyDownloadNames: string[];
      };
      capture.__buddyDownloads = [];
      capture.__buddyDownloadNames = [];
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob: Blob) => {
        void blob.text().then((text) => capture.__buddyDownloads.push(text));
        return create(blob);
      };
      HTMLAnchorElement.prototype.click = function () {
        capture.__buddyDownloadNames.push(this.download);
      };
    });
    await page.reload();

    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await response;
    await expect(page.getByText("That sounds great!")).toBeVisible();

    await page
      .getByRole("button", { name: "Копировать свою реплику" })
      .click();
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
      .toBe("I like to practice English");
    await page
      .getByRole("button", { name: "Копировать ответ Buddy" })
      .click();
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
      .toBe("That sounds great!");

    await page.getByRole("button", { name: "Скачать разговор" }).click();
    const downloads = await page.evaluate(
      () =>
        (window as unknown as { __buddyDownloads: string[] }).__buddyDownloads,
    );
    const names = await page.evaluate(
      () =>
        (window as unknown as { __buddyDownloadNames: string[] })
          .__buddyDownloadNames,
    );
    expect(downloads).toEqual([
      "# Buddy — разговор\n\n**Вы:** I like to practice English\n\n**Buddy:** That sounds great!\n",
    ]);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^buddy-conversation-\d{4}-\d{2}-\d{2}\.md$/);
  } finally {
    await closeBuddy(app, "SD-010-SD-011");
    await stopProcess(server);
    await removeScratch(scratch);
  }
});

test("[SD-012][SD-014] shows a live microphone meter and a draft while recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const microphoneSelect = page.getByLabel("Микрофон", { exact: true });
    await expect(microphoneSelect).toBeVisible();
    expect(await microphoneSelect.locator("option").count()).toBeGreaterThan(0);
    const meter = page.getByRole("meter", { name: "Уровень микрофона" });
    await expect(meter).toBeVisible();

    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect
      .poll(async () => Number(await meter.getAttribute("aria-valuenow")))
      .toBeGreaterThan(0);

    const draft = page.getByTestId("draft");
    await expect(draft).toBeVisible({ timeout: 10_000 });
    expect((await draft.innerText()).replace(/\s+/g, " ")).toContain("I like");

    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.keyboard.up("Space");
    await response;
    await expect(draft).toHaveCount(0);
    await expect
      .poll(async () => Number(await meter.getAttribute("aria-valuenow")))
      .toBe(0);
    await expect(
      page.getByText("I like to practice English", { exact: true }),
    ).toBeVisible();
  } finally {
    await closeBuddy(app, "SD-012-SD-014");
    await stopProcess(server);
    await removeScratch(scratch);
  }
});

test("[SD-013] changes speech level and persona without clearing the history", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await recordTurn(page);
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();

    await page.getByLabel("Сложность речи").selectOption("advanced");
    await recordTurn(page);
    await expect(
      page.getByText("That sounds great! I'd love to hear more about your experience.", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("I like to practice English")).toHaveCount(2);

    await page.getByLabel("Собеседник").selectOption("barista");
    await recordTurn(page);
    await expect(page.getByText("Sure! What would you like to order?", { exact: true })).toBeVisible();
    await expect(page.locator(".message.buddy .label").last()).toContainText("Marco");
    await expect(page.getByText("I like to practice English")).toHaveCount(3);
  } finally {
    await closeBuddy(app, "SD-013");
    await stopProcess(server);
    await removeScratch(scratch);
  }
});

test("[SD-015] speaks an answer with lip movement and stops for a new recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      const mock = {
        spoken: [] as string[],
        cancelled: 0,
        speak(utterance: SpeechSynthesisUtterance) {
          this.spoken.push(utterance.text);
          (window as unknown as { __lastUtterance: SpeechSynthesisUtterance }).__lastUtterance = utterance;
          utterance.onstart?.(new Event("start") as SpeechSynthesisEvent);
        },
        cancel() { this.cancelled += 1; },
        pause() { /* mock */ },
        resume() { /* mock */ },
        getVoices() { return []; },
      };
      (window as unknown as { __speech: typeof mock }).__speech = mock;
      Object.defineProperty(window, "speechSynthesis", { value: mock, configurable: true });
    });
    await page.reload();
    await recordTurn(page);
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Озвучить", exact: true }).click();
    const mouth = page.locator('.message.buddy .avatar.mouth[data-speaking="true"]');
    await expect(mouth).toBeVisible();
    await page.evaluate(() => {
      const utterance = (window as unknown as { __lastUtterance: SpeechSynthesisUtterance }).__lastUtterance;
      utterance.onboundary?.({ charIndex: 5 } as SpeechSynthesisEvent);
    });
    expect(await mouth.evaluate((element) => (element as HTMLElement).style.getPropertyValue("--mouth"))).not.toBe("0");
    await page.getByRole("button", { name: "Остановить", exact: true }).click();
    await expect(page.locator('.message.buddy .avatar.mouth')).toHaveAttribute("data-speaking", "false");
    const cancelled = await page.evaluate(() => (window as unknown as {
      __speech: { cancelled: number };
    }).__speech.cancelled);
    expect(cancelled).toBeGreaterThan(0);

    await page.getByRole("button", { name: "Озвучить", exact: true }).click();
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as {
      __speech: { cancelled: number };
    }).__speech.cancelled)).toBeGreaterThan(cancelled);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.keyboard.up("Space");
    await response;
    expect(await page.evaluate(() => (window as unknown as {
      __speech: { spoken: string[] };
    }).__speech.spoken)).toHaveLength(2);
  } finally {
    await closeBuddy(app, "SD-015");
    await stopProcess(server);
    await removeScratch(scratch);
  }
});

test("[SD-016] saves a conversation with audio, restores it on another device, and deletes it", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    let page = await app.firstWindow();
    await login(page);
    await recordTurn(page);
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Сохранить", exact: true }).click();
    const savePanel = page.locator('section[aria-label="Сохранение разговора"]');
    await expect(savePanel).toContainText("исходные аудиозаписи");
    await savePanel.getByRole("button", { name: "Сохранить разговор и аудио" }).click();
    await expect(page.getByText("Разговор сохранён в аккаунте вместе с аудиозаписями.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Прослушать", exact: true })).toBeVisible();
    const saved = await page.evaluate(async () => (await fetch("/v1/conversations")).json() as Promise<{
      conversations: { id: string }[];
    }>);
    expect(saved.conversations).toHaveLength(1);
    const audioUrl = `/v1/conversations/${saved.conversations[0].id}/audio/0`;
    expect(await page.evaluate(async (url) => (await fetch(url)).status, audioUrl)).toBe(200);

    await closeBuddy(app, "SD-016-first");
    app = await launchBuddy(join(scratch, "second-profile"));
    page = await app.firstWindow();
    await login(page);
    await page.getByRole("button", { name: "Мои разговоры" }).click();
    const list = page.locator('section[aria-label="Сохранённые разговоры"]');
    await list.getByRole("button", { name: "I like to practice English" }).click();
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Прослушать", exact: true })).toBeVisible();

    // The loaded history is sent with the next turn, so the conversation
    // continues on the second device without a manual import.
    await recordTurn(page);
    await expect(page.getByText("I remember your English practice.", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Мои разговоры" }).click();
    await list.getByRole("button", { name: "Удалить" }).first().click();
    await expect(list.getByRole("button", { name: "I like to practice English" })).toHaveCount(0);
    expect(await page.evaluate(async (url) => (await fetch(url)).status, audioUrl)).toBe(404);
  } finally {
    await closeBuddy(app, "SD-016");
    await stopProcess(server);
    await removeScratch(scratch);
  }
});

test("[SD-017] remembers an explicit fact and uses or drops it across chats", async () => {
  process.env.BUDDY_E2E_MEMORY = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await login(page);
    await page.getByRole("button", { name: "Память (0)" }).click();
    const memoryPanel = page.locator('section[aria-label="Память Buddy"]');
    await memoryPanel.getByLabel("Запоминать факты между чатами").check();
    await memoryPanel.getByRole("button", { name: "Закрыть" }).click();

    await recordTurn(page);
    await expect(page.getByRole("button", { name: "Память (1)" })).toBeVisible();
    await page.getByRole("button", { name: "Новый разговор" }).click();
    await page.getByRole("button", { name: "Предложить тему" }).click();
    await expect(page.getByText("What do you enjoy most about hiking?")).toBeVisible();

    await page.getByRole("button", { name: "Память (1)" }).click();
    const fact = memoryPanel.getByLabel("Факт hiking");
    await expect(fact).toHaveValue("hiking");
    await fact.fill("painting");
    await memoryPanel.getByRole("button", { name: "Сохранить", exact: true }).click();
    await memoryPanel.getByRole("button", { name: "Закрыть" }).click();
    await page.getByRole("button", { name: "Другая тема" }).click();
    await expect(page.getByText("What do you enjoy most about hiking?")).toHaveCount(0);
    await expect(page.getByText("What did you do last weekend?")).toBeVisible();

    await page.getByRole("button", { name: "Память (1)" }).click();
    const deleteResponse = page.waitForResponse(
      (response) => response.url().includes("/v1/memories/") && response.request().method() === "DELETE",
    );
    await memoryPanel.getByRole("button", { name: "Удалить" }).click();
    expect((await deleteResponse).status()).toBe(200);
    await expect(page.getByRole("button", { name: "Память (0)" })).toBeVisible();
    if (await memoryPanel.isVisible()) {
      await memoryPanel.getByRole("button", { name: "Закрыть" }).click();
    }
    await page.getByRole("button", { name: "Другая тема" }).click();
    await expect(page.getByText("What do you enjoy most about hiking?")).toHaveCount(0);
  } finally {
    delete process.env.BUDDY_E2E_MEMORY;
    await closeBuddy(app, "SD-017");
    await stopProcess(server);
    await removeScratch(scratch);
  }
});

test("[SD-018][SD-019] reviews a conversation with a rubric and keeps practice statistics", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await login(page);
    await recordTurn(page);
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();
    await recordTurn(page);
    await expect(page.getByText("I remember your English practice.", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Разбор" }).click();
    const review = page.locator('section[aria-label="Разбор разговора"]');
    await expect(review).toContainText("Что получилось");
    await expect(review).toContainText("practice English");
    await expect(review).toContainText("Грамматика");
    await expect(review).toContainText("82/100");
    await review.getByRole("button", { name: "Тренировать" }).first().click();
    const practice = page.locator('section[aria-label="Упражнение"]');
    await expect(practice).toContainText("Practise grammar");
    await practice.getByLabel("Ответ на упражнение").fill("I practise English every day.");
    await practice.getByRole("button", { name: "Проверить" }).click();
    await expect(practice).toContainText("Хорошая попытка");
    await practice.getByRole("button", { name: "Попробовать снова" }).click();
    await expect(practice.getByLabel("Ответ на упражнение")).toHaveValue("");
    await practice.getByRole("button", { name: "Закрыть" }).click();

    await page.getByRole("button", { name: "Сохранить", exact: true }).click();
    await page
      .locator('section[aria-label="Сохранение разговора"]')
      .getByRole("button", { name: "Сохранить разговор и аудио" })
      .click();
    await expect(page.getByText("Разговор сохранён в аккаунте вместе с аудиозаписями.")).toBeVisible();

    await page.getByRole("button", { name: "Статистика" }).click();
    const stats = page.locator('section[aria-label="Статистика ошибок"]');
    await expect(stats).toContainText("grammar");
    await expect(stats).toContainText("20.0 на 100 слов");
    await stats.locator("button.copy").first().click();
    await expect(
      page.locator('.message p[lang="en"]').filter({ hasText: "I like to practice English" }),
    ).toHaveCount(2);
  } finally {
    await closeBuddy(app, "SD-018-SD-019");
    await stopProcess(server);
    await removeScratch(scratch);
  }
});

test("[SD-020] restores account settings and serves the browser client without Electron", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    let page = await app.firstWindow();
    await login(page);
    let savedSettings = page.waitForResponse(
      (response) => response.url().endsWith("/v1/me") && response.request().method() === "PUT",
    );
    await page.getByLabel("Собеседник").selectOption("barista");
    await savedSettings;
    savedSettings = page.waitForResponse(
      (response) => response.url().endsWith("/v1/me") && response.request().method() === "PUT",
    );
    await page.getByLabel("Сложность речи").selectOption("advanced");
    await savedSettings;
    await page.reload();
    await expect(page.getByLabel("Собеседник")).toHaveValue("barista");
    await expect(page.getByLabel("Сложность речи")).toHaveValue("advanced");

    await closeBuddy(app, "SD-020-first");
    app = await launchBuddy(join(scratch, "second-profile"));
    page = await app.firstWindow();
    await login(page);
    await expect(page.getByLabel("Собеседник")).toHaveValue("barista");
    await expect(page.getByLabel("Сложность речи")).toHaveValue("advanced");

    // The same Go server returns the exported UI to any browser on the
    // published origin; no Electron or provider key is involved.
    const html = await (await fetch(`${origin}/`)).text();
    expect(html).toContain("Buddy");

    await page.getByRole("button", { name: "Выйти" }).click();
    await expect(page.getByRole("button", { name: "Войти", exact: true })).toBeVisible();
    expect(await page.evaluate(async () => (await fetch("/v1/conversations")).status)).toBe(401);
  } finally {
    await closeBuddy(app, "SD-020");
    await stopProcess(server);
    await removeScratch(scratch);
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
    await removeScratch(scratch);
  }
});
