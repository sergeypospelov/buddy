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
        "Во время записи фрагменты аудио передаются в Groq для черновика. После остановки отправляются запись и текст диалога.",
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
        response.url().endsWith("/v1/turns"),
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150); // Capture real audio frames before releasing Space.
    await page.keyboard.up("Space");
    expect((await firstResponse).status()).toBe(200);
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns"),
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150); // Capture real audio frames before releasing Space.
    await page.keyboard.up("Space");
    const secondResult = await secondResponse;
    expect(secondResult.status()).toBe(200);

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
      await page.waitForTimeout(250);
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
    await page.waitForTimeout(250);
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

// The first turn uses the original Go E2E backend. For the remaining turns
// isolate the UI from external recognition, generation and assessment services.
test("[SD-101][SD-102][SD-103][SD-104][SD-105][SD-106][SD-107][SD-207][SD-108][SD-113][SD-115][SD-117] Buddy practice", async () => {
  test.setTimeout(150_000);
  const scratch = await mkdtemp(join(tmpdir(), "buddy-practice-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    const client = app = await launchBuddy(join(scratch, "profile"));
    const page = await client.firstWindow();
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const pause = async (ms = 1800) => { if (demoSlowMo) await page.waitForTimeout(ms); };
    const start = button("Записать");
    const stop = button("Остановить и отправить");
    const meter = page.locator("meter");
    const level = () => meter.evaluate(el => (el as HTMLMeterElement).value);
    const record = async () => {
      await start.click();
      await expect(stop).toBeVisible();
      await page.waitForTimeout(demoSlowMo ? 1300 : 350);
      await stop.click();
    };
    const messages = page.locator(".message p");
    await expect(start).toBeVisible();
    await pause();
    await record();
    await expect(messages).toHaveText(["I like to practice English", "That sounds great!"]);
    await pause();
    for (const i of [0, 1]) {
      await button("Копировать").nth(i).click();
      const text = await messages.nth(i).innerText();
      await expect.poll(() => client.evaluate(({ clipboard }) => clipboard.readText())).toBe(text);
      if (demoSlowMo) {
        const input = page.locator("textarea");
        await page.evaluate(() => {
          const field = document.createElement("textarea");
          field.placeholder = "Проверка буфера обмена";
          field.style.cssText = "position:fixed;bottom:15px;left:8%;width:84%;font:20px sans-serif;padding:12px";
          document.body.append(field);
          field.focus();
        });
        await client.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.paste());
        await expect(input).toHaveValue(text);
        await pause();
        await input.evaluate(el => el.remove());
      }
    }
    await button("Новый разговор").click();
    await button("Предложить тему").click();
    const topic = page.locator(".empty p[lang=en]");
    await expect(topic).toHaveText("What made you smile today?");
    await pause();
    await button("Другой вопрос").click();
    await expect(topic).toHaveText("Where would you like to travel?");
    await pause();
    await button("Проверить микрофон").click();
    await expect.poll(level).toBeGreaterThan(0);
    const mic = page.getByLabel("Микрофон", { exact: true });
    await expect(mic.locator("option").nth(1)).toBeAttached();
    await mic.selectOption({ index: 1 });
    const selected = await mic.inputValue();
    expect(selected).toBeTruthy();
    await expect.poll(level).toBeGreaterThan(0);
    await pause(2500);
    await button("Завершить проверку").click();
    await expect.poll(level).toBe(0);
    const order = "Yesterday I buy coffee. Can I have a latte, please?";
    const simple = "Sure! What size?";
    const advanced = "Certainly. Would you prefer a single or a double shot of espresso?";
    const lesson = "Try saying: Could I have a latte, please?";
    let turns = 0, drafts = 0, fail = true;
    await page.route("**/v1/draft", route => route.fulfill({ json: ++drafts === 1 ? "Yesterday I buy" : "Yesterday I buy coffee." }));
    await page.route("**/v1/turns", async route => {
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      turns++;
      await route.fulfill({ json: { transcript: order } });
    });
    await page.route("**/v1/answer", async route => {
      const headers = route.request().headers();
      const teacher = headers["x-partner"] === "teacher";
      if (demoSlowMo) await new Promise(resolve => setTimeout(resolve, 850));
      if (fail) { fail = false; return route.fulfill({ status: 503 }); }
      await route.fulfill({ json: teacher ? lesson : headers["x-level"] === "simple" ? simple : advanced });
    });
    const partner = page.getByLabel("Собеседник");
    const difficulty = page.getByLabel("Сложность");
    await partner.selectOption("1");
    await difficulty.selectOption("simple");
    await pause();
    const draft = page.getByText(/^Черновик/);
    await start.click();
    await expect(draft).toContainText("Yesterday I buy", { timeout: 8000 });
    await pause(1100);
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(draft).toHaveCount(0);
    await expect(messages).toHaveCount(0);
    await pause();
    drafts = 0;
    await page.locator(".conversation").click();
    await page.keyboard.down("Space");
    await expect(stop).toBeVisible();
    await expect.poll(level).toBeGreaterThan(0);
    await expect(draft).toHaveText("Черновик · Yesterday I buy", { timeout: 8000 });
    await expect(draft).toHaveText("Черновик · Yesterday I buy coffee.", { timeout: 8000 });
    expect(turns).toBe(0);
    await pause();
    await page.keyboard.up("Space");
    await expect(button("Повторить")).toBeVisible();
    await expect(page.getByText(order, { exact: true })).toHaveCount(1);
    await pause();
    await button("Повторить").click();
    await expect(messages).toHaveText([order, simple]);
    expect(turns).toBe(1);
    await expect.poll(level).toBe(0);
    await expect(mic).toHaveValue(selected);
    await expect(page.locator(".buddy .label")).toContainText("Sam");
    await pause();
    await difficulty.selectOption("advanced");
    await record();
    await expect(messages).toHaveText([order, simple, order, advanced]);
    await messages.last().scrollIntoViewIfNeeded();
    await pause(2600);
    await partner.selectOption("2");
    await record();
    await expect(messages.last()).toHaveText(lesson);
    await expect(page.locator(".buddy .label").last()).toContainText("Emma");
    await messages.last().scrollIntoViewIfNeeded();
    await pause(2200);

    // Read the exact Blob attached to the download link before its URL expires.
    await page.evaluate(() => {
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        const link = this;
        (window as any).exported = fetch(link.href).then(async response =>
          ({ name: link.download, text: await response.text() }));
        HTMLAnchorElement.prototype.click = click;
        click.call(this);
      };
    });
    await button("Скачать .md").click();
    const markdown = [order, simple, order, advanced, order, lesson]
      .map((text, i) => "**" + (i % 2 === 0 ? "Вы" : i === 5 ? "Emma" : "Sam") + ":** " + text).join("\n\n");
    const saved = await page.evaluate(() => (window as any).exported);
    expect(saved).toEqual({ name: "conversation.md", text: markdown });
    if (demoSlowMo) {
      await page.evaluate(text => {
        const preview = document.createElement("pre");
        preview.style.cssText = "position:fixed;inset:10%;background:white;padding:22px;font:18px monospace;white-space:pre-wrap;border:2px solid #385847";
        preview.textContent = "conversation.md\n\n" + text;
        document.body.append(preview);
      }, saved.text);
      await pause(3500);
      await page.locator("pre").evaluate(el => el.remove());
    }
    const good = { turn: 0, quote: "Can I have a latte, please?", why: "Вежливая просьба с please." };
    const issue = { turn: 0, quote: "Yesterday I buy", fix: "Yesterday I bought", why: "После yesterday нужно прошедшее время.", word: "buy", index: 2, category: "tenses", exercise: "What did you buy yesterday?" };
    await page.route("**/v1/practice", route => {
      const { task, text } = route.request().postDataJSON();
      if (task === "exercise") return route.fulfill({ json: JSON.parse(text).attempt.includes("bought") ? "Верно, bought — прошедшая форма buy." : "Попробуйте заменить buy на bought." });
      return route.fulfill({ json: { good, errors: [issue], scores: { grammar: { ...good, score: 4 }, tenses: { ...issue, score: 2 }, vocabulary: null, coherence: null } } });
    });
    await button("Итоговый разбор").click();
    const review = page.locator("details").first();
    await review.scrollIntoViewIfNeeded();
    for (const text of [good.quote, good.why, issue.fix, issue.why, "Грамматика · 4/5", "Согласованность времён · 2/5", "Словарный запас · Недостаточно данных", "Связность речи · Недостаточно данных"])
      await expect(review).toContainText(text);
    await pause(5000);
    await page.getByText("Упражнение", { exact: true }).click();
    await expect(review).toContainText(issue.exercise);
    const answer = page.getByLabel("Ваш ответ");
    await answer.fill("I buy coffee yesterday.");
    await button("Проверить попытку").click();
    await page.getByText("Попробуйте заменить", { exact: false }).scrollIntoViewIfNeeded();
    await pause(2800);
    await answer.fill("I bought coffee yesterday.");
    await button("Проверить попытку").click();
    await expect(review).toContainText("Верно, bought");
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await pause(3500);
  } finally {
    await closeBuddy(app, "SD-practice");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});
