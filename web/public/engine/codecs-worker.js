/*
 * Reads and writes audio files in a Web Worker, with Audacity's file format
 * libraries in WebAssembly (audacity-codecs.wasm) and, for the formats Audacity
 * handles through FFmpeg, FFmpeg's (audacity-ffmpeg.wasm, loaded only when needed).
 * Files never leave the browser.
 *
 *   -> { id, op: 'decode', bytes: Uint8Array, name }
 *   <- { id, ok: true, result: { channels, sampleRate, info, decoder } }
 *   -> { id, op: 'encode', format, options, channels, sampleRate }   (format 'ffmpeg:m4a' for FFmpeg)
 *   <- { id, ok: true, result: [Uint8Array...] }
 *   -> { id, op: 'sndfileFormats', channels, sampleRate }
 */

let codecs = null;
let ffmpeg = null;

function loadCodecs() {
  if (!codecs) {
    importScripts('audacity-codecs.js');
    codecs = AudacityCodecs({ locateFile: (file) => file });
  }
  return codecs;
}

function loadFFmpeg() {
  if (!ffmpeg) {
    importScripts('audacity-ffmpeg.js');
    ffmpeg = AudacityFFmpeg({ locateFile: (file) => file });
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
function decodersFor(bytes, name) {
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

async function decode(bytes, name) {
  const errors = [];
  for (const decoder of decodersFor(bytes, name)) {
    const module = await (decoder === 'ffmpeg' ? loadFFmpeg() : loadCodecs());
    try {
      const result = decoder === 'ffmpeg' ? module.decode(bytes, name) : module.decode(decoder, bytes);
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
      result = await decode(data.bytes, data.name);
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
