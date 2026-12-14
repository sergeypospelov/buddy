import { defineConfig } from '@playwright/test';

// xvfb-run provides an X11 display. A Wayland desktop session would otherwise
// make Electron ignore it, so pin Electron's ozone backend for E2E runs.
process.env.ELECTRON_OZONE_PLATFORM_HINT = 'x11';
process.env.WAYLAND_DISPLAY = '';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  workers: 1,
  timeout: 30_000,
  retries: 1,
  expect: { timeout: 5_000 },
  reporter: [['list']],
});
