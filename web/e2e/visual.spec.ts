import { expect, test } from '@playwright/test';

// Screenshots for review, of noise and a chord, zoomed out and in.
test('waveforms', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('status').first()).toContainText('Ready', { timeout: 20_000 });
  const gen = async (name: string, values: Record<string, string>) => {
    await page.locator('app-effects-list').getByRole('button', { name, exact: true }).click();
    await expect(page.locator('app-effect-panel h2')).toHaveText(name);
    for (const [k, v] of Object.entries(values)) {
      const input = page.locator(`#p-${k}`);
      if (await input.count()) {
        await input.fill(v);
        await input.dispatchEvent('change');
      } else {
        await page.locator('app-effect-panel select').first().selectOption(v);
      }
    }
    await page.getByRole('button', { name: 'Generate', exact: true }).click();
  };
  await gen('Noise', { type: 'pink', duration: '8', amplitude: '0.6' });
  await expect(page.locator('.row')).toHaveCount(1);
  await page.keyboard.press('Control+f');
  await page.locator('app-effects-list').getByRole('button', { name: 'Fade Out', exact: true }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  await page.keyboard.press('Escape');
  await gen('Tone', { frequency: '220', duration: '6', amplitude: '0.7', waveform: 'sawtooth' });
  await expect(page.locator('.row')).toHaveCount(2);
  await page.keyboard.press('Control+f');
  await page.screenshot({ path: 'test-results/visual-out.png' });
  for (let i = 0; i < 9; i++) await page.keyboard.press('=');
  await page.screenshot({ path: 'test-results/visual-in.png' });
});
