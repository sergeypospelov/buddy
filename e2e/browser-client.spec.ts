import {
  chromium,
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { request as httpRequest } from "node:http";
import { createServer as createHTTPServer } from "node:http";
import { createServer as createHTTPSServer, request as httpsRequest } from "node:https";
import { createConnection } from "node:net";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import electronAuth from "../desktop/dist/electron-auth.js";

const { electronCallbackRequestBody, signInWithSystemBrowser } = electronAuth;

const root = resolve(import.meta.dirname, "..");
const webDir = join(root, "desktop", "out");
const fakeAudio = join(import.meta.dirname, "fixtures", "speech-loop.wav");
const backendHTTP = "http://127.0.0.1:8080";
let browser: Browser;
const serverLogs = new WeakMap<ChildProcess, string>();

test.beforeAll(async () => {
  browser = await chromium.launch({
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `--use-file-for-fake-audio-capture=${fakeAudio}`,
      "--host-resolver-rules=MAP buddy.test 127.0.0.1",
    ],
  });
});

test.afterAll(async () => {
  await browser?.close();
});

async function portIsFree(): Promise<boolean> {
  return new Promise((resolveFree) => {
    const socket = createConnection({ host: "127.0.0.1", port: 8080 });
    socket.once("connect", () => { socket.destroy(); resolveFree(false); });
    socket.once("error", () => resolveFree(true));
  });
}

async function startGo(scratch: string, origin: string, extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
  if (!(await portIsFree())) throw new Error("127.0.0.1:8080 is already in use");
  const binary = process.env.BUDDY_E2E_SERVER;
  if (!binary) throw new Error("BUDDY_E2E_SERVER must point to the e2e-tagged Go server");
  const child = spawn(binary, ["-web", webDir], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GROQ_API_KEY: "",
      ELEVENLABS_API_KEY: "",
      BUDDY_E2E_AUTH: "0",
      BUDDY_E2E_NO_AI: "0",
      BUDDY_E2E_EMPTY_TRANSCRIPT: "0",
      BUDDY_E2E_REPLY_FAILURE: "0",
      BUDDY_E2E_REPLY_FAILURE_FIRST: "0",
      BUDDY_E2E_RETRY_SECOND: "0",
      ...extraEnv,
      BUDDY_E2E_PUBLIC_ORIGIN: origin,
    },
  });
  serverLogs.set(child, "");
  const capture = (chunk: Buffer) => serverLogs.set(child, `${serverLogs.get(child) ?? ""}${chunk.toString("utf8")}`);
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${backendHTTP}/healthz`)).ok) return child;
    } catch { /* Wait for the Go test server. */ }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  await stopProcess(child);
  throw new Error("Go e2e server did not become ready within 8 seconds");
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolveExit(); }, 2_000);
    child.once("exit", () => { clearTimeout(timer); resolveExit(); });
  });
}

async function startLocalHTTPSProxy(scratch: string): Promise<{ origin: string; requests: { method: string; path: string; body: Buffer }[]; close: () => Promise<void> }> {
  const keyPath = join(scratch, "test-key.pem");
  const certificatePath = join(scratch, "test-certificate.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath,
    "-out", certificatePath, "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1",
  ], { stdio: "ignore" });
  const requests: { method: string; path: string; body: Buffer }[] = [];
  const proxy = createHTTPSServer({ key: await readFile(keyPath), cert: await readFile(certificatePath) }, (incoming, outgoing) => {
    const bodyChunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => bodyChunks.push(Buffer.from(chunk)));
    incoming.on("end", () => requests.push({ method: incoming.method ?? "GET", path: new URL(incoming.url ?? "/", "https://buddy.test").pathname, body: Buffer.concat(bodyChunks) }));
    const upstream = httpRequest({
      hostname: "127.0.0.1", port: 8080, path: incoming.url, method: incoming.method,
      headers: { ...incoming.headers, host: "127.0.0.1:8080" },
    }, (response) => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(upstream);
  });
  await new Promise<void>((resolveReady, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => resolveReady());
  });
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("local HTTPS proxy did not bind a TCP port");
  return {
    origin: `https://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolveClosed, reject) => proxy.close((error) => error ? reject(error) : resolveClosed())),
  };
}

async function startLocalHTTPProxy(): Promise<{ origin: string; close: () => Promise<void> }> {
  const proxy = createHTTPServer((incoming, outgoing) => {
    const upstream = httpRequest({
      hostname: "127.0.0.1", port: 8080, path: incoming.url, method: incoming.method,
      headers: { ...incoming.headers, host: "127.0.0.1:8080" },
    }, (response) => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(upstream);
  });
  await new Promise<void>((resolveReady, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => resolveReady());
  });
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("local HTTP proxy did not bind a TCP port");
  return {
    origin: `http://buddy.test:${address.port}`,
    close: () => new Promise<void>((resolveClosed, reject) => proxy.close((error) => error ? reject(error) : resolveClosed())),
  };
}

function requestHTTPS(url: string, method = "GET", body?: string, headers: Record<string, string> = {}): Promise<{ status: number; location: string; cookies: string[]; body: string }> {
  return new Promise((resolveResponse, reject) => {
    const request = httpsRequest(new URL(url), {
      method,
      rejectUnauthorized: false,
      headers: body ? { ...headers, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) } : headers,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolveResponse({
        status: response.statusCode ?? 0,
        location: response.headers.location ?? "",
        cookies: response.headers["set-cookie"] ?? [],
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

function visitLoopbackCallback(url: string): Promise<number> {
  return new Promise((resolveStatus, reject) => {
    const request = httpRequest(new URL(url), (response) => {
      response.resume();
      response.on("end", () => resolveStatus(response.statusCode ?? 0));
    });
    request.on("error", reject);
    request.end();
  });
}

async function openContext(origin: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ["microphone"] });
  const page = await context.newPage();
  await page.goto(origin);
  await expect(page).toHaveTitle("Buddy");
  return { context, page };
}

async function readDirectoryContents(directory: string): Promise<string> {
  const contents: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) contents.push(await readDirectoryContents(path));
    else contents.push((await readFile(path)).toString("utf8"));
  }
  return contents.join("\n");
}

async function installPermissionFakeMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    type TestWindow = Window & {
      __buddyMicPermission?: "denied" | "granted";
      __buddyMicRequests?: number;
      __buddyGrantMic?: () => void;
      __buddyWorkerStarts?: number;
    };
    const state = window as TestWindow;
    state.__buddyMicPermission = "denied";
    state.__buddyMicRequests = 0;
    state.__buddyWorkerStarts = 0;
    state.__buddyGrantMic = () => { state.__buddyMicPermission = "granted"; };
    const mediaDevices = navigator.mediaDevices;
    const nativeGetUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);
    const originalWorker = window.Worker;
    class TrackedWorker extends originalWorker {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        state.__buddyWorkerStarts = (state.__buddyWorkerStarts ?? 0) + 1;
        super(...args);
      }
    }
    Object.defineProperty(window, "Worker", { configurable: true, value: TrackedWorker });
    const proxy = new Proxy(mediaDevices, {
      get(target, property) {
        if (property === "getUserMedia") return async (constraints: MediaStreamConstraints) => {
          state.__buddyMicRequests = (state.__buddyMicRequests ?? 0) + 1;
          if (state.__buddyMicPermission !== "granted") throw new DOMException("Permission denied", "NotAllowedError");
          return nativeGetUserMedia(constraints);
        };
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: proxy });
  });
  await page.reload();
  await expect(page).toHaveTitle("Buddy");
}

async function installLocalMicrophone(page: Page, deviceId: string, label: string): Promise<void> {
  await page.addInitScript((device) => {
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices) return;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: new Proxy(mediaDevices, {
        get(target, property) {
          if (property === "enumerateDevices") return async () => [{
            deviceId: device.id,
            groupId: "local-test-device",
            kind: "audioinput",
            label: device.label,
            toJSON: () => ({ deviceId: device.id, groupId: "local-test-device", kind: "audioinput", label: device.label }),
          } as MediaDeviceInfo];
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    });
  }, { id: deviceId, label });
  await page.reload();
  await page.getByRole("button", { name: "Настроить микрофон" }).click();
  await expect(page.getByLabel("Выбранный микрофон")).toHaveValue(deviceId);
}

test("[WEB-001][WEB-002][WEB-004][WEB-005] HTTPS browser sends one original recording to /v1/turns after permission and can retry a denial", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-browser-e2e-"));
  let server: ChildProcess | undefined;
  let proxy: Awaited<ReturnType<typeof startLocalHTTPSProxy>> | undefined;
  let context: BrowserContext | undefined;
  try {
    proxy = await startLocalHTTPSProxy(scratch);
    server = await startGo(scratch, proxy.origin);
    const opened = await openContext(proxy.origin);
    context = opened.context;
    const { page } = opened;
    await installPermissionFakeMicrophone(page);
    expect(await page.evaluate(() => window.isSecureContext)).toBe(true);
    expect(await page.evaluate(() => typeof (window as Window & { process?: unknown }).process)).toBe("undefined");

    const endpoints: string[] = [];
    let turnCount = 0;
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (["/v1/turns", "/v1/replies"].includes(path)) endpoints.push(path);
      if (path === "/v1/turns") {
        turnCount += 1;
      }
    });

    expect(await page.evaluate(() => (window as Window & { __buddyMicRequests?: number }).__buddyMicRequests)).toBe(0);
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByText(/В настройках сайта разрешите доступ к микрофону/)).toBeVisible();
    expect(await page.evaluate(() => (window as Window & { __buddyMicRequests?: number }).__buddyMicRequests)).toBe(1);
    await expect(page.locator(".message")).toHaveCount(0);
    expect(endpoints).toEqual([]);

    await page.evaluate(() => (window as Window & { __buddyGrantMic?: () => void }).__buddyGrantMic?.());
    await context.grantPermissions(["microphone"], { origin: proxy.origin });
    await page.getByRole("button", { name: "Повторить после разрешения" }).click();
    const stop = page.getByRole("button", { name: "Остановить и отправить" });
    await expect(stop).toBeVisible();
    expect(await page.evaluate(() => (window as Window & { __buddyWorkerStarts?: number }).__buddyWorkerStarts)).toBe(0);
    await page.waitForTimeout(500);
    const turnResponse = page.waitForResponse((response) => new URL(response.url()).pathname === "/v1/turns");
    await stop.click();
    const response = await turnResponse;
    expect(response.status()).toBe(200);
    await expect(page.locator(".message.user").getByText("I like to practice English", { exact: true })).toBeVisible();
    await expect(page.locator(".message.buddy").getByText("That sounds great!", { exact: true })).toBeVisible();
    expect(turnCount).toBe(1);
    expect(endpoints).toEqual(["/v1/turns"]);
    const turnBodies = proxy.requests.filter((request) => request.method === "POST" && request.path === "/v1/turns").map((request) => request.body.toString("latin1"));
    expect(turnBodies[0]).toContain('name="audio"; filename="recording.webm"');
    expect(turnBodies[0]).toContain('name="history"\r\n\r\n[]');
    expect(turnBodies[0]).not.toContain("I like to practice English");

    await page.getByRole("button", { name: "Записать" }).click();
    await expect(stop).toBeVisible();
    await page.waitForTimeout(500);
    const secondTurnResponse = page.waitForResponse((result) => new URL(result.url()).pathname === "/v1/turns");
    await stop.click();
    expect((await secondTurnResponse).status()).toBe(200);
    await expect(page.locator(".message.user")).toHaveCount(2);
    await expect(page.locator(".message.buddy")).toHaveCount(2);
    expect(turnCount).toBe(2);
    expect(endpoints).toEqual(["/v1/turns", "/v1/turns"]);
    const allTurnBodies = proxy.requests.filter((request) => request.method === "POST" && request.path === "/v1/turns").map((request) => request.body.toString("latin1"));
    expect(allTurnBodies[1]).toContain('name="history"\r\n\r\n[{"role":"user","text":"I like to practice English"},{"role":"buddy","text":"That sounds great!"}]');
    expect(page.url()).toContain(proxy.origin);
  } finally {
    await context?.close();
    await proxy?.close();
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[ACCT-002] Invalid OIDC callback state does not establish a browser session", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-browser-e2e-"));
  let server: ChildProcess | undefined;
  let proxy: Awaited<ReturnType<typeof startLocalHTTPSProxy>> | undefined;
  let context: BrowserContext | undefined;
  try {
    proxy = await startLocalHTTPSProxy(scratch);
    server = await startGo(scratch, proxy.origin, { BUDDY_E2E_AUTH: "1" });
    const opened = await openContext(proxy.origin);
    context = opened.context;
    const response = await opened.page.goto(`${proxy.origin}/v1/auth/callback?state=invalid-state&code=fake-code`);
    expect(response?.status()).toBe(401);
    expect(await opened.page.evaluate(async () => (await fetch("/v1/account", { credentials: "same-origin" })).status)).toBe(401);
    expect(await opened.page.evaluate(() => document.cookie.includes("buddy_session"))).toBe(false);
  } finally {
    await context?.close();
    await proxy?.close();
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[ACCT-004] Electron system-browser PKCE flow receives only a Buddy session", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-browser-e2e-"));
  let server: ChildProcess | undefined;
  let proxy: Awaited<ReturnType<typeof startLocalHTTPSProxy>> | undefined;
  const openedURLs: string[] = [];
  const installedCookies: string[] = [];
  let electronCallbackFailure = "";
  try {
    proxy = await startLocalHTTPSProxy(scratch);
    server = await startGo(scratch, proxy.origin, { BUDDY_E2E_AUTH: "1", BUDDY_E2E_PROVIDER_TOKEN_SENTINEL: "provider-token-sentinel" });
    const result = await signInWithSystemBrowser({
      backendOrigin: proxy.origin,
      openExternal: async (startURL) => {
        let current = startURL;
        for (let redirect = 0; redirect < 4; redirect += 1) {
          openedURLs.push(current);
          const parsed = new URL(current);
          if (parsed.protocol === "http:" && parsed.hostname === "127.0.0.1" && parsed.pathname === "/callback") {
            expect(await visitLoopbackCallback(current)).toBe(200);
            return;
          }
          const response = await requestHTTPS(current);
          expect([302, 303]).toContain(response.status);
          expect(response.location).toBeTruthy();
          current = new URL(response.location, current).toString();
        }
        throw new Error("fake system browser exceeded the expected OIDC redirects");
      },
      complete: async (callback) => {
        const response = await requestHTTPS(`${proxy!.origin}/v1/auth/electron/callback`, "POST", electronCallbackRequestBody(callback));
        electronCallbackFailure = `${response.status} ${response.body}`;
        expect(response.status).toBe(204);
        return response.cookies;
      },
      installCookies: async (cookies) => { installedCookies.push(...cookies); },
      timeoutMs: 2_000,
    }).catch((error: unknown) => {
      throw new Error(`${String(error)}; electron callback response: ${electronCallbackFailure}`);
    });
    expect(result).toBeUndefined();
    expect(new URL(openedURLs[0]).pathname).toBe("/v1/auth/electron/start");
    expect(new URL(openedURLs[1]).pathname).toBe("/__e2e/oidc/authorize");
    expect(openedURLs[2]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback\?/);
    expect(installedCookies).toHaveLength(2);
    expect(installedCookies.some((cookie) => cookie.startsWith("buddy_session=") && /HttpOnly/i.test(cookie) && /Secure/i.test(cookie))).toBe(true);
    expect(installedCookies.every((cookie) => !cookie.includes("provider-token-sentinel"))).toBe(true);
    const account = await requestHTTPS(`${proxy.origin}/v1/account`, "GET", undefined, { Cookie: installedCookies.map((cookie) => cookie.split(";", 1)[0]).join("; ") });
    expect(account.status).toBe(200);
    expect(JSON.parse(account.body).display_name).toBe("E2E Buddy User");
  } finally {
    await proxy?.close();
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[ACCT-005] Electron and browser build assets exclude runtime secret sentinels", async () => {
  const sentinels = [
    "web-secret-sentinel",
    "desktop-secret-sentinel",
    "provider-token-sentinel",
    "groq-key-sentinel",
    "speech-key-sentinel",
    "postgres-credential-sentinel",
    "backend-credential-sentinel",
  ];
  const [browserAssets, electronAssets] = await Promise.all([
    readDirectoryContents(join(root, "desktop", "out")),
    readDirectoryContents(join(root, "desktop", "dist")),
  ]);
  expect(browserAssets.length + electronAssets.length).toBeGreaterThan(0);
  expect(sentinels.every((sentinel) => !browserAssets.includes(sentinel) && !electronAssets.includes(sentinel))).toBe(true);
});

test("[WEB-006] Browser without microphone APIs does not start recording or send audio", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-browser-e2e-"));
  let server: ChildProcess | undefined;
  let proxy: Awaited<ReturnType<typeof startLocalHTTPSProxy>> | undefined;
  let insecureProxy: Awaited<ReturnType<typeof startLocalHTTPProxy>> | undefined;
  let context: BrowserContext | undefined;
  try {
    proxy = await startLocalHTTPSProxy(scratch);
    server = await startGo(scratch, proxy.origin);
    const opened = await openContext(proxy.origin);
    context = opened.context;
    const { page } = opened;
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { enumerateDevices: async () => [] } });
    });
    await page.reload();
    const voiceRequests: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === "/v1/turns" || path === "/v1/replies") voiceRequests.push(path);
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByText(/доступ к микрофону здесь недоступен/)).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(0);
    expect(voiceRequests).toEqual([]);

    await context.close();
    context = undefined;
    for (const unavailableAPI of ["MediaRecorder", "AudioContext"] as const) {
      const unsupportedContext = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ["microphone"] });
      context = unsupportedContext;
      const unsupportedPage = await unsupportedContext.newPage();
      await unsupportedPage.addInitScript((missingAPI) => {
        type TestWindow = Window & { __buddyMicCalls?: number };
        const state = window as TestWindow;
        state.__buddyMicCalls = 0;
        const devices = navigator.mediaDevices;
        if (devices) {
          const nativeGetUserMedia = devices.getUserMedia.bind(devices);
          Object.defineProperty(navigator, "mediaDevices", {
            configurable: true,
            value: new Proxy(devices, {
              get(target, property) {
                if (property === "getUserMedia") return (...args: Parameters<MediaDevices["getUserMedia"]>) => {
                  state.__buddyMicCalls = (state.__buddyMicCalls ?? 0) + 1;
                  return nativeGetUserMedia(...args);
                };
                const value = Reflect.get(target, property, target) as unknown;
                return typeof value === "function" ? value.bind(target) : value;
              },
            }),
          });
        }
        Object.defineProperty(window, missingAPI, { configurable: true, value: undefined });
      }, unavailableAPI);
      await unsupportedPage.goto(proxy.origin);
      await unsupportedPage.reload();
      const unsupportedRequests: string[] = [];
      unsupportedPage.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (path === "/v1/turns" || path === "/v1/replies") unsupportedRequests.push(path);
      });
      await unsupportedPage.getByRole("button", { name: "Записать" }).click();
      await expect(unsupportedPage.getByText(/Этот браузер не поддерживает запись аудио/)).toBeVisible();
      expect(await unsupportedPage.evaluate(() => (window as Window & { __buddyMicCalls?: number }).__buddyMicCalls)).toBe(0);
      expect(unsupportedRequests).toEqual([]);
      await unsupportedContext.close();
      context = undefined;
    }

    insecureProxy = await startLocalHTTPProxy();
    const insecureContext = await browser.newContext();
    context = insecureContext;
    const insecurePage = await insecureContext.newPage();
    await insecurePage.goto(insecureProxy.origin);
    await expect(insecurePage).toHaveTitle("Buddy");
    const insecureVoiceRequests: string[] = [];
    insecurePage.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === "/v1/turns" || path === "/v1/replies") insecureVoiceRequests.push(path);
    });
    expect(await insecurePage.evaluate(() => window.isSecureContext)).toBe(false);
    await insecurePage.getByRole("button", { name: "Записать" }).click();
    await expect(insecurePage.getByText(/Для записи откройте Buddy по HTTPS/)).toBeVisible();
    await expect(insecurePage.locator(".message")).toHaveCount(0);
    expect(insecureVoiceRequests).toEqual([]);
  } finally {
    await context?.close();
    await insecureProxy?.close();
    await proxy?.close();
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[WEB-003][ACCT-001][ACCT-003][ACCT-006][ACCT-007][ACCT-008][ACCT-009][ACCT-010][HST-001][HST-002][HST-003][HST-004][HST-005][HST-006][HST-007][HST-008][HST-009] Browser account callback restores private history across sessions", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-browser-e2e-"));
  let server: ChildProcess | undefined;
  let proxy: Awaited<ReturnType<typeof startLocalHTTPSProxy>> | undefined;
  let firstContext: BrowserContext | undefined;
  let secondContext: BrowserContext | undefined;
  let thirdContext: BrowserContext | undefined;
  const sentinels = ["web-secret-sentinel", "desktop-secret-sentinel", "provider-token-sentinel", "groq-key-sentinel", "speech-key-sentinel", "postgres-credential-sentinel", "backend-credential-sentinel"];
  const clientRequests: string[] = [];
  try {
    proxy = await startLocalHTTPSProxy(scratch);
    server = await startGo(scratch, proxy.origin, {
      BUDDY_E2E_AUTH: "1",
      OIDC_WEB_CLIENT_SECRET: sentinels[0],
      BUDDY_E2E_PROVIDER_TOKEN_SENTINEL: sentinels[2],
      OIDC_ELECTRON_CLIENT_SECRET: sentinels[1],
      GROQ_API_KEY: "",
      ELEVENLABS_API_KEY: sentinels[4],
      DATABASE_URL: sentinels[5],
      BUDDY_BACKEND_CREDENTIAL: sentinels[6],
      BUDDY_E2E_TRANSCRIPTS: "I mentioned a guitar.|Which instrument did I mention?|I like to practice English",
    });
    const first = await openContext(proxy.origin);
    firstContext = first.context;
    const firstPage = first.page;
    firstPage.on("request", (request) => clientRequests.push(`${request.url()} ${request.postData() ?? ""}`));
    await firstContext.addCookies([
      { name: "buddy_e2e_subject", value: "subject-a", url: proxy.origin },
      { name: "buddy_e2e_email", value: "old@example.test", url: proxy.origin },
    ]);
    await firstPage.getByRole("button", { name: "Войти" }).click();
    await expect(firstPage.getByText("E2E subject-a", { exact: true })).toBeVisible();
    expect(await firstPage.evaluate(() => document.cookie.includes("buddy_session"))).toBe(false);
    expect(await firstPage.evaluate(() => localStorage.length)).toBe(0);
    const firstProfile = await firstPage.evaluate(async () => (await fetch("/v1/account?user_id=attacker-selected", { credentials: "same-origin" })).json());
    expect(firstProfile.id).toBeTruthy();
    expect(firstProfile).not.toHaveProperty("microphone_id");
    const clientAssets = await firstPage.evaluate(async () => {
      const scripts = Array.from(document.scripts).map((script) => script.src).filter(Boolean);
      const bodies = await Promise.all(scripts.map(async (script) => (await fetch(script)).text()));
      return bodies.join("\n");
    });
    expect(sentinels.every((sentinel) => !clientAssets.includes(sentinel))).toBe(true);

    await firstPage.getByLabel("Уровень речи Buddy").selectOption("advanced");
    await expect(firstPage.getByText("Настройки аккаунта сохранены.")).toBeVisible();
    await firstPage.getByRole("button", { name: /Alex — бариста/ }).click();
    await expect(firstPage.getByRole("button", { name: /Alex — бариста/ })).toHaveAttribute("aria-pressed", "true");

    await firstPage.getByRole("button", { name: "Записать" }).click();
    const firstStop = firstPage.getByRole("button", { name: "Остановить и отправить" });
    await expect(firstStop).toBeVisible();
    await firstPage.waitForTimeout(500);
    const firstTurn = firstPage.waitForResponse((response) => new URL(response.url()).pathname === "/v1/turns");
    await firstStop.click();
    const firstTurnResponse = await firstTurn;
    expect(firstTurnResponse.status(), `${await firstTurnResponse.text()}\n${serverLogs.get(server!) ?? ""}`).toBe(200);
    await expect(firstPage.locator(".message.user")).toHaveCount(1);
    await expect(firstPage.locator(".message.buddy")).toHaveCount(1);
    await firstPage.getByRole("button", { name: "Сохранить разговор" }).click();
    await expect(firstPage.getByRole("dialog", { name: "Сохранение разговора" })).toContainText("исходные аудиозаписи");
    await firstPage.getByRole("button", { name: "Не сохранять" }).click();
    expect(await firstPage.evaluate(async () => (await (await fetch("/v1/conversations", { credentials: "same-origin" })).json()).length)).toBe(0);
    await firstPage.getByRole("button", { name: "Сохранить разговор" }).click();
    await firstPage.getByRole("button", { name: "Сохранить разговор и записи" }).click();
    await expect(firstPage.getByText("Разговор и исходные записи сохранены в аккаунте.")).toBeVisible();
    const savedResource = await firstPage.evaluate(async () => {
      const list = await (await fetch("/v1/conversations", { credentials: "same-origin" })).json();
      const conversation = await (await fetch(`/v1/conversations/${list[0].id}`, { credentials: "same-origin" })).json();
      return { id: conversation.id, messageID: conversation.messages[0].id, title: conversation.title };
    });

    const second = await openContext(proxy.origin);
    secondContext = second.context;
    const secondPage = second.page;
    await installLocalMicrophone(secondPage, "second-device-only-mic", "Second device microphone");
    secondPage.on("request", (request) => clientRequests.push(`${request.url()} ${request.postData() ?? ""}`));
    await secondContext.addCookies([
      { name: "buddy_e2e_subject", value: "subject-a", url: proxy.origin },
      { name: "buddy_e2e_email", value: "new@example.test", url: proxy.origin },
    ]);
    await secondPage.getByRole("button", { name: "Войти" }).click();
    await expect(secondPage.getByText("E2E subject-a", { exact: true })).toBeVisible();
    await expect(secondPage.getByLabel("Уровень речи Buddy")).toHaveValue("advanced");
    await expect(secondPage.getByRole("button", { name: /Alex — бариста/ })).toHaveAttribute("aria-pressed", "true");
    await secondPage.getByRole("button", { name: savedResource.title, exact: true }).click();
    await expect(secondPage.locator(".message")).toHaveCount(2);
    const privateAudio = await secondPage.evaluate(async ({ conversationID, messageID }) => {
      const response = await fetch(`/v1/conversations/${conversationID}/messages/${messageID}/audio`, { credentials: "same-origin" });
      return { status: response.status, size: (await response.arrayBuffer()).byteLength };
    }, { conversationID: savedResource.id, messageID: savedResource.messageID });
    expect(privateAudio.status).toBe(200);
    expect(privateAudio.size).toBeGreaterThan(0);
    const replayAudio = secondPage.waitForResponse((response) => new URL(response.url()).pathname.endsWith(`/messages/${savedResource.messageID}/audio`));
    await secondPage.getByRole("button", { name: "Прослушать исходную запись" }).click();
    expect((await replayAudio).status()).toBe(200);
    const savedTurn = secondPage.waitForResponse((response) => new URL(response.url()).pathname === `/v1/conversations/${savedResource.id}/turns`);
    await secondPage.getByRole("button", { name: "Записать" }).click();
    const resumeStop = secondPage.getByRole("button", { name: "Остановить и отправить" });
    await expect(resumeStop).toBeVisible();
    await secondPage.waitForTimeout(500);
    await resumeStop.click();
    expect((await savedTurn).status()).toBe(200);
    await expect(secondPage.getByText("You mentioned a guitar.", { exact: true })).toBeVisible();
    const savedMessageCount = await secondPage.evaluate(async (id) => (await (await fetch(`/v1/conversations/${id}`, { credentials: "same-origin" })).json()).messages.length, savedResource.id);
    expect(savedMessageCount).toBe(4);
    await secondPage.getByRole("button", { name: "Записать" }).click();
    await expect(secondPage.getByRole("button", { name: "Отменить" })).toBeVisible();
    await secondPage.getByRole("button", { name: "Отменить" }).click();
    await expect.poll(async () => secondPage.evaluate(async (id) => (await (await fetch(`/v1/conversations/${id}`, { credentials: "same-origin" })).json()).messages.length, savedResource.id)).toBe(4);
    const secondProfile = await secondPage.evaluate(async () => (await fetch("/v1/account", { credentials: "same-origin" })).json());
    expect(secondProfile.id).toBe(firstProfile.id);
    expect(secondProfile.email).toBe("new@example.test");
    expect(secondProfile).not.toHaveProperty("microphone_id");
    await secondPage.getByRole("button", { name: "Настроить микрофон" }).click();
    await expect(secondPage.getByLabel("Выбранный микрофон")).toHaveValue("second-device-only-mic");

    const third = await openContext(proxy.origin);
    thirdContext = third.context;
    await thirdContext.addCookies([
      { name: "buddy_e2e_subject", value: "subject-b", url: proxy.origin },
      { name: "buddy_e2e_email", value: "new@example.test", url: proxy.origin },
    ]);
    const thirdPage = third.page;
    thirdPage.on("request", (request) => clientRequests.push(`${request.url()} ${request.postData() ?? ""}`));
    await thirdPage.getByRole("button", { name: "Войти" }).click();
    await expect(thirdPage.getByText("E2E subject-b", { exact: true })).toBeVisible();
    const thirdProfile = await thirdPage.evaluate(async (owner) => (await fetch(`/v1/account?user_id=${encodeURIComponent(owner)}`, { credentials: "same-origin" })).json(), firstProfile.id);
    expect(thirdProfile.id).not.toBe(firstProfile.id);
    expect(thirdProfile.email).toBe(secondProfile.email);
    const foreignResources = await thirdPage.evaluate(async ({ conversationID, messageID }) => {
      const [conversation, audio] = await Promise.all([
        fetch(`/v1/conversations/${conversationID}`, { credentials: "same-origin" }),
        fetch(`/v1/conversations/${conversationID}/messages/${messageID}/audio`, { credentials: "same-origin" }),
      ]);
      return [conversation.status, audio.status];
    }, { conversationID: savedResource.id, messageID: savedResource.messageID });
    expect(foreignResources).toEqual([404, 404]);

    secondPage.on("dialog", (dialog) => void dialog.accept());
    await secondPage.getByRole("button", { name: "Удалить сохранённый разговор" }).click();
    await expect(secondPage.getByText("Разговор удалён. Доступ к его аудиозаписям отозван.")).toBeVisible();
    const deletedResources = await firstPage.evaluate(async ({ conversationID, messageID }) => {
      const list = await (await fetch("/v1/conversations", { credentials: "same-origin" })).json();
      const audio = await fetch(`/v1/conversations/${conversationID}/messages/${messageID}/audio`, { credentials: "same-origin" });
      return { listed: list.some((item: { id: string }) => item.id === conversationID), audioStatus: audio.status };
    }, { conversationID: savedResource.id, messageID: savedResource.messageID });
    expect(deletedResources).toEqual({ listed: false, audioStatus: 404 });
    await firstPage.getByRole("button", { name: "Новый разговор" }).click();

    await firstPage.route("**/v1/account/settings", (route) => route.fulfill({ status: 401, body: "unauthorized" }));
    await firstPage.route("**/v1/account", async (route) => {
      if (new URL(route.request().url()).search) return route.continue();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ id: "switched-account", email: "switched@example.test", display_name: "Switched Account", response_difficulty: "simple", conversation_partner: "teacher" }),
      });
    });
    await firstPage.getByLabel("Уровень речи Buddy").selectOption("simple");
    await expect(firstPage.getByText("Switched Account", { exact: true })).toBeVisible();
    await expect(firstPage.locator(".message")).toHaveCount(0);
    await firstPage.unroute("**/v1/account/settings");
    await firstPage.unroute("**/v1/account");

    await firstPage.getByRole("button", { name: "Записать" }).click();
    const secondStop = firstPage.getByRole("button", { name: "Остановить и отправить" });
    await expect(secondStop).toBeVisible();
    await firstPage.waitForTimeout(500);
    const secondTurn = firstPage.waitForResponse((response) => new URL(response.url()).pathname === "/v1/turns");
    await secondStop.click();
    expect((await secondTurn).status()).toBe(200);
    await expect(firstPage.locator(".message.user")).toHaveCount(1);

    await firstPage.getByRole("button", { name: "Выйти" }).click();
    await expect(firstPage.getByRole("button", { name: "Войти" })).toBeVisible();
    await expect(firstPage.locator(".message")).toHaveCount(0);
    expect(await firstPage.evaluate(async () => (await fetch("/v1/account")).status)).toBe(401);
    expect(await secondPage.evaluate(async () => (await fetch("/v1/account")).status)).toBe(200);
    expect(await firstPage.evaluate(() => localStorage.length)).toBe(0);
    expect(sentinels.every((sentinel) => !clientRequests.join("\n").includes(sentinel))).toBe(true);
    expect(sentinels.every((sentinel) => !(serverLogs.get(server!) ?? "").includes(sentinel))).toBe(true);
    expect(await thirdPage.evaluate(async () => (await fetch("/v1/account")).status)).toBe(200);
  } finally {
    await firstContext?.close();
    await secondContext?.close();
    await thirdContext?.close();
    await proxy?.close();
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[MEM-001][MEM-002][MEM-003][MEM-004][MEM-005][MEM-006][MEM-007] Explicit memory is editable, optional, and account scoped", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-memory-e2e-"));
  let server: ChildProcess | undefined;
  let proxy: Awaited<ReturnType<typeof startLocalHTTPSProxy>> | undefined;
  let firstContext: BrowserContext | undefined;
  let secondContext: BrowserContext | undefined;
  try {
    proxy = await startLocalHTTPSProxy(scratch);
    server = await startGo(scratch, proxy.origin, { BUDDY_E2E_AUTH: "1", BUDDY_E2E_TRANSCRIPTS: "I enjoy hiking|Suggest a topic|Suggest a topic|Suggest a topic|Suggest a topic|Suggest a topic" });
    const first = await openContext(proxy.origin);
    firstContext = first.context;
    await firstContext.addCookies([{ name: "buddy_e2e_subject", value: "memory-owner-a", url: proxy.origin }]);
    await first.page.getByRole("button", { name: "Войти" }).click();
    await expect(first.page.getByText("E2E memory-owner-a", { exact: true })).toBeVisible();
    const memoryToggle = first.page.getByLabel("Запоминать явно сообщённые факты и предпочтения");
    await expect(memoryToggle).not.toBeChecked();
    const enableMemory = first.page.waitForResponse((response) => new URL(response.url()).pathname === "/v1/memory" && response.request().method() === "PUT");
    await memoryToggle.click();
    const memorySettingResponse = await enableMemory;
    expect(memorySettingResponse.status(), await memorySettingResponse.text()).toBe(200);
    await expect(memoryToggle).toBeChecked();

    const record = async (page: Page) => {
      const responsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === "/v1/turns");
      await page.getByRole("button", { name: "Записать" }).click();
      const stop = page.getByRole("button", { name: "Остановить и отправить" });
      await expect(stop).toBeVisible();
      await page.waitForTimeout(500);
      await stop.click();
      expect((await responsePromise).status()).toBe(200);
    };
    await record(first.page);
    await expect(first.page.locator(".memory-fact strong")).toHaveText("enjoy hiking");
    const storedMemory = await first.page.evaluate(async () => (await fetch("/v1/memory", { credentials: "same-origin" })).json());
    expect(storedMemory).toMatchObject({ enabled: true, facts: [{ value: "enjoy hiking", source_quote: "I enjoy hiking" }] });
    await first.page.getByRole("button", { name: "Новый разговор" }).click();
    await record(first.page);
    await expect(first.page.locator(".message.user").last()).toContainText("Suggest a topic");
    await expect(first.page.locator(".message.buddy").last().getByText("Let's talk about hiking.", { exact: true })).toBeVisible();

    const disableMemory = first.page.waitForResponse((response) => new URL(response.url()).pathname === "/v1/memory" && response.request().method() === "PUT");
    await memoryToggle.click();
    const memoryDisableResponse = await disableMemory;
    expect(memoryDisableResponse.status(), await memoryDisableResponse.text()).toBe(200);
    await expect(memoryToggle).not.toBeChecked();
    await first.page.getByRole("button", { name: "Новый разговор" }).click();
    await record(first.page);
    await expect(first.page.locator(".message.buddy").last()).not.toContainText("hiking");

    const reenableMemory = first.page.waitForResponse((response) => new URL(response.url()).pathname === "/v1/memory" && response.request().method() === "PUT");
    await memoryToggle.click();
    const memoryReenableResponse = await reenableMemory;
    expect(memoryReenableResponse.status(), await memoryReenableResponse.text()).toBe(200);
    await expect(memoryToggle).toBeChecked();
    first.page.on("dialog", (dialog) => void dialog.accept("enjoy cycling"));
    await first.page.getByRole("button", { name: "Исправить" }).click();
    await expect(first.page.locator(".memory-fact strong")).toHaveText("enjoy cycling");
    await first.page.getByRole("button", { name: "Новый разговор" }).click();
    await record(first.page);
    await expect(first.page.locator(".message.buddy").last().getByText("Let's talk about cycling.", { exact: true })).toBeVisible();

    await first.page.getByRole("button", { name: "Удалить", exact: true }).click();
    await expect(first.page.locator(".memory-fact")).toHaveCount(0);
    await first.page.getByRole("button", { name: "Новый разговор" }).click();
    await record(first.page);
    await expect(first.page.locator(".message.buddy").last()).not.toContainText("cycling");

    const second = await openContext(proxy.origin);
    secondContext = second.context;
    await secondContext.addCookies([{ name: "buddy_e2e_subject", value: "memory-owner-b", url: proxy.origin }]);
    await second.page.getByRole("button", { name: "Войти" }).click();
    await expect(second.page.getByText("E2E memory-owner-b", { exact: true })).toBeVisible();
    await expect(second.page.locator(".memory-fact")).toHaveCount(0);
    await record(second.page);
    await expect(second.page.locator(".message.buddy").last()).not.toContainText("hiking");
  } finally {
    await firstContext?.close();
    await secondContext?.close();
    await proxy?.close();
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[RES-001][RES-002][RES-003][RES-004][RES-005][RES-006][RES-007] Error statistics are saved, current, and owner scoped", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-statistics-e2e-"));
  let server: ChildProcess | undefined;
  let proxy: Awaited<ReturnType<typeof startLocalHTTPSProxy>> | undefined;
  const contexts: BrowserContext[] = [];
  try {
    proxy = await startLocalHTTPSProxy(scratch);
    server = await startGo(scratch, proxy.origin, { BUDDY_E2E_AUTH: "1" });
    const signedIn = async (subject: string) => {
      const opened = await openContext(proxy!.origin);
      contexts.push(opened.context);
      await opened.context.addCookies([{ name: "buddy_e2e_subject", value: subject, url: proxy!.origin }]);
      await opened.page.getByRole("button", { name: "Войти" }).click();
      await expect(opened.page.getByText(`E2E ${subject}`, { exact: true })).toBeVisible();
      return opened.page;
    };
    const firstPage = await signedIn("statistics-owner-a");
    const secondPage = await signedIn("statistics-owner-a");
    const otherPage = await signedIn("statistics-owner-b");
    const createReviewed = async (page: Page) => page.evaluate(async () => {
      const csrf = decodeURIComponent(document.cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("buddy_csrf="))?.slice("buddy_csrf=".length) ?? "");
      const saved = await fetch("/v1/conversations", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Buddy-CSRF": csrf }, body: JSON.stringify({ title: "I go yesterday", turns: [{ role: "user", text: "I go yesterday", audio_base64: "dGVzdA==" }, { role: "buddy", text: "Tell me more." }] }) });
      if (!saved.ok) throw new Error(`save failed: ${saved.status}`);
      const conversation = await saved.json();
      const review = await fetch(`/v1/conversations/${conversation.id}/review`, { method: "POST", credentials: "same-origin", headers: { "X-Buddy-CSRF": csrf } });
      if (!review.ok) throw new Error(`review failed: ${review.status}`);
      return { id: conversation.id, review: await review.json() };
    });
    const first = await createReviewed(firstPage);
    const second = await createReviewed(secondPage);
    await createReviewed(otherPage);
    const ownStatistics = await firstPage.evaluate(async () => (await fetch("/v1/statistics/errors", { credentials: "same-origin" })).json());
    const tense = ownStatistics.find((item: { category: string }) => item.category === "tense_consistency");
    expect(tense).toMatchObject({ finding_count: 2, user_word_count: 6, rate_available: true, rate_per_100_words: 100 / 3 });
    const ownSources = await firstPage.evaluate(async () => (await fetch("/v1/statistics/errors/tense_consistency/sources", { credentials: "same-origin" })).json());
    expect(ownSources).toHaveLength(2);
    expect(ownSources.every((source: { conversation_id: string }) => source.conversation_id !== "")).toBe(true);
    const foreignStats = await otherPage.evaluate(async () => (await fetch("/v1/statistics/errors", { credentials: "same-origin" })).json());
    expect(foreignStats.find((item: { category: string }) => item.category === "tense_consistency").finding_count).toBe(1);

    await firstPage.evaluate(async (id) => {
      const csrf = decodeURIComponent(document.cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("buddy_csrf="))?.slice("buddy_csrf=".length) ?? "");
      const response = await fetch(`/v1/conversations/${id}/review`, { method: "POST", credentials: "same-origin", headers: { "X-Buddy-CSRF": csrf } });
      if (!response.ok) throw new Error(`review refresh failed: ${response.status}`);
    }, first.id);
    const afterReview = await firstPage.evaluate(async () => (await fetch("/v1/statistics/errors", { credentials: "same-origin" })).json());
    expect(afterReview.find((item: { category: string }) => item.category === "tense_consistency").finding_count).toBe(2);

    await firstPage.reload();
    await expect(firstPage.getByText("E2E statistics-owner-a", { exact: true })).toBeVisible();
    await firstPage.getByRole("button", { name: "tense_consistency", exact: true }).click();
    await expect(firstPage.locator(".error-sources")).toContainText("I go yesterday");
    await firstPage.locator(".error-sources").getByRole("button", { name: "I go yesterday", exact: true }).first().click();
    await expect(firstPage.locator(".message.user").filter({ hasText: "I go yesterday" })).toBeVisible();

    await secondPage.evaluate(async (id) => {
      const csrf = decodeURIComponent(document.cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("buddy_csrf="))?.slice("buddy_csrf=".length) ?? "");
      const response = await fetch(`/v1/conversations/${id}`, { method: "DELETE", credentials: "same-origin", headers: { "X-Buddy-CSRF": csrf } });
      if (!response.ok) throw new Error(`delete failed: ${response.status}`);
    }, second.id);
    const afterDelete = await firstPage.evaluate(async () => (await fetch("/v1/statistics/errors", { credentials: "same-origin" })).json());
    expect(afterDelete.find((item: { category: string }) => item.category === "tense_consistency").finding_count).toBe(1);
    const sourcesAfterDelete = await firstPage.evaluate(async () => (await fetch("/v1/statistics/errors/tense_consistency/sources", { credentials: "same-origin" })).json());
    expect(sourcesAfterDelete).toHaveLength(1);
  } finally {
    await Promise.allSettled(contexts.map((context) => context.close()));
    await proxy?.close().catch(() => undefined);
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});
