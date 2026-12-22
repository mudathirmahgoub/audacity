import { devices, expect, test as base } from '@playwright/test';
import { statSync, writeFileSync } from 'node:fs';

// A phone: what failed on Android was converting a long recording, a 32-bit float WAV of a
// RØDE Wireless GO, to MP3 (the page used many copies of it, more than a phone allows).
// A Pixel 7: its screen and touch, and in Chromium its mobile mode (Firefox has none).
const { isMobile: _, defaultBrowserType: __, ...pixel } = devices['Pixel 7'];
const test = base.extend({
  isMobile: async ({ browserName }, use) => use(browserName === 'chromium'),
});
test.use(pixel);

/** A 32-bit float, 48 kHz, mono WAV of `seconds`, as the Wireless GO II records on board. */
function floatWav(path: string, seconds: number) {
  const rate = 48000;
  const n = rate * seconds;
  const buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 4, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) buf.writeFloatLE(0.3 * Math.sin(i * 0.05), 44 + i * 4);
  writeFileSync(path, buf);
}

test('on a phone, a 10-minute Wireless GO recording converts to MP3', async ({ page }) => {
  test.setTimeout(120_000);
  const wav = test.info().outputPath('00092_Wireless GO.WAV');
  floatWav(wav, 600);
  await page.goto('./');
  await expect(page.getByRole('status').first()).toContainText('Ready', { timeout: 20_000 });

  // Every button of the top bar is on the screen.
  const play = page.getByRole('button', { name: 'Play' }).first();
  const box = (await play.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);

  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Open audio files' }).first().tap(),
  ]);
  await chooser.setFiles(wav);
  await expect(page.locator('.toast')).toContainText('Imported 00092_Wireless GO.WAV', { timeout: 60_000 });
  await expect(page.locator('.statusbar')).toContainText('Length 10:00.000');

  await page.getByRole('button', { name: 'Export' }).first().tap();
  const dialog = page.locator('dialog[open]');
  await dialog.getByLabel('Format').selectOption({ label: 'MP3 Files' });
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 60_000 }),
    dialog.getByRole('button', { name: 'Export' }).tap(),
  ]);
  expect(download.suggestedFilename()).toBe('00092_Wireless GO.mp3');
  expect(statSync((await download.path())!).size).toBeGreaterThan(100_000);
});
