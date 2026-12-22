// Smoke test of the wasm engine in Node: every effect and generator, with sanity checks.
//   node scripts/test-engine.mjs
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const AudacityEngine = require('../public/engine/audacity-engine.js');

const m = await AudacityEngine();
const rate = 44100;
const tone = m.generate('tone', { frequency: 440, amplitude: 0.5, duration: 2 }, 2, rate);
const peak = (chs) => Math.max(...chs.map((c) => c.reduce((a, s) => Math.max(a, Math.abs(s)), 0)));
const db = (x) => (20 * Math.log10(x)).toFixed(2);
let failures = 0;
const check = (name, ok, info) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(14)} ${info}`);
  if (!ok) failures++;
};

console.log(m.version());
const a = m.analyze(tone, rate);
check('analyze', Math.abs(a.peakDb - -6.02) < 0.05, JSON.stringify(a));

const cases = [
  ['amplify', { gainDb: 6 }, (o) => Math.abs(peak(o) - 0.5 * 10 ** (6 / 20)) < 1e-3],
  ['normalize', { peakDb: -1 }, (o) => Math.abs(db(peak(o)) - -1) < 0.01],
  ['loudness', { lufs: -16 }, (o) => Math.abs(m.analyze(o, rate).lufs - -16) < 0.1],
  ['fadeIn', {}, (o) => Math.abs(o[0][0]) < 1e-6],
  ['fadeOut', { curve: 'cosine' }, (o) => Math.abs(o[0].at(-1)) < 1e-6],
  ['reverse', {}, (o) => o[0][0] === tone[0].at(-1)],
  ['invert', {}, (o) => o[0][100] === -tone[0][100]],
  ['repeat', { count: 2 }, (o) => o[0].length === tone[0].length * 3],
  ['bassTreble', { bass: 6, treble: -6 }, (o) => peak(o) > 0.1],
  ['lowPass', { cutoff: 100, order: 6 }, (o) => peak([o[0].slice(20000)]) < 0.05],
  ['highPass', { cutoff: 100, order: 2 }, (o) => peak([o[0].slice(20000)]) > 0.45],
  ['echo', { delay: 0.5, decay: 0.5 }, (o) => peak(o) > 0.5],
  ['phaser', {}, (o) => peak(o) > 0.05],
  ['wahwah', {}, (o) => peak(o) > 0.01],
  ['reverb', { tail: 1 }, (o) => o[0].length === tone[0].length + rate && peak([o[0].slice(-rate / 2)]) > 1e-4],
  ['compressor', { thresholdDb: -20, ratio: 10, makeupGainDb: 0 }, (o) => peak([o[0].slice(10000)]) < 0.3],
  ['limiter', { thresholdDb: -12, makeupTargetDb: -12 }, (o) => peak([o[0].slice(10000)]) < 0.3],
  ['changeTempo', { percent: 100 }, (o) => o[0].length === tone[0].length / 2 && peak(o) > 0.3],
  ['changePitch', { semitones: 12 }, (o) => o[0].length === tone[0].length && peak(o) > 0.3],
  ['changeSpeed', { percent: 100 }, (o) => o[0].length === tone[0].length / 2 && peak(o) > 0.45],
];
for (const [name, params, ok] of cases) {
  const t0 = performance.now();
  try {
    const out = m.process(name, params, tone, rate);
    check(name, ok(out), `len=${out[0].length} peak=${db(peak(out))}dB ${(performance.now() - t0).toFixed(0)}ms`);
  } catch (e) {
    check(name, false, String(m.getExceptionMessage?.(e) ?? e));
  }
}
// Pitch: count zero crossings of the shifted tone, ~880 Hz expected.
const up = m.process('changePitch', { semitones: 12 }, tone, rate)[0].slice(rate / 2, rate * 1.5);
let zc = 0;
for (let i = 1; i < up.length; i++) if ((up[i - 1] < 0) !== (up[i] < 0)) zc++;
check('pitch freq', Math.abs(zc / 2 - 880) < 10, `${zc / 2} Hz`);
for (const g of ['noise', 'silence']) {
  const out = m.generate(g, { type: 'pink', duration: 1 }, 1, rate);
  check(g, out[0].length === rate, `peak=${db(peak(out))}dB`);
}
try {
  m.process('nope', {}, tone, rate);
  check('unknown', false, 'no error');
} catch (e) {
  check('unknown', true, 'throws');
}
process.exit(failures ? 1 : 0);
