import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

async function launchBuddy(userDataDir: string, audioFile = wav): Promise<ElectronApplication> {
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
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "0" },
    ...(videoDir
      ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 720 } } }
      : {}),
  });
  // On Windows Playwright starts Electron through cmd.exe, so spawnargs hold the
  // wrapper's arguments; join them to check the actual Electron command line.
  const args = app.process().spawnargs.join(" ");
  expect(args, "Electron must run with sandbox enabled").toContain(
    "--enable-sandbox",
  );
  expect(args).not.toMatch(/--(?:no|disable)-sandbox/);
  await demoPause();
  return app;
}

async function writeWav(
  filePath: string,
  segments: { seconds: number; amplitude: number }[],
): Promise<void> {
  const sampleRate = 16_000;
  const totalSamples = segments.reduce(
    (sum, segment) => sum + Math.round(segment.seconds * sampleRate),
    0,
  );
  const data = Buffer.alloc(totalSamples * 2);
  let offset = 0;
  for (const segment of segments) {
    const count = Math.round(segment.seconds * sampleRate);
    for (let i = 0; i < count; i += 1) {
      const sample = segment.amplitude === 0
        ? 0
        : Math.round(
            Math.sin((2 * Math.PI * 440 * i) / sampleRate) *
              segment.amplitude *
              32767,
          );
      data.writeInt16LE(sample, offset);
      offset += 2;
    }
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  await writeFile(filePath, Buffer.concat([header, data]));
}

function meter(page: Page) {
  return page.locator('[role="meter"][aria-label="Уровень микрофона"]');
}

async function sampleMeterPeak(page: Page, durationMs: number): Promise<number> {
  return page.evaluate(
    (ms) =>
      new Promise<number>((resolvePeak) => {
        let peak = 0;
        const started = performance.now();
        const timer = window.setInterval(() => {
          const element = document.querySelector(
            '[role="meter"][aria-label="Уровень микрофона"]',
          );
          const value = Number(element?.getAttribute("aria-valuenow") ?? "0");
          if (Number.isFinite(value) && value > peak) peak = value;
          if (performance.now() - started >= ms) {
            window.clearInterval(timer);
            resolvePeak(peak);
          }
        }, 40);
      }),
    durationMs,
  );
}

async function measureRecordingPeak(
  scratch: string,
  audioFile: string,
  label: string,
): Promise<number> {
  const app = await launchBuddy(
    join(scratch, `profile-${label}`),
    audioFile,
  );
  try {
    const page = await app.firstWindow();
    let posts = 0;
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.url().endsWith("/v1/turns")
      )
        posts += 1;
    });
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    const peak = await sampleMeterPeak(page, 1_000);
    expect(posts).toBe(0);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.keyboard.up("Space");
    await response;
    return peak;
  } finally {
    await closeBuddy(app, label);
  }
}

async function hookDownload(
  app: ElectronApplication,
  savePath: string,
): Promise<void> {
  await app.evaluate(({ session }, path) => {
    const target = globalThis as unknown as {
      __buddyDownload?: Promise<{ ok: boolean; error?: string }>;
    };
    target.__buddyDownload = new Promise((resolve) => {
      const timer = setTimeout(
        () =>
          resolve({
            ok: false,
            error: "will-download did not fire within 5 seconds",
          }),
        5_000,
      );
      session.defaultSession.once("will-download", (_event, item) => {
        clearTimeout(timer);
        const filename = item.getFilename();
        if (filename !== "buddy-conversation.md") {
          item.cancel();
          resolve({
            ok: false,
            error: `unexpected download filename: ${filename}`,
          });
          return;
        }
        item.setSavePath(path);
        item.once("done", (_doneEvent, state) => {
          resolve(
            state === "completed"
              ? { ok: true }
              : { ok: false, error: `download state: ${state}` },
          );
        });
      });
    });
  }, savePath);
}

async function waitDownload(app: ElectronApplication): Promise<void> {
  const result = await app.evaluate(async () => {
    const target = globalThis as unknown as {
      __buddyDownload: Promise<{ ok: boolean; error?: string }>;
    };
    return target.__buddyDownload;
  });
  expect(result.ok, result.error).toBe(true);
}

type FakeMicRequest = { audio: unknown; exact: string | null; video: unknown };

async function installFakeMicrophones(
  page: Page,
  options: { hiddenLabels?: boolean } = {},
): Promise<void> {
  await page.addInitScript((config) => {
    type TestDevice = {
      deviceId: string;
      kind: string;
      label: string;
      groupId: string;
    };
    type MicRequest = { audio: unknown; exact: string | null; video: unknown };
    const fullDevices: TestDevice[] = [
      { deviceId: "built-in", kind: "audioinput", label: "Встроенный микрофон", groupId: "g1" },
      { deviceId: "usb-headset", kind: "audioinput", label: "USB-гарнитура", groupId: "g2" },
      { deviceId: "default", kind: "audioinput", label: "Default - Встроенный микрофон", groupId: "g1" },
      { deviceId: "communications", kind: "audioinput", label: "Communications - USB-гарнитура", groupId: "g2" },
      { deviceId: "speakers", kind: "audiooutput", label: "Динамики", groupId: "g3" },
      { deviceId: "camera", kind: "videoinput", label: "Камера", groupId: "g4" },
    ];
    let labelsVisible = !config.hiddenLabels;
    let devices = fullDevices.map((device) => ({ ...device }));
    let throwOnNextExplicit: string | null = null;
    const requests: MicRequest[] = [];
    const target = new EventTarget();
    const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);

    const createToneStream = (amplitude: number): MediaStream => {
      const context = new AudioContext();
      void context.resume().catch(() => {});
      const oscillator = context.createOscillator();
      oscillator.frequency.value = 440;
      const gain = context.createGain();
      gain.gain.value = amplitude;
      const destination = context.createMediaStreamDestination();
      oscillator.connect(gain);
      gain.connect(destination);
      oscillator.start();
      const stream = destination.stream;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        try { oscillator.stop(); } catch { /* already stopped */ }
        try { oscillator.disconnect(); } catch { /* already disconnected */ }
        try { gain.disconnect(); } catch { /* already disconnected */ }
        stream.getTracks().forEach((track) => track.removeEventListener("ended", close));
        void context.close().catch(() => {});
      };
      stream.getTracks().forEach((track) => {
        track.addEventListener("ended", close);
        const originalStop = track.stop.bind(track);
        track.stop = () => {
          originalStop();
          close();
        };
      });
      return stream;
    };

    const api = {
      requests,
      get throwOnNextExplicit() {
        return throwOnNextExplicit;
      },
      set throwOnNextExplicit(value: string | null) {
        throwOnNextExplicit = value;
      },
      removeDevice(deviceId: string) {
        devices = devices.filter((device) => device.deviceId !== deviceId);
        target.dispatchEvent(new Event("devicechange"));
      },
    };

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: async () => devices.map((device) => ({
          ...device,
          label: labelsVisible ? device.label : "",
        })),
        getUserMedia: async (constraints: MediaStreamConstraints) => {
          const audio = constraints?.audio;
          let exact: string | null = null;
          if (audio && typeof audio === "object" && "deviceId" in audio) {
            const deviceConstraint = (audio as { deviceId?: unknown }).deviceId;
            if (typeof deviceConstraint === "string") exact = deviceConstraint;
            else if (deviceConstraint && typeof deviceConstraint === "object") {
              const values = deviceConstraint as { exact?: unknown; ideal?: unknown };
              if (typeof values.exact === "string") exact = values.exact;
              else if (typeof values.ideal === "string") exact = values.ideal;
            }
          }
          requests.push({ audio: constraints?.audio ?? null, exact, video: constraints?.video ?? null });
          if (exact && throwOnNextExplicit) {
            const errorName = throwOnNextExplicit;
            throwOnNextExplicit = null;
            throw new DOMException("fake device error", errorName);
          }
          if (exact) {
            labelsVisible = true;
            return createToneStream(exact === "usb-headset" ? 0.35 : 0.04);
          }
          const stream = await originalGetUserMedia(constraints);
          labelsVisible = true;
          return stream;
        },
        addEventListener: target.addEventListener.bind(target),
        removeEventListener: target.removeEventListener.bind(target),
        dispatchEvent: target.dispatchEvent.bind(target),
      },
    });
    (window as unknown as {
      __buddyMicTest?: {
        requests: MicRequest[];
        throwOnNextExplicit: string | null;
        removeDevice: (deviceId: string) => void;
      };
    }).__buddyMicTest = api;
  }, options);
}

async function micRequests(page: Page): Promise<FakeMicRequest[]> {
  return page.evaluate(() => {
    const api = (window as unknown as {
      __buddyMicTest?: { requests: FakeMicRequest[] };
    }).__buddyMicTest;
    return api?.requests ?? [];
  });
}

async function removeFakeDevice(page: Page, deviceId: string): Promise<void> {
  await page.evaluate((id) => {
    const api = (window as unknown as {
      __buddyMicTest?: { removeDevice: (value: string) => void };
    }).__buddyMicTest;
    api?.removeDevice(id);
  }, deviceId);
}

async function failNextExplicitGetUserMedia(page: Page, errorName = "OverconstrainedError"): Promise<void> {
  await page.evaluate((name) => {
    const api = (window as unknown as {
      __buddyMicTest?: { throwOnNextExplicit: string | null };
    }).__buddyMicTest;
    if (api) api.throwOnNextExplicit = name;
  }, errorName);
}

type FakeSpeechState = {
  utterances: { id: number; text: string; lang: string }[];
  speakCalls: number;
  cancelCalls: number;
  events: string[];
};

type FakeSpeechWindow = {
  __buddySpeechTest?: {
    utterances: { id: number; text: string; lang: string }[];
    speakCalls: number;
    cancelCalls: number;
    events: string[];
    throwOnSpeak: boolean;
    errorOnSpeak: string | null;
    finish: () => void;
    fail: (code?: string) => void;
    fireStaleEnd: (index: number) => void;
    fireStaleError: (index: number, code?: string) => void;
  };
};

async function installFakeSpeech(page: Page): Promise<void> {
  await page.addInitScript(() => {
    class FakeUtterance {
      text: string;
      lang = "";
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((event: { error?: string }) => void) | null = null;
      constructor(text = "") {
        this.text = text;
      }
    }

    const events: string[] = [];
    const utterances: { id: number; text: string; lang: string }[] = [];
    const handlerSnapshots: {
      onend: (() => void) | null;
      onerror: ((event: { error?: string }) => void) | null;
    }[] = [];
    let active: FakeUtterance | null = null;
    let nextId = 0;
    const api = {
      utterances,
      speakCalls: 0,
      cancelCalls: 0,
      events,
      throwOnSpeak: false,
      errorOnSpeak: null as string | null,
      finish() {
        const current = active;
        if (!current) return;
        active = null;
        current.onend?.();
      },
      fail(code = "synthesis-failed") {
        const current = active;
        if (!current) return;
        active = null;
        current.onerror?.({ error: code });
      },
      fireStaleEnd(index: number) {
        handlerSnapshots[index]?.onend?.();
      },
      fireStaleError(index: number, code = "synthesis-failed") {
        handlerSnapshots[index]?.onerror?.({ error: code });
      },
    };
    const synthesis = {
      get speaking() {
        return active !== null;
      },
      get pending() {
        return false;
      },
      getVoices: () => [],
      speak(utterance: FakeUtterance) {
        api.speakCalls += 1;
        events.push(`speak:${utterance.text}`);
        if (api.throwOnSpeak) {
          events.push("speak:throw");
          throw new Error("fake speak failure");
        }
        const id = ++nextId;
        utterances.push({
          id,
          text: String(utterance.text),
          lang: String(utterance.lang),
        });
        handlerSnapshots.push({
          onend: utterance.onend,
          onerror: utterance.onerror,
        });
        active = utterance;
        if (api.errorOnSpeak) {
          const code = api.errorOnSpeak;
          api.errorOnSpeak = null;
          active = null;
          utterance.onerror?.({ error: code });
        }
      },
      cancel() {
        api.cancelCalls += 1;
        events.push("cancel");
        active = null;
      },
      pause() {},
      resume() {},
    };

    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: synthesis,
    });
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      configurable: true,
      value: FakeUtterance,
    });

    const mediaDevices = navigator.mediaDevices;
    if (mediaDevices && typeof mediaDevices.getUserMedia === "function") {
      const originalGetUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);
      mediaDevices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
        events.push("getUserMedia");
        return originalGetUserMedia(constraints);
      };
    }

    (window as unknown as {
      __buddySpeechTest?: typeof api;
    }).__buddySpeechTest = api;
  });
}

async function speechState(page: Page): Promise<FakeSpeechState> {
  return page.evaluate(() => {
    const api = (window as unknown as FakeSpeechWindow).__buddySpeechTest;
    return api
      ? {
          utterances: api.utterances,
          speakCalls: api.speakCalls,
          cancelCalls: api.cancelCalls,
          events: [...api.events],
        }
      : { utterances: [], speakCalls: 0, cancelCalls: 0, events: [] };
  });
}

async function configureSpeech(
  page: Page,
  options: { throwOnSpeak?: boolean; errorOnSpeak?: string | null },
): Promise<void> {
  await page.evaluate((config) => {
    const api = (window as unknown as FakeSpeechWindow).__buddySpeechTest;
    if (!api) return;
    if (config.throwOnSpeak !== undefined)
      api.throwOnSpeak = config.throwOnSpeak;
    if (config.errorOnSpeak !== undefined)
      api.errorOnSpeak = config.errorOnSpeak;
  }, options);
}

async function finishSpeech(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as FakeSpeechWindow).__buddySpeechTest?.finish();
  });
}

async function failSpeech(page: Page, code: string): Promise<void> {
  await page.evaluate((errorCode) => {
    (window as unknown as FakeSpeechWindow).__buddySpeechTest?.fail(errorCode);
  }, code);
}

async function fireStaleSpeechEnd(page: Page, index: number): Promise<void> {
  await page.evaluate((utteranceIndex) => {
    (window as unknown as FakeSpeechWindow).__buddySpeechTest?.fireStaleEnd(
      utteranceIndex,
    );
  }, index);
}

async function fireStaleSpeechError(
  page: Page,
  index: number,
  code = "synthesis-failed",
): Promise<void> {
  await page.evaluate(
    ({ utteranceIndex, errorCode }) => {
      (window as unknown as FakeSpeechWindow).__buddySpeechTest?.fireStaleError(
        utteranceIndex,
        errorCode,
      );
    },
    { utteranceIndex: index, errorCode: code },
  );
}

async function removeSpeechApi(page: Page): Promise<void> {
  await page.evaluate(() => {
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: undefined,
    });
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
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-009][SD-010] copies only the selected message text", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");
    await page.locator(".conversation").click();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await response;
    await expect(page.getByText("I like to practice English", { exact: true })).toBeVisible();
    await expect(page.getByText("That sounds great!", { exact: true })).toBeVisible();

    const readClipboard = () =>
      app!.evaluate(({ clipboard }) => clipboard.readText());
    await app.evaluate(({ clipboard }) => clipboard.clear());
    expect(await readClipboard()).toBe("");

    // Mouse click copies the user's transcript and releases focus to push-to-talk.
    const userCopy = page
      .locator(".message.user")
      .getByRole("button", { name: "Скопировать реплику" });
    await userCopy.click();
    await expect(userCopy).toHaveText("Скопировано");
    expect(await readClipboard()).toBe("I like to practice English");
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).not.toContain("copy");

    // Keyboard activation copies without stealing the Space key from the button.
    const buddyCopy = page.getByRole("button", { name: "Скопировать ответ Buddy" });
    await buddyCopy.focus();
    await page.keyboard.press("Enter");
    await expect(buddyCopy).toHaveText("Скопировано");
    expect(await readClipboard()).toBe("That sounds great!");
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).toContain("copy");
  } finally {
    await closeBuddy(app, "SD-009-SD-010");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-011][SD-012] downloads the open conversation as Markdown", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");
    const exportButton = page.getByRole("button", {
      name: "Скачать разговор в файл .md",
    });
    await expect(exportButton).toHaveCount(0);

    // Turn 1 goes through the real Go fake.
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
    await expect(
      page.getByText("I like to practice English", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("That sounds great!", { exact: true }),
    ).toBeVisible();

    // Turn 2 is served by a route with different texts.
    await page.route("**/v1/turns", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          transcript: "Second transcript",
          reply: "Second reply",
        }),
      });
    });
    await page.locator(".conversation").click();
    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await secondResponse;
    await expect(
      page.getByText("Second transcript", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Second reply", { exact: true })).toBeVisible();

    // Mouse click exports the current conversation and releases focus.
    const firstFile = join(scratch, "export-1.md");
    await hookDownload(app, firstFile);
    await exportButton.click();
    await waitDownload(app);
    expect(await readFile(firstFile, "utf8")).toBe(
      "# Разговор с Buddy\n\n" +
        "## Вы\n\nI like to practice English\n\n" +
        "## Buddy\n\nThat sounds great!\n\n" +
        "## Вы\n\nSecond transcript\n\n" +
        "## Buddy\n\nSecond reply\n",
    );
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).not.toContain("export");

    // Keyboard activation exports the same file and keeps focus on the button.
    const secondFile = join(scratch, "export-2.md");
    await exportButton.focus();
    await hookDownload(app, secondFile);
    await page.keyboard.press("Enter");
    await waitDownload(app);
    expect(await readFile(secondFile, "utf8")).toBe(
      await readFile(firstFile, "utf8"),
    );
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).toContain("export");

    // Reload starts an empty conversation with no persisted state.
    await page.unroute("**/v1/turns");
    await page.reload();
    await expect(
      page.getByText("Чтобы начать, скажите что-нибудь по-английски."),
    ).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(0);
    await expect(exportButton).toHaveCount(0);
    expect(
      await page.evaluate(() => ({
        local: localStorage.length,
        session: sessionStorage.length,
      })),
    ).toEqual({ local: 0, session: 0 });

    // A new conversation exports only its own messages.
    await page.route("**/v1/turns", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          transcript: "New conversation transcript",
          reply: "New conversation reply",
        }),
      });
    });
    await page.locator(".conversation").click();
    const thirdResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await thirdResponse;
    await expect(
      page.getByText("New conversation transcript", { exact: true }),
    ).toBeVisible();
    const thirdFile = join(scratch, "export-3.md");
    await hookDownload(app, thirdFile);
    await exportButton.click();
    await waitDownload(app);
    const thirdMarkdown = await readFile(thirdFile, "utf8");
    expect(thirdMarkdown).toBe(
      "# Разговор с Buddy\n\n" +
        "## Вы\n\nNew conversation transcript\n\n" +
        "## Buddy\n\nNew conversation reply\n",
    );
    expect(thirdMarkdown).not.toContain("I like to practice English");
    expect(thirdMarkdown).not.toContain("That sounds great!");
    expect(thirdMarkdown).not.toContain("Second transcript");
    expect(thirdMarkdown).not.toContain("Second reply");

    // After a mouse click on export, Space starts recording right away.
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    const fourthResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.up("Space");
    await fourthResponse;
  } finally {
    await closeBuddy(app, "SD-011-SD-012");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-013][SD-014][SD-015] suggests warm-up topics in an empty dialogue", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");

    const topicButton = page.getByRole("button", {
      name: "Предложить тему для разминки",
    });
    await expect(topicButton).toBeVisible();
    await expect(topicButton).toHaveText("Предложить тему");
    await expect(page.locator(".topic-question")).toHaveCount(0);
    await expect(page.getByText("Вопрос для разминки")).toHaveCount(0);

    // Mouse click shows the first question and releases focus.
    await topicButton.click();
    const question = page.locator(".topic-question");
    await expect(question).toBeVisible();
    await expect(question).toHaveAttribute("lang", "en");
    await expect(page.getByText("Вопрос для разминки")).toBeVisible();
    const otherButton = page.getByRole("button", {
      name: "Предложить другой вопрос",
    });
    await expect(otherButton).toHaveText("Другой вопрос");
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).not.toContain("topic");
    const q1 = (await question.textContent())?.trim() ?? "";
    expect(q1.length).toBeGreaterThan(0);

    await otherButton.click();
    const q2 = (await question.textContent())?.trim() ?? "";
    await otherButton.click();
    const q3 = (await question.textContent())?.trim() ?? "";
    expect(q2).not.toBe(q1);
    expect(q3).not.toBe(q2);
    expect(q3).not.toBe(q1);

    // Keyboard activation keeps focus and still switches the question.
    await otherButton.focus();
    await page.keyboard.press("Enter");
    const q4 = (await question.textContent())?.trim() ?? "";
    expect(q4).not.toBe(q3);
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).toContain("topic");

    // A turn from the user's own topic sends empty history and hides the topic.
    let recordedHistory = "";
    await page.route("**/v1/turns", async (route) => {
      const request = route.request();
      const contentType = request.headers()["content-type"] ?? "";
      const boundary = /boundary=(.+)$/.exec(contentType)?.[1] ?? "";
      const body = request.postDataBuffer()?.toString("utf8") ?? "";
      const historyPart = body
        .split(`--${boundary}`)
        .find((part) => part.includes('name="history"'));
      recordedHistory =
        historyPart?.split("\r\n\r\n")[1]?.replace(/\r\n$/, "") ?? "";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          transcript: "My own topic answer",
          reply: "Great, tell me more about it!",
        }),
      });
    });
    const ownResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await ownResponse;
    expect(recordedHistory).toBe(JSON.stringify([]));
    expect(recordedHistory).not.toContain(q4);
    await expect(
      page.getByText("My own topic answer", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Great, tell me more about it!", { exact: true }),
    ).toBeVisible();
    await expect(page.locator(".warmup")).toHaveCount(0);
    await expect(page.locator(".topic-question")).toHaveCount(0);
    expect(
      (await page.locator(".message").allInnerTexts()).join("\n"),
    ).not.toContain(q4);

    // The proposed topic never reaches the Markdown export.
    const exportFile = join(scratch, "topic-export.md");
    await hookDownload(app, exportFile);
    await page
      .getByRole("button", { name: "Скачать разговор в файл .md" })
      .click();
    await waitDownload(app);
    const markdown = await readFile(exportFile, "utf8");
    expect(markdown).not.toContain(q4);
    expect(markdown).not.toContain("Вопрос для разминки");
    expect(markdown).toContain("My own topic answer");
    expect(markdown).toContain("Great, tell me more about it!");

    // Reload returns to an empty dialogue with the initial topic button.
    await page.unroute("**/v1/turns");
    await page.reload();
    await expect(page.locator(".message")).toHaveCount(0);
    await expect(
      page.getByText("Чтобы начать, скажите что-нибудь по-английски."),
    ).toBeVisible();
    const freshTopicButton = page.getByRole("button", {
      name: "Предложить тему для разминки",
    });
    await expect(freshTopicButton).toHaveText("Предложить тему");
    await expect(page.locator(".topic-question")).toHaveCount(0);

    // After a mouse click on the topic button, Space starts recording at once.
    await freshTopicButton.click();
    await expect(page.locator(".topic-question")).toBeVisible();
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).not.toContain("topic");
    const spaceResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await spaceResponse;
  } finally {
    await closeBuddy(app, "SD-013-SD-014-SD-015");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-016][SD-017] switches speech complexity without clearing history", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");

    const complexReply =
      "That sounds wonderful — which everyday situations do you find most rewarding to talk about?";
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "POST" || !request.url().endsWith("/v1/turns")) return;
      posts.push(request.method());
    });

    const simpleButton = page.getByRole("button", { name: "Простой" });
    const complexButton = page.getByRole("button", { name: "Сложный" });
    await expect(page.locator(".header-actions .levels")).toBeVisible();
    await expect(simpleButton).toHaveAttribute("aria-pressed", "true");
    await expect(complexButton).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator("button.export")).toHaveCount(0);

    // Turn 1 uses the default simple level.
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
    const firstResult = await firstResponse;
    await expect(page.getByText("That sounds great!")).toBeVisible();
    expect(posts).toHaveLength(1);
    expect(await firstResult.headerValue("x-e2e-level")).toBe("simple");
    await expect(page.locator(".message")).toHaveCount(2);

    // The level switch and the export button coexist in the header without overlap.
    await expect(page.locator("button.export")).toBeVisible();
    const headerOverlap = await page.evaluate(() => {
      const levels = document.querySelector(".levels")?.getBoundingClientRect();
      const exportButton = document
        .querySelector("button.export")
        ?.getBoundingClientRect();
      if (!levels || !exportButton) return true;
      return !(
        levels.right <= exportButton.left ||
        exportButton.right <= levels.left ||
        levels.bottom <= exportButton.top ||
        exportButton.bottom <= levels.top
      );
    });
    expect(headerOverlap).toBe(false);

    // Mouse click switches to complex, releases focus and keeps the two messages.
    await complexButton.click();
    await expect(complexButton).toHaveAttribute("aria-pressed", "true");
    await expect(simpleButton).toHaveAttribute("aria-pressed", "false");
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).not.toContain("level");
    await expect(page.locator(".message")).toHaveCount(2);
    expect(posts).toHaveLength(1);
    const firstTurnTexts = await page.locator(".message").allInnerTexts();
    expect(firstTurnTexts[0]).toContain("I like to practice English");
    expect(firstTurnTexts[1]).toContain("That sounds great!");

    // Space starts recording immediately after the mouse click on the level button.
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
    await expect(page.getByText(complexReply, { exact: true })).toBeVisible();
    expect(posts).toHaveLength(2);
    expect(await secondResult.headerValue("x-e2e-level")).toBe("complex");
    await expect(page.locator(".message")).toHaveCount(4);
    const twoTurns = await page.locator(".message").allInnerTexts();
    expect(twoTurns[0]).toContain("I like to practice English");
    expect(twoTurns[1]).toContain("That sounds great!");
    expect(twoTurns[2]).toContain("I like to practice English");
    expect(twoTurns[3]).toContain(complexReply);

    // Clicking the already active button blurs it and changes nothing else.
    await complexButton.click();
    await expect(complexButton).toHaveAttribute("aria-pressed", "true");
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).not.toContain("level");
    await expect(page.locator(".message")).toHaveCount(4);
    expect(posts).toHaveLength(2);

    // Keyboard activation switches back to simple and keeps focus on the button.
    await simpleButton.focus();
    await page.keyboard.press("Enter");
    await expect(simpleButton).toHaveAttribute("aria-pressed", "true");
    await expect(complexButton).toHaveAttribute("aria-pressed", "false");
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).toContain("level");
    await expect(page.locator(".message")).toHaveCount(4);

    // Turn 3 goes in simple mode, keeps the whole history and gets a short reply.
    await page.locator(".conversation").click();
    const thirdResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    const thirdResult = await thirdResponse;
    expect(posts).toHaveLength(3);
    expect(await thirdResult.headerValue("x-e2e-level")).toBe("simple");
    await expect(page.locator(".message")).toHaveCount(6);
    const allTurns = await page.locator(".message").allInnerTexts();
    expect(allTurns[0]).toContain("I like to practice English");
    expect(allTurns[1]).toContain("That sounds great!");
    expect(allTurns[2]).toContain("I like to practice English");
    expect(allTurns[3]).toContain(complexReply);
    expect(allTurns[4]).toContain("I like to practice English");
    expect(allTurns[5]).toContain("That sounds great!");
  } finally {
    await closeBuddy(app, "SD-016-SD-017");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-018][SD-019][SD-020] selects personas and keeps their replies in history", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");

    const cards = page.locator(".persona-picker button.persona");
    await expect(cards).toHaveCount(3);
    const names = await page.locator(".persona-name").allInnerTexts();
    const descriptions = await page.locator(".persona-desc").allInnerTexts();
    const avatars = await page
      .locator(".persona-picker img")
      .evaluateAll((images) => images.map((image) => image.getAttribute("src") ?? ""));
    expect(names).toEqual(["Buddy", "Бариста", "Преподаватель"]);
    expect(new Set(names).size).toBe(3);
    expect(descriptions.every((value) => value.trim().length > 0)).toBe(true);
    expect(new Set(descriptions).size).toBe(3);
    expect(new Set(avatars).size).toBe(3);
    expect(avatars).toEqual([
      "/brand/bear.webp",
      "/brand/barista.svg",
      "/brand/teacher.svg",
    ]);
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll(".persona-picker img")).every(
        (image) =>
          image instanceof HTMLImageElement &&
          image.complete &&
          image.naturalWidth > 0,
      ),
    );

    const buddyButton = cards.filter({ hasText: "Buddy" });
    const baristaButton = cards.filter({ hasText: "Бариста" });
    const teacherButton = cards.filter({ hasText: "Преподаватель" });
    await expect(buddyButton).toHaveAttribute("aria-pressed", "true");
    await expect(baristaButton).toHaveAttribute("aria-pressed", "false");
    await expect(teacherButton).toHaveAttribute("aria-pressed", "false");
    const currentPersona = page.locator(".current-persona");
    await expect(currentPersona).toContainText("Buddy");
    await expect(currentPersona.locator("img")).toHaveAttribute(
      "src",
      "/brand/bear.webp",
    );

    // The persona strip and current persona keep the topic button accessible.
    const emptyRects = await page.evaluate(() => {
      const selectors = [".persona-picker", ".current-persona", "button.topic"];
      return selectors.map((selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
        };
      });
    });
    expect(emptyRects.every((rect) => rect !== null)).toBe(true);
    for (let i = 0; i < emptyRects.length; i += 1) {
      for (let j = i + 1; j < emptyRects.length; j += 1) {
        const a = emptyRects[i]!;
        const b = emptyRects[j]!;
        expect(
          a.right <= b.left ||
            b.right <= a.left ||
            a.bottom <= b.top ||
            b.bottom <= a.top,
        ).toBe(true);
      }
    }
    await expect(
      page.getByRole("button", { name: "Предложить тему для разминки" }),
    ).toBeVisible();

    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "POST" || !request.url().endsWith("/v1/turns")) return;
      posts.push(request.method());
    });
    const labels = () => page.locator(".message .label").allInnerTexts();
    const buddyReply = "That sounds great!";
    const baristaReply = "Welcome to the café! What would you like to order?";
    const teacherReply =
      "Great! Let's practise that phrase together — try saying: 'I'd like a coffee, please.'";

    // Turn 1 uses the default Buddy persona.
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
    const firstResult = await firstResponse;
    expect(await firstResult.headerValue("x-e2e-persona")).toBe("buddy");
    await expect(page.getByText(buddyReply, { exact: true })).toBeVisible();
    expect(posts).toHaveLength(1);
    await expect(page.locator(".message")).toHaveCount(2);
    expect(await labels()).toEqual(["Вы", "Buddy"]);

    // Mouse click selects Barista, releases focus and keeps the history.
    await baristaButton.click();
    await expect(baristaButton).toHaveAttribute("aria-pressed", "true");
    await expect(buddyButton).toHaveAttribute("aria-pressed", "false");
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).not.toContain("persona");
    expect(posts).toHaveLength(1);
    await expect(page.locator(".message")).toHaveCount(2);
    expect(await labels()).toEqual(["Вы", "Buddy"]);
    await expect(currentPersona).toContainText("Бариста");
    await expect(currentPersona.locator("img")).toHaveAttribute(
      "src",
      "/brand/barista.svg",
    );

    // Space starts recording immediately after the mouse click on the persona card.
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
    expect(await secondResult.headerValue("x-e2e-persona")).toBe("barista");
    await expect(page.getByText(baristaReply, { exact: true })).toBeVisible();
    expect(posts).toHaveLength(2);
    await expect(page.locator(".message")).toHaveCount(4);
    expect(await labels()).toEqual(["Вы", "Buddy", "Вы", "Бариста"]);
    const twoTurns = await page.locator(".message").allInnerTexts();
    expect(twoTurns[0]).toContain("I like to practice English");
    expect(twoTurns[1]).toContain(buddyReply);
    expect(twoTurns[2]).toContain("I like to practice English");
    expect(twoTurns[3]).toContain(baristaReply);
    await expect(
      page.locator(".message.buddy .label img").first(),
    ).toHaveAttribute("src", "/brand/bear.webp");
    await expect(
      page.locator(".message.buddy .label img").nth(1),
    ).toHaveAttribute("src", "/brand/barista.svg");

    // Clicking the already active card blurs it and changes nothing else.
    await baristaButton.click();
    await expect(baristaButton).toHaveAttribute("aria-pressed", "true");
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).not.toContain("persona");
    await expect(page.locator(".message")).toHaveCount(4);
    expect(posts).toHaveLength(2);

    // Keyboard activation selects Teacher and keeps focus on the card.
    await teacherButton.focus();
    await page.keyboard.press("Enter");
    await expect(teacherButton).toHaveAttribute("aria-pressed", "true");
    await expect(baristaButton).toHaveAttribute("aria-pressed", "false");
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
    ).toContain("persona");
    await expect(page.locator(".message")).toHaveCount(4);
    await expect(currentPersona).toContainText("Преподаватель");
    await expect(currentPersona.locator("img")).toHaveAttribute(
      "src",
      "/brand/teacher.svg",
    );

    // Turn 3 goes to Teacher, keeps the whole history and the earlier authors.
    await page.locator(".conversation").click();
    const thirdResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    const thirdResult = await thirdResponse;
    expect(await thirdResult.headerValue("x-e2e-persona")).toBe("teacher");
    await expect(page.getByText(teacherReply, { exact: true })).toBeVisible();
    expect(posts).toHaveLength(3);
    await expect(page.locator(".message")).toHaveCount(6);
    expect(await labels()).toEqual([
      "Вы",
      "Buddy",
      "Вы",
      "Бариста",
      "Вы",
      "Преподаватель",
    ]);
    const allTurns = await page.locator(".message").allInnerTexts();
    expect(allTurns[0]).toContain("I like to practice English");
    expect(allTurns[1]).toContain(buddyReply);
    expect(allTurns[2]).toContain("I like to practice English");
    expect(allTurns[3]).toContain(baristaReply);
    expect(allTurns[4]).toContain("I like to practice English");
    expect(allTurns[5]).toContain(teacherReply);

    // The Markdown export keeps each reply under the persona that produced it.
    const exportFile = join(scratch, "personas.md");
    await hookDownload(app, exportFile);
    await page
      .getByRole("button", { name: "Скачать разговор в файл .md" })
      .click();
    await waitDownload(app);
    expect(await readFile(exportFile, "utf8")).toBe(
      "# Разговор с Buddy\n\n" +
        "## Вы\n\nI like to practice English\n\n" +
        "## Buddy\n\n" + buddyReply + "\n\n" +
        "## Вы\n\nI like to practice English\n\n" +
        "## Бариста\n\n" + baristaReply + "\n\n" +
        "## Вы\n\nI like to practice English\n\n" +
        "## Преподаватель\n\n" + teacherReply + "\n",
    );
  } finally {
    await closeBuddy(app, "SD-018-SD-019-SD-020");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-021] shows a louder meter level for a louder recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  try {
    server = await startGo(scratch);
    const quietWav = join(scratch, "quiet.wav");
    const loudWav = join(scratch, "loud.wav");
    await writeWav(quietWav, [{ seconds: 1, amplitude: 0.03 }]);
    await writeWav(loudWav, [{ seconds: 1, amplitude: 0.45 }]);
    const quietPeak = await measureRecordingPeak(
      scratch,
      quietWav,
      "SD-021-quiet",
    );
    const loudPeak = await measureRecordingPeak(
      scratch,
      loudWav,
      "SD-021-loud",
    );
    expect(quietPeak).toBeGreaterThan(0);
    expect(loudPeak).toBeGreaterThan(quietPeak + 15);
    expect(loudPeak).toBeLessThanOrEqual(100);
    expect([quietPeak, loudPeak].filter((value) => value === 100)).toHaveLength(0);
  } finally {
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-022] silences the meter on pauses and unavailable microphones", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  try {
    server = await startGo(scratch);

    const pauseWav = join(scratch, "pause.wav");
    await writeWav(pauseWav, [
      { seconds: 0.8, amplitude: 0.45 },
      { seconds: 1.5, amplitude: 0 },
    ]);
    const pauseApp = await launchBuddy(join(scratch, "profile-pause"), pauseWav);
    try {
      const page = await pauseApp.firstWindow();
      const meterElement = meter(page);
      let posts = 0;
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().endsWith("/v1/turns")
        )
          posts += 1;
      });
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await expect(meterElement).toHaveAttribute("data-state", "recording");
      await expect
        .poll(async () => Number(await meterElement.getAttribute("aria-valuenow")), {
          timeout: 5_000,
          intervals: [50, 100, 200],
        })
        .toBeGreaterThan(15);
      await expect
        .poll(async () => {
          await expect(meterElement).toHaveAttribute(
            "data-state",
            "recording",
          );
          await expect(
            page.getByRole("button", { name: "Остановить и отправить" }),
          ).toBeVisible();
          return Number(await meterElement.getAttribute("aria-valuenow"));
        }, { timeout: 5_000, intervals: [50, 100, 200] })
        .toBeLessThanOrEqual(5);
      await expect(meterElement).toHaveAttribute("data-state", "recording");
      expect(posts).toBe(0);
      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
      );
      await page.keyboard.up("Space");
      await response;
    } finally {
      await closeBuddy(pauseApp, "SD-022-pause");
    }

    const silentWav = join(scratch, "silent.wav");
    await writeWav(silentWav, [{ seconds: 1, amplitude: 0 }]);
    const silentApp = await launchBuddy(join(scratch, "profile-silent"), silentWav);
    try {
      const page = await silentApp.firstWindow();
      const meterElement = meter(page);
      let posts = 0;
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().endsWith("/v1/turns")
        )
          posts += 1;
      });
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await expect(meterElement).toHaveAttribute("data-state", "recording");
      expect(await sampleMeterPeak(page, 700)).toBe(0);
      await expect(meterElement).toHaveAttribute("data-level", "0");
      expect(posts).toBe(0);
      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
      );
      await page.keyboard.up("Space");
      await response;
    } finally {
      await closeBuddy(silentApp, "SD-022-silent");
    }

    const deniedApp = await launchBuddy(join(scratch, "profile-denied"));
    try {
      const page = await deniedApp.firstWindow();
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
      let posts = 0;
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().endsWith("/v1/turns")
        )
          posts += 1;
      });
      await page.getByRole("button", { name: "Записать" }).click();
      await expect(page.getByText(/Разрешите Buddy доступ/)).toBeVisible();
      const meterElement = meter(page);
      await expect(meterElement).toHaveAttribute("aria-valuenow", "0");
      await expect(meterElement).toHaveAttribute("data-level", "0");
      await expect(meterElement).toHaveAttribute("data-state", "idle");
      expect(await sampleMeterPeak(page, 300)).toBe(0);
      expect(posts).toBe(0);
    } finally {
      await closeBuddy(deniedApp, "SD-022-denied");
    }

    const trackApp = await launchBuddy(join(scratch, "profile-track"));
    try {
      const page = await trackApp.firstWindow();
      await page.addInitScript(() => {
        const original = navigator.mediaDevices.getUserMedia.bind(
          navigator.mediaDevices,
        );
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          const stream = await original(constraints);
          (
            window as unknown as { __buddyTestStream?: MediaStream }
          ).__buddyTestStream = stream;
          return stream;
        };
      });
      await page.reload();
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      const meterElement = meter(page);
      await expect
        .poll(async () => Number(await meterElement.getAttribute("aria-valuenow")), {
          timeout: 5_000,
        })
        .toBeGreaterThan(10);
      const stopped = await page.evaluate(() => {
        const stream = (
          window as unknown as { __buddyTestStream?: MediaStream }
        ).__buddyTestStream;
        const track = stream?.getAudioTracks()[0];
        if (!track) return false;
        track.stop();
        track.dispatchEvent(new Event("ended"));
        return true;
      });
      expect(stopped).toBe(true);
      await expect
        .poll(async () => Number(await meterElement.getAttribute("aria-valuenow")), {
          timeout: 3_000,
        })
        .toBe(0);
      await expect(meterElement).toHaveAttribute("data-state", "idle");
      expect(await sampleMeterPeak(page, 500)).toBe(0);
    } finally {
      await closeBuddy(trackApp, "SD-022-track");
    }
  } finally {
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-023] resets the microphone meter after recording ends", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  try {
    server = await startGo(scratch);
    const successApp = await launchBuddy(join(scratch, "profile-success"));
    try {
      const page = await successApp.firstWindow();
      const meterElement = meter(page);
      let posts = 0;
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().endsWith("/v1/turns")
        )
          posts += 1;
      });
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await expect
        .poll(async () => Number(await meterElement.getAttribute("aria-valuenow")), {
          timeout: 5_000,
        })
        .toBeGreaterThan(0);
      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
      );
      await page.keyboard.up("Space");
      await response;
      expect(posts).toBe(1);
      await expect(meterElement).toHaveAttribute("aria-valuenow", "0");
      await expect(meterElement).toHaveAttribute("data-level", "0");
      await expect(meterElement).toHaveAttribute("data-state", "idle");
      await expect(page.getByText("That sounds great!")).toBeVisible();

      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await expect
        .poll(async () => Number(await meterElement.getAttribute("aria-valuenow")), {
          timeout: 5_000,
        })
        .toBeGreaterThan(0);
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      await expect(
        page.getByText("Запись отменена: окно Buddy больше не активно."),
      ).toBeVisible();
      await page.keyboard.up("Space");
      await expect(meterElement).toHaveAttribute("aria-valuenow", "0");
      await expect(meterElement).toHaveAttribute("data-level", "0");
      await expect(meterElement).toHaveAttribute("data-state", "idle");
      expect(posts).toBe(1);

      await page.addInitScript(() => {
        const original = navigator.mediaDevices.getUserMedia.bind(
          navigator.mediaDevices,
        );
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
          return original(constraints);
        };
      });
      await page.reload();
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await page.keyboard.up("Space");
      await page.waitForTimeout(450);
      await expect(page.getByRole("button", { name: "Записать" })).toBeVisible();
      await expect(meterElement).toHaveAttribute("aria-valuenow", "0");
      await expect(meterElement).toHaveAttribute("data-level", "0");
      await expect(meterElement).toHaveAttribute("data-state", "idle");
      expect(await sampleMeterPeak(page, 300)).toBe(0);
      expect(posts).toBe(1);
    } finally {
      await closeBuddy(successApp, "SD-023-success");
    }

    const errorApp = await launchBuddy(join(scratch, "profile-error"));
    try {
      const page = await errorApp.firstWindow();
      await page.addInitScript(() => {
        class ErrorRecorder {
          state = "inactive";
          mimeType = "audio/webm";
          stream: MediaStream;
          ondataavailable: ((event: { data: Blob }) => void) | null = null;
          onerror: (() => void) | null = null;
          onstop: (() => void) | null = null;
          constructor(stream: MediaStream) {
            this.stream = stream;
          }
          start() {
            this.state = "recording";
            setTimeout(() => {
              this.state = "inactive";
              this.onerror?.();
            }, 150);
          }
          stop() {
            this.state = "inactive";
            this.onstop?.();
          }
        }
        (
          window as unknown as { MediaRecorder: typeof ErrorRecorder }
        ).MediaRecorder = ErrorRecorder;
      });
      await page.reload();
      let posts = 0;
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().endsWith("/v1/turns")
        )
          posts += 1;
      });
      await page.getByRole("button", { name: "Записать" }).click();
      await expect(
        page.getByText("Запись прервалась. Попробуйте ещё раз."),
      ).toBeVisible();
      const meterElement = meter(page);
      await expect(meterElement).toHaveAttribute("aria-valuenow", "0");
      await expect(meterElement).toHaveAttribute("data-level", "0");
      await expect(meterElement).toHaveAttribute("data-state", "idle");
      expect(await sampleMeterPeak(page, 300)).toBe(0);
      expect(posts).toBe(0);
    } finally {
      await closeBuddy(errorApp, "SD-023-error");
    }
  } finally {
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-024] lists microphones and keeps the selection without clearing history", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");
    await installFakeMicrophones(page, { hiddenLabels: true });
    await page.reload();

    let posts = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/v1/turns")) posts += 1;
    });
    const select = page.locator('select.mic[aria-label="Микрофон"]');
    await expect(select).toBeEnabled();
    await expect(select.locator("option")).toHaveCount(3);
    expect(await select.locator("option").allInnerTexts()).toEqual([
      "По умолчанию",
      "Микрофон 1",
      "Микрофон 2",
    ]);
    await expect(select).toHaveValue("");
    const fallbackOptions = (await select.locator("option").allInnerTexts()).join(" ");
    expect(fallbackOptions).not.toContain("built-in");
    expect(fallbackOptions).not.toContain("usb-headset");
    expect(fallbackOptions).not.toContain("Default -");
    expect(fallbackOptions).not.toContain("Communications -");

    // A successful getUserMedia fills real labels without blocking the recording.
    await page.locator(".conversation").click();
    const firstResponse = page.waitForResponse(
      (response) => response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.keyboard.up("Space");
    await firstResponse;
    await expect(page.getByText("I like to practice English", { exact: true })).toBeVisible();
    expect(posts).toBe(1);
    await expect
      .poll(async () => (await select.locator("option").allInnerTexts()).join("|"))
      .toBe("По умолчанию|Встроенный микрофон|USB-гарнитура");
    expect(await select.locator("option").allInnerTexts()).toHaveLength(3);

    // Switching the microphone keeps the conversation and sends no new turn.
    await select.selectOption("usb-headset");
    await expect(select).toHaveValue("usb-headset");
    await expect(page.locator(".message")).toHaveCount(2);
    expect(posts).toBe(1);
    const messages = await page.locator(".message").allInnerTexts();
    expect(messages[0]).toContain("I like to practice English");
    expect(messages[1]).toContain("That sounds great!");
  } finally {
    await closeBuddy(app, "SD-024");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-025] uses the selected microphone for the meter and the next recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");
    await installFakeMicrophones(page);
    await page.reload();

    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "POST" || !request.url().endsWith("/v1/turns")) return;
      posts.push(request.method());
    });
    const select = page.locator('select.mic[aria-label="Микрофон"]');
    await expect(select.locator("option")).toHaveCount(3);
    const meterElement = meter(page);

    await select.selectOption("built-in");
    await page.locator(".conversation").click();
    const firstResponse = page.waitForResponse(
      (response) => response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect.poll(async () => Number(await meterElement.getAttribute("aria-valuenow")), {
      timeout: 5_000,
    }).toBeGreaterThan(10);
    const builtInPeak = await sampleMeterPeak(page, 800);
    expect(posts).toHaveLength(0);
    await page.keyboard.up("Space");
    await firstResponse;
    expect(posts).toHaveLength(1);

    await select.selectOption("usb-headset");
    await page.locator(".conversation").click();
    const secondResponse = page.waitForResponse(
      (response) => response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect.poll(async () => Number(await meterElement.getAttribute("aria-valuenow")), {
      timeout: 5_000,
    }).toBeGreaterThan(10);
    const usbPeak = await sampleMeterPeak(page, 800);
    expect(posts).toHaveLength(1);
    await page.keyboard.up("Space");
    await secondResponse;
    expect(posts).toHaveLength(2);

    expect(builtInPeak).toBeGreaterThan(0);
    expect(usbPeak).toBeGreaterThan(builtInPeak + 15);
    expect([builtInPeak, usbPeak].filter((value) => value === 100)).toHaveLength(0);
    const requests = await micRequests(page);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ exact: "built-in", video: false });
    expect(requests[1]).toMatchObject({ exact: "usb-headset", video: false });
    await expect(page.getByText("I like to practice English", { exact: true })).toHaveCount(2);
  } finally {
    await closeBuddy(app, "SD-025");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("handles microphone changes, removals and fallback without breaking recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installFakeMicrophones(page);
    await page.reload();

    let posts = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/v1/turns")) posts += 1;
    });
    const select = page.locator('select.mic[aria-label="Микрофон"]');
    const meterElement = meter(page);

    // (a) The selected device disappears before recording: reset, notice, then record.
    await expect(select.locator("option")).toHaveCount(3);
    await select.selectOption("usb-headset");
    await removeFakeDevice(page, "usb-headset");
    await expect(select).toHaveValue("");
    await expect(
      page.getByText("Выбранный микрофон недоступен. Выбран микрофон по умолчанию.", { exact: true }),
    ).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(0);
    await page.locator(".conversation").click();
    const responseA = page.waitForResponse(
      (response) => response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.keyboard.up("Space");
    await responseA;
    await expect(page.locator(".message")).toHaveCount(2);
    expect(posts).toBe(1);

    // (b) An unused device disappears during recording: recording continues.
    await page.reload();
    await expect(select.locator("option")).toHaveCount(3);
    await select.selectOption("usb-headset");
    await page.locator(".conversation").click();
    const beforeB = posts;
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect.poll(async () => Number(await meterElement.getAttribute("aria-valuenow")), {
      timeout: 5_000,
    }).toBeGreaterThan(10);
    await removeFakeDevice(page, "built-in");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect(meterElement).toHaveAttribute("data-state", "recording");
    expect(posts).toBe(beforeB);
    const responseB = page.waitForResponse(
      (response) => response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.up("Space");
    await responseB;
    expect(posts).toBe(beforeB + 1);

    // (c) The active explicit device disappears during recording: cancel and reset.
    await page.reload();
    await expect(select.locator("option")).toHaveCount(3);
    await select.selectOption("usb-headset");
    await page.locator(".conversation").click();
    const beforeC = posts;
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect.poll(async () => Number(await meterElement.getAttribute("aria-valuenow")), {
      timeout: 5_000,
    }).toBeGreaterThan(10);
    await removeFakeDevice(page, "usb-headset");
    await expect(page.getByRole("button", { name: "Записать" })).toBeVisible();
    await expect(
      page.getByText("Выбранный микрофон отключён. Запись отменена. Выбран микрофон по умолчанию.", { exact: true }),
    ).toBeVisible();
    await expect(meterElement).toHaveAttribute("data-state", "idle");
    await expect(meterElement).toHaveAttribute("aria-valuenow", "0");
    await expect(select).toHaveValue("");
    await page.keyboard.up("Space");
    expect(posts).toBe(beforeC);
    await page.locator(".conversation").click();
    const responseC = page.waitForResponse(
      (response) => response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.keyboard.up("Space");
    await responseC;
    expect(posts).toBe(beforeC + 1);

    // (d) OverconstrainedError falls back once to the default microphone.
    await page.reload();
    await expect(select.locator("option")).toHaveCount(3);
    await select.selectOption("usb-headset");
    await failNextExplicitGetUserMedia(page, "OverconstrainedError");
    await page.locator(".conversation").click();
    const beforeD = posts;
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect(
      page.getByText("Выбранный микрофон недоступен. Используется микрофон по умолчанию.", { exact: true }),
    ).toBeVisible();
    await expect(select).toHaveValue("");
    expect(posts).toBe(beforeD);
    const fallbackRequests = await micRequests(page);
    expect(fallbackRequests).toHaveLength(2);
    expect(fallbackRequests[0]).toMatchObject({ exact: "usb-headset", video: false });
    expect(fallbackRequests[0].audio).toMatchObject({ deviceId: { exact: "usb-headset" } });
    expect(fallbackRequests[1]).toEqual({ audio: true, exact: null, video: false });
    const responseD = page.waitForResponse(
      (response) => response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.up("Space");
    await responseD;
    expect(posts).toBe(beforeD + 1);

    // (e) Space on a focused select does not record; mouse selection blurs it.
    await page.reload();
    await expect(select.locator("option")).toHaveCount(3);
    await select.focus();
    await page.keyboard.down("Space");
    await page.waitForTimeout(200);
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toHaveCount(0);
    await page.keyboard.up("Space");
    await page.keyboard.press("Escape");
    await select.dispatchEvent("pointerdown");
    await select.selectOption("usb-headset");
    await expect(select).toHaveValue("usb-headset");
    expect(await page.evaluate(() => document.activeElement?.tagName ?? "")).not.toBe("SELECT");
    const beforeE = posts;
    const responseE = page.waitForResponse(
      (response) => response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.keyboard.up("Space");
    await responseE;
    expect(posts).toBe(beforeE + 1);
  } finally {
    await closeBuddy(app, "microphone-resilience");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-026] speaks the chosen Buddy reply in English while keeping its text", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installFakeSpeech(page);
    await page.reload();

    let posts = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/v1/turns"))
        posts += 1;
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
    expect(posts).toBe(1);
    const firstReply = "That sounds great!";
    const complexReply =
      "That sounds wonderful — which everyday situations do you find most rewarding to talk about?";
    await expect(page.getByText(firstReply, { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Сложный" }).click();
    await page.locator(".conversation").click();
    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await secondResponse;
    expect(posts).toBe(2);
    await expect(page.getByText(complexReply, { exact: true })).toBeVisible();

    const buddyMessages = page.locator(".message.buddy");
    await expect(buddyMessages).toHaveCount(2);
    const firstSpeak = buddyMessages.nth(0).locator("button.speak");
    const secondSpeak = buddyMessages.nth(1).locator("button.speak");
    await expect(firstSpeak).toHaveText("Озвучить");
    await expect(secondSpeak).toHaveText("Озвучить");
    await firstSpeak.click();
    await expect(firstSpeak).toHaveText("Остановить");
    await expect(firstSpeak).toHaveAttribute("aria-pressed", "true");
    await expect(secondSpeak).toHaveText("Озвучить");
    await expect(secondSpeak).toHaveAttribute("aria-pressed", "false");

    const state = await speechState(page);
    expect(state.speakCalls).toBe(1);
    expect(state.utterances).toHaveLength(1);
    expect(state.utterances[0]).toMatchObject({
      text: firstReply,
      lang: "en-US",
    });
    await expect(page.getByText(firstReply, { exact: true })).toBeVisible();
    await expect(page.getByText(complexReply, { exact: true })).toBeVisible();
  } finally {
    await closeBuddy(app, "SD-026");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-027] stops speech and restarts the same reply from the beginning", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installFakeSpeech(page);
    await page.reload();

    let posts = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/v1/turns"))
        posts += 1;
    });
    await page.locator(".conversation").click();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await response;
    expect(posts).toBe(1);

    const reply = "That sounds great!";
    await expect(page.getByText(reply, { exact: true })).toBeVisible();
    const speak = page.locator(".message.buddy").nth(0).locator("button.speak");
    await speak.click();
    await expect(speak).toHaveText("Остановить");
    let state = await speechState(page);
    expect(state.utterances).toHaveLength(1);
    const firstId = state.utterances[0].id;
    expect(state.utterances[0]).toMatchObject({ text: reply, lang: "en-US" });

    await speak.click();
    await expect(speak).toHaveText("Озвучить");
    state = await speechState(page);
    expect(state.cancelCalls).toBe(1);
    expect(state.utterances).toHaveLength(1);

    await speak.click();
    await expect(speak).toHaveText("Остановить");
    state = await speechState(page);
    expect(state.speakCalls).toBe(2);
    expect(state.utterances).toHaveLength(2);
    expect(state.utterances[1].id).not.toBe(firstId);
    expect(state.utterances[1]).toMatchObject({ text: reply, lang: "en-US" });
    await expect(page.getByText(reply, { exact: true })).toBeVisible();
  } finally {
    await closeBuddy(app, "SD-027");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("[SD-028] stops speech before the next recording and keeps Buddy out of the transcript", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installFakeSpeech(page);
    await page.reload();

    let posts = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/v1/turns"))
        posts += 1;
    });
    const meterElement = meter(page);
    const buddyReply1 = "That sounds great!";
    const buddyReply2 = "I remember your English practice.";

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
    expect(posts).toBe(1);
    await expect(page.getByText(buddyReply1, { exact: true })).toBeVisible();

    // Starting recording with the button stops speech before getUserMedia.
    const firstBuddy = page.locator(".message.buddy").nth(0);
    const firstSpeak = firstBuddy.locator("button.speak");
    await firstSpeak.click();
    await expect(firstSpeak).toHaveText("Остановить");
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect
      .poll(async () => Number(await meterElement.getAttribute("aria-valuenow")), {
        timeout: 5_000,
      })
      .toBeGreaterThan(0);
    await expect(firstSpeak).toHaveText("Озвучить");
    let state = await speechState(page);
    let lastCancel = state.events.lastIndexOf("cancel");
    let lastMic = state.events.lastIndexOf("getUserMedia");
    expect(lastCancel).toBeGreaterThanOrEqual(0);
    expect(lastMic).toBeGreaterThan(lastCancel);

    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    const second = await secondResponse;
    expect(posts).toBe(2);
    await expect(page.getByText(buddyReply2, { exact: true })).toBeVisible();
    const secondHistory = JSON.parse(
      (await second.headerValue("x-e2e-history")) ?? "[]",
    ) as { role: string; text: string }[];
    const secondUserHistory = secondHistory.filter(
      (message) => message.role === "user",
    );
    expect(secondUserHistory).toHaveLength(1);
    expect(secondUserHistory[0].text).toBe("I like to practice English");
    expect(secondUserHistory[0].text).not.toContain(buddyReply1);

    // Starting recording with Space also stops speech before getUserMedia.
    const secondSpeak = page.locator(".message.buddy").nth(1).locator("button.speak");
    await secondSpeak.click();
    await expect(secondSpeak).toHaveText("Остановить");
    await page.locator(".conversation").click();
    const thirdResponsePromise = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect
      .poll(async () => Number(await meterElement.getAttribute("aria-valuenow")), {
        timeout: 5_000,
      })
      .toBeGreaterThan(0);
    await expect(secondSpeak).toHaveText("Озвучить");
    state = await speechState(page);
    lastCancel = state.events.lastIndexOf("cancel");
    lastMic = state.events.lastIndexOf("getUserMedia");
    expect(lastCancel).toBeGreaterThanOrEqual(0);
    expect(lastMic).toBeGreaterThan(lastCancel);
    await page.keyboard.up("Space");
    const third = await thirdResponsePromise;
    expect(posts).toBe(3);

    const userMessages = page.locator(".message.user p");
    await expect(userMessages).toHaveCount(3);
    const userTexts = await userMessages.allInnerTexts();
    expect(userTexts).toEqual([
      "I like to practice English",
      "I like to practice English",
      "I like to practice English",
    ]);
    expect(userTexts.join("\n")).not.toContain(buddyReply1);
    expect(userTexts.join("\n")).not.toContain(buddyReply2);

    const thirdHistory = JSON.parse(
      (await third.headerValue("x-e2e-history")) ?? "[]",
    ) as { role: string; text: string }[];
    const thirdUserHistory = thirdHistory.filter(
      (message) => message.role === "user",
    );
    expect(thirdUserHistory).toHaveLength(2);
    expect(
      thirdUserHistory.every((message) => message.text === "I like to practice English"),
    ).toBe(true);
    expect(
      thirdUserHistory.some(
        (message) =>
          message.text.includes(buddyReply1) || message.text.includes(buddyReply2),
      ),
    ).toBe(false);
  } finally {
    await closeBuddy(app, "SD-028");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("handles speech failures, stale callbacks and switching without breaking the dialogue", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installFakeSpeech(page);
    await page.reload();

    let posts = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/v1/turns"))
        posts += 1;
    });
    const reply1 = "That sounds great!";
    const reply2 = "I remember your English practice.";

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
    expect(posts).toBe(1);
    await expect(page.getByText(reply1, { exact: true })).toBeVisible();

    const speak1 = page.locator(".message.buddy").nth(0).locator("button.speak");
    await configureSpeech(page, { errorOnSpeak: "canceled" });
    await expect(page.getByText("Не удалось озвучить ответ.")).toHaveCount(0);
    await speak1.click();
    await expect(speak1).toHaveText("Озвучить");
    await expect(page.getByText("Не удалось озвучить ответ.")).toHaveCount(0);
    await configureSpeech(page, { errorOnSpeak: "interrupted" });
    await speak1.click();
    await expect(speak1).toHaveText("Озвучить");
    await expect(page.getByText("Не удалось озвучить ответ.")).toHaveCount(0);

    await configureSpeech(page, { errorOnSpeak: "synthesis-failed" });
    await speak1.click();
    await expect(page.getByText("Не удалось озвучить ответ.")).toBeVisible();
    await expect(speak1).toHaveText("Озвучить");
    await expect(page.locator(".message")).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Повторить" })).toHaveCount(0);

    // A failed speech attempt does not prevent the next recording.
    await page.locator(".conversation").click();
    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await secondResponse;
    expect(posts).toBe(2);
    await expect(page.getByText(reply2, { exact: true })).toBeVisible();

    const speak2 = page.locator(".message.buddy").nth(1).locator("button.speak");
    const beforeSwitch = await speechState(page);
    const firstSpeechIndex = beforeSwitch.utterances.length;
    await speak1.click();
    await expect(speak1).toHaveText("Остановить");
    await speak2.click();
    await expect(speak2).toHaveText("Остановить");
    await expect(speak1).toHaveText("Озвучить");
    let state = await speechState(page);
    expect(state.cancelCalls).toBe(beforeSwitch.cancelCalls + 1);
    expect(state.utterances).toHaveLength(firstSpeechIndex + 2);
    expect(state.utterances[firstSpeechIndex]).toMatchObject({
      text: reply1,
      lang: "en-US",
    });
    expect(state.utterances[firstSpeechIndex + 1]).toMatchObject({
      text: reply2,
      lang: "en-US",
    });

    await fireStaleSpeechEnd(page, firstSpeechIndex);
    await fireStaleSpeechError(page, firstSpeechIndex, "synthesis-failed");
    await expect(speak2).toHaveText("Остановить");
    await expect(speak2).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("Не удалось озвучить ответ.")).toHaveCount(0);

    await configureSpeech(page, { throwOnSpeak: true });
    await speak1.click();
    await expect(page.getByText("Не удалось озвучить ответ.")).toBeVisible();
    await expect(speak1).toHaveText("Озвучить");
    await expect(speak2).toHaveText("Озвучить");
    await expect(page.locator(".message")).toHaveCount(4);
    await expect(page.getByRole("button", { name: "Повторить" })).toHaveCount(0);

    await removeSpeechApi(page);
    await speak1.click();
    await expect(page.getByText("Озвучивание недоступно.")).toBeVisible();
    await expect(speak1).toHaveText("Озвучить");
    await expect(page.locator(".message")).toHaveCount(4);
    await page.locator(".conversation").click();
    const thirdResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await thirdResponse;
    expect(posts).toBe(3);
    await expect(page.locator(".message")).toHaveCount(6);
  } finally {
    await closeBuddy(app, "reply-speech-resilience");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
