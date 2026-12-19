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
const servers = new Set<ChildProcess>();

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
  if (!child) return;
  servers.delete(child);
  if (child.exitCode !== null) return;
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

test.afterEach(async () => {
  // Playwright gives teardown its own timeout after a failed test.
  await Promise.all([...servers].map(stopProcess));
});

async function startGo(
  scratch: string,
  options: NodeJS.ProcessEnv = {},
): Promise<ChildProcess> {
  if (!(await portIsFree()))
    throw new Error("127.0.0.1:8080 is already in use");
  const binary = join(scratch, "buddy-server");
  execFileSync("go", ["build", "-tags", "e2e", "-o", binary, "."], {
    cwd: join(root, "server"),
    stdio: "pipe",
  });
  const env = { ...process.env, ...options };
  delete env.GROQ_API_KEY;
  const child = spawn(binary, ["-web", webDir], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  servers.add(child);
  child.stderr?.setEncoding("utf8");
  try {
    await waitForHealth();
    return child;
  } catch (error) {
    await stopProcess(child);
    throw error;
  }
}

async function launchBuddy(userDataDir: string, fixture = true): Promise<ElectronApplication> {
  const app = await electron.launch({
    executablePath: electronExecutable(),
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
  if (process.platform === "darwin" && fixture) {
    // macOS may still deny MediaDevices permission for the fake Chromium input.
    // Feed the bundled WAV to a real Web Audio MediaStream instead, so the app
    // still uses MediaRecorder and sends real audio to the Go service.
    const page = await app.firstWindow();
    const encoded = (await readFile(wav)).toString("base64");
    await page.addInitScript((encoded) => {
      const devices = navigator.mediaDevices;
      if (!devices || Object.prototype.hasOwnProperty.call(devices, "getUserMedia")) return;
      Object.defineProperty(devices, "getUserMedia", {
        configurable: true,
        value: async () => {
          const context = new AudioContext();
          const resumed = context.resume();
          const bytes = Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0));
          const decoded = await context.decodeAudioData(bytes.buffer);
          await resumed;
          const source = context.createBufferSource();
          source.buffer = decoded;
          source.loop = true;
          const output = context.createMediaStreamDestination();
          source.connect(output);
          source.start();
          const track = output.stream.getAudioTracks()[0];
          const stop = track.stop.bind(track);
          let stopped = false;
          track.stop = () => {
            if (stopped) return;
            stopped = true;
            source.stop();
            stop();
            void context.close();
          };
          return output.stream;
        },
      });
    }, encoded);
    await page.reload();
  }
  await demoPause();
  return app;
}

async function expectRecording(page: Page) {
  try {
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
  } catch (error) {
    const footer = await page.locator("footer").innerText({ timeout: 500 }).catch(() => "(нет)");
    throw new Error(String(error) + "\nСостояние Buddy: " + footer);
  }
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
    await page.locator(".conversation").click({ position: { x: 2, y: 2 } });
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) turns.push(request.method());
    });
    await page.keyboard.down("Space");
    await expectRecording(page);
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
    await stopProcess(server);
    await closeBuddy(app, "SD-001-SD-002-SD-005");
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

    await page.locator(".conversation").click({ position: { x: 2, y: 2 } });
    await page.keyboard.down("Space");
    await expectRecording(page);
    const firstResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.up("Space");
    await firstResponse;
    await expect(page.getByText("That sounds great!")).toBeVisible();

    await page.keyboard.down("Space");
    await expectRecording(page);
    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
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
    await stopProcess(server);
    await closeBuddy(app, "SD-006");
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
    await expectRecording(page);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    expect(turns).toEqual(["POST"]);
  } finally {
    await stopProcess(server);
    await closeBuddy(app, "SD-003");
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
    await expectRecording(page);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(
      page.getByText("Не удалось записать звук. Попробуйте ещё раз."),
    ).toBeVisible();
    expect(turns).toEqual([]);
  } finally {
    await stopProcess(server);
    await closeBuddy(app, "SD-004");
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
      await page.locator(".conversation").click({ position: { x: 2, y: 2 } });
      await page.keyboard.down("Space");
      await expectRecording(page);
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
    await stopProcess(server);
    await closeBuddy(app, "SD-007");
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
    await expectRecording(page);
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
    await stopProcess(server);
    await closeBuddy(app, "SD-008");
    await rm(scratch, { recursive: true, force: true });
  }
});

test("denial and early keyup leave recording inactive", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"), false);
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
    await stopProcess(server);
    if (app) await app.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

async function withHomeworkBuddy(
  name: string,
  run: (app: ElectronApplication, page: Page, scratch: string) => Promise<void>,
  options: NodeJS.ProcessEnv = { BUDDY_E2E_LEARNING: "1" },
): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-homework-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch, options);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");
    await run(app, page, scratch);
  } finally {
    await stopProcess(server);
    await closeBuddy(app, name);
    await rm(scratch, { recursive: true, force: true });
  }
}

async function startVoice(page: Page) {
  await page.getByRole("button", { name: "Записать", exact: true }).click();
  await expectRecording(page);
}

async function stopVoice(page: Page) {
  const response = page.waitForResponse(
    (r) => r.url().endsWith("/v1/turns") && r.status() === 200,
  );
  await page.getByRole("button", { name: "Остановить и отправить" }).click();
  const result = await response;
  await expect(page.getByRole("button", { name: "Записать", exact: true })).toBeEnabled();
  return result;
}

async function voiceTurn(page: Page) {
  await startVoice(page);
  await page.waitForTimeout(demoSlowMo ? 600 : 150);
  return stopVoice(page);
}

async function exportConversation(app: ElectronApplication, page: Page, scratch: string) {
  const target = join(scratch, "conversation.md");
  // Set a private test-only destination instead of writing to a person's Downloads.
  await app.evaluate(({ session }, target) => {
    session.defaultSession.once("will-download", (_event, item) => {
      (globalThis as any).buddyTestExportName = item.getFilename();
      item.setSavePath(target);
    });
  }, target);
  const download = page.waitForEvent("download", { timeout: 5000 }).then(async item => {
    try {
      await item.saveAs(target);
      return item.suggestedFilename();
    } catch {
      return "";
    }
  }).catch(() => "");
  await page.getByRole("button", { name: "Экспорт разговора", exact: true }).click();
  await expect.poll(async () => {
    try {
      return (await readFile(target, "utf8")).length;
    } catch {
      return 0;
    }
  }).toBeGreaterThan(0);
  const electronName = await app.evaluate(() => (globalThis as any).buddyTestExportName);
  expect(electronName || await download).toMatch(/\.md$/);
  return readFile(target, "utf8");
}

async function pauseOverview() {
  if (demoSlowMo) await new Promise((resolve) => setTimeout(resolve, 750));
}

async function checkTopic(page: Page) {
  const topic = page.getByTestId("warmup-topic");
  await page.getByRole("button", { name: "Предложить тему", exact: true }).click();
  await expect(topic).toBeVisible();
  const first = (await topic.innerText()).trim();
  expect(first).toMatch(/[a-z]/i);
  await pauseOverview();
  await page.getByRole("button", { name: "Другая тема", exact: true }).click();
  await expect(topic).not.toHaveText(first);
  await pauseOverview();
}

async function checkCopy(app: ElectronApplication, page: Page) {
  for (const role of ["user", "buddy"]) {
    const message = page.locator(`.message.${role}`).last();
    const text = (await message.locator("p").innerText()).trim();
    await message.getByRole("button", { name: "Копировать", exact: true }).click();
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe(text);
    await pauseOverview();
  }
}

test("[HW-001][HW-002][HW-003] offers topics, copies both roles and exports only this chat", async () => {
  await withHomeworkBuddy("HW-001-HW-002-HW-003", async (app, page, scratch) => {
    await checkTopic(page);
    // Offering a topic must not make it compulsory to select one before speaking.
    await voiceTurn(page);
    await expect(page.locator(".message.user")).toContainText("Yesterday I go to the cafe.");
    await expect(page.locator(".message.buddy")).toContainText("Nice! What did you order?");
    await checkCopy(app, page);

    await page.getByRole("button", { name: "Новый разговор", exact: true }).click();
    await expect(page.locator(".message")).toHaveCount(0);
    await page.getByLabel("Собеседник", { exact: true }).selectOption("barista");
    await voiceTurn(page);
    await page.getByLabel("Собеседник", { exact: true }).selectOption("teacher");
    await voiceTurn(page);
    const exported = await exportConversation(app, page, scratch);
    expect(exported).not.toContain("Nice! What did you order?");
    expect(exported).toContain("Yesterday I go to the cafe.");
    expect(exported).toContain("Welcome! What would you like to drink?");
    expect(exported).toMatch(/Вы|User/i);
    expect(exported).toMatch(/Бариста Alex/);
    expect(exported).toMatch(/Учитель Emma/);
    expect(exported.indexOf("Yesterday I go to the cafe."))
      .toBeLessThan(exported.indexOf("Welcome! What would you like to drink?"));
    expect(exported.indexOf("Welcome! What would you like to drink?"))
      .toBeLessThan(exported.indexOf("Let's practise ordering a coffee."));
  });
});

async function installControlledMicrophones(page: Page) {
  // Two controllable Web Audio streams exercise the real analyser and recorder.
  // The fake devices exist only in the test window, not in the application.
  await page.addInitScript(() => {
    const state = {
      requested: [] as string[],
      gain: 0.02,
      gainNodes: new Set<GainNode>(),
    };
    (window as any).__testMicrophones = state;
    Object.defineProperty(navigator.mediaDevices, "enumerateDevices", {
      configurable: true,
      value: async () => [
        { deviceId: "test-built-in", label: "Встроенный (тест)", kind: "audioinput", groupId: "one", toJSON() {} },
        { deviceId: "test-headset", label: "Гарнитура (тест)", kind: "audioinput", groupId: "two", toJSON() {} },
      ],
    });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async (constraints: MediaStreamConstraints) => {
        const input = typeof constraints.audio === "object" ? constraints.audio : {};
        const parameter = input.deviceId;
        const id =
          typeof parameter === "string" ? parameter :
          typeof parameter === "object" && !Array.isArray(parameter) && typeof parameter.exact === "string" ? parameter.exact :
          "default";
        state.requested.push(id);
        const context = new AudioContext();
        const oscillator = context.createOscillator();
        oscillator.frequency.value = id === "test-headset" ? 600 : 400;
        const gain = context.createGain();
        gain.gain.value = state.gain;
        state.gainNodes.add(gain);
        const destination = context.createMediaStreamDestination();
        oscillator.connect(gain).connect(destination);
        oscillator.start();
        // Browser user activation from the Record button resumes the graph.
        await context.resume();
        const track = destination.stream.getAudioTracks()[0];
        const stop = track.stop.bind(track);
        let stopped = false;
        track.stop = () => {
          if (stopped) return;
          stopped = true;
          state.gainNodes.delete(gain);
          oscillator.stop();
          void context.close();
          stop();
        };
        return destination.stream;
      },
    });
  });
  await page.reload();
}

async function setMicrophoneGain(page: Page, value: number) {
  await page.evaluate((value) => {
    const state = (window as any).__testMicrophones;
    state.gain = value;
    for (const node of state.gainNodes as Set<GainNode>) node.gain.value = value;
  }, value);
}

async function meterValue(page: Page) {
  return Number(await page.getByTestId("mic-meter").getAttribute("aria-valuenow"));
}

async function checkMicrophone(page: Page) {
  const select = page.getByTestId("microphone-select");
  const meter = page.getByTestId("mic-meter");
  await expect(select.locator("option", { hasText: "Встроенный (тест)" })).toHaveCount(1);
  await expect(select.locator("option", { hasText: "Гарнитура (тест)" })).toHaveCount(1);
  await expect(meter).toHaveAttribute("data-active", "false");
  await select.selectOption("test-built-in");
  await expect(select).toHaveValue("test-built-in");

  await setMicrophoneGain(page, 0.03);
  await startVoice(page);
  await expect(meter).toHaveAttribute("data-active", "true");
  await expect.poll(() => meterValue(page)).toBeGreaterThan(0);
  await page.waitForTimeout(200);
  const quiet = await meterValue(page);
  await setMicrophoneGain(page, 0.5);
  await expect.poll(() => meterValue(page)).toBeGreaterThan(quiet + 3);
  await pauseOverview();
  await setMicrophoneGain(page, 0);
  await expect.poll(() => meterValue(page)).toBeLessThanOrEqual(1);
  await pauseOverview();
  await stopVoice(page);
  await expect(meter).toHaveAttribute("data-active", "false");
  await expect(meter).toHaveAttribute("aria-valuenow", "0");

  await select.selectOption("test-headset");
  await expect(select).toHaveValue("test-headset");
  await setMicrophoneGain(page, 0.3);
  await startVoice(page);
  await expect.poll(() => meterValue(page)).toBeGreaterThan(0);
  const requested = await page.evaluate(() => (window as any).__testMicrophones.requested);
  expect(requested).toContain("test-built-in");
  expect(requested.at(-1)).toBe("test-headset");
  await pauseOverview();
  await stopVoice(page);
  await expect(meter).toHaveAttribute("data-active", "false");
}

test("[HW-004][HW-005] meter follows actual input level and capture uses selected mic", async () => {
  await withHomeworkBuddy("HW-004-HW-005", async (_app, page) => {
    await installControlledMicrophones(page);
    await checkMicrophone(page);
  });
});

async function checkLevelAndPartner(page: Page, initialTurn = true) {
  const level = page.getByLabel("Сложность речи", { exact: true });
  const partner = page.getByLabel("Собеседник", { exact: true });
  if (initialTurn) await voiceTurn(page);
  await expect(page.locator(".message.buddy").last()).toContainText("Nice! What did you order?");
  const previous = await page.locator(".message").count();
  await level.selectOption("advanced");
  const advanced = await voiceTurn(page);
  await expect(page.locator(".message.buddy").last())
    .toContainText("That sounds delightful! Which drink would you recommend?");
  await expect(page.locator(".message")).toHaveCount(previous + 2);
  const history = JSON.parse((await advanced.headerValue("x-e2e-history")) ?? "[]");
  expect(history).toContainEqual({ role: "buddy", text: "Nice! What did you order?" });
  await pauseOverview();

  await level.selectOption("simple");
  await partner.selectOption("barista");
  await expect(partner).toHaveValue("barista");
  await expect(page.getByTestId("partner-name")).toContainText("Alex");
  const avatarBefore = await page.getByTestId("partner-avatar").evaluate((el) => el.outerHTML);
  const descriptionBefore = await page.getByTestId("partner-description").innerText();
  await voiceTurn(page);
  await expect(page.locator(".message.buddy").last()).toContainText("Alex");
  await expect(page.locator(".message.buddy").last()).toContainText("Welcome! What would you like to drink?");
  await pauseOverview();
  await partner.selectOption("teacher");
  await expect(page.getByTestId("partner-name")).toContainText("Emma");
  const avatarAfter = await page.getByTestId("partner-avatar").evaluate((el) => el.outerHTML);
  const descriptionAfter = await page.getByTestId("partner-description").innerText();
  expect(avatarAfter).not.toBe(avatarBefore);
  expect(descriptionAfter).not.toBe(descriptionBefore);
  await voiceTurn(page);
  await expect(page.locator(".message.buddy").last()).toContainText("Emma");
  await expect(page.locator(".message.buddy").last()).toContainText("Let's practise ordering a coffee.");
  await pauseOverview();
}

test("[HW-006][HW-008] changes speech level and character without resetting history", async () => {
  await withHomeworkBuddy("HW-006-HW-008", async (_app, page) => {
    await checkLevelAndPartner(page);
  });
});

async function checkPlayback(page: Page) {
  const message = page.locator(".message.buddy").last();
  const text = (await message.locator("p").innerText()).trim();
  const button = message.getByTestId(/^speak-/);
  await page.evaluate(() => {
    const played: HTMLMediaElement[] = [];
    (window as any).__playedMedia = played;
    const blobs: { size: number; magic: string }[] = [];
    (window as any).__speechBlobs = blobs;
    const readBlob = Response.prototype.blob;
    Response.prototype.blob = async function () {
      const blob = await readBlob.call(this);
      if (this.url.endsWith("/v1/speech"))
        blobs.push({ size: blob.size, magic: await blob.slice(0, 4).text() });
      return blob;
    };
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      played.push(this);
      return play.call(this);
    };
  });
  const isPlaying = () => page.evaluate(() =>
    ((window as any).__playedMedia as HTMLMediaElement[]).some(el => !el.paused && !el.ended),
  );
  const isAudible = () => page.evaluate(() =>
    ((window as any).__playedMedia as HTMLMediaElement[])
      .some(el => !el.paused && !el.ended && el.duration > 0 && el.currentTime > 0),
  );
  const readSpeechBlobs = () => page.evaluate(() =>
    (window as any).__speechBlobs as { size: number; magic: string }[],
  );
  const synthesis = page.waitForResponse((response) =>
    response.url().endsWith("/v1/speech") && response.status() === 200,
  );
  await button.click();
  const response = await synthesis;
  expect(response.request().postDataJSON()).toEqual({ text });
  expect(await response.headerValue("content-type")).toMatch(/audio\//);
  // Inspect bytes actually consumed by the renderer; Chromium CDP may return
  // an empty response.body() for audio even when fetch.blob() succeeds.
  await expect.poll(async () => (await readSpeechBlobs()).length).toBe(1);
  expect((await readSpeechBlobs())[0].size).toBeGreaterThan(44);
  expect((await readSpeechBlobs())[0].magic).toBe("RIFF");
  await expect(message).toContainText(text);
  await expect.poll(isAudible).toBe(true);
  await expect(button).toHaveText("Остановить озвучивание");
  await button.click();
  await expect(button).toHaveText("Озвучить");
  await expect.poll(isPlaying).toBe(false);
  await pauseOverview();

  const replay = page.waitForResponse((r) => r.url().endsWith("/v1/speech") && r.status() === 200);
  await button.click();
  await expect(button).toHaveText("Остановить озвучивание");
  await replay;
  await expect.poll(isAudible).toBe(true);
  expect((await readSpeechBlobs())[1].size).toBeGreaterThan(44);
  expect(await page.evaluate(() => (window as any).__playedMedia.length)).toBe(2);
  // Starting capture must stop the previous synthesis, not feed its audio back.
  await startVoice(page);
  await expect(button).toHaveText("Озвучить");
  await expect.poll(isPlaying).toBe(false);
  await stopVoice(page);
}

test("[HW-009] plays the chosen reply, restarts and stops on new capture", async () => {
  await withHomeworkBuddy("HW-009", async (_app, page) => {
    await voiceTurn(page);
    await checkPlayback(page);
  });
});

async function checkReview(page: Page) {
  const region = page.getByTestId("review-region");
  await expect(page.getByTestId("review-issue")).toHaveCount(0);
  await page.getByTestId("review-request").click();
  await expect(page.getByTestId("review-strength").first()).toContainText("Yesterday");
  await expect(page.getByTestId("review-strength").first()).toContainText("Понятно, когда произошло событие.");
  await page.getByTestId("review-strength").first().scrollIntoViewIfNeeded();
  await pauseOverview();
  const issue = page.getByTestId("review-issue").first();
  await expect(issue).toContainText("Yesterday I go to the cafe.");
  await expect(issue).toContainText("Yesterday I went to the cafe.");
  await expect(issue).toContainText("После Yesterday нужен прошедший глагол went.");
  await issue.scrollIntoViewIfNeeded();
  await pauseOverview();

  const criteria = region.getByTestId("review-criterion");
  await expect(criteria).toHaveCount(4);
  for (const name of ["Грамматика", "Согласованность времён", "Словарный запас", "Связность речи"]) {
    await expect(criteria.filter({ hasText: name })).toHaveCount(1);
  }
  for (const name of ["Грамматика", "Согласованность времён", "Словарный запас"]) {
    const criterion = criteria.filter({ hasText: name });
    await expect(criterion).toContainText(/\d+\s*\/\s*10/);
    await expect(criterion).toContainText("Yesterday I go to the cafe.");
    await expect(criterion.locator("p")).toHaveCount(3);
  }
  await expect(criteria.filter({ hasText: "Связность речи" })).toContainText("Недостаточно данных");
  await criteria.first().scrollIntoViewIfNeeded();
  await pauseOverview();
  await criteria.last().scrollIntoViewIfNeeded();
  await pauseOverview();

  await issue.getByTestId("practice-start").click();
  const prompt = page.getByTestId("practice-prompt");
  await expect(prompt).toContainText("Tell me what you did yesterday.");
  const answer = page.getByTestId("practice-answer");
  await answer.fill("Yesterday I go to the park.");
  await page.getByTestId("practice-submit").click();
  await expect(page.getByTestId("practice-feedback")).toContainText("Используйте глагол в прошедшем времени.");
  await pauseOverview();
  await page.getByTestId("practice-retry").click();
  await expect(prompt).toContainText("Tell me what you did yesterday.");
  await expect(answer).toHaveValue("");
  await answer.fill("Yesterday I went to the park.");
  await page.getByTestId("practice-submit").click();
  await expect(page.getByTestId("practice-feedback")).toContainText("Отлично, went — прошедшее время.");
  await pauseOverview();
}

test("[HW-013][HW-015][HW-017] reviews only on request, rates criteria and retries targeted exercise", async () => {
  await withHomeworkBuddy("HW-013-HW-015-HW-017", async (_app, page) => {
    await voiceTurn(page);
    await checkReview(page);
  });
});

test("review does not invent an issue for an unrelated transcript", async () => {
  await withHomeworkBuddy("review-no-fabrication", async (_app, page) => {
    await voiceTurn(page);
    await page.getByTestId("review-request").click();
    await expect(page.getByText("Ошибок не найдено.", { exact: true })).toBeVisible();
    await expect(page.getByTestId("review-issue")).toHaveCount(0);
  }, { BUDDY_E2E_LEARNING: "0" });
});

test("overview demo", async () => {
  test.skip(!demoSlowMo || !videoDir, "Run with BUDDY_E2E_DEMO=1 and BUDDY_E2E_VIDEO_DIR");
  test.setTimeout(150_000);
  await withHomeworkBuddy("overview", async (app, page, scratch) => {
    await checkTopic(page);
    // This first interaction is the original voice dialogue using the bundled fixture.
    await voiceTurn(page);
    await checkCopy(app, page);
    await exportConversation(app, page, scratch);
    await pauseOverview();
    await checkLevelAndPartner(page, false);
    await checkPlayback(page);
    await checkReview(page);
    // Two deterministic microphone inputs allow the demo to show selection
    // and a changing meter even when only one physical microphone is present.
    await installControlledMicrophones(page);
    await checkMicrophone(page);
    await pauseOverview();
  });
});
