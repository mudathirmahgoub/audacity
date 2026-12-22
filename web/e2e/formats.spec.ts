import { Page, expect, test } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/*
 * Every file format, in the browser:
 *
 *  - import: a file of every extension Audacity imports (scripts/make-fixtures.mjs
 *    makes them into .cache/fixtures), opened with the Open button;
 *  - export: every export format of Audacity, with its options, from a tone of the
 *    app; the downloaded file is then imported back.
 *
 * Nothing is sent anywhere: decoding and encoding run in the page's workers.
 */

const FIXTURES = join(__dirname, '..', '.cache', 'fixtures');
const manifest: { file: string; ext: string; source: string }[] = existsSync(join(FIXTURES, 'manifest.json'))
  ? JSON.parse(readFileSync(join(FIXTURES, 'manifest.json'), 'utf8'))
  : [];

/** Requests to other hosts than the app's: none, since everything happens in the browser. */
let foreign: string[] = [];

async function ready(page: Page) {
  foreign = [];
  const appHost = new URL(test.info().project.use.baseURL ?? 'http://localhost/').hostname;
  page.on('request', (r) => {
    const url = new URL(r.url());
    if (url.hostname !== appHost && url.protocol !== 'blob:' && url.protocol !== 'data:') foreign.push(url.href);
  });
  await page.goto('./');
  await expect(page.getByRole('status').first()).toContainText('Ready', { timeout: 20_000 });
}

test.afterEach(() => {
  expect(foreign, 'requests to other hosts').toEqual([]);
});

async function importFile(page: Page, path: string) {
  await page.locator('input[type=file]').setInputFiles(path);
}

const toast = (page: Page) => page.locator('.toast');

/** Picks an effect of the list, opening the drawer first on a phone. */
async function pickEffect(page: Page, name: string) {
  const item = page.locator('app-effects-list').getByRole('button', { name, exact: true });
  const toggle = page.getByRole('button', { name: 'Show the effects' });
  if (await toggle.isVisible()) await toggle.click();
  await item.click();
}
const lengthSeconds = async (page: Page) => {
  const text = (await page.locator('.statusbar').textContent()) ?? '';
  const m = /Length (?:(\d+):)?(\d+):(\d+\.\d+)/.exec(text);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
};

test.describe('import', () => {
  test.skip(!manifest.length, 'run node scripts/make-fixtures.mjs first');
  for (const { file, source } of manifest) {
    test(`imports ${file}`, async ({ page }) => {
      test.info().annotations.push({ type: 'source', description: source });
      await ready(page);
      await importFile(page, join(FIXTURES, 'files', file));
      await expect(toast(page)).toContainText(`Imported ${file}`, { timeout: 30_000 });
      await expect(page.locator('.row').first()).toBeVisible();
      expect(await lengthSeconds(page)).toBeGreaterThan(0.2);
      test.info().annotations.push({ type: 'read as', description: (await toast(page).textContent()) ?? '' });
    });
  }
});

interface ExportCase {
  title: string;
  format: string;
  ext: string;
  /** Selects of the dialog to set, by their label, to an option's label. */
  choose?: Record<string, string>;
  check?: Record<string, boolean>;
  rate?: string;
  mono?: boolean;
  /** Files expected (WavPack's correction file is a second one). */
  files?: number;
  /** Magic bytes at the start of the file. */
  magic?: string;
}

const EXPORTS: ExportCase[] = [
  { title: 'WAV, 16-bit', format: 'WAV (Microsoft)', ext: 'wav', magic: 'RIFF' },
  ...['Signed 24 bit PCM', 'Signed 32 bit PCM', '32 bit float', '64 bit float', 'U-Law', 'A-Law', 'IMA ADPCM', 'Microsoft ADPCM', 'Unsigned 8 bit PCM'].map(
    (enc): ExportCase => ({ title: `WAV, ${enc}`, format: 'WAV (Microsoft)', ext: 'wav', choose: { Encoding: enc }, magic: 'RIFF' }),
  ),
  { title: 'WAV, GSM 6.10 (mono)', format: 'WAV (Microsoft)', ext: 'wav', choose: { Encoding: 'GSM 6.10' }, mono: true, rate: '8000', magic: 'RIFF' },
  { title: 'AIFF, 16-bit', format: 'AIFF (Apple/SGI)', ext: 'aiff', magic: 'FORM' },
  ...['Signed 24 bit PCM', '32 bit float', 'U-Law', 'A-Law'].map(
    (enc): ExportCase => ({ title: `AIFF, ${enc}`, format: 'AIFF (Apple/SGI)', ext: 'aiff', choose: { Encoding: enc }, magic: 'FORM' }),
  ),
  ...[
    ['AU (Sun/NeXT)', 'au', '.snd'],
    ['CAF (Apple Core Audio File)', 'caf', 'caff'],
    ['W64 (SoundFoundry WAVE 64)', 'w64', 'riff'],
    ['RF64 (RIFF 64)', 'rf64', 'RF64'],
    ['WAVEX (Microsoft)', 'wav', 'RIFF'],
    ['FLAC (Free Lossless Audio Codec)', 'flac', 'fLaC'],
    ['OGG (OGG Container format)', 'oga', 'OggS'],
    ['AVR (Audio Visual Research)', 'avr', '2BIT'],
    ['PAF (Ensoniq PARIS)', 'paf', ' paf'],
    ['VOC (Creative Labs)', 'voc', 'Crea'],
    ['SF (Berkeley/IRCAM/CARL)', 'sf', ''],
    ['MAT4 (GNU Octave 2.0 / Matlab 4.2)', 'mat', ''],
    ['MAT5 (GNU Octave 2.1 / Matlab 5.0)', 'mat', 'MATL'],
    ['PVF (Portable Voice Format)', 'pvf', 'PVF1'],
    ['MPC (Akai MPC 2k)', 'mpc', ''],
    ['WAV (NIST Sphere)', 'wav', 'NIST'],
  ].map(([header, ext, magic]): ExportCase => ({ title: `Other: ${header}`, format: 'Other uncompressed files', ext, choose: { Header: header }, magic })),
  ...[
    ['HTK (HMM Tool Kit)', 'htk', ''],
    ['IFF (Amiga IFF/SVX8/SV16)', 'iff', 'FORM'],
    ['XI (FastTracker 2)', 'xi', 'Exte'],
    ['SDS (Midi Sample Dump Standard)', 'sds', ''],
    ['WVE (Psion Series 3)', 'wve', 'ALaw'],
  ].map(([header, ext, magic]): ExportCase => ({ title: `Other (mono): ${header}`, format: 'Other uncompressed files', ext, choose: { Header: header }, mono: true, magic })),
  { title: 'MP3, preset Standard', format: 'MP3 Files', ext: 'mp3' },
  { title: 'MP3, preset Excessive', format: 'MP3 Files', ext: 'mp3', choose: { Quality: 'Excessive, 320 kbps' } },
  { title: 'MP3, variable 220-260', format: 'MP3 Files', ext: 'mp3', choose: { 'Bit Rate Mode': 'Variable', Quality: '220-260 kbps (Best Quality)' } },
  { title: 'MP3, average 128', format: 'MP3 Files', ext: 'mp3', choose: { 'Bit Rate Mode': 'Average', Quality: '128 kbps' } },
  { title: 'MP3, constant 320', format: 'MP3 Files', ext: 'mp3', choose: { 'Bit Rate Mode': 'Constant', Quality: '320 kbps' } },
  { title: 'MP3, constant 64, mono 22050 Hz', format: 'MP3 Files', ext: 'mp3', choose: { 'Bit Rate Mode': 'Constant', Quality: '64 kbps' }, mono: true, rate: '22050' },
  { title: 'Ogg Vorbis, quality 6', format: 'Ogg Vorbis Files', ext: 'ogg', magic: 'OggS' },
  { title: 'Ogg Vorbis, quality 10', format: 'Ogg Vorbis Files', ext: 'ogg', choose: { Quality: 'Quality 10 (~500 kbit/s)' }, magic: 'OggS' },
  { title: 'FLAC, 16-bit level 5', format: 'FLAC Files', ext: 'flac', magic: 'fLaC' },
  { title: 'FLAC, 24-bit level 8', format: 'FLAC Files', ext: 'flac', choose: { 'Bit Depth': '24 bit', Level: '8 (best)' }, magic: 'fLaC' },
  { title: 'MP2, 192 kbps', format: 'MP2 Files', ext: 'mp2' },
  { title: 'MP2, MPEG-2 at 22050 Hz', format: 'MP2 Files', ext: 'mp2', rate: '22050' },
  { title: 'Opus, auto', format: 'Opus Files', ext: 'opus', magic: 'OggS' },
  {
    title: 'Opus, 64 kbit/s, speech, CBR, 60 ms, 16 kHz',
    format: 'Opus Files',
    ext: 'opus',
    choose: { Quality: '64 kbit/s', 'Optimize for': 'Speech', 'VBR Mode': 'Off', 'Frame Duration': '60 ms' },
    rate: '16000',
    magic: 'OggS',
  },
  { title: 'WavPack, normal', format: 'WavPack Files', ext: 'wv', magic: 'wvpk' },
  { title: 'WavPack, 32-bit float, very high', format: 'WavPack Files', ext: 'wv', choose: { Quality: 'Very High Quality (Slowest)', 'Bit Depth': '32 bit float' }, magic: 'wvpk' },
  {
    title: 'WavPack, hybrid with correction file',
    format: 'WavPack Files',
    ext: 'wv',
    check: { 'Hybrid Mode': true, 'Create Correction (.wvc) File': true },
    files: 2,
    magic: 'wvpk',
  },
  { title: 'M4A (AAC)', format: 'M4A (AAC) Files (FFmpeg)', ext: 'm4a' },
  { title: 'AC3, 192 kbps', format: 'AC3 Files (FFmpeg)', ext: 'ac3', choose: { 'Bit Rate': '192 kbps' } },
  { title: 'AMR narrow band', format: 'AMR (narrow band) Files (FFmpeg)', ext: 'amr', mono: true, magic: '#!AM' },
  { title: 'WMA version 2', format: 'WMA (version 2) Files (FFmpeg)', ext: 'wma' },
];

test.describe('export', () => {
  for (const c of EXPORTS) {
    test(`exports ${c.title}, and imports it back`, async ({ page }) => {
      await ready(page);
      // A 2-second stereo tone, made by the app.
      await pickEffect(page, 'Tone');
      await page.locator('#p-duration').fill('2');
      await page.locator('#p-duration').dispatchEvent('change');
      await page.getByRole('button', { name: 'Generate', exact: true }).click();
      await expect(page.locator('.row')).toHaveCount(1);
      await page.locator('.row .name').first().dblclick();
      await page.locator('.name-input').fill('export-test');
      await page.locator('.name-input').press('Enter');

      await page.getByRole('button', { name: 'Export', exact: true }).click();
      const dialog = page.locator('dialog[open]');
      await dialog.getByLabel('Format').selectOption({ label: c.format });
      for (const [label, option] of Object.entries(c.choose ?? {})) {
        await dialog.getByLabel(label, { exact: true }).selectOption({ label: option });
      }
      for (const [label, on] of Object.entries(c.check ?? {})) {
        await dialog.getByLabel(label).setChecked(on);
      }
      if (c.rate) await dialog.getByLabel('Sample rate').selectOption(c.rate);
      if (c.mono) await dialog.getByLabel('Mono').check();
      await dialog.locator('input[type=text]').fill('exported');
      await expect(dialog.locator('.ext')).toHaveText(`.${c.ext}`);

      const downloads: import('@playwright/test').Download[] = [];
      page.on('download', (d) => downloads.push(d));
      await dialog.getByRole('button', { name: 'Export' }).click();
      await expect(toast(page)).toContainText('Exported exported.', { timeout: 30_000 });
      await expect.poll(() => downloads.length).toBe(c.files ?? 1);
      const file = downloads[0];
      expect(file.suggestedFilename()).toBe(`exported.${c.ext}`);
      const path = (await file.path())!;
      const bytes = readFileSync(path);
      expect(bytes.length).toBeGreaterThan(200);
      if (c.magic) expect(bytes.toString('latin1', 0, c.magic.length)).toBe(c.magic);
      if (c.files === 2) expect(downloads[1].suggestedFilename()).toBe('exported.wvc');

      // And back: the exported file, imported as a second track, about as long.
      const copy = test.info().outputPath(`exported.${c.ext}`);
      await file.saveAs(copy);
      await importFile(page, copy);
      await expect(toast(page)).toContainText(`Imported exported.${c.ext}`, { timeout: 30_000 });
      await expect(page.locator('.row')).toHaveCount(2);
      test.info().annotations.push({ type: 'read as', description: (await toast(page).textContent()) ?? '' });
      const seconds = await lengthSeconds(page);
      expect(seconds).toBeGreaterThan(1.9);
      expect(seconds).toBeLessThan(2.3);
    });
  }
});
