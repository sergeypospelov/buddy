// Shared E2E helpers: a real Go service (e2e build tag, fake AI) and a real
// Electron window with a fake microphone. The fake microphone keeps every
// scenario independent of an API key and of the physical device.
import {
  _electron as electron,
  expect,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

export const root = resolve(import.meta.dirname, "..");
const webDir = join(root, "desktop", "out");
const electronDir = join(root, "desktop", "node_modules", "electron");
const wav = join(import.meta.dirname, "fixtures", "speech.wav");
const origin = "http://127.0.0.1:8080";
const demoSlowMo = process.env.BUDDY_E2E_DEMO === "1" ? 150 : 0;
const videoDir = process.env.BUDDY_E2E_VIDEO_DIR;

export async function demoPause(): Promise<void> {
  if (demoSlowMo) {
    await new Promise((resolvePause) => setTimeout(resolvePause, demoSlowMo));
  }
}

export async function closeBuddy(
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

export function electronExecutable(): string {
  return process.platform === "darwin"
    ? join(electronDir, "dist", "Electron.app", "Contents", "MacOS", "Electron")
    : join(electronDir, "dist", "electron");
}

export async function portIsFree(): Promise<boolean> {
  return new Promise((resolveFree) => {
    const socket = createConnection({ host: "127.0.0.1", port: 8080 });
    socket.once("connect", () => {
      socket.destroy();
      resolveFree(false);
    });
    socket.once("error", () => resolveFree(true));
  });
}

export async function waitForHealth(): Promise<void> {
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

export async function stopProcess(child: ChildProcess | undefined): Promise<void> {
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

export async function startGo(scratch: string): Promise<ChildProcess> {
  if (!(await portIsFree())) throw new Error("127.0.0.1:8080 is already in use");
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

export async function launchBuddy(userDataDir: string): Promise<ElectronApplication> {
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
  expect(args, "Electron must run with sandbox enabled").toContain("--enable-sandbox");
  expect(args.join(" ")).not.toMatch(/--(?:no|disable)-sandbox/);
  await demoPause();
  return app;
}

/** Records one voice turn with Space and waits for the successful response. */
export async function sendVoiceTurn(page: Page) {
  await page.locator(".conversation").click();
  const response = page.waitForResponse(
    (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
  );
  await page.keyboard.down("Space");
  await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
  await page.keyboard.up("Space");
  return response;
}

/** Records one practice answer with Space and waits for its response. */
export async function sendPracticeTurn(page: Page) {
  await page.locator(".practice h2").click();
  const response = page.waitForResponse(
    (value) => value.url().endsWith("/v1/practice/attempt") && value.status() === 200,
  );
  await page.keyboard.down("Space");
  await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
  await page.keyboard.up("Space");
  return response;
}

export async function readClipboard(app: ElectronApplication): Promise<string> {
  return app.evaluate(({ clipboard }) => clipboard.readText());
}

export async function useDownloads(app: ElectronApplication, scratch: string): Promise<string> {
  const dir = join(scratch, "Downloads");
  await mkdir(dir, { recursive: true });
  await app.evaluate(({ app: electronApp }, path) => electronApp.setPath("downloads", path), dir);
  return dir;
}

export function optionsOf(response: { headerValue(name: string): Promise<string | null> }) {
  return response.headerValue("x-e2e-options");
}

/** Runs `body` against a fresh Go service and Electron window, then cleans up. */
export async function withBuddy(
  scenarioIds: string,
  env: Record<string, string>,
  body: (page: Page, app: ElectronApplication, scratch: string) => Promise<void>,
): Promise<void> {
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");
    await body(page, app, scratch);
    await demoPause();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await closeBuddy(app, scenarioIds);
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
}
