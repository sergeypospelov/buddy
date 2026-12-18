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
    acceptDownloads: true,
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

test("[FUTURE-026][FUTURE-027][FUTURE-028] adds word markers and falls back to the full recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-word-markers-"));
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
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;

    await expect(page.locator(".word-marker")).toHaveCount(5);
    await expect(page.getByRole("button", { name: /practice/ }).first()).toBeVisible();
    await page.locator(".word-marker").first().click();
    await expect(
      page.getByText(/Границы слова .* ненадёжны|Границы слова.*ненадёжны/),
    ).toBeVisible();
  } finally {
    await closeBuddy(app, "FUTURE-026-FUTURE-027-FUTURE-028");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[FUTURE-020][FUTURE-021][FUTURE-022][FUTURE-023][FUTURE-024][FUTURE-025] speaks a Buddy reply, syncs and restarts the mouth, and interrupts for recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-speech-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      class MockUtterance {
        text: string;
        lang = "";
        voice: SpeechSynthesisVoice | null = null;
        onboundary: ((event: { name: string }) => void) | null = null;
        onstart: (() => void) | null = null;
        onpause: (() => void) | null = null;
        onresume: (() => void) | null = null;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(text: string) {
          this.text = text;
        }
      }
      const speechState = {
        texts: [] as string[],
        cancelCount: 0,
      };
      Object.defineProperty(window, "__e2eSpeech", { value: speechState });
      Object.defineProperty(window, "SpeechSynthesisUtterance", {
        value: MockUtterance,
        configurable: true,
      });
      Object.defineProperty(window, "speechSynthesis", {
        value: {
          cancel: () => speechState.cancelCount++,
          getVoices: () => [{ lang: "en-US" }],
          speak: (utterance: MockUtterance) => {
            speechState.texts.push(utterance.text);
            utterance.onstart?.();
            utterance.onboundary?.({ name: "word" });
          },
        },
        configurable: true,
      });
    });
    await page.reload();

    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Озвучить ответ Buddy" }).click();
    expect(await page.evaluate(() =>
      (window as unknown as { __e2eSpeech: { texts: string[] } }).__e2eSpeech.texts,
    )).toEqual(["That sounds great!"]);
    await expect(
      page.getByRole("img", { name: /Аватар.*рот открыт/ }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Остановить озвучивание ответа" }).click();
    await expect(
      page.getByRole("img", { name: /Аватар.*рот закрыт/ }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Озвучить ответ Buddy" }).click();
    expect(await page.evaluate(() =>
      (window as unknown as { __e2eSpeech: { texts: string[] } }).__e2eSpeech.texts,
    )).toEqual(["That sounds great!", "That sounds great!"]);

    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    const cancelCount = await page.evaluate(() =>
      (window as unknown as { __e2eSpeech: { cancelCount: number } }).__e2eSpeech.cancelCount,
    );
    expect(cancelCount).toBeGreaterThan(0);
  } finally {
    await closeBuddy(app, "FUTURE-020-FUTURE-021-FUTURE-022");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[FUTURE-017][FUTURE-018][FUTURE-019] selects persona and renders its prompt role", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-persona-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await expect(page.getByRole("button", { name: /Бариста Майя/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Преподаватель Том/ })).toBeVisible();

    await page.getByRole("button", { name: /Бариста Майя/ }).click();
    await expect(page.getByText("Бариста Майя", { exact: true }).first()).toBeVisible();

    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    await expect(
      page.getByText("Certainly! What size coffee would you like?", { exact: true }),
    ).toBeVisible();
  } finally {
    await closeBuddy(app, "FUTURE-017-FUTURE-018-FUTURE-019");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[FUTURE-014][FUTURE-015][FUTURE-016] shows one live draft and finalizes it once", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-draft-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.locator(".conversation").click();

    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".message.draft")).toBeVisible({ timeout: 8000 });
    await expect(page.locator(".message.draft")).toHaveCount(1);

    const previewCount = await page.evaluate(() =>
      performance.getEntriesByType("resource").filter((entry) =>
        entry.name.endsWith("/v1/preview"),
      ).length,
    );
    expect(previewCount).toBeGreaterThan(0);

    const finalResponse = page.waitForResponse(
      (response) => response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.up("Space");
    await finalResponse;
    await expect(page.locator(".message.draft")).toHaveCount(0);
    await expect(page.getByText("I like to practice English", { exact: true })).toHaveCount(1);
    await expect(page.getByText("That sounds great!", { exact: true })).toHaveCount(1);
  } finally {
    await closeBuddy(app, "FUTURE-014-FUTURE-015-FUTURE-016");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[FUTURE-012][FUTURE-013] switches speech complexity without clearing history", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-complexity-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    const send = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
      await page.keyboard.up("Space");
    };

    await send();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await expect(page.getByText("Простая")).toBeVisible();

    await page.getByRole("button", { name: "Сложная" }).click();
    await expect(page.getByRole("button", { name: "Сложная" })).toHaveAttribute("aria-pressed", "true");

    const advancedResponse = page.waitForResponse(
      (response) => response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await send();
    const response = await advancedResponse;
    expect(await response.headerValue("x-e2e-complexity")).toBe("advanced");
    await expect(
      page.getByText("This is an engaging subject; could you elaborate with a few more specifics?"),
    ).toBeVisible();
    await expect(page.getByText("I like to practice English")).toHaveCount(2);
    await expect(page.getByText("That sounds great!")).toHaveCount(1);
  } finally {
    await closeBuddy(app, "FUTURE-012-FUTURE-013");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[FUTURE-001][FUTURE-002][FUTURE-003] offers distinct warmup topics without requiring a selection", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-topic-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await page.getByRole("button", { name: "Предложить тему" }).click();
    const firstTopic = await page.locator(".topic-card p").innerText();
    expect(firstTopic.length).toBeGreaterThan(0);

    await page.getByRole("button", { name: "Другой вопрос" }).click();
    const secondTopic = await page.locator(".topic-card p").innerText();
    expect(secondTopic).not.toBe(firstTopic);

    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    await expect(page.getByText("I like to practice English")).toBeVisible();
  } finally {
    await closeBuddy(app, "FUTURE-001-FUTURE-002-FUTURE-003");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-001][SD-002][SD-005][FUTURE-004][FUTURE-005][FUTURE-006][FUTURE-007] sends, copies, and exports only the open conversation", async () => {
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

    await page.getByRole("button", { name: "Скопировать реплику пользователя" }).click();
    await expect(page.getByText("Текст реплики скопирован.")).toBeVisible();
    expect(await page.evaluate(() => window.buddyClipboard?.readText())).toBe("I like to practice English");

    await page.getByRole("button", { name: "Скопировать ответ Buddy" }).click();
    await expect(page.getByText("Текст реплики скопирован.")).toBeVisible();
    expect(await page.evaluate(() => window.buddyClipboard?.readText())).toBe("That sounds great!");

    const downloadEvent = page.waitForEvent("download");
    await page.getByRole("button", { name: "Экспорт .md" }).click();
    const download = await downloadEvent;
    expect(download.suggestedFilename()).toBe("buddy-conversation.md");
    const downloadPath = await download.path();
    expect(downloadPath).not.toBeNull();
    const exportedMarkdown = await readFile(downloadPath!, "utf8");
    expect(exportedMarkdown).toContain("## Вы");
    expect(exportedMarkdown).toContain("I like to practice English");
    expect(exportedMarkdown).toContain("## Buddy");
    expect(exportedMarkdown).toContain("That sounds great!");
    expect(exportedMarkdown.indexOf("I like to practice English")).toBeLessThan(
      exportedMarkdown.indexOf("That sounds great!"),
    );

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
      await page.locator(".conversation").click();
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

test("[FUTURE-008][FUTURE-009][FUTURE-010][FUTURE-011] lists microphones, uses the selection, and resets the live level", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-microphones-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      (window as unknown as { e2eAudioConstraints: unknown[] }).e2eAudioConstraints = [];
      Object.defineProperty(navigator, "mediaDevices", {
        value: {
          enumerateDevices: async () => [
            { deviceId: "default", kind: "audioinput", label: "Built-in microphone", groupId: "built-in", toJSON: () => ({}) },
            { deviceId: "headset", kind: "audioinput", label: "USB headset", groupId: "headset", toJSON: () => ({}) },
          ],
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          getUserMedia: async (constraints: MediaStreamConstraints) => {
            (window as unknown as { e2eAudioConstraints: unknown[] }).e2eAudioConstraints.push(constraints);
            return originalGetUserMedia({ audio: true, video: false });
          },
        },
      });
    });
    await page.reload();

    const microphone = page.getByLabel("Микрофон");
    await expect(microphone).toBeVisible();
    await expect(microphone.locator("option")).toHaveCount(2);
    await expect(microphone).toHaveValue("default");
    await microphone.selectOption("headset");
    await expect(microphone).toHaveValue("headset");

    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.getByRole("meter", { name: "Уровень микрофона" })).toBeVisible();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(page.getByRole("meter", { name: "Уровень микрофона" })).toHaveCount(0);
    const constraints = await page.evaluate(() =>
      (window as unknown as { e2eAudioConstraints: unknown[] }).e2eAudioConstraints,
    );
    expect(constraints.at(-1)).toEqual({
      audio: { deviceId: { exact: "headset" } },
      video: false,
    });
  } finally {
    await closeBuddy(app, "FUTURE-008-FUTURE-009-FUTURE-010-FUTURE-011");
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
