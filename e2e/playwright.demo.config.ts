import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./demo",
  testMatch: "**/*.demo.ts",
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 8_000 },
  reporter: [["list"]],
});
