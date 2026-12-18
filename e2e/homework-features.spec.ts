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
      /* Starting up. */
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

async function startGo(
  scratch: string,
  extraEnv: Record<string, string> = {},
): Promise<ChildProcess> {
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
    env: { ...process.env, ...extraEnv },
  });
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
  return app;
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

async function recordTurnWithButton(page: Page) {
  await page.getByRole("button", { name: "Записать" }).click();
  await expect(
    page.getByRole("button", { name: "Остановить и отправить" }),
  ).toBeVisible();
  const response = page.waitForResponse(
    (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
  );
  await page.getByRole("button", { name: "Остановить и отправить" }).click();
  return response;
}

test("[FT-001][FT-002][FT-003] suggests changing warmup topics and allows own topic", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-ft-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await page.getByRole("button", { name: "Предложить тему" }).click();
    const topic = page.getByTestId("warmup-topic");
    await expect(topic).toBeVisible();
    const firstTopic = (await topic.innerText()).trim();
    expect(firstTopic.length).toBeGreaterThan(5);

    await page.getByRole("button", { name: "Другой вопрос" }).click();
    const secondTopic = (await topic.innerText()).trim();
    expect(secondTopic.length).toBeGreaterThan(5);
    expect(secondTopic).not.toBe(firstTopic);

    await recordTurnWithButton(page);
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.getByText("That sounds great!")).toBeVisible();
  } finally {
    await closeBuddy(app, "FT-001-FT-002-FT-003");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[CM-001][CM-002] copies only selected message text for Buddy and user", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-cm-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await recordTurnWithButton(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();

    await page.getByRole("button", { name: "Копировать реплику 2" }).click();
    const copiedBuddy = await app.evaluate(({ clipboard }) =>
      clipboard.readText(),
    );
    expect(copiedBuddy).toBe("That sounds great!");

    await page.getByRole("button", { name: "Копировать реплику 1" }).click();
    const copiedUser = await app.evaluate(({ clipboard }) =>
      clipboard.readText(),
    );
    expect(copiedUser).toBe("I like to practice English");
  } finally {
    await closeBuddy(app, "CM-001-CM-002");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[EX-001] exports the current conversation as a markdown file", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-ex-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await recordTurnWithButton(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const savedPath = join(scratch, "exported.md");
    const downloadResult = app.evaluate(
      ({ session }, targetPath) =>
        new Promise<{ filename: string; state: string }>((resolveDownload, rejectDownload) => {
          const timer = setTimeout(
            () => rejectDownload(new Error("Electron did not trigger will-download")),
            8_000,
          );
          session.defaultSession.once("will-download", (_event, item) => {
            const filename = item.getFilename();
            item.setSavePath(targetPath);
            item.once("done", (_doneEvent, state) => {
              clearTimeout(timer);
              resolveDownload({ filename, state });
            });
          });
        }),
      savedPath,
    );
    await page.getByRole("button", { name: "Экспорт .md" }).click();
    const download = await downloadResult;
    expect(download.filename).toBe("buddy-conversation.md");
    expect(download.state).toBe("completed");
    const content = await readFile(savedPath, "utf8");
    expect(content).toContain("Вы");
    expect(content).toContain("I like to practice English");
    expect(content).toContain("Sam");
    expect(content).toContain("That sounds great!");
    expect(content.indexOf("I like to practice English")).toBeLessThan(
      content.indexOf("That sounds great!"),
    );
  } finally {
    await closeBuddy(app, "EX-001");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[DL-001][DL-002] switches difficulty without clearing history and varies reply", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-dl-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    const simpleResponse = await recordTurnWithButton(page);
    expect(await simpleResponse.headerValue("x-e2e-difficulty")).toBe("simple");
    await expect(page.getByText("That sounds great!")).toBeVisible();

    await page.getByRole("button", { name: "Сложная" }).click();
    await expect(page.getByText("I like to practice English")).toHaveCount(1);
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const advancedResponse = await recordTurnWithButton(page);
    expect(await advancedResponse.headerValue("x-e2e-difficulty")).toBe(
      "advanced",
    );
    expect(await advancedResponse.headerValue("x-e2e-history")).toBe(
      JSON.stringify([
        { role: "user", text: "I like to practice English" },
        { role: "buddy", text: "That sounds great!" },
      ]),
    );
    await expect(
      page.getByText(
        "That sounds remarkably rewarding — cultivating a daily speaking habit truly accelerates fluency.",
      ),
    ).toBeVisible();
  } finally {
    await closeBuddy(app, "DL-001-DL-002");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[PS-001][PS-002] switches persona with avatar and distinct role reply", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-ps-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch, {
      BUDDY_E2E_TRANSCRIPT: "Let's practise ordering coffee",
    });
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    const teacherResp = await recordTurnWithButton(page);
    expect(await teacherResp.headerValue("x-e2e-persona")).toBe("teacher");
    await expect(
      page.getByText(
        "Great phrase! Let's practice ordering coffee step by step — how would you greet the barista?",
      ),
    ).toBeVisible();
    await expect(
      page.locator(".message.buddy .label img[alt='Sam']"),
    ).toBeVisible();

    await page.getByRole("button", { name: /Mia · Бариста/ }).click();
    const baristaResp = await recordTurnWithButton(page);
    expect(await baristaResp.headerValue("x-e2e-persona")).toBe("barista");
    await expect(
      page.getByText(
        "Welcome in! What kind of coffee would you like to order today?",
      ),
    ).toBeVisible();
    await expect(
      page.locator(".message.buddy .label img[alt='Mia']"),
    ).toBeVisible();
  } finally {
    await closeBuddy(app, "PS-001-PS-002");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[RV-001][CR-001] shows review without invented errors and marks insufficient criteria", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-rv1-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await recordTurnWithButton(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();

    await page.getByRole("button", { name: "Итоговый разбор" }).click();
    const review = page.getByRole("region", { name: "Итоговый разбор" });
    await expect(review).toBeVisible();
    await expect(review.getByText("Удачная фраза")).toBeVisible();
    await expect(review.getByText("Ошибок не найдено.")).toBeVisible();
    await expect(review.getByText("Грамматика")).toBeVisible();
    await expect(review.getByText("Согласованность времён")).toBeVisible();
    await expect(review.getByText("Словарный запас")).toBeVisible();
    await expect(review.getByText("Связность речи")).toBeVisible();
    await expect(
      review.locator(".criterion-badge", { hasText: "Недостаточно данных" }),
    ).toHaveCount(2);
  } finally {
    await closeBuddy(app, "RV-001-CR-001");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[RV-002][CR-002] shows grammar issue with correction and scores all four criteria", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-rv2-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch, {
      BUDDY_E2E_TRANSCRIPT: "I go to the cafe yesterday",
      BUDDY_E2E_REVIEW_WITH_ISSUE: "1",
    });
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await recordTurnWithButton(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await recordTurnWithButton(page);
    await expect(page.locator(".message.user")).toHaveCount(2);

    await page.getByRole("button", { name: "Итоговый разбор" }).click();
    const review = page.getByRole("region", { name: "Итоговый разбор" });
    await expect(review).toBeVisible();
    await expect(review.getByText("I went to the café yesterday.")).toBeVisible();
    await expect(review.getByText("Недостаточно данных")).toHaveCount(0);
    await expect(review.locator(".criterion-card")).toHaveCount(4);
    await expect(review.locator(".criterion-badge")).toHaveCount(4);
  } finally {
    await closeBuddy(app, "RV-002-CR-002");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[TE-001][TE-002] launches targeted exercise from issue and allows retry", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-te-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch, {
      BUDDY_E2E_TRANSCRIPT: "I go to the cafe yesterday",
      BUDDY_E2E_REVIEW_WITH_ISSUE: "1",
    });
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await recordTurnWithButton(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await page.getByRole("button", { name: "Итоговый разбор" }).click();
    const review = page.getByRole("region", { name: "Итоговый разбор" });
    await review.getByRole("button", { name: "Потренировать" }).click();

    const exercise = page.getByRole("region", { name: "Упражнение по замечанию" });
    await expect(exercise).toBeVisible();
    await expect(exercise.locator("blockquote")).toContainText(/yesterday/i);

    await exercise.getByLabel("Ваш ответ на английском").fill("Yesterday I go to the park.");
    await exercise.getByRole("button", { name: "Проверить ответ" }).click();
    await expect(exercise.getByRole("status")).toContainText("прошедшего времени");

    await exercise.getByRole("button", { name: "Попробовать ещё раз" }).click();
    await expect(exercise.locator("blockquote")).toContainText(/yesterday/i);
    await exercise.getByLabel("Ваш ответ на английском").fill("Yesterday I went to the park.");
    await exercise.getByRole("button", { name: "Проверить ответ" }).click();
    await expect(exercise.getByRole("status")).toContainText("Отлично");
  } finally {
    await closeBuddy(app, "TE-001-TE-002");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});
