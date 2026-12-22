// The tests of formats.spec.ts, against a deployed site:
//   LIVE_URL=https://mudathirmahgoub.github.io/audacity/ npx playwright test -c playwright.live.config.ts
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  testMatch: /(formats|mobile)\.spec\.ts/,
  timeout: 90_000,
  fullyParallel: true,
  reporter: 'list',
  use: { baseURL: process.env['LIVE_URL'] ?? 'https://mudathirmahgoub.github.io/audacity/' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
