// Makes a file of every extension Audacity imports, for e2e/formats.spec.ts, into
// .cache/fixtures/files, with .cache/fixtures/manifest.json listing them.
//
//   node scripts/make-fixtures.mjs
//
// Sources: the wasm codecs of this app (libsndfile, LAME, twolame, libvorbis, libFLAC,
// libopus, WavPack, FFmpeg's AMR), a native FFmpeg built from the same source
// (.cache/native-ffmpeg/src/ffmpeg, for the containers and codecs that only FFmpeg
// writes), and samples of FFmpeg's FATE suite (.cache/fixtures/fate) for the formats
// that nothing here can write (Monkey's Audio, Shorten, TAK, Musepack, DTS…).
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const WEB = new URL('..', import.meta.url).pathname;
const OUT = join(WEB, '.cache/fixtures/files');
const FATE = join(WEB, '.cache/fixtures/fate');
const FFMPEG = join(WEB, '.cache/native-ffmpeg/src/ffmpeg');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const codecs = await require('../public/engine/audacity-codecs.js')();
const ffwasm = await require('../public/engine/audacity-ffmpeg.js')();
const manifest = [];
const add = (file, source) => manifest.push({ file, ext: file.split('.').pop().toLowerCase(), source });

const RATE = 44100;
const signal = (rate = RATE, nc = 2, seconds = 1.5) =>
  Array.from({ length: nc }, (_, c) =>
    Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => 0.4 * Math.sin((2 * Math.PI * (330 + 110 * c) * i) / rate)),
  );

// --- libsndfile: every major format, with an encoding it takes -------------------------
for (const nc of [2, 1]) {
  for (const f of codecs.sndfileFormats(nc, RATE)) {
    if (f.extension === 'raw') continue; // headerless: Audacity imports it with "Raw Data"
    if (f.extension === 'sd2') continue; // needs a resource fork, which only macOS writes
    const name = `sndfile-${f.name.replace(/[^A-Za-z0-9]+/g, '_')}.${f.extension}`;
    if (manifest.some((m) => m.file === name)) continue;
    const enc = f.encodings.find((e) => /16 bit/.test(e.name)) ?? f.encodings[0];
    try {
      const [bytes] = codecs.encode('sndfile', { format: f.format | enc.format }, signal(RATE, nc), RATE);
      writeFileSync(join(OUT, name), bytes);
      add(name, `libsndfile: ${f.name}, ${enc.name}`);
    } catch (e) {
      console.log(`skip ${name}: ${codecs.getExceptionMessage(e)[1]}`);
    }
  }
}
// Audacity's extra libsndfile extensions.
for (const [from, to] of [
  ['sndfile-AIFF_Apple_SGI_.aiff', 'sndfile-aif.aif'],
  ['sndfile-AU_Sun_NeXT_.au', 'sndfile-snd.snd'],
  ['sndfile-IRCAM_.sf', 'sndfile-ircam.ircam'],
  ['sndfile-IFF_Amiga_IFF_SVX8_SV16_.iff', 'sndfile-svx.svx'],
]) {
  if (existsSync(join(OUT, from))) {
    copyFileSync(join(OUT, from), join(OUT, to));
    add(to, `libsndfile, as .${to.split('.').pop()}`);
  }
}

// --- The other libraries of Audacity ---------------------------------------------------
const lib = (name, format, options, rate = RATE, nc = 2) => {
  const [bytes] = codecs.encode(format, options, signal(rate, nc), rate);
  writeFileSync(join(OUT, name), bytes);
  add(name, format);
};
lib('lame.mp3', 'mp3', { mode: 'SET', quality: 2 });
lib('twolame.mp2', 'mp2', { bitrate: 192 });
lib('twolame.mpa', 'mp2', { bitrate: 192 });
lib('vorbis.ogg', 'ogg', { quality: 5 });
lib('vorbis.mogg', 'ogg', { quality: 5 });
lib('opus.opus', 'opus', {}, 48000);
lib('libflac.flac', 'flac', {});
lib('libflac.flc', 'flac', {});
lib('wavpack.wv', 'wavpack', {});
writeFileSync(join(OUT, 'opencore.amr'), ffwasm.encode('amr', { bitrate: 12200 }, signal(8000, 1), 8000));
add('opencore.amr', 'FFmpeg + opencore-amr');

// --- Native FFmpeg: containers and codecs only FFmpeg writes ---------------------------
const ff = (name, ...args) => {
  try {
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=440:d=1.5:r=44100',
      '-f', 'lavfi', '-i', 'sine=f=550:d=1.5:r=44100', '-filter_complex', '[0][1]amerge=inputs=2', ...args, join(OUT, name)]);
    add(name, `FFmpeg ${args.join(' ')}`);
  } catch (e) {
    console.log(`skip ${name}: ${String(e.stderr || e).trim().split('\n').pop()}`);
  }
};
ff('aac.aac', '-c:a', 'aac');
ff('aac.m4a', '-c:a', 'aac');
ff('aac.m4b', '-c:a', 'aac', '-f', 'ipod');
ff('aac.m4r', '-c:a', 'aac', '-f', 'ipod');
ff('alac.m4a', '-c:a', 'alac');
ff('aac.mp4', '-c:a', 'aac');
ff('aac.mov', '-c:a', 'aac');
ff('aac.3gp', '-c:a', 'aac', '-ac', '1', '-ar', '16000');
ff('aac.3g2', '-c:a', 'aac', '-ac', '1', '-ar', '16000');
ff('pcm.mj2', '-c:a', 'pcm_s16be');
ff('ac3.ac3', '-c:a', 'ac3');
ff('eac3.eac3', '-c:a', 'eac3');
ff('dca.dts', '-c:a', 'dca', '-strict', '-2', '-ar', '48000');
ff('wmav2.wma', '-c:a', 'wmav2');
ff('wmav1.asf', '-c:a', 'wmav1');
ff('wmav2.wmv', '-c:a', 'wmav2');
ff('pcm.avi', '-c:a', 'pcm_s16le');
ff('mp2.avi', '-c:a', 'mp2');
ff('adpcm.flv', '-c:a', 'adpcm_swf', '-ar', '44100');
ff('flac.mka', '-c:a', 'flac');
ff('vorbis.mkv', '-c:a', 'vorbis', '-strict', '-2');
ff('opus.webm', '-c:a', 'opus', '-strict', '-2', '-ar', '48000');
ff('mp2.mpg', '-c:a', 'mp2');
ff('mp2.mpeg', '-c:a', 'mp2');
ff('mp2.ts', '-c:a', 'mp2');
ff('aac.m2t', '-c:a', 'aac', '-f', 'mpegts');
ff('aac.m2ts', '-c:a', 'aac', '-f', 'mpegts');
ff('aac.mts', '-c:a', 'aac', '-f', 'mpegts');
ff('tta.tta', '-c:a', 'tta');
ff('real144.ra', '-c:a', 'real_144', '-ac', '1', '-ar', '8000');
ff('real144.rm', '-c:a', 'real_144', '-ac', '1', '-ar', '8000');
ff('yamaha.mmf', '-c:a', 'adpcm_yamaha', '-ac', '1', '-ar', '8000');
ff('pcm.nut', '-c:a', 'pcm_s16le');
ff('pcm.mxf', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '1', '-f', 'mxf_opatom');
ff('alaw.al', '-c:a', 'pcm_alaw', '-f', 'alaw', '-ac', '1', '-ar', '8000');
ff('mulaw.ul', '-c:a', 'pcm_mulaw', '-f', 'mulaw', '-ac', '1', '-ar', '8000');
ff('s16le.sw', '-f', 's16le', '-ac', '1');
ff('u16le.uw', '-f', 'u16le', '-ac', '1');
ff('s8.sb', '-f', 's8', '-ac', '1');
ff('u8.ub', '-f', 'u8', '-ac', '1');
ff('s8.s8', '-f', 's8', '-ac', '1');
ff('u8.u8', '-f', 'u8', '-ac', '1');
ff('s16be.s16be', '-f', 's16be', '-ac', '1');
ff('u16be.u16be', '-f', 'u16be', '-ac', '1');
ff('adx.adx', '-c:a', 'adpcm_adx');
ff('ast.ast', '-c:a', 'pcm_s16be_planar', '-f', 'ast');
ff('latm.loas', '-c:a', 'aac', '-f', 'latm');
ff('latm.latm', '-c:a', 'aac', '-f', 'latm');
ff('s302m.302', '-c:a', 's302m', '-strict', '-2', '-ar', '48000', '-f', 'mpegts');
ff('gsm.gsm', '-c:a', 'gsm', '-ac', '1', '-ar', '8000');
ff('pcm.aifc', '-c:a', 'pcm_alaw', '-f', 'aiff');
ff('pcm.wav', '-c:a', 'pcm_s24le');
ff('nellymoser.flv', '-c:a', 'nellymoser', '-ac', '1', '-ar', '22050');

// --- FFmpeg's FATE samples, for formats that nothing here writes ---------------------
for (const [file, name] of [
  ['luckynight-partial.ape', 'monkeys.ape'],
  ['luckynight-partial.ape', 'monkeys.mac'],
  ['luckynight-partial.ape', 'monkeys.apl'],
  ['luckynight-partial.shn', 'shorten.shn'],
  ['luckynight-partial.tak', 'tak.tak'],
  ['luckynight-partial.tta', 'fate-tta.tta'],
  ['luckynight-partial.mlp', 'mlp.mlp'],
  ['ticket-1726-monocut.thd', 'truehd.thd'],
  ['luckynight-partial.wv', 'fate-wavpack.wv'],
  ['luckynight-partial.wma', 'fate-wmalossless.wma'],
  ['luckynight-partial.rmvb', 'fate-cook.rmvb'],
  ['inside.m4a', 'fate-alac.m4a'],
  ['inside-mp7.mpc', 'musepack7.mpc'],
  ['inside-mp8.mpc', 'musepack8.mpc8'],
  ['dts_es.dts', 'fate-dts.dts'],
  ['dts_es.dts', 'fate-dts.dtshd'],
  ['seed-12k65.awb', 'amrwb.awb'],
  ['ra_cook.rm', 'cook.rm'],
  ['ra_288.rm', 'ra288.rm'],
  ['ra3.ra', 'ra3.ra'],
  ['csi_miami_stereo_128_spx.eac3', 'fate.eac3'],
  ['mc_sich_at3_066_small.wav', 'atrac3.wav'],
  ['8svx_fib.iff', '8svx.iff'],
  ['gsm-ciao.wav', 'gsm-ms.wav'],
  ['lsl7sample.sol', 'sierra.sol'],
  ['evrc.qcp', 'evrc.qcp'],
  ['excellent.aud', 'westwood.wsaud'],
  ['ergon.xwma', 'xwma.xwma'],
  ['nist-ulaw.nist', 'nist.nist'],
  ['nist-ulaw.nist', 'nist.sph'],
  ['achterba.vqf', 'twinvq.vqf'],
]) {
  if (existsSync(join(FATE, file))) {
    copyFileSync(join(FATE, file), join(OUT, name));
    add(name, `FATE sample ${file}`);
  }
}

writeFileSync(join(WEB, '.cache/fixtures/manifest.json'), JSON.stringify(manifest, null, 2));
const exts = [...new Set(manifest.map((m) => m.ext))].sort();
console.log(`${manifest.length} files, ${exts.length} extensions: ${exts.join(' ')}`);
