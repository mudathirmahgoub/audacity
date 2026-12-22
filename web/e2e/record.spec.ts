import { expect, test } from '@playwright/test';

// Chromium's fake microphone plays a beep: recording it makes a new track.
test.use({
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
  permissions: ['microphone'],
});

test('record from the microphone into a new track', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('status').first()).toContainText('Ready', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Record' }).first().click();
  await expect(page.getByRole('status').first()).toContainText('Recording', { timeout: 10_000 });
  await page.waitForTimeout(1500);
  await page.keyboard.press('r');
  await expect(page.locator('.row')).toHaveCount(1);
  await expect(page.locator('.row .name')).toHaveText('Recording 1');
  await expect(page.locator('.statusbar')).toContainText(/Length 00:01\.\d{3}/);
  await page.locator('app-effects-list').getByRole('button', { name: 'Measure Loudness', exact: true }).click();
  await page.getByRole('button', { name: 'Measure', exact: true }).click();
  // The fake device beeps: there is sound.
  await expect(page.locator('.results')).not.toContainText('Peak−∞ dB');
});
