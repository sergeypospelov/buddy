import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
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

async function closeBuddy(app: ElectronApplication | undefined): Promise<void> {
  if (!app) return;
  await app.close();
}

function electronExecutable(): string {
  return process.platform === "darwin"
    ? join(electronDir, "dist", "Electron.app", "Contents", "MacOS", "Electron")
    : join(electronDir, "dist", "electron");
}

async function portIsFree(): Promise<boolean> {
  return new Promise((resolveFree) => {
    const socket = createConnection({ host: "127.0.0.1", port: 8080 });
    socket.once("connect", () => { socket.destroy(); resolveFree(false); });
    socket.once("error", () => resolveFree(true));
  });
}

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try { const response = await fetch(origin + "/healthz"); if (response.ok) return; } catch { /* */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Go service did not become ready");
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolveExit(); }, 2_000);
    child.once("exit", () => { clearTimeout(timer); resolveExit(); });
  });
}

async function startGo(scratch: string): Promise<ChildProcess> {
  if (!(await portIsFree())) throw new Error("port 8080 in use");
  const binary = join(scratch, "buddy-server");
  execFileSync("go", ["build", "-tags", "e2e", "-o", binary, "."], { cwd: join(root, "server"), stdio: "pipe" });
  const child = spawn(binary, ["-web", webDir], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  try { await waitForHealth(); return child; }
  catch (error) { await stopProcess(child); throw error; }
}

async function launchBuddy(userDataDir: string): Promise<ElectronApplication> {
  return await electron.launch({
    executablePath: electronExecutable(),
async function sendTurn(page: Awaited<ReturnType<typeof electron.launch>> extends ElectronApplication ? import("@playwright/test").Page : never): Promise<void> {
  await page.locator(".conversation").click();
  await page.keyboard.down("Space");
  await page.waitForTimeout(100);
  await page.keyboard.up("Space");
}

function cleanup(scratch: string, app?: ElectronApplication, server?: ChildProcess): () => Promise<void> {
  return async () => {
    await closeBuddy(app);
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  };
}

// Wave 1: warm-up, copy, export

test("[SD-1][SD-2][SD-3] warm-up topic", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");
    await expect(page.locator(".warmup")).toBeVisible({ timeout: 3000 });
    const topic1 = await page.locator(".warmup p").textContent();
    expect(topic1).toBeTruthy();
    await page.getByText("Another question").click();
    await page.waitForTimeout(300);
    const topic2 = await page.locator(".warmup p").textContent();
    expect(topic2).not.toBe(topic1);
    // Start recording ignoring the topic
    await page.getByRole("button", { name: "Record" }).click();
    await expect(page.getByRole("button", { name: "Stop & send" })).toBeVisible();
    await page.getByRole("button", { name: "Stop & send" }).click();
  } finally {
    await cleanup(scratch, app, server)();
  }
});

test("[SD-4][SD-5] copy message", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await sendTurn(page);
    await page.waitForTimeout(500);
    await expect(page.getByRole("button", { name: "Copy" })).toHaveCount(2);
    await page.getByRole("button", { name: "Copy" }).first().click();
    await expect(page.getByText("Copied")).toBeVisible();
  } finally {
    await cleanup(scratch, app, server)();
  }
});

test("[SD-6][SD-7] export conversation", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await sendTurn(page);
    await page.waitForTimeout(500);
    await expect(page.getByText("Export .md")).toBeVisible();
  } finally {
    await cleanup(scratch, app, server)();
  }
});

// Wave 2: mic level, mic device

test("[SD-8][SD-9][SD-10] mic level indicator", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Record" }).click();
    await expect(page.locator(".mic-level-bar")).toBeVisible({ timeout: 2000 });
    await expect(page.locator(".mic-level-fill")).toBeVisible();
test("[SD-11][SD-12] mic device selector", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await page.waitForTimeout(1000);
    const sel = page.locator('select').filter({ has: page.locator('option') }).first();
    if (await sel.isVisible()) {
      const opts = await sel.locator('option').count();
      expect(opts).toBeGreaterThanOrEqual(1);
    }
  } finally {
    await cleanup(scratch, app, server)();
  }
});

// Wave 3: difficulty, character, tts

test("[SD-13][SD-14] difficulty switch", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await sendTurn(page);
    await page.waitForTimeout(500);
    const cnt = await page.locator(".message").count();
    expect(cnt).toBeGreaterThanOrEqual(2);
    const diffSel = page.locator('select').filter({ has: page.locator('option[value="complex"]') });
    await diffSel.selectOption("complex");
    await expect(page.locator(".message")).toHaveCount(cnt);
  } finally {
    await cleanup(scratch, app, server)();
  }
});

test("[SD-15][SD-16][SD-17] character selection", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    const charSel = page.locator('select').filter({ has: page.locator('option[value="teacher"]') });
    await charSel.selectOption("teacher");
    await expect(page.getByText("Prof. Collins")).toBeVisible();
  } finally {
    await cleanup(scratch, app, server)();
  }
});

test("[SD-18][SD-19][SD-20] speak button", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await sendTurn(page);
    await page.waitForTimeout(500);
    await expect(page.getByRole("button", { name: "Speak" })).toBeVisible();
    await page.getByRole("button", { name: "Speak" }).click();
    await page.waitForTimeout(200);
    // Either Stop or Speak could be visible due to async speech synth
    await expect(page.getByRole("button", { name: /Speak|Stop/ })).toBeVisible();
  } finally {
    await cleanup(scratch, app, server)();
  }
});

// Wave 4: review, scores, exercise

test("[SD-21][SD-22][SD-23][SD-24][SD-25][SD-26] review endpoint", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  try {
    server = await startGo(scratch);
    const resp = await fetch(origin + "/v1/review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [
        { role: "user", text: "I like English" },
        { role: "buddy", text: "Great!" },
      ]}),
    });
    expect(resp.ok).toBeTruthy();
    const data = await resp.json();
    expect(data.good_phrases).toBeDefined();
    expect(data.good_phrases.length).toBeGreaterThanOrEqual(1);
    expect(data.mistakes).toBeDefined();
    expect(data.scores.grammar).toBeDefined();
    expect(data.scores.tenses).toBeDefined();
    expect(data.scores.vocabulary).toBeDefined();
    expect(data.scores.coherence).toBeDefined();
  } finally {
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-27][SD-28] exercise endpoint", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  try {
    server = await startGo(scratch);
    const mistake = { quote: "I goes", correction: "I go", explanation: "agreement" };
    const startResp = await fetch(origin + "/v1/exercise", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mistake }),
    });
    expect(startResp.ok).toBeTruthy();
    const startData = await startResp.json();
    expect(startData.prompt).toBeDefined();
    expect(startData.prompt.length).toBeGreaterThan(0);
    const checkResp = await fetch(origin + "/v1/exercise", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mistake, user_answer: "I played guitar" }),
    });
    expect(checkResp.ok).toBeTruthy();
    const checkData = await checkResp.json();
    expect(checkData.feedback).toBeDefined();
    expect(checkData.can_retry).toBe(true);
  } finally {
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});
    await page.getByRole("button", { name: "Stop & send" }).click();
    await page.waitForTimeout(300);
    await expect(page.locator(".mic-level-bar")).toHaveCount(0);
  } finally {
    await cleanup(scratch, app, server)();
  }
});
    args: [
      join(root, "desktop"), "--enable-sandbox",
      "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
      "--use-file-for-fake-audio-capture=" + wav,
      "--user-data-dir=" + userDataDir,
    ],
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "0" },
  });
}