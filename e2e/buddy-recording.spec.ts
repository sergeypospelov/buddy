import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const root = resolve(import.meta.dirname, "..");
const webDir = join(root, "desktop", "out");
const electronDir = join(root, "desktop", "node_modules", "electron");
const wav = join(import.meta.dirname, "fixtures", "speech-loop.wav");
const origin = "http://127.0.0.1:8080";
const demoSlowMo = process.env.BUDDY_E2E_DEMO === "1" ? 150 : 0;
const videoDir = process.env.BUDDY_E2E_VIDEO_DIR;
const observedFakeSessions = new WeakMap<Page, number>();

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
  const binary = process.env.BUDDY_E2E_SERVER;
  if (!binary) throw new Error("BUDDY_E2E_SERVER must point to a prebuilt Go test server");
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

async function installTestTranscriber(page: Page): Promise<void> {
  await page.addInitScript((emptyTranscript) => {
    (window as unknown as { __buddyFakeDrafts: string[]; __buddyFakeSession: number }).__buddyFakeDrafts = [];
    (window as unknown as { __buddyFakeSession: number }).__buddyFakeSession = Number(sessionStorage.getItem("buddy-fake-sessions") ?? 0);
    class TestStreamingWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      private framesWithSpeech = 0;
      private stopped = false;
      private session = 0;

      constructor(_url: string | URL, _options?: WorkerOptions) {}

      postMessage(message: { type: string; session?: number; samples?: Float32Array }): void {
        if (message.type === "cancel") {
          if (message.session === this.session) this.stopped = true;
          return;
        }
        if (message.type === "start") {
          this.stopped = false;
          this.framesWithSpeech = 0;
          this.session = message.session ?? 0;
          const state = window as unknown as { __buddyFakeDrafts: string[]; __buddyFakeSession: number };
          state.__buddyFakeDrafts = [];
          state.__buddyFakeSession += 1;
          sessionStorage.setItem("buddy-fake-sessions", String(state.__buddyFakeSession));
          this.emit({ type: "ready", session: this.session });
          return;
        }
        if (message.session !== this.session || this.stopped) return;
        if (message.type === "audio" && message.samples) {
          let energy = 0;
          for (const sample of message.samples) energy += sample * sample;
          const rms = Math.sqrt(energy / message.samples.length);
          if (rms < 0.001) return;
          this.framesWithSpeech += 1;
          if (this.framesWithSpeech === 1) this.emit({ type: "partial", text: "I want to practice", session: this.session });
          else if (this.framesWithSpeech === 2) this.emit({ type: "partial", text: "I like to practice", session: this.session });
          else if (this.framesWithSpeech === 3) this.emit({ type: "partial", text: "I like to practice English", session: this.session });
          return;
        }
        if (message.type === "finish") {
          const override = (window as unknown as { __buddyTranscriptOverride?: string }).__buddyTranscriptOverride;
          const text = emptyTranscript || this.framesWithSpeech === 0
            ? ""
            : override ?? (this.framesWithSpeech >= 3
              ? "I like to practice English"
              : this.framesWithSpeech === 2
                ? "I like to practice"
                : "I want to practice");
          this.emit({ type: "final", text, session: this.session });
        }
      }

      terminate(): void { this.stopped = true; }

      private emit(data: { type: string; text?: string; session: number }): void {
        if (this.stopped) return;
        if (data.type === "partial" && data.text) {
          (window as unknown as { __buddyFakeDrafts: string[] }).__buddyFakeDrafts.push(data.text);
        }
        this.onmessage?.({ data } as MessageEvent);
      }
    }
    Object.defineProperty(window, "Worker", { configurable: true, value: TestStreamingWorker });
  }, process.env.BUDDY_E2E_EMPTY_TRANSCRIPT === "1");
  await page.reload();
  await expect(page).toHaveTitle("Buddy");
}

async function waitForTestRecognition(page: Page): Promise<void> {
  const previousSession = observedFakeSessions.get(page) ?? 0;
  await page.waitForFunction((previous) => {
    const state = window as unknown as { __buddyFakeSession?: number; __buddyFakeDrafts?: string[] };
    return (state.__buddyFakeSession ?? 0) > previous && (state.__buddyFakeDrafts?.length ?? 0) >= 3;
  }, previousSession);
  observedFakeSessions.set(page, await page.evaluate(() => (window as unknown as { __buddyFakeSession: number }).__buddyFakeSession));
}

async function installDownloadCapture(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = window as unknown as { __buddyDownloads: { filename: string; text: string }[] };
    state.__buddyDownloads = [];
    const files = new Map<string, Promise<string>>();
    let nextId = 0;
    URL.createObjectURL = (value: Blob | MediaSource) => {
      if (!(value instanceof Blob)) return `blob:buddy-e2e/unsupported-${++nextId}`;
      const url = `blob:buddy-e2e/${++nextId}`;
      files.set(url, value.text());
      return url;
    };
    HTMLAnchorElement.prototype.click = function click(): void {
      const url = this.href;
      const text = files.get(url);
      if (this.download && text) {
        const filename = this.download;
        void text.then((contents) => state.__buddyDownloads.push({ filename, text: contents }));
      }
    };
  });
}

async function captureConversationExport(page: Page): Promise<{ filename: string; text: string }> {
  await page.getByRole("button", { name: "Экспортировать разговор" }).click();
  await page.waitForFunction(() => ((window as unknown as { __buddyDownloads?: unknown[] }).__buddyDownloads?.length ?? 0) > 0);
  return page.evaluate(() => (window as unknown as { __buddyDownloads: { filename: string; text: string }[] }).__buddyDownloads.at(-1)!);
}

async function installFakeMicrophones(page: Page): Promise<void> {
  await page.addInitScript(() => {
    type TestDevice = { deviceId: string; label: string; kind: string; groupId: string; toJSON: () => object };
    let inputs: TestDevice[] = [
      { deviceId: "fake-mic-a", label: "Built-in microphone", kind: "audioinput", groupId: "test", toJSON() { return this; } },
      { deviceId: "fake-mic-b", label: "Headset microphone", kind: "audioinput", groupId: "test", toJSON() { return this; } },
    ];
    const nativeDevices = navigator.mediaDevices;
    const nativeGetUserMedia = nativeDevices.getUserMedia.bind(nativeDevices);
    const requests: string[] = [];
    (window as unknown as { __buddyMicRequests: string[] }).__buddyMicRequests = requests;
    const proxy = new Proxy(nativeDevices, {
      get(target, property) {
        if (property === "enumerateDevices") return async () => inputs;
        if (property === "getUserMedia") return async (constraints: MediaStreamConstraints) => {
          const audio = constraints.audio as MediaTrackConstraints | undefined;
          const requested = typeof audio === "object" && audio !== null && typeof audio.deviceId === "object"
            ? audio.deviceId.exact
            : "fake-mic-a";
          const deviceId = typeof requested === "string" ? requested : "fake-mic-a";
          requests.push(deviceId);
          const sourceStream = await nativeGetUserMedia({ audio: true, video: false });
          const context = new AudioContext({ sampleRate: 16000 });
          await context.resume();
          const source = context.createMediaStreamSource(sourceStream);
          const gain = context.createGain();
          gain.gain.value = deviceId === "fake-mic-b" ? 0.65 : 0.1;
          const destination = context.createMediaStreamDestination();
          source.connect(gain);
          gain.connect(destination);
          const stream = destination.stream;
          const track = stream.getAudioTracks()[0];
          const stop = track.stop.bind(track);
          track.stop = () => {
            stop();
            sourceStream.getTracks().forEach((input) => input.stop());
            void context.close();
          };
          return stream;
        };
        if (property === "addEventListener" || property === "removeEventListener" || property === "dispatchEvent") {
          const value = Reflect.get(target, property, target) as (...args: unknown[]) => unknown;
          return value.bind(target);
        }
        return Reflect.get(target, property, target);
      },
    });
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: proxy });
    (window as unknown as { __buddyDisconnectHeadset: () => void }).__buddyDisconnectHeadset = () => {
      inputs = inputs.filter((input) => input.deviceId !== "fake-mic-b");
      proxy.dispatchEvent(new Event("devicechange"));
    };
  });
  await page.reload();
  await expect(page).toHaveTitle("Buddy");
}

async function launchBuddy(userDataDir: string, audioFile = wav): Promise<ElectronApplication> {
  const electronEnv = { ...process.env };
  delete electronEnv.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: electronExecutable(),
    slowMo: demoSlowMo,
    args: [
      join(root, "desktop"),
      "--enable-sandbox",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `--use-file-for-fake-audio-capture=${audioFile}`,
      `--user-data-dir=${userDataDir}`,
    ],
    env: { ...electronEnv, ELECTRON_ENABLE_LOGGING: "0" },
    ...(videoDir
      ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 720 } } }
      : {}),
  });
  const args = app.process().spawnargs;
  expect(args, "Electron must run with sandbox enabled").toContain(
    "--enable-sandbox",
  );
  expect(args.join(" ")).not.toMatch(/--(?:no|disable)-sandbox/);
  await installTestTranscriber(await app.firstWindow());
  await demoPause();
  return app;
}

test("[SD-001][SD-002][SD-005][ST-004] sends one voice turn after Space keyup through Go", async () => {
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
        "Речь распознаётся на устройстве. Текст диалога передаётся в Groq для генерации ответа. При первом запуске распознавания модель загружается один раз.",
      ),
    ).toBeVisible();
    await page.locator(".conversation").click();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) turns.push(request.method());
    });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".draft-message")).toBeVisible();
    await waitForTestRecognition(page);
    expect(turns).toEqual([]);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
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

test("[ST-001][ST-002][ST-003] shows and replaces local warm-up questions without adding messages", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Предложить вопрос" }).click();
    const first = await page.locator(".topic-suggestion p").innerText();
    expect(first).toMatch(/[A-Za-z].*\?/);
    await expect(page.locator(".message")).toHaveCount(0);

    await page.getByRole("button", { name: "Другой вопрос" }).click();
    const second = await page.locator(".topic-suggestion p").innerText();
    expect(second).not.toBe(first);
    await expect(page.getByText(first, { exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "Другой вопрос" }).click();
    const third = await page.locator(".topic-suggestion p").innerText();
    expect(third).not.toBe(second);
    await expect(page.locator(".message")).toHaveCount(0);
  } finally {
    await closeBuddy(app, "ST-001-ST-002-ST-003");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[ST-005] records the user's own topic after a warm-up suggestion", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Предложить вопрос" }).click();
    const suggestion = await page.locator(".topic-suggestion p").innerText();
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.locator(".draft-message")).toBeVisible();
    await waitForTestRecognition(page);
    const requestBody = page.waitForRequest((request) => request.url().endsWith("/v1/replies"));
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    const request = await requestBody;
    await response;
    const payload = JSON.parse(request.postData() ?? "{}") as { transcript: string; history: { role: string; text: string }[] };
    expect(payload.transcript).toBe("I like to practice English");
    expect(payload.history).toEqual([]);
    expect(JSON.stringify(payload)).not.toContain(suggestion);
    await expect(page.locator(".user p")).toHaveText("I like to practice English");
  } finally {
    await closeBuddy(app, "ST-005");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[DIFF-001][DIFF-002][DIFF-003][DIFF-004][DIFF-005] changes only later replies and keeps conversation context", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const level = page.getByRole("combobox", { name: "Уровень речи Buddy" });
    await expect(level).toHaveValue("simple");
    const sent: { level: string; history: { role: string; text: string }[]; transcript: string }[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) sent.push(JSON.parse(request.postData() ?? "{}"));
    });
    const sendVoiceTurn = async () => {
      await page.getByRole("button", { name: "Записать" }).click();
      await expect(page.locator(".draft-message")).toBeVisible();
      await waitForTestRecognition(page);
      const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies"));
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      expect((await response).status()).toBe(200);
    };

    await sendVoiceTurn();
    const simpleReply = await page.locator(".buddy p").last().innerText();
    expect(simpleReply).toBe("That sounds great!");

    await level.selectOption("advanced");
    await expect(page.locator(".message")).toHaveCount(2);
    await expect(page.locator(".buddy p").first()).toHaveText(simpleReply);
    await sendVoiceTurn();
    const advancedReply = await page.locator(".buddy p").last().innerText();
    expect(advancedReply).toBe("That's a fascinating way to develop your English fluency.");
    expect(sent[0].level).toBe("simple");
    expect(sent[1].level).toBe("advanced");
    expect(sent[1].history).toEqual([
      { role: "user", text: "I like to practice English" },
      { role: "buddy", text: simpleReply },
    ]);
    expect(await page.locator(".message").count()).toBe(4);
    await expect(page.locator(".buddy p").first()).toHaveText(simpleReply);

    await page.reload();
    await page.getByRole("combobox", { name: "Уровень речи Buddy" }).selectOption("advanced");
    await sendVoiceTurn();
    const separateAdvancedReply = await page.locator(".buddy p").last().innerText();
    expect(separateAdvancedReply).not.toBe(simpleReply);
    expect(separateAdvancedReply).toBe(advancedReply);
  } finally {
    await closeBuddy(app, "DIFF-001-DIFF-002-DIFF-003-DIFF-004-DIFF-005");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[EC-001][EC-002][EC-003] downloads Markdown with all messages, authors, and their original order", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installDownloadCapture(page);
    const record = async () => {
      await page.getByRole("button", { name: "Записать" }).click();
      await waitForTestRecognition(page);
      const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies"));
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      expect((await response).status()).toBe(200);
    };
    await record();
    await record();
    const download = await captureConversationExport(page);
    expect(download.filename).toBe("buddy-conversation.md");
    const markdown = download.text;
    expect(markdown).toContain("# Разговор с Buddy");
    expect(markdown).toContain("## Вы\n\nI like to practice English");
    expect(markdown).toContain("## Buddy\n\nThat sounds great!");
    expect(markdown).toContain("## Buddy\n\nI remember your English practice.");
    expect(markdown.indexOf("I like to practice English")).toBeLessThan(markdown.indexOf("That sounds great!"));
    expect(markdown.indexOf("That sounds great!")).toBeLessThan(markdown.indexOf("I remember your English practice."));
  } finally {
    await closeBuddy(app, "EC-001-EC-002-EC-003");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[EC-004] exports only the currently open conversation after a new session", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const record = async () => {
      await page.getByRole("button", { name: "Записать" }).click();
      await waitForTestRecognition(page);
      const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies"));
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      expect((await response).status()).toBe(200);
    };
    await page.evaluate(() => { (window as unknown as { __buddyTranscriptOverride: string }).__buddyTranscriptOverride = "Previous conversation only"; });
    await record();
    await expect(page.getByText("Previous conversation only", { exact: true })).toBeVisible();
    await page.reload();
    await page.evaluate(() => { (window as unknown as { __buddyTranscriptOverride: string }).__buddyTranscriptOverride = "Current conversation only"; });
    await record();
    await installDownloadCapture(page);
    const download = await captureConversationExport(page);
    const markdown = download.text;
    expect(markdown).toContain("Current conversation only");
    expect(markdown).not.toContain("Previous conversation only");
  } finally {
    await closeBuddy(app, "EC-004");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[EC-005] exports a valid Markdown file for an empty conversation", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installDownloadCapture(page);
    const download = await captureConversationExport(page);
    expect(download.filename).toBe("buddy-conversation.md");
    const markdown = download.text;
    expect(markdown).toBe("# Разговор с Buddy\n");
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();
  } finally {
    await closeBuddy(app, "EC-005");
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
      if (request.url().endsWith("/v1/replies")) requests.push(request.method());
    });

    await page.locator(".conversation").click();
    const firstResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/replies") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".draft-message")).toBeVisible();
    await waitForTestRecognition(page);
    await page.keyboard.up("Space");
    await firstResponse;
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/replies") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".draft-message")).toBeVisible();
    await waitForTestRecognition(page);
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
      if (request.url().endsWith("/v1/replies")) turns.push(request.method());
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".draft-message")).toBeVisible();
    await waitForTestRecognition(page);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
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
      if (request.url().endsWith("/v1/replies")) turns.push(request.method());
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
  process.env.BUDDY_E2E_REPLY_FAILURE = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const statuses: number[] = [];
    page.on("response", (response) => {
      if (response.url().endsWith("/v1/replies")) statuses.push(response.status());
    });
    const sendRecording = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
      await expect(page.locator(".draft-message")).toBeVisible();
      await waitForTestRecognition(page);
      await page.keyboard.up("Space");
    };
    const transcript = page.getByText("I like to practice English", { exact: true });
    const firstReply = page.getByText("That sounds great!", { exact: true });
    await sendRecording();
    await expect(firstReply).toBeVisible();
    await sendRecording();
    const retry = page.getByRole("button", { name: "Повторить генерацию" });
    await expect(retry).toBeVisible();
    await expect(transcript).toHaveCount(2);
    await expect(firstReply).toBeVisible();
    await retry.click();
    // The retry sends the saved text and prior history, without another audio capture.
    await expect(page.getByText("I remember your English practice.", { exact: true })).toHaveCount(1);
    await expect(transcript).toHaveCount(2);
    await expect(firstReply).toHaveCount(1);
    expect(statuses).toEqual([200, 504, 200]);
  } finally {
    delete process.env.BUDDY_E2E_REPLY_FAILURE;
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
      if (request.url().endsWith("/v1/replies")) posts += 1;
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
    expect(posts).toBe(0);
  } finally {
    delete process.env.BUDDY_E2E_EMPTY_TRANSCRIPT;
    await closeBuddy(app, "SD-008");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[MIC-001][MIC-005] microphone meter follows live input and returns to zero after stopping", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const meter = page.getByRole("progressbar", { name: "Уровень сигнала микрофона" });
    await page.getByRole("button", { name: "Настроить микрофон" }).click();
    await expect.poll(async () => Number(await meter.getAttribute("aria-valuenow"))).toBeGreaterThan(0);
    await expect(page.getByLabel("Выбранный микрофон")).toHaveValue(/.+/);

    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.getByRole("button", { name: "Записать" }).click();
    await waitForTestRecognition(page);
    await expect.poll(async () => Number(await meter.getAttribute("aria-valuenow"))).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect.poll(async () => Number(await meter.getAttribute("aria-valuenow"))).toBe(0);
    await response;
  } finally {
    await closeBuddy(app, "MIC-001-MIC-005");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[MIC-002] microphone meter distinguishes quiet from louder input", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let quietApp: ElectronApplication | undefined;
  let loudApp: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    quietApp = await launchBuddy(join(scratch, "quiet-profile"), join(import.meta.dirname, "fixtures", "speech-quiet.wav"));
    const quietPage = await quietApp.firstWindow();
    const quietMeter = quietPage.getByRole("progressbar", { name: "Уровень сигнала микрофона" });
    await quietPage.getByRole("button", { name: "Настроить микрофон" }).click();
    await expect.poll(async () => Number(await quietMeter.getAttribute("aria-valuenow"))).toBeGreaterThan(0);
    const quietLevel = Number(await quietMeter.getAttribute("aria-valuenow"));
    await closeBuddy(quietApp, "MIC-002-QUIET");
    quietApp = undefined;

    loudApp = await launchBuddy(join(scratch, "loud-profile"), wav);
    const loudPage = await loudApp.firstWindow();
    const loudMeter = loudPage.getByRole("progressbar", { name: "Уровень сигнала микрофона" });
    await loudPage.getByRole("button", { name: "Настроить микрофон" }).click();
    await expect.poll(async () => Number(await loudMeter.getAttribute("aria-valuenow"))).toBeGreaterThan(quietLevel * 2);
  } finally {
    await closeBuddy(quietApp, "MIC-002-QUIET");
    await closeBuddy(loudApp, "MIC-002-LOUD");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[MIC-003] meter fades during a pause while the recording stays active", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"), join(import.meta.dirname, "fixtures", "speech-pause.wav"));
    const page = await app.firstWindow();
    const meter = page.getByRole("progressbar", { name: "Уровень сигнала микрофона" });
    let activeLevel = 0;
    await page.getByRole("button", { name: "Записать" }).click();
    await expect.poll(async () => {
      activeLevel = Number(await meter.getAttribute("aria-valuenow"));
      return activeLevel;
    }).toBeGreaterThan(0);
    await expect.poll(async () => Number(await meter.getAttribute("aria-valuenow")), { timeout: 3000 }).toBeLessThan(activeLevel);
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect(page.locator(".draft-message")).toBeVisible();
    await page.getByRole("button", { name: "Отменить" }).click();
  } finally {
    await closeBuddy(app, "MIC-003");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[MIC-004] silence does not create simulated microphone activity", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"), join(import.meta.dirname, "fixtures", "silence.wav"));
    const page = await app.firstWindow();
    const meter = page.getByRole("progressbar", { name: "Уровень сигнала микрофона" });
    await page.getByRole("button", { name: "Настроить микрофон" }).click();
    await expect(meter).toHaveAttribute("aria-valuenow", "0");
    await page.waitForTimeout(500);
    await expect(meter).toHaveAttribute("aria-valuenow", "0");
    await expect(page.getByText("Нет сигнала")).toHaveCount(0);
  } finally {
    await closeBuddy(app, "MIC-004");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[MIC-006][MIC-007][MIC-008][MIC-009][MIC-010] device list, selected signal, next source, and disconnect state stay aligned", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installFakeMicrophones(page);
    const meter = page.getByRole("progressbar", { name: "Уровень сигнала микрофона" });
    const selector = page.getByLabel("Выбранный микрофон");
    await page.getByRole("button", { name: "Настроить микрофон" }).click();
    await expect(selector.locator("option")).toHaveCount(2);
    await expect(selector.locator("option").nth(0)).toContainText("Built-in microphone");
    await expect(selector.locator("option").nth(1)).toContainText("Headset microphone");
    await expect(selector).toHaveValue("fake-mic-a");
    await expect.poll(async () => Number(await meter.getAttribute("aria-valuenow"))).toBeGreaterThan(0);
    const builtInLevel = Number(await meter.getAttribute("aria-valuenow"));

    const finishRecording = async () => {
      await page.getByRole("button", { name: "Записать" }).click();
      await waitForTestRecognition(page);
      const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      return response;
    };
    const firstResponse = await finishRecording();
    await expect(page.locator(".message")).toHaveCount(2);
    const firstTranscript = await page.locator(".user p").first().innerText();
    const firstReply = await page.locator(".buddy p").first().innerText();

    await page.getByRole("button", { name: "Настроить микрофон" }).click();
    await expect(selector).toHaveValue("fake-mic-a");
    await selector.selectOption("fake-mic-b");
    await expect(selector).toHaveValue("fake-mic-b");
    await expect.poll(async () => Number(await meter.getAttribute("aria-valuenow"))).toBeGreaterThan(builtInLevel * 2);
    const secondResponsePromise = finishRecording();
    const secondResponse = await secondResponsePromise;
    await expect(page.locator(".message")).toHaveCount(4);
    await expect(page.locator(".user p").first()).toHaveText(firstTranscript);
    await expect(page.locator(".buddy p").first()).toHaveText(firstReply);
    expect(await secondResponse.headerValue("x-e2e-history")).toBe(JSON.stringify([
      { role: "user", text: firstTranscript },
      { role: "buddy", text: firstReply },
    ]));
    const requestedDevices = await page.evaluate(() => (window as unknown as { __buddyMicRequests: string[] }).__buddyMicRequests);
    expect(requestedDevices).toContain("fake-mic-a");
    expect(requestedDevices).toContain("fake-mic-b");
    await firstResponse;

    await page.getByRole("button", { name: "Настроить микрофон" }).click();
    await page.evaluate(() => (window as unknown as { __buddyDisconnectHeadset: () => void }).__buddyDisconnectHeadset());
    await expect(page.getByText("Выбранный микрофон отключён. Выберите другое устройство.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Записать" })).toBeDisabled();
    await selector.selectOption("fake-mic-a");
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();
  } finally {
    await closeBuddy(app, "MIC-006-MIC-007-MIC-008-MIC-009-MIC-010");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[LIVE-001][LIVE-003][LIVE-004][LIVE-005][LIVE-006] streams one revisable draft before committing the final transcript", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const posts: string[] = [];
    page.on("request", (request) => { if (request.url().endsWith("/v1/replies")) posts.push(request.method()); });
    await page.route("**/v1/replies", async (route) => {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 400));
      await route.continue();
    });
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect(page.locator(".draft-message")).toBeVisible();
    await waitForTestRecognition(page);
    const hypotheses = await page.evaluate(() => (window as unknown as { __buddyFakeDrafts: string[] }).__buddyFakeDrafts);
    expect(hypotheses).toEqual(["I want to practice", "I like to practice", "I like to practice English"]);
    await expect(page.locator(".draft-message")).toHaveCount(1);
    await expect(page.locator(".draft-message p")).toHaveText("I like to practice English");
    await expect(page.locator(".message")).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(posts).toEqual([]);
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();

    await page.keyboard.up("Space");
    await expect(page.locator(".user p")).toHaveText("I like to practice English");
    await expect(page.locator(".waiting")).toHaveText("Buddy готовит ответ…");
    expect(posts).toEqual(["POST"]);
    await expect(page.locator(".buddy p")).toHaveText("That sounds great!");
    await expect(page.locator(".user p")).toHaveCount(1);
    await expect(page.locator(".buddy p")).toHaveCount(1);
    await expect(page.locator(".draft-message")).toHaveCount(0);
  } finally {
    await closeBuddy(app, "LIVE-001-LIVE-003-LIVE-004-LIVE-005-LIVE-006");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[LIVE-002][LIVE-008] the record button streams a draft and creates one final turn and answer", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let replies = 0;
    page.on("request", (request) => { if (request.url().endsWith("/v1/replies")) replies += 1; });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.locator(".draft-message")).toBeVisible();
    await waitForTestRecognition(page);
    await expect(page.locator(".draft-message")).toHaveCount(1);
    await expect(page.locator(".message")).toHaveCount(0);
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    await expect(page.locator(".message")).toHaveCount(2);
    await expect(page.locator(".user p")).toHaveText("I like to practice English");
    await expect(page.locator(".buddy p")).toHaveText("That sounds great!");
    expect(replies).toBe(1);
  } finally {
    await closeBuddy(app, "LIVE-002-LIVE-008");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[LIVE-007] cancellation discards the draft and allows the next recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let replies = 0;
    page.on("request", (request) => { if (request.url().endsWith("/v1/replies")) replies += 1; });
    await page.getByRole("button", { name: "Записать" }).click();
    await waitForTestRecognition(page);
    await expect(page.locator(".draft-message")).toBeVisible();
    await page.getByRole("button", { name: "Отменить" }).click();
    await expect(page.locator(".draft-message")).toHaveCount(0);
    await expect(page.locator(".message")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();
    expect(replies).toBe(0);

    await page.getByRole("button", { name: "Записать" }).click();
    await waitForTestRecognition(page);
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    await expect(page.locator(".user p")).toHaveCount(1);
    await expect(page.locator(".buddy p")).toHaveCount(1);
  } finally {
    await closeBuddy(app, "LIVE-007");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[LIVE-009][LIVE-010] retries reply generation using saved text without another recording", async () => {
  process.env.BUDDY_E2E_REPLY_FAILURE_FIRST = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const requests: string[] = [];
    const statuses: number[] = [];
    page.on("request", (request) => { if (request.url().endsWith("/v1/replies")) requests.push(request.postData() ?? ""); });
    page.on("response", (response) => { if (response.url().endsWith("/v1/replies")) statuses.push(response.status()); });
    await page.getByRole("button", { name: "Записать" }).click();
    await waitForTestRecognition(page);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(page.locator(".user p")).toHaveText("I like to practice English");
    await expect(page.getByText("Не удалось получить ответ Buddy. Повторите генерацию без новой записи.")).toBeVisible();
    await expect(page.locator(".buddy p")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Повторить генерацию" })).toBeVisible();
    await page.getByRole("button", { name: "Повторить генерацию" }).click();
    await expect(page.locator(".buddy p")).toHaveText("That sounds great!");
    expect(statuses).toEqual([504, 200]);
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[0])).toEqual(JSON.parse(requests[1]));
    expect(requests.every((body) => !body.includes("audio"))).toBe(true);
    await expect(page.locator(".user p")).toHaveCount(1);
    await expect(page.locator(".buddy p")).toHaveCount(1);
  } finally {
    delete process.env.BUDDY_E2E_REPLY_FAILURE_FIRST;
    await closeBuddy(app, "LIVE-009-LIVE-010");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[CM-001][CM-002][CM-003] copies only the selected message to the clipboard", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.locator(".conversation").click();
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect(page.locator(".draft-message")).toBeVisible();
    await waitForTestRecognition(page);
    await page.keyboard.up("Space");
    await response;

    const messages = page.locator(".message");
    for (const [index, expected] of [[0, "I like to practice English"], [1, "That sounds great!"]] as const) {
      await messages.nth(index).getByRole("button", { name: "Скопировать реплику" }).click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
      expect(expected).not.toContain(index === 0 ? "Вы" : "Buddy");
      const neighbor = index === 0 ? "That sounds great!" : "I like to practice English";
      expect(await page.evaluate(() => navigator.clipboard.readText())).not.toContain(neighbor);
    }
  } finally {
    await closeBuddy(app, "CM-001-CM-002-CM-003");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("Clipboard API failure does not interrupt the conversation or voice recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("denied"); } } });
    });
    await page.reload();
    await page.locator(".conversation").click();
    const response = page.waitForResponse((value) => value.url().endsWith("/v1/replies") && value.status() === 200);
    await page.keyboard.down("Space");
    await expect(page.locator(".draft-message")).toBeVisible();
    await page.keyboard.up("Space");
    await response;
    await page.locator(".message").first().getByRole("button", { name: "Скопировать реплику" }).click();
    await expect(page.getByRole("status")).toHaveText("Не удалось скопировать реплику.");
    await expect(page.locator(".message")).toHaveCount(2);
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect(page.getByText("Говорите по-английски.")).toBeVisible();
  } finally {
    await closeBuddy(app, "CM-CLIPBOARD-ERROR");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("export failure is reported without disabling conversation controls", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      URL.createObjectURL = () => { throw new Error("download unavailable"); };
    });
    await page.reload();
    await page.getByRole("button", { name: "Экспортировать разговор" }).click();
    await expect(page.getByText("Не удалось экспортировать разговор. Попробуйте ещё раз.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();
  } finally {
    await closeBuddy(app, "EC-EXPORT-ERROR");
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
