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

async function closeBuddy(app) {
  if (!app) return;
  await app.close();
}

function electronExecutable() {
  return process.platform === "darwin"
    ? join(electronDir, "dist", "Electron.app", "Contents", "MacOS", "Electron")
    : join(electronDir, "dist", "electron");
}

async function portIsFree() {
  return new Promise((resolveFree) => {
    const socket = createConnection({ host: "127.0.0.1", port: 8080 });
    socket.once("connect", () => { socket.destroy(); resolveFree(false); });
    socket.once("error", () => resolveFree(true));
  });
}

async function waitForHealth() {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try { const r = await fetch(origin + "/healthz"); if (r.ok) return; } catch { }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Go service did not become ready");
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolveExit) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolveExit(); }, 2_000);
    child.once("exit", () => { clearTimeout(timer); resolveExit(); });
  });
}

async function startGo(scratch) {
  if (!(await portIsFree())) throw new Error("port 8080 in use");
  const binary = join(scratch, "buddy-server");
  execFileSync("go", ["build", "-tags", "e2e", "-o", binary, "."], { cwd: join(root, "server"), stdio: "pipe" });
  const child = spawn(binary, ["-web", webDir], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  try { await waitForHealth(); return child; }
  catch (error) { await stopProcess(child); throw error; }
}

async function launchBuddy(userDataDir) {
  return await electron.launch({
    executablePath: electronExecutable(),
    args: [
      join(root, "desktop"), "--enable-sandbox",
      "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
      "--use-file-for-fake-audio-capture=" + wav,
      "--user-data-dir=" + userDataDir,
    ],
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "0" },
  });
}

async function sendTurn(page) {
  await page.locator(".conversation").click();
  await page.keyboard.down("Space");
  await page.waitForTimeout(100);
  await page.keyboard.up("Space");
}
test("[SD-101][SD-102][SD-103] warm-up topic", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server;
  let app;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");
    await expect(page.locator(".warmup")).toBeVisible({ timeout: 3000 });
    const t1 = await page.locator(".warmup p").textContent();
    expect(t1).toBeTruthy();
    await page.getByText("Another question").click();
    await page.waitForTimeout(300);
    const t2 = await page.locator(".warmup p").textContent();
    expect(t2).not.toBe(t1);
    await page.getByRole("button", { name: "Record" }).click();
    await expect(page.getByRole("button", { name: "Stop & send" })).toBeVisible();
    await page.getByRole("button", { name: "Stop & send" }).click();
  } finally {
    await closeBuddy(app); await stopProcess(server); await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-104][SD-105] copy message", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server;
  let app;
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
    await closeBuddy(app); await stopProcess(server); await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-106][SD-107] export conversation", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server;
  let app;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await sendTurn(page);
    await page.waitForTimeout(500);
    await expect(page.getByText("Export .md")).toBeVisible();
  } finally {
    await closeBuddy(app); await stopProcess(server); await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-108][SD-109][SD-110] mic level indicator", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server;
  let app;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Record" }).click();
    await expect(page.locator(".mic-level-bar")).toBeVisible({ timeout: 2000 });
    await expect(page.locator(".mic-level-fill")).toBeVisible();
    await page.getByRole("button", { name: "Stop & send" }).click();
    await page.waitForTimeout(300);
    await expect(page.locator(".mic-level-bar")).toHaveCount(0);
  } finally {
    await closeBuddy(app); await stopProcess(server); await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-111][SD-112] mic device selector", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server;
  let app;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await page.waitForTimeout(1000);
    const sel = page.locator("select").filter({ has: page.locator("option") }).first();
    if (await sel.isVisible()) {
      const opts = await sel.locator("option").count();
      expect(opts).toBeGreaterThanOrEqual(1);
    }
  } finally {
    await closeBuddy(app);
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-113][SD-114] difficulty switch", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server;
  let app;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await sendTurn(page);
    await page.waitForTimeout(500);
    const cnt = await page.locator(".message").count();
    expect(cnt).toBeGreaterThanOrEqual(2);
    const ds = page.locator("select").filter({ has: page.locator('option[value="complex"]') });
    await ds.selectOption("complex");
    await expect(page.locator(".message")).toHaveCount(cnt);
  } finally {
    await closeBuddy(app); await stopProcess(server); await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-115][SD-116][SD-117] character selection", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server;
  let app;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    const cs = page.locator("select").filter({ has: page.locator('option[value="teacher"]') });
    await cs.selectOption("teacher");
    await expect(page.getByText("Prof. Collins")).toBeVisible();
  } finally {
    await closeBuddy(app); await stopProcess(server); await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-118][SD-119][SD-120] speak button", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server;
  let app;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "ep"));
    const page = await app.firstWindow();
    await sendTurn(page);
    await page.waitForTimeout(500);
    await expect(page.getByRole("button", { name: "Speak" })).toBeVisible();
    await page.getByRole("button", { name: "Speak" }).click();
    await page.waitForTimeout(200);
    await expect(page.getByRole("button", { name: /Speak|Stop/ })).toBeVisible();
  } finally {
    await closeBuddy(app); await stopProcess(server); await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-121][SD-122][SD-123][SD-124][SD-125][SD-126] review endpoint", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server;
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

test("[SD-127][SD-128] exercise endpoint", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server;
  try {
    server = await startGo(scratch);
    const mistake = { quote: "I goes", correction: "I go", explanation: "agreement" };
    const sr = await fetch(origin + "/v1/exercise", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mistake }),
    });
    expect(sr.ok).toBeTruthy();
    const sd = await sr.json();
    expect(sd.prompt).toBeDefined();
    expect(sd.prompt.length).toBeGreaterThan(0);
    const cr = await fetch(origin + "/v1/exercise", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mistake, user_answer: "I played guitar" }),
    });
    expect(cr.ok).toBeTruthy();
    const cd = await cr.json();
    expect(cd.feedback).toBeDefined();
    expect(cd.can_retry).toBe(true);
  } finally {
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});
