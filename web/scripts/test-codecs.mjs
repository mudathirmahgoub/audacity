// Round trips through every encoder and decoder of the codecs module, in Node.
//   node scripts/test-codecs.mjs
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const m = await require('../public/engine/audacity-codecs.js')();

console.log(m.versions());
let failures = 0;
const check = (name, ok, info) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(34)} ${info}`);
  if (!ok) failures++;
};

const tone = (rate, seconds = 1, nc = 2) =>
  Array.from({ length: nc }, (_, c) =>
    Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => 0.5 * Math.sin((2 * Math.PI * (440 + 110 * c) * i) / rate)),
  );
// Error of b against a, in dB below the signal, after aligning by up to `maxLag` samples (codec delay).
function snr(a, b, maxLag = 4000) {
  let best = -Infinity;
  const n = Math.min(a.length, b.length) - maxLag - 1;
  for (let lag = 0; lag <= maxLag; lag += lag < 64 ? 1 : 1) {
    let sig = 0, err = 0;
    for (let i = 1000; i < n; i += 3) {
      sig += a[i] * a[i];
      const d = a[i] - b[i + lag];
      err += d * d;
    }
    best = Math.max(best, 10 * Math.log10(sig / Math.max(err, 1e-20)));
    if (best > 60) break;
  }
  return best;
}
const msg = (e) => (m.getExceptionMessage ? m.getExceptionMessage(e).join(': ') : String(e));

function roundTrip(name, format, options, decoder, rate, minSnr, nc = 2, expectRate = rate) {
  const input = tone(rate, 1, nc);
  try {
    const t0 = performance.now();
    const files = m.encode(format, options, input, rate);
    const out = m.decode(decoder, files[0]);
    // Resampled (Opus decodes at 48 kHz): compare the level, not the samples.
    const s =
      expectRate === rate
        ? snr(input[0], out.channels[0])
        : 20 * Math.log10(out.channels[0].reduce((p, v) => Math.max(p, Math.abs(v)), 0) / 0.5) + 100;
    const lenOk = Math.abs(out.channels[0].length - (input[0].length * expectRate) / rate) < 3000;
    check(
      name,
      out.sampleRate === expectRate && out.channels.length === nc && lenOk && s > minSnr,
      `${files[0].length} B, ${out.info}, ${out.sampleRate} Hz, ${out.channels.length} ch, ${out.channels[0].length} fr, SNR ${s.toFixed(1)} dB, ${(performance.now() - t0).toFixed(0)} ms`,
    );
    return files;
  } catch (e) {
    check(name, false, msg(e));
  }
}

const SF = { WAV: 0x010000, AIFF: 0x020000, AU: 0x030000, CAF: 0x180000, W64: 0x0b0000, RF64: 0x220000, FLAC: 0x170000, OGG: 0x200000 };
const SUB = { PCM_16: 2, PCM_24: 3, PCM_32: 4, FLOAT: 6, ULAW: 0x10, VORBIS: 0x60, OPUS: 0x64, PCM_U8: 5 };
roundTrip('WAV 16-bit (libsndfile)', 'sndfile', { format: SF.WAV | SUB.PCM_16 }, 'sndfile', 44100, 80);
roundTrip('WAV 24-bit', 'sndfile', { format: SF.WAV | SUB.PCM_24 }, 'sndfile', 48000, 120);
roundTrip('WAV 32-bit float', 'sndfile', { format: SF.WAV | SUB.FLOAT }, 'sndfile', 96000, 140);
roundTrip('AIFF 16-bit', 'sndfile', { format: SF.AIFF | SUB.PCM_16 }, 'sndfile', 44100, 80);
roundTrip('AU u-law', 'sndfile', { format: SF.AU | SUB.ULAW }, 'sndfile', 8000, 30, 1);
roundTrip('CAF 24-bit', 'sndfile', { format: SF.CAF | SUB.PCM_24 }, 'sndfile', 44100, 120);
roundTrip('W64 32-bit', 'sndfile', { format: SF.W64 | SUB.PCM_32 }, 'sndfile', 44100, 120);
roundTrip('RF64 float', 'sndfile', { format: SF.RF64 | SUB.FLOAT }, 'sndfile', 44100, 140);
roundTrip('FLAC via libsndfile', 'sndfile', { format: SF.FLAC | SUB.PCM_16 }, 'sndfile', 44100, 80);
roundTrip('Ogg Vorbis via libsndfile', 'sndfile', { format: SF.OGG | SUB.VORBIS }, 'sndfile', 44100, 15);
roundTrip('Ogg Opus via libsndfile', 'sndfile', { format: SF.OGG | SUB.OPUS }, 'sndfile', 48000, 10);
roundTrip('MP3 preset Standard (LAME)', 'mp3', { mode: 'SET', quality: 2 }, 'mpg123', 44100, 15);
roundTrip('MP3 preset Excessive', 'mp3', { mode: 'SET', quality: 0 }, 'mpg123', 48000, 15);
roundTrip('MP3 VBR q2', 'mp3', { mode: 'VBR', quality: 2 }, 'mpg123', 44100, 15);
roundTrip('MP3 ABR 128', 'mp3', { mode: 'ABR', bitrate: 128 }, 'mpg123', 32000, 15);
roundTrip('MP3 CBR 320 mono', 'mp3', { mode: 'CBR', bitrate: 320 }, 'mpg123', 44100, 15, 1);
roundTrip('MP3 CBR 64 at 22050', 'mp3', { mode: 'CBR', bitrate: 64 }, 'mpg123', 22050, 10);
roundTrip('Ogg Vorbis q6 (libvorbis)', 'ogg', { quality: 6 }, 'vorbis', 44100, 15);
roundTrip('Ogg Vorbis q0 mono', 'ogg', { quality: 0 }, 'vorbis', 22050, 8, 1);
roundTrip('FLAC 16-bit level 5', 'flac', { bitDepth: '16', level: 5 }, 'flac', 44100, 80);
roundTrip('FLAC 24-bit level 8', 'flac', { bitDepth: '24', level: 8 }, 'flac', 96000, 120);
roundTrip('Opus 128k VBR (libopusenc)', 'opus', { bitrate: 128000, vbrMode: 1 }, 'opus', 48000, 10);
roundTrip('Opus auto, from 44.1 kHz', 'opus', {}, 'opus', 44100, 97, 2, 48000);
roundTrip('Opus CBR 32k mono speech 60ms', 'opus', { bitrate: 32000, vbrMode: 0, application: 2048, frameDuration: 600 }, 'opus', 16000, 97, 1, 48000);
roundTrip('MP2 192k MPEG-1 (twolame)', 'mp2', { bitrate: 192 }, 'mpg123', 44100, 10);
roundTrip('MP2 64k MPEG-2', 'mp2', { bitrate: 64 }, 'mpg123', 22050, 5);
roundTrip('WavPack 16-bit normal', 'wavpack', { quality: 1, bitDepth: 16 }, 'wavpack', 44100, 80);
roundTrip('WavPack 24-bit very high', 'wavpack', { quality: 3, bitDepth: 24 }, 'wavpack', 48000, 120);
roundTrip('WavPack 32-bit float', 'wavpack', { quality: 1, bitDepth: 32 }, 'wavpack', 44100, 140);
const hybrid = roundTrip('WavPack hybrid 4.0 bps + .wvc', 'wavpack', { bitDepth: 16, hybrid: true, bitRate: 40, correction: true }, 'wavpack', 44100, 20);
check('WavPack correction file', hybrid?.length === 2 && hybrid[1].length > 1000, `${hybrid?.[1]?.length} B`);

// FFmpeg: Audacity's FFmpeg export formats, decoded back by FFmpeg.
const ff = await require('../public/engine/audacity-ffmpeg.js')();
console.log(ff.version());
function ffRoundTrip(name, format, options, rate, nc, minSnr) {
  const input = tone(rate, 1, nc);
  try {
    const t0 = performance.now();
    const file = ff.encode(format, options, input, rate);
    const out = ff.decode(file, `audio.${format}`);
    const s = snr(input[0], out.channels[0]);
    const lenOk = Math.abs(out.channels[0].length - input[0].length) < 4000;
    check(name, out.sampleRate === rate && out.channels.length === nc && lenOk && s > minSnr,
      `${file.length} B, ${out.info}, ${out.sampleRate} Hz, ${out.channels.length} ch, ${out.channels[0].length} fr, SNR ${s.toFixed(1)} dB, ${(performance.now() - t0).toFixed(0)} ms`);
  } catch (e) {
    check(name, false, ff.getExceptionMessage ? ff.getExceptionMessage(e).join(': ') : String(e));
  }
}
ffRoundTrip('M4A AAC 256k (FFmpeg)', 'm4a', { quality: 256 }, 44100, 2, 10);
ffRoundTrip('M4A AAC mono 98k', 'm4a', { quality: 98 }, 48000, 1, 10);
ffRoundTrip('AC3 192k', 'ac3', { bitrate: 192000 }, 48000, 2, 10);
ffRoundTrip('AMR-NB 12.2k (opencore)', 'amr', { bitrate: 12200 }, 8000, 1, 3);
ffRoundTrip('WMA v2 128k', 'wma', { bitrate: 128000 }, 44100, 2, 5);
// FFmpeg reads what the other encoders write.
for (const [name, format, options, rate] of [['MP3', 'mp3', { mode: 'CBR', bitrate: 192 }, 44100], ['Vorbis', 'ogg', {}, 44100],
  ['FLAC', 'flac', {}, 44100], ['Opus', 'opus', {}, 48000], ['WavPack', 'wavpack', {}, 44100], ['MP2', 'mp2', {}, 44100]]) {
  try {
    const out = ff.decode(m.encode(format, options, tone(rate), rate)[0], `audio.${format}`);
    check(`FFmpeg reads ${name}`, out.channels[0].length > rate * 0.9, out.info);
  } catch (e) {
    check(`FFmpeg reads ${name}`, false, ff.getExceptionMessage(e).join(': '));
  }
}

// Exports are written slice by slice (Session): uneven slices give the same file as one.
{
  const rate = 44100;
  const input = tone(rate, 1.3);
  const sliced = (session) => {
    for (let pos = 0; pos < input[0].length; pos += 10007) session.write(input.map((c) => c.subarray(pos, pos + 10007)));
    return session.finish();
  };
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  for (const [format, options] of [['sndfile', { format: 0x010002 }], ['sndfile', { format: 0x010006 }], ['mp3', {}], ['ogg', {}],
    ['flac', { bitDepth: '24' }], ['opus', {}], ['mp2', {}], ['wavpack', { hybrid: true, correction: true }]]) {
    const one = m.encode(format, options, input, rate);
    const many = sliced(new m.Session(format, options, 2, rate, input[0].length));
    // Ogg streams get a serial number of the time, and Opus a random one: compare their length only.
    const ok = format === 'ogg' || format === 'opus' ? Math.abs(one[0].length - many[0].length) < 64 : one.every((f, i) => same(f, many[i]));
    check(`sliced = whole: ${format} ${JSON.stringify(options)}`, ok, `${many[0].length} B`);
  }
  for (const format of ['m4a', 'ac3', 'wma']) {
    const one = ff.encode(format, {}, input, rate);
    const many = sliced(new ff.Session(format, {}, 2, rate));
    check(`sliced = whole: FFmpeg ${format}`, same(one, many), `${many.length} B`);
  }
}

const formats = m.sndfileFormats(2, 44100);
check('libsndfile formats', formats.length > 15, formats.map((f) => `${f.extension}(${f.encodings.length})`).join(' '));
try {
  m.decode('mpg123', new Uint8Array(1000));
  check('garbage as MP3', false, 'no error');
} catch (e) {
  check('garbage as MP3', true, msg(e));
}
process.exit(failures ? 1 : 0);
