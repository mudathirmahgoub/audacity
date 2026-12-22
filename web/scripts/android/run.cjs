// Drives Chrome on an Android emulator or phone: opens the app at argv[2], picks
// "00092_Wireless GO.WAV" of Downloads in Android's file picker (tapping, as a person),
// exports it to MP3, checks the MP3, and reports Chrome's memory and low-memory kills.
//
// It runs where adb runs (on Windows with WSL: with Windows' node, as adb forwards to
// Windows' localhost), with playwright-core next to it:
//
//   adb push "00092_Wireless GO.WAV" /sdcard/Download/      (node ../make-wav.mjs makes one)
//   adb forward tcp:9222 localabstract:chrome_devtools_remote
//   node run.cjs https://mudathirmahgoub.github.io/audacity/ live
//
// ADB is the path of adb (default: the Android SDK of the Windows user).
const { chromium } = require('playwright-core');
const { execFileSync } = require('child_process');
const fs = require('fs');
const ADB = process.env.ADB ?? `${process.env.LOCALAPPDATA}\\Android\\Sdk\\platform-tools\\adb.exe`;
const adb = (...args) => execFileSync(ADB, args, { encoding: 'utf8', maxBuffer: 64 << 20 });
const url = process.argv[2];
const label = process.argv[3] ?? 'run';
const t0 = Date.now();
const log = (s) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s ${s}`);

// Chrome's memory: the total PSS (MB) of its processes, and the largest one.
function chromeMemory() {
  // "Total PSS by process": one line per process of Chrome, each counted once (by pid).
  const out = adb('shell', 'dumpsys', 'meminfo');
  const byPid = new Map();
  for (const m of out.matchAll(/^\s*([\d,]+)K: (com\.android\.chrome[^\s]*) \(pid (\d+)/gm)) {
    if (!byPid.has(m[3])) byPid.set(m[3], Number(m[1].replace(/,/g, '')) / 1024);
  }
  const values = [...byPid.values()];
  return { total: Math.round(values.reduce((a, b) => a + b, 0)), top: Math.round(Math.max(0, ...values)) };
}
function systemMemory() {
  const m = adb('shell', 'cat', '/proc/meminfo');
  const get = (k) => Math.round(Number(new RegExp(`${k}:\\s+(\\d+)`).exec(m)[1]) / 1024);
  return `${get('MemAvailable')} MB available of ${get('MemTotal')}`;
}

// Taps the node of the UI whose text or description matches `re`; returns whether it found one.
function tapText(re) {
  adb('shell', 'uiautomator', 'dump', '/sdcard/ui.xml');
  const xml = adb('shell', 'cat', '/sdcard/ui.xml');
  for (const node of xml.match(/<node [^>]*>/g) ?? []) {
    const labels = [/ text="([^"]*)"/.exec(node)?.[1], / content-desc="([^"]*)"/.exec(node)?.[1]];
    const label = labels.find((l) => l && re.test(l));
    const b = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
    if (label && b) {
      adb('shell', 'input', 'tap', String((Number(b[1]) + Number(b[3])) >> 1), String((Number(b[2]) + Number(b[4])) >> 1));
      return label;
    }
  }
  return null;
}
const screenshot = (name) => fs.writeFileSync(`${name}.png`, execFileSync(ADB, ['exec-out', 'screencap', '-p']));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Back to Chrome, out of a file picker left open.
function chromeInFront() {
  for (let i = 0; i < 6; i++) {
    const a = adb('shell', 'dumpsys', 'activity', 'activities');
    const resumed = /topResumedActivity=.*?\{[^}]*? ([\w.]+)\//.exec(a)?.[1] ?? '';
    if (resumed === 'com.android.chrome') return;
    adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    execFileSync('powershell.exe', ['-c', 'Start-Sleep -Milliseconds 800']);
  }
}

(async () => {
  chromeInFront();
  adb('logcat', '-c');
  const browser = await chromium.connectOverCDP('http://localhost:9222');
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? (await context.newPage());
  // Playwright makes Chrome save downloads where Playwright runs (a path that the phone has not):
  // back to Chrome's own downloads.
  await (await browser.newBrowserCDPSession()).send('Browser.setDownloadBehavior', { behavior: 'default' });
  const events = [];
  page.on('crash', () => events.push('PAGE CRASHED'));
  page.on('pageerror', (e) => events.push(`pageerror: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && events.push(`console: ${m.text()}`));
  await page.goto(url);
  await page.getByText('Ready, all processing').waitFor({ timeout: 60000 });
  log(`ready; ${systemMemory()}; Chrome ${JSON.stringify(chromeMemory())}`);

  // Remove the earlier MP3 if any, to see the new one.
  try { adb('shell', 'rm', '-f', '/sdcard/Download/00092_Wireless GO.mp3'); } catch {}

  // Open: Android's own file picker.
  await page.getByRole('button', { name: 'Open audio files' }).first().click();
  // Whatever Android shows on the way (a permission, a chooser of apps), then the file.
  let picked = null;
  for (let step = 0; step < 8 && !picked; step++) {
    await sleep(2000);
    screenshot(`${label}-picker-${step}`);
    picked = tapText(/^00092_Wireless GO\.WAV$/);
    if (picked) break;
    const tapped =
      tapText(/^Don.t allow$/) ?? tapText(/^Downloads?$/) ?? tapText(/Show roots/i);
    log(`  picker step ${step}: tapped ${tapped}`);
  }
  log(`picked: ${picked}`);
  if (!picked) { screenshot(`${label}-nopick`); throw new Error('file not found in the picker'); }

  // Import: watch memory until a message.
  let peak = { total: 0, top: 0 };
  const watch = setInterval(() => {
    try {
      const m = chromeMemory();
      if (m.total > peak.total) peak = m;
    } catch {}
  }, 700);
  const outcome = async (re, timeout) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (events.includes('PAGE CRASHED')) return 'PAGE CRASHED';
      try {
        const t = await page.locator('.toast').textContent({ timeout: 1000 });
        if (t && re.test(t)) return t.trim();
      } catch {}
      await sleep(500);
    }
    return 'timed out';
  };
  const imported = await outcome(/Imported|Could not|failed/i, 300000);
  log(`import: ${imported}`);
  log(`  peak Chrome memory so far: ${JSON.stringify(peak)}; ${systemMemory()}`);
  screenshot(`${label}-imported`);
  if (!/^Imported/.test(imported)) return finish();

  // Export to MP3; the file is also kept as the page hands it to Chrome, to check it here.
  await page.evaluate(() => {
    const create = URL.createObjectURL;
    URL.createObjectURL = (blob) => {
      window.lastBlob = blob;
      return create(blob);
    };
  });
  await page.getByRole('button', { name: 'Export' }).first().click();
  const dialog = page.locator('dialog[open]');
  await dialog.getByLabel('Format').selectOption({ label: 'MP3 Files' });
  await dialog.getByRole('button', { name: 'Export' }).click();
  const exported = await outcome(/Exported|Export failed/i, 300000);
  log(`export: ${exported}`);
  const mp3 = await page.evaluate(async () => {
    const b = window.lastBlob;
    if (!b) return null;
    const bytes = new Uint8Array(await b.arrayBuffer());
    // The first MPEG frame header: 0xFFFx, its bit rate and rate.
    let i = 0;
    while (i < bytes.length - 1 && !(bytes[i] === 0xff && (bytes[i + 1] & 0xe0) === 0xe0)) i++;
    const xing = new TextDecoder().decode(bytes.subarray(i, i + 200)).match(/Xing|Info/)?.[0];
    const frames = xing ? new DataView(bytes.buffer).getUint32(i + bytes.subarray(i, i + 200).findIndex((_, k) => /Xing|Info/.test(new TextDecoder().decode(bytes.subarray(i + k, i + k + 4)))) + 8) : 0;
    return { size: bytes.length, header: [...bytes.subarray(i, i + 4)].map((x) => x.toString(16)).join(' '), tag: xing, seconds: (frames * 1152) / 48000 };
  });
  log(`MP3 made in the phone's browser: ${JSON.stringify(mp3)}`);
  await sleep(3000);
  try { log(`file: ${adb('shell', 'ls', '-la', '/sdcard/Download/').split('\n').filter((l) => /00092/.test(l)).join(' | ').trim()}`); } catch {}
  screenshot(`${label}-exported`);
  finish();

  function finish() {
    clearInterval(watch);
    log(`peak Chrome memory (PSS, MB): ${JSON.stringify(peak)}`);
    const killed = adb('logcat', '-d').split('\n').filter((l) => /lowmemorykiller|lmkd.*Kill|Renderer process.*(crash|kill)|OOM|Out of memory/i.test(l));
    log(`low-memory kills and renderer crashes in logcat: ${killed.length}`);
    for (const l of killed.slice(0, 8)) console.log('   ', l.trim().slice(0, 200));
    if (events.length) console.log('events:', events.slice(0, 10).join('\n  '));
    browser.close().then(() => process.exit(0));
  }
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
