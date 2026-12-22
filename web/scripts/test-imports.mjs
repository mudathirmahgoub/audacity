// Imports every file of .cache/fixtures (scripts/make-fixtures.mjs) through the real
// public/engine/codecs-worker.js, run in Node, and prints what read it.
//   node scripts/test-imports.mjs
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const WEB = new URL('..', import.meta.url).pathname;
const ENGINE = join(WEB, 'public/engine');
// The worker locates its .wasm next to itself, as in the browser.
process.chdir(ENGINE);
const replies = new Map();
const context = {
  importScripts: (file) => {
    const mod = require(join(ENGINE, file));
    context[file.includes('ffmpeg') ? 'AudacityFFmpeg' : 'AudacityCodecs'] = mod;
  },
  postMessage: (data) => replies.get(data.id)?.(data),
  console,
  Uint8Array,
  Float32Array,
  String,
  Error,
};
vm.createContext(context);
vm.runInContext(readFileSync(join(ENGINE, 'codecs-worker.js'), 'utf8'), context);
let id = 0;
const call = (message) =>
  new Promise((resolve) => {
    const i = ++id;
    replies.set(i, resolve);
    context.onmessage({ data: { id: i, ...message } });
  });

const manifest = JSON.parse(readFileSync(join(WEB, '.cache/fixtures/manifest.json'), 'utf8'));
let failed = 0;
for (const { file } of manifest) {
  const bytes = new Uint8Array(readFileSync(join(WEB, '.cache/fixtures/files', file)));
  const r = await call({ op: 'decode', file: bytes, name: file });
  if (r.ok) {
    const { decoder, sampleRate, channels, info } = r.result;
    console.log(`ok   ${file.padEnd(36)} ${decoder.padEnd(8)} ${String(sampleRate).padStart(6)} Hz ${channels.length} ch ${(channels[0].length / sampleRate).toFixed(2)} s  ${info}`);
  } else {
    failed++;
    console.log(`FAIL ${file.padEnd(36)} ${r.error.slice(0, 220)}`);
  }
}
console.log(`${manifest.length - failed}/${manifest.length} imported`);
process.exit(failed ? 1 : 0);
