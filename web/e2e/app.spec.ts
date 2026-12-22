import { Page, expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';

/** A WAV file: a sine of `freq` Hz, `seconds` long, 16-bit stereo. */
function sineWav(seconds = 2, freq = 440, rate = 44100, amplitude = 0.5): Buffer {
  const frames = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + frames * 4);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + frames * 4, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * amplitude * 32767);
    buf.writeInt16LE(v, 44 + i * 4);
    buf.writeInt16LE(v, 46 + i * 4);
  }
  return buf;
}

async function ready(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('status').first()).toContainText('Ready', { timeout: 20_000 });
}

async function importSine(page: Page, seconds = 2, rate = 44100) {
  await page.locator('input[type=file]').setInputFiles({
    name: 'sine.wav',
    mimeType: 'audio/wav',
    buffer: sineWav(seconds, 440, rate),
  });
  await expect(page.locator('.row')).toHaveCount(1);
}

/** Drags over the first lane from `a` to `b`, fractions of its width. */
async function dragSelect(page: Page, a: number, b: number, lane = 0) {
  const box = (await page.locator('app-lane').nth(lane).boundingBox())!;
  await page.mouse.move(box.x + box.width * a, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * ((a + b) / 2), box.y + box.height / 2, { steps: 4 });
  await page.mouse.move(box.x + box.width * b, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
}

async function pickEffect(page: Page, name: string) {
  await page.locator('app-effects-list').getByRole('button', { name, exact: true }).click();
  await expect(page.locator('app-effect-panel h2')).toHaveText(name);
}

const status = (page: Page) => page.locator('.statusbar');

test('the engine loads, and the page explains itself', async ({ page }) => {
  await ready(page);
  await expect(page.getByText('Edit audio, right here in your browser')).toBeVisible();
  await page.screenshot({ path: 'test-results/empty.png' });
});

test('import a WAV file, its rate becomes that of the project', async ({ page }) => {
  await ready(page);
  await importSine(page, 2, 48000);
  await expect(page.locator('.row .name')).toHaveText('sine');
  await expect(page.locator('.row .info')).toContainText('Stereo, 48 kHz');
  await expect(status(page)).toContainText('Length 00:02.000');
  await expect(page.locator('.rate select')).toHaveValue('48000');
});

test('select, amplify, undo and redo', async ({ page }) => {
  await ready(page);
  await importSine(page);
  await dragSelect(page, 0.2, 0.6);
  await expect(status(page)).toContainText('–');
  await pickEffect(page, 'Amplify');
  // As Audacity, Amplify starts at the gain to 0 dB: the sine peaks at −6.02 dB.
  await expect(page.locator('#p-gainDb')).toHaveValue(/^6\.0/);
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('.toast')).toContainText('Amplify applied');
  await page.getByRole('tab', { name: /History/ }).click();
  await expect(page.locator('app-history-panel')).toContainText('Amplify');
  await page.screenshot({ path: 'test-results/amplified.png' });

  // Measure: the amplified selection peaks at 0 dB.
  await pickEffect(page, 'Measure Loudness');
  await page.getByRole('button', { name: 'Measure', exact: true }).click();
  await expect(page.locator('.results')).toContainText(/Peak\s*-?0\.0\d dB/);

  await page.keyboard.press('Control+z');
  await page.getByRole('button', { name: 'Measure', exact: true }).click();
  await expect(page.locator('.results')).toContainText('-6.02 dB');
  await page.keyboard.press('Control+Shift+z');
  await page.getByRole('button', { name: 'Measure', exact: true }).click();
  await expect(page.locator('.results')).toContainText(/Peak\s*-?0\.0\d dB/);
});

test('effects that change the length: Change Tempo and Reverb', async ({ page }) => {
  await ready(page);
  await importSine(page, 4);
  await pickEffect(page, 'Change Tempo');
  await page.locator('#p-percent').fill('100');
  await page.locator('#p-percent').dispatchEvent('change');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(status(page)).toContainText('Length 00:02.000');

  await pickEffect(page, 'Reverb');
  await page.locator('app-effect-panel select').first().selectOption('Cathedral');
  await page.locator('#p-tail').fill('1');
  await page.locator('#p-tail').dispatchEvent('change');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(status(page)).toContainText('Length 00:03.000');
});

test('cut, paste, trim and generate', async ({ page }) => {
  await ready(page);
  await importSine(page, 4);
  await dragSelect(page, 0, 0.25);
  await page.keyboard.press('Control+x');
  await expect(status(page)).toContainText(/Length 00:0[23]\.\d{3}/);
  await page.keyboard.press('Control+v');
  await expect(status(page)).toContainText(/Length 00:0[34]\.\d{3}/);
  await dragSelect(page, 0.1, 0.3);
  await page.keyboard.press('Control+t');
  await expect(status(page)).toContainText(/Length 00:00\.[0-9]{3}/);

  // A tone, into a new track when no track is selected.
  await page.keyboard.press('Escape');
  await expect(page.locator('.row.selected')).toHaveCount(0);
  await pickEffect(page, 'Tone');
  await page.locator('#p-duration').fill('1.5');
  await page.locator('#p-duration').dispatchEvent('change');
  await page.getByRole('button', { name: 'Generate', exact: true }).click();
  await expect(page.locator('.row')).toHaveCount(2);
  await expect(page.locator('.row .name').nth(1)).toHaveText('Tone');
});

test('export the mix as a 16-bit WAV', async ({ page }) => {
  await ready(page);
  await importSine(page, 2);
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.locator('dialog[open]')).toContainText('Export audio');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('dialog[open]').getByRole('button', { name: 'Export' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('sine.wav');
  const bytes = readFileSync(await download.path());
  expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
  expect(bytes.readUInt16LE(22)).toBe(2); // stereo
  expect(bytes.readUInt32LE(24)).toBe(44100);
  expect(bytes.readUInt16LE(34)).toBe(16);
  expect(bytes.readUInt32LE(40)).toBe(2 * 44100 * 4);
});

test('playback moves the playhead', async ({ page }) => {
  await ready(page);
  await importSine(page, 3);
  await page.keyboard.press('Space');
  await expect(page.locator('.playhead')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop' }).last()).toBeVisible();
  await page.waitForTimeout(400);
  await page.keyboard.press('Space');
  await expect(page.locator('.playhead')).toHaveCount(0);
});

test('dark theme', async ({ page }) => {
  await ready(page);
  await importSine(page, 2);
  await page.getByRole('button', { name: 'Switch to the dark theme' }).click();
  await dragSelect(page, 0.3, 0.5);
  await pickEffect(page, 'Reverb');
  await page.screenshot({ path: 'test-results/dark.png' });
});
