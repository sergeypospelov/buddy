import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  workers: 1,
  // Proactive demo recording runs with slowMo, so each scenario needs more time
  // to reach the recording window while still failing fast during normal CI.
  timeout: process.env.BUDDY_E2E_DEMO === "1" ? 240_000 : 60_000,
  expect: { timeout: 5_000 },
  reporter: [['list']],
});
