import {
  expect,
  test,
  type ElectronApplication,
} from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  closeBuddy,
  launchBuddy,
  startGo,
  stopProcess,
} from "./buddy-helpers";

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
