// The format and phone tests in Firefox (the engine of Firefox for Android), at a phone's size:
//   npx playwright install firefox && npx playwright test -c playwright.firefox.config.ts
// LIVE_URL=https://… runs them against a deployed site instead of `ng serve`.
import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config';

const live = process.env['LIVE_URL'];

export default defineConfig({
  ...base,
  ...(live ? { webServer: undefined, use: { ...base.use, baseURL: live } } : {}),
  testMatch: /(formats|mobile)\.spec\.ts/,
  timeout: 90_000,
  projects: [
    {
      name: 'firefox-phone',
      use: { ...devices['Desktop Firefox'], viewport: { width: 412, height: 915 }, hasTouch: true },
    },
  ],
});
