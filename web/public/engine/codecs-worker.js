/*
 * Reads and writes audio files in a Web Worker, with Audacity's file format
 * libraries in WebAssembly (audacity-codecs.wasm) and, for the formats Audacity
 * handles through FFmpeg, FFmpeg's (audacity-ffmpeg.wasm, loaded only when needed).
 * Files never leave the browser.
 *
 *   -> { id, op: 'decode', file: File | Blob | Uint8Array, name }   (read on demand, never whole)
 *   <- { id, ok: true, result: { channels, sampleRate, info, decoder } }
 *   -> { id, op: 'encode', format, options, channels, sampleRate }   (format 'ffmpeg:m4a' for FFmpeg)
 *   <- { id, ok: true, result: [Uint8Array...] }
 *   -> { id, op: 'sndfileFormats', channels, sampleRate }
 *
 * Long exports are streamed, so that a recording is never copied whole:
 *   -> { id, op: 'encodeStart', session, format, options, channels, sampleRate, frames }
 *   -> { id, op: 'encodeWrite', session, channels: [Float32Array...] }   (a slice; any number)
 *   -> { id, op: 'encodeFinish', session }  <- { id, ok: true, result: [Uint8Array...] }
 */

const sessions = new Map();

let codecs = null;
let ffmpeg = null;
// The version of this worker's URL (?v=…), for the files it loads: never an old one from a cache.
const version = typeof self === 'undefined' ? '' : self.location.search;

function loadCodecs() {
  if (!codecs) {
    importScripts('audacity-codecs.js' + version);
    codecs = AudacityCodecs({ locateFile: (file) => file + version });
  }
  return codecs;
}

function loadFFmpeg() {
  if (!ffmpeg) {
    importScripts('audacity-ffmpeg.js' + version);
    ffmpeg = AudacityFFmpeg({ locateFile: (file) => file + version });
  }
  return ffmpeg;
}

function messageOf(module, error) {
  if (module && module.getExceptionMessage && !(error instanceof Error)) {
    try {
      return module.getExceptionMessage(error)[1];
    } catch {}
  }
  return String(error && error.message ? error.message : error);
}

/**
 * The decoders to try, in order, as Audacity's importers would claim the file:
 * by its first bytes, then by its extension; libsndfile and FFmpeg last.
 */
function head(file, n) {
  if (file instanceof Uint8Array) return file.subarray(0, n);
  return new Uint8Array(new FileReaderSync().readAsArrayBuffer(file.slice(0, n)));
}

function decodersFor(file, name) {
  const bytes = head(file, 64);
  const ext = (name.match(/\.([^.]+)$/)?.[1] ?? '').toLowerCase();
  const tag = (offset, n) => String.fromCharCode(...bytes.subarray(offset, offset + n));
  const list = [];
  const ogg = tag(0, 4) === 'OggS';
  if (tag(0, 4) === 'fLaC') list.push('flac');
  if (ogg) {
    // The first packet says the codec: \x01vorbis, OpusHead or \x7FFLAC.
    const head = tag(28, 8);
    if (head.startsWith('\x01vorbis')) list.push('vorbis');
    else if (head.startsWith('OpusHead')) list.push('opus');
    else if (head.startsWith('\x7FFLAC')) list.push('oggflac');
  }
  if (tag(0, 4) === 'wvpk') list.push('wavpack');
  const mpegSync = bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0;
  if (tag(0, 3) === 'ID3' || mpegSync || ['mp3', 'mp2', 'mp1', 'mpa'].includes(ext)) list.push('mpg123');
  if (['flac', 'flc'].includes(ext)) list.push('flac');
  if (['ogg', 'oga', 'mogg'].includes(ext)) list.push('vorbis');
  if (['opus'].includes(ext)) list.push('opus');
  if (['wv'].includes(ext)) list.push('wavpack');
  list.push('sndfile', 'ffmpeg');
  return [...new Set(list)];
}

async function decode(file, name) {
  const errors = [];
  for (const decoder of decodersFor(file, name)) {
    const module = await (decoder === 'ffmpeg' ? loadFFmpeg() : loadCodecs());
    try {
      const result = decoder === 'ffmpeg' ? module.decode(file, name) : module.decode(decoder, file);
      return { ...result, decoder };
    } catch (error) {
      errors.push(`${decoder}: ${messageOf(module, error)}`);
    }
  }
  throw new Error(`No importer could read ${name} (${errors.join('; ')})`);
}

onmessage = async ({ data }) => {
  const { id } = data;
  let module = null;
  try {
    let result;
    if (data.op === 'decode') {
      result = await decode(data.file, data.name);
      postMessage({ id, ok: true, result }, result.channels.map((c) => c.buffer));
      return;
    }
    if (data.op === 'encode') {
      if (data.format.startsWith('ffmpeg:')) {
        module = await loadFFmpeg();
        result = [module.encode(data.format.slice(7), data.options, data.channels, data.sampleRate)];
      } else {
        module = await loadCodecs();
        result = module.encode(data.format, data.options, data.channels, data.sampleRate);
      }
      postMessage({ id, ok: true, result }, result.map((f) => f.buffer));
      return;
    }
    if (data.op === 'encodeStart') {
      const ffmpegFormat = data.format.startsWith('ffmpeg:');
      module = await (ffmpegFormat ? loadFFmpeg() : loadCodecs());
      const session = ffmpegFormat
        ? new module.Session(data.format.slice(7), data.options, data.channels, data.sampleRate)
        : new module.Session(data.format, data.options, data.channels, data.sampleRate, data.frames);
      sessions.set(data.session, { module, session, ffmpegFormat });
      postMessage({ id, ok: true, result: null });
      return;
    }
    if (data.op === 'encodeWrite' || data.op === 'encodeFinish') {
      const entry = sessions.get(data.session);
      if (!entry) throw new Error('The export was cancelled.');
      module = entry.module;
      try {
        if (data.op === 'encodeWrite') {
          entry.session.write(data.channels);
          postMessage({ id, ok: true, result: null });
          return;
        }
        const out = entry.session.finish();
        result = entry.ffmpegFormat ? [out] : out;
      } catch (error) {
        sessions.delete(data.session);
        entry.session.delete();
        throw error;
      }
      sessions.delete(data.session);
      entry.session.delete();
      postMessage({ id, ok: true, result }, result.map((f) => f.buffer));
      return;
    }
    if (data.op === 'sndfileFormats') {
      module = await loadCodecs();
      postMessage({ id, ok: true, result: module.sndfileFormats(data.channels, data.sampleRate) });
      return;
    }
    throw new Error(`Unknown operation ${data.op}`);
  } catch (error) {
    postMessage({ id, ok: false, error: messageOf(module, error) });
  }
};
