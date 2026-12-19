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

async function startGo(scratch: string, env: NodeJS.ProcessEnv = process.env): Promise<ChildProcess> {
  if (!(await portIsFree()))
    throw new Error("127.0.0.1:8080 is already in use");
  const binary = join(scratch, "buddy-server");
  execFileSync("go", ["build", "-tags", "e2e", "-o", binary, "."], {
    cwd: join(root, "server"),
    stdio: "pipe",
  });
  const child = spawn(binary, ["-web", webDir], {
    cwd: root,
    env,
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

test("[SD-001][SD-002][SD-005][FT-003] sends one voice turn after Space keyup without choosing a topic", async () => {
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
    await closeBuddy(app, "SD-001-SD-002-SD-005-FT-003");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[ML-001][ML-002][ML-003] measures the recorded stream and resets when recording ends", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const signal = await page.evaluateHandle(() => {
      const context = new AudioContext();
      const tone = context.createOscillator();
      const volume = context.createGain();
      const destination = context.createMediaStreamDestination();
      volume.gain.value = 0.015;
      tone.connect(volume).connect(destination);
      tone.start();
      const signal = { volume, track: destination.stream.getAudioTracks()[0] };
      navigator.mediaDevices.getUserMedia = async () => {
        await context.resume();
        const stream = destination.stream.clone();
        signal.track = stream.getAudioTracks()[0];
        return stream;
      };
      return signal;
    });
    const meter = page.getByLabel("Уровень микрофона");
    const level = () => meter.evaluate((element: HTMLMeterElement) => element.value);
    const setVolume = (gain: number) => signal.evaluate(({ volume }, value) => { volume.gain.value = value; }, gain);
    let turns = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) turns += 1;
    });

    await expect(meter).toHaveAttribute("data-active", "false");
    await page.getByRole("button", { name: "Записать", exact: true }).click();
    await expect(meter).toHaveAttribute("data-active", "true");
    await expect.poll(level).toBeGreaterThan(0);
    const quiet = await level();
    await setVolume(0.35);
    await expect.poll(level).toBeGreaterThan(quiet + 25);

    await setVolume(0);
    await expect.poll(level).toBe(0);
    await expect(meter).toHaveAttribute("data-active", "true");
    await setVolume(0.35);
    await expect.poll(level).toBeGreaterThan(quiet + 25);
    await signal.evaluate(({ track }) => { track.enabled = false; });
    await expect.poll(level).toBe(0);
    expect(turns).toBe(0);
    await signal.evaluate(({ track }) => { track.enabled = true; });
    await expect.poll(level).toBeGreaterThan(quiet + 25);

    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(meter).toHaveAttribute("data-active", "false");
    await expect.poll(level).toBe(0);
    await expect(page.getByText("I like to practice English")).toBeVisible();
    expect(turns).toBe(1);

    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect.poll(level).toBeGreaterThan(quiet + 25);
    expect(turns).toBe(1);
    await page.keyboard.up("Space");
    await expect(meter).toHaveAttribute("data-active", "false");
    await expect.poll(level).toBe(0);
    await expect(page.getByText("I remember your English practice.")).toBeVisible();
    expect(turns).toBe(2);

    await page.keyboard.down("Space");
    await expect.poll(level).toBeGreaterThan(quiet + 25);
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await page.keyboard.up("Space");
    await expect(meter).toHaveAttribute("data-active", "false");
    await expect.poll(level).toBe(0);
    await expect(page.getByText("Запись отменена: окно Buddy больше не активно.")).toBeVisible();
    expect(turns).toBe(2);
  } finally {
    await closeBuddy(app, "ML-001-ML-002-ML-003");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[FT-001][FT-002][FT-004][FT-005] offers warmup questions independently of voice turns", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  let releaseTurn = () => {};
  const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.route("**/v1/turns", async (route) => {
      await turnGate;
      await route.continue();
    });

    const offer = page.getByRole("button", { name: "Предложить тему" });
    const another = page.getByRole("button", { name: "Другая тема" });
    const question = page.locator('.warmup-question[lang="en"]');
    const messages = page.locator(".message");
    const displayedQuestion = async () => {
      await expect(question).toHaveText(/^[A-Z].+\?$/);
      return question.innerText();
    };

    await expect(question).toHaveCount(0);
    await offer.click();
    let previous = await displayedQuestion();
    for (let i = 0; i < 8; i++) {
      await another.click();
      const current = await displayedQuestion();
      expect(current).not.toBe(previous);
      previous = current;
    }
    await page.keyboard.press("Tab");
    await expect(another).toBeFocused();
    await page.keyboard.press("Enter");
    const keyboardQuestion = await displayedQuestion();
    expect(keyboardQuestion).not.toBe(previous);
    await expect(messages).toHaveCount(0);

    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await another.click();
    const duringRecording = await displayedQuestion();
    expect(duringRecording).not.toBe(keyboardQuestion);

    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.keyboard.up("Space");
    await expect(page.getByText("Ждём ответ Buddy…")).toBeVisible();
    await another.click();
    expect(await displayedQuestion()).not.toBe(duringRecording);
    await expect(messages).toHaveCount(0);
    releaseTurn();

    const sentTurn = await response;
    expect(sentTurn.request().postDataBuffer()?.toString()).toMatch(
      /Content-Disposition: form-data; name="history"\r\n\r\n\[\]\r\n/,
    );
    await expect(messages.locator("p")).toHaveText(["I like to practice English", "That sounds great!"]);
    await expect(question).toHaveCount(0);
    await expect(another).toHaveCount(0);
    await expect(offer).toHaveCount(0);

    await page.getByRole("button", { name: "Новый разговор" }).click();
    await expect(messages).toHaveCount(0);
    await expect(question).toHaveCount(0);
    await offer.click();
    await displayedQuestion();
  } finally {
    releaseTurn();
    await closeBuddy(app, "FT-001-FT-002-FT-004-FT-005");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[EX-001][EX-002][EX-003][EX-004][EX-005][EX-006] saves only the open conversation to Markdown", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const first = join(scratch, "first.md");
    const cancelled = join(scratch, "cancelled.md");
    const retry = join(scratch, "retried.md");
    const current = join(scratch, "current");
    await app.evaluate(({ dialog }, choices) => {
      dialog.showSaveDialog = async () => {
        const choice = choices.shift();
        if (!choice) throw new Error("Unexpected save dialog");
        return choice;
      };
    }, [
      { canceled: false, filePath: first },
      { canceled: true, filePath: cancelled },
      { canceled: false, filePath: join(scratch, "missing-directory", "cannot-save.md") },
      { canceled: false, filePath: retry },
      { canceled: false, filePath: current },
    ]);

    const record = page.getByRole("button", { name: "Записать", exact: true });
    const stop = page.getByRole("button", { name: "Остановить и отправить" });
    const exportButton = page.getByRole("button", { name: "Сохранить разговор в Markdown" });
    const newChat = page.getByRole("button", { name: "Новый разговор" });
    const notice = page.locator(".export-notice");
    const texts = page.locator(".message p");
    const transcript = "I like to practice English";
    const firstReply = "That sounds great!";
    const secondReply = "I remember your English practice.";
    const pair = "## Вы\n\n```text\nI like to practice English\n```\n\n"
      + "## Buddy\n\n```text\nThat sounds great!\n```\n";
    const nextPair = "## Вы\n\n```text\nI like to practice English\n```\n\n"
      + "## Buddy\n\n```text\nI remember your English practice.\n```\n";

    const send = async () => {
      await record.click();
      await stop.click();
    };
    await expect(exportButton).toHaveCount(0);
    await page.getByRole("button", { name: "Предложить тему" }).click();
    await send();
    await expect(texts).toHaveText([transcript, firstReply]);
    await record.click();
    await expect(stop).toBeVisible();
    await expect(exportButton).toBeDisabled();
    await stop.click();
    const history = [transcript, firstReply, transcript, secondReply];
    await expect(texts).toHaveText(history);

    await newChat.focus();
    await page.keyboard.press("Tab");
    await expect(exportButton).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(notice).toHaveText("Разговор сохранён.");
    expect(await readFile(first, "utf8")).toBe(pair + "\n" + nextPair);
    await expect(texts).toHaveText(history);

    await exportButton.click();
    await expect(exportButton).toBeEnabled();
    await expect(notice).toBeEmpty();
    await expect(readFile(cancelled)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(texts).toHaveText(history);

    await exportButton.click();
    await expect(notice).toHaveText("Не удалось сохранить разговор. Попробуйте ещё раз.");
    await expect(texts).toHaveText(history);
    await exportButton.click();
    await expect(notice).toHaveText("Разговор сохранён.");
    expect(await readFile(retry, "utf8")).toBe(pair + "\n" + nextPair);
    await page.keyboard.down("Space");
    await expect(stop).toBeVisible();
    await page.keyboard.up("Space");
    await expect(texts).toHaveText([...history, transcript, firstReply]);

    await newChat.click();
    await expect(exportButton).toHaveCount(0);
    await expect(notice).toBeEmpty();
    await send();
    await expect(texts).toHaveText([transcript, firstReply]);
    await exportButton.click();
    await expect(notice).toHaveText("Разговор сохранён.");
    expect(await readFile(`${current}.md`, "utf8")).toBe(pair);
  } finally {
    await closeBuddy(app, "EX-001-EX-002-EX-003-EX-004-EX-005-EX-006");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[CM-001][CM-002][CM-003][CM-004][CM-005] copies exactly one message and keeps the conversation usable", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      const writeText = Clipboard.prototype.writeText;
      let rejectNextWrite = true;
      Clipboard.prototype.writeText = async function (text) {
        if (rejectNextWrite) {
          rejectNextWrite = false;
          throw new DOMException("Test clipboard denial", "NotAllowedError");
        }
        await writeText.call(this, text);
      };
    });
    await page.reload();

    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) turns.push(request.method());
    });
    const sendTurn = async () => {
      await page.getByRole("button", { name: "Записать", exact: true }).click();
      const response = page.waitForResponse(
        (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
      );
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      return response;
    };

    await sendTurn();
    await sendTurn();
    const texts = page.locator(".message p");
    const beforeCopy = [
      "I like to practice English",
      "That sounds great!",
      "I like to practice English",
      "I remember your English practice.",
    ];
    await expect(texts).toHaveText(beforeCopy);
    await page.evaluate(() => {
      const field = document.createElement("textarea");
      field.setAttribute("aria-label", "Поле для проверки вставки");
      document.body.append(field);
    });
    const pasteField = page.getByRole("textbox", { name: "Поле для проверки вставки" });
    const expectPastedText = async (text: string) => {
      await pasteField.fill("");
      await app!.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0].webContents.paste();
      });
      await expect(pasteField).toHaveValue(text);
    };

    const userNotice = page.locator(".message.user").first().getByRole("status");
    const copyUser = page.getByRole("button", { name: "Копировать вашу реплику" }).first();
    await page.getByRole("button", { name: "Сохранить разговор в Markdown" }).focus();
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Сложность речи")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(copyUser).toBeFocused();
    await page.keyboard.press("Space");
    await expect(userNotice).toHaveText("Не удалось скопировать реплику. Попробуйте ещё раз.");
    await expect(texts).toHaveText(beforeCopy);
    await expect(copyUser).toBeFocused();
    await page.keyboard.press("Space");
    await expect(userNotice).toHaveText("Реплика скопирована");
    await expectPastedText(beforeCopy[0]);

    await page.getByRole("button", { name: "Копировать ответ Buddy" }).last().click();
    await expect(page.locator(".message.buddy").last().getByRole("status")).toHaveText("Реплика скопирована");
    await expectPastedText(beforeCopy[3]);
    await expect(texts).toHaveText(beforeCopy);
    await expect(page.getByRole("button", { name: "Записать", exact: true })).toBeEnabled();
    expect(turns).toEqual(["POST", "POST"]);

    const response = await sendTurn();
    expect(await response.headerValue("x-e2e-history")).toBe(JSON.stringify(
      beforeCopy.map((text, index) => ({ role: index % 2 === 0 ? "user" : "buddy", text })),
    ));
    await expect(texts).toHaveText([...beforeCopy, "I like to practice English", "That sounds great!"]);
    await page.getByRole("button", { name: "Новый разговор" }).click();
    await expect(page.getByText("Реплика скопирована")).toHaveCount(0);
  } finally {
    await closeBuddy(app, "CM-001-CM-002-CM-003-CM-004-CM-005");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SL-001][SL-002] applies speech difficulty to new replies and keeps the dialogue", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  let releaseTurn = () => {};
  const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const difficulty = page.getByLabel("Сложность речи");
    const texts = page.locator(".message p");
    const transcript = "I like to practice English";
    const simple = "That sounds great!";
    const advanced = "That sounds like a rewarding pursuit.";
    await page.route("**/v1/turns", async (route) => {
      await turnGate;
      await route.continue();
    }, { times: 1 });
    const record = async () => {
      await page.getByRole("button", { name: "Записать", exact: true }).click();
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
    };

    await expect(difficulty).toHaveValue("simple");
    await record();
    await expect(page.getByText("Ждём ответ Buddy…")).toBeVisible();
    await difficulty.selectOption("advanced");
    releaseTurn();
    await expect(texts).toHaveText([transcript, simple]);
    await record();
    await expect(texts).toHaveText([transcript, simple, transcript, advanced]);

    await page.getByRole("button", { name: "Новый разговор" }).click();
    await expect(difficulty).toHaveValue("advanced");
    await record();
    await expect(texts).toHaveText([transcript, advanced]);
  } finally {
    releaseTurn();
    await closeBuddy(app, "SL-001-SL-002");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[CP-001][CP-002][CP-003] chooses a partner before the first turn and keeps it on retry", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch, { ...process.env, BUDDY_E2E_PARTNER_TEST: "1" });
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const picker = page.getByRole("group", { name: "Собеседник" });
    const buddy = picker.getByRole("radio", { name: /Buddy/ });
    const alex = picker.getByRole("radio", { name: /Alex/ });
    const record = page.getByRole("button", { name: "Записать", exact: true });
    const send = page.getByRole("button", { name: "Остановить и отправить" });
    const newChat = page.getByRole("button", { name: "Новый разговор" });
    const transcript = "Let's practise ordering coffee";

    await expect(buddy).toBeChecked();
    await expect(picker.getByText("Преподаватель английского")).toBeVisible();
    await expect(picker.getByText("Бариста для практики заказа")).toBeVisible();
    const avatars = picker.locator("img");
    await expect(avatars.first()).toHaveAttribute("src", "/brand/bear.webp");
    await expect(avatars.last()).toHaveAttribute("src", "/brand/alex.png");
    await expect.poll(() => avatars.evaluateAll((images) =>
      images.every((image) => (image as HTMLImageElement).naturalWidth > 0))).toBe(true);

    await record.click();
    await expect(send).toBeVisible();
    await expect(alex).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(alex).toBeEnabled();

    await record.click();
    await send.click();
    await expect(page.getByText(transcript, { exact: true })).toBeVisible();
    await expect(page.getByText("Try saying: Could I have a latte, please?")).toBeVisible();
    await expect(page.locator(".message.buddy .message-author")).toHaveText("Buddy");
    await expect(picker).toHaveCount(0);

    await newChat.click();
    await expect(buddy).toBeChecked();
    await alex.check();
    const attempts: string[] = [];
    await page.route("**/v1/turns", async (route) => {
      const body = route.request().postDataBuffer()?.toString() ?? "";
      attempts.push(body.match(/name="partner"\r\n\r\n([a-z]+)/)?.[1] ?? "");
      if (attempts.length === 1) {
        await route.fulfill({ status: 502 });
      } else {
        await route.continue();
      }
    });
    await record.click();
    await send.click();
    await expect(picker).toHaveCount(0);
    await page.getByRole("button", { name: "Повторить" }).click();
    await expect(page.getByText(transcript, { exact: true })).toBeVisible();
    await expect(page.getByText("Hi! What can I get you?")).toBeVisible();
    expect(attempts).toEqual(["alex", "alex"]);
    const author = page.locator(".message.buddy .message-author");
    await expect(author).toHaveText("Alex");
    await expect(author.locator("img")).toHaveAttribute("src", "/brand/alex.png");

    await newChat.click();
    await expect(alex).toBeChecked();
    await expect(buddy).toBeEnabled();
    await expect(page.getByText(transcript, { exact: true })).toHaveCount(0);
  } finally {
    await closeBuddy(app, "CP-001-CP-002-CP-003");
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
    await page.getByLabel("Сложность речи").selectOption("advanced");
    await retry.click();
    // The history-specific reply also confirms that the retry kept simple speech.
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

test("[CR-001][CR-002][CR-003][CR-004][CR-005][CR-006][RC-001][RC-002][RC-003] reviews a conversation and answers questions outside the voice dialogue", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  let releaseReview = () => {};
  const reviewGate = new Promise<void>((resolve) => { releaseReview = resolve; });
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const messages = page.locator(".message p");
    const panel = page.getByRole("region", { name: "Разбор разговора" });
    const startReview = panel.getByRole("button", { name: "Разобрать разговор" });
    const newChat = page.getByRole("button", { name: "Новый разговор" });
    const mistake = "Yesterday I go to the park";
    const clean = "I went to the park yesterday.";
    const reply = "How was your day?";
    let transcript = mistake;
    let lastVoiceHistory = "";
    await page.route("**/v1/turns", async (route) => {
      lastVoiceHistory = route.request().postDataBuffer()?.toString() ?? "";
      await route.fulfill({ json: { transcript, reply } });
    });
    const record = async () => {
      await page.getByRole("button", { name: "Записать", exact: true }).click();
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
    };

    await expect(startReview).toHaveCount(0);
    await record();
    await expect(messages).toHaveText([mistake, reply]);
    await expect(panel.getByText("Что получилось")).toHaveCount(0);

    await page.route("**/v1/reviews", (route) => route.fulfill({ status: 502 }), { times: 1 });
    await startReview.click();
    await expect(panel.getByRole("alert")).toContainText("Не удалось подготовить разбор");
    await expect(messages).toHaveText([mistake, reply]);

    await startReview.click();
    await expect(panel.getByText("Что получилось")).toBeVisible();
    await expect(panel.getByText("to the park", { exact: true })).toBeVisible();
    await expect(panel.getByText("Место названо ясно.")).toBeVisible();
    await expect(panel.getByText(mistake, { exact: true })).toBeVisible();
    await expect(panel.getByText("Yesterday I went to the park", { exact: true })).toBeVisible();
    const criteria = panel.getByRole("region", { name: "Оценка речи" });
    await expect(criteria.locator("dt")).toHaveText(["Грамматика", "Согласованность времён", "Словарный запас", "Связность речи"]);
    await expect(criteria.getByText("3 из 5", { exact: true })).toBeVisible();
    await expect(criteria.getByText("I go", { exact: true })).toBeVisible();
    await expect(criteria.getByText("Порядок слов верный, но для вчерашнего события нужна форма went.")).toBeVisible();
    await expect(criteria.locator("dd").last()).toHaveText("Недостаточно данных");
    const question = panel.getByLabel("Задать вопрос по разбору");
    const submit = panel.getByRole("button", { name: "Отправить вопрос" });
    await question.fill("Почему здесь went?");
    await page.route("**/v1/reviews/follow-up", (route) => route.fulfill({ status: 502 }), { times: 1 });
    await submit.click();
    await expect(panel.getByRole("alert")).toContainText("Не удалось получить пояснение");
    await expect(question).toHaveValue("Почему здесь went?");
    await submit.click();
    await expect(panel.getByText("Went — форма прошедшего времени глагола go.")).toBeVisible();
    await question.fill("Почему за грамматику 3 из 5?");
    await submit.click();
    await expect(panel.getByText("За грамматику 3 из 5, потому что", { exact: false })).toBeVisible();
    await expect(messages).toHaveText([mistake, reply]);

    transcript = clean;
    await record();
    await expect(messages).toHaveText([mistake, reply, clean, reply]);
    expect(lastVoiceHistory).toContain(JSON.stringify([{ role: "user", text: mistake }, { role: "buddy", text: reply }]));
    await expect(question).toHaveCount(0);
    await expect(criteria).toHaveCount(0);

    await newChat.click();
    await record();
    await expect(messages).toHaveText([clean, reply]);
    await startReview.click();
    await expect(panel.getByText("Buddy не нашёл ошибок.")).toBeVisible();
    await expect(panel.getByText(mistake, { exact: true })).toHaveCount(0);

    await newChat.click();
    await record();
    await expect(messages).toHaveText([clean, reply]);
    const oldRequest = page.waitForRequest((request) => request.url().endsWith("/v1/reviews"));
    await page.route("**/v1/reviews", async (route) => {
      const result = await route.fetch();
      await reviewGate;
      await route.fulfill({ response: result }).catch(() => {});
    }, { times: 1 });
    await startReview.click();
    await oldRequest;
    await expect(panel.getByRole("status")).toHaveText("Buddy готовит разбор…");
    await newChat.click();
    await expect(panel).toHaveCount(0);
    releaseReview();
    await record();
    await expect(startReview).toBeVisible();
    await expect(panel.getByText("Buddy не нашёл ошибок.")).toHaveCount(0);
  } finally {
    releaseReview();
    await closeBuddy(app, "CR-001-CR-002-CR-003-CR-004-CR-005-CR-006");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[RA-001][RA-002][RA-003][RA-004][RA-005] plays the selected occurrence and releases the current conversation audio", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const transcript = "I go to work every day, but yesterday I go to the park.";
    const firstGo = transcript.indexOf("go");
    const secondGo = transcript.lastIndexOf("go");
    const panel = page.getByRole("region", { name: "Разбор разговора" });
    const record = page.getByRole("button", { name: "Записать", exact: true });
    const send = page.getByRole("button", { name: "Остановить и отправить" });
    const nextChat = page.getByRole("button", { name: "Новый разговор" });
    const highlight = page.locator(".message.user mark");
    const precise = panel.getByRole("button", { name: "Послушать", exact: true });
    const whole = panel.getByRole("button", { name: "Послушать реплику", exact: true });
    const timestamp = panel.getByText("300–1100 мс", { exact: true });
    let provideTiming = true;
    await page.route("**/v1/turns", async (route) => {
      expect(route.request().postDataBuffer()?.includes(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true);
      await route.fulfill({ json: {
        transcript,
        reply: "How was your day?",
        words: [
          { textStart: firstGo, textEnd: firstGo + 2, interval: { startMs: 20, endMs: 100 } },
          {
            textStart: secondGo, textEnd: secondGo + 2, uncertain: true,
            ...(provideTiming ? { interval: { startMs: 300, endMs: 1100 } } : {}),
          },
        ],
      } });
    });
    // Observe the arguments to the real Web Audio player, including the stop on reset.
    const playback = await page.evaluateHandle(() => {
      const state = { start: [] as number[][], stops: 0 };
      const source = AudioBufferSourceNode.prototype;
      const start = source.start;
      const stop = source.stop;
      source.start = function (when = 0, offset = 0, duration?: number) {
        state.start.push([offset, duration ?? 0]);
        start.call(this, when, offset, duration);
      };
      source.stop = function (when = 0) {
        state.stops++;
        stop.call(this, when);
      };
      return state;
    });
    const openReview = async () => {
      await record.click();
      // Capture enough real audio for the fixture interval and the full-reply playback.
      await page.waitForTimeout(1450);
      await send.click();
      await panel.getByRole("button", { name: "Разобрать разговор" }).click();
    };

    await openReview();
    await expect(panel.getByText("Этот участок мог быть распознан неточно. Сверьте с записью.")).toBeVisible();
    await expect(timestamp).toHaveCount(0);
    await precise.click();
    await expect(highlight).toHaveText("go");
    expect(await highlight.evaluate((element) => element.previousSibling?.textContent)).toBe(transcript.slice(0, secondGo));
    const [offset, duration] = await playback.evaluate((state) => state.start[0]);
    expect(offset).toBe(0.3);
    expect(duration).toBeCloseTo(0.8);
    await expect(highlight).toHaveCount(0);
    await expect(timestamp).toBeVisible();

    await precise.click();
    await expect(highlight).toHaveCount(1);
    const stopsBeforeReset = await playback.evaluate((state) => state.stops);
    await nextChat.click();
    await expect(panel).toHaveCount(0);
    await expect(highlight).toHaveCount(0);
    expect(await playback.evaluate((state) => state.stops)).toBeGreaterThan(stopsBeforeReset);

    provideTiming = false;
    await openReview();
    await expect(panel.getByText("Точный фрагмент недоступен.")).toBeVisible();
    await expect(precise).toHaveCount(0);
    await expect(timestamp).toHaveCount(0);
    await whole.click();
    await expect(highlight).toHaveText("go");
    await record.click();
    await expect(highlight).toHaveCount(0);
    await send.click();
    await expect(page.locator(".message.user")).toHaveCount(2);
    await expect(timestamp).toHaveCount(0);
  } finally {
    await closeBuddy(app, "RA-001-RA-002-RA-003-RA-004-RA-005");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});
test("[RP-001][RP-002][RP-003][RP-004][RP-005] practices a review correction and keeps attempts in the current review", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-practice-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  let releaseCheck = () => {};
  const checkGate = new Promise<void>((resolveCheck) => { releaseCheck = resolveCheck; });
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const review = page.getByRole("region", { name: "Разбор разговора" });
    const panel = page.getByRole("region", { name: "Упражнение по замечанию" });
    const practice = review.getByRole("button", { name: "Потренироваться" });
    const answer = panel.getByLabel("Ответ на английском");
    const check = panel.getByRole("button", { name: "Проверить ответ" });
    const firstAnswer = "I go to the park yesterday.";
    const secondAnswer = "I went to the park yesterday.";
    let transcript = "Yesterday I go to the park";
    await page.route("**/v1/turns", (route) => route.fulfill({ json: { transcript, reply: "How was your day?" } }));
    const record = async () => {
      await page.getByRole("button", { name: "Записать", exact: true }).click();
      await page.getByRole("button", { name: "Остановить и отправить" }).click();
      await expect(page.locator(".message.user").last()).toContainText(transcript);
    };
    await record();
    transcript = "She have a bicycle";
    await record();
    await review.getByRole("button", { name: "Разобрать разговор" }).click();
    await expect(practice).toHaveCount(2);
    await page.route("**/v1/reviews/practice", (route) => route.fulfill({ status: 502 }), { times: 1 });
    await practice.first().click();
    await expect(panel.getByRole("alert")).toBeVisible();
    await panel.getByRole("button", { name: "Повторить", exact: true }).click();
    await expect(panel.getByText("Tell me what you did yesterday.")).toBeVisible();

    await answer.fill(firstAnswer);
    await page.route("**/v1/reviews/practice/check", (route) => route.fulfill({ status: 502 }), { times: 1 });
    await check.click();
    await expect(panel.getByRole("alert")).toBeVisible();
    await expect(answer).toHaveValue(firstAnswer);
    await check.click();
    await expect(panel.getByText("Для вчерашнего события нужна форма went:", { exact: false })).toBeVisible();
    await answer.fill(secondAnswer);
    await check.click();
    await expect(panel.getByText("Ты правильно использовал прошедшее время.")).toBeVisible();
    await expect(panel.getByText(firstAnswer, { exact: true })).toBeVisible();
    await expect(panel.getByText(secondAnswer, { exact: true })).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(4);

    await practice.nth(1).click();
    await expect(panel.getByText("Describe something a friend has.")).toBeVisible();
    await practice.first().click();
    await expect(panel.getByText(firstAnswer, { exact: true })).toBeVisible();
    await page.route("**/v1/reviews/practice/check", async (route) => {
      const response = await route.fetch();
      await checkGate;
      await route.fulfill({ response }).catch(() => {});
    }, { times: 1 });
    await answer.fill(secondAnswer);
    await check.click();
    await expect(panel.getByRole("status")).toHaveText("Buddy проверяет ответ…");
    await page.getByRole("button", { name: "Новый разговор" }).click();
    releaseCheck();
    transcript = "I went to the park yesterday.";
    await record();
    await review.getByRole("button", { name: "Разобрать разговор" }).click();
    await expect(review.getByText("Buddy не нашёл ошибок.")).toBeVisible();
    await expect(panel).toHaveCount(0);
  } finally {
    releaseCheck();
    await closeBuddy(app, "RP-001-RP-002-RP-003-RP-004-RP-005");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});
