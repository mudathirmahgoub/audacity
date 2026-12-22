/*
 * Runs Audacity's DSP (audacity-engine.wasm) in a Web Worker, so that long
 * effects never freeze the page. Everything stays in this browser.
 *
 *   -> { id, op: 'process',  name, params, channels: [Float32Array], sampleRate }
 *   -> { id, op: 'generate', name, params, numChannels, sampleRate }
 *   -> { id, op: 'analyze',  channels, sampleRate }
 *   <- { id, ok: true, channels } | { id, ok: true, result } | { id, ok: false, error }
 *   <- { type: 'ready', version } once loaded, or { type: 'failed', error }
 */
// The version of this worker's URL (?v=…), for the files it loads: never an old one from a cache.
const version = self.location.search;
importScripts('audacity-engine.js' + version);

const engine = AudacityEngine({ locateFile: (file) => file + version }).then(
  (module) => {
    postMessage({ type: 'ready', version: module.version() });
    return module;
  },
  (error) => {
    postMessage({ type: 'failed', error: String(error && error.message ? error.message : error) });
    throw error;
  },
);

function messageOf(module, error) {
  if (module.getExceptionMessage && typeof error === 'object' && error !== null && !(error instanceof Error)) {
    try {
      const [, message] = module.getExceptionMessage(error);
      return message;
    } catch {}
  }
  if (typeof error === 'number' && module.getExceptionMessage) {
    try {
      return module.getExceptionMessage(error)[1];
    } catch {}
  }
  return String(error && error.message ? error.message : error);
}

onmessage = async ({ data }) => {
  const module = await engine;
  const { id } = data;
  try {
    if (data.op === 'analyze') {
      postMessage({ id, ok: true, result: module.analyze(data.channels, data.sampleRate) });
      return;
    }
    const channels =
      data.op === 'process'
        ? module.process(data.name, data.params, data.channels, data.sampleRate)
        : module.generate(data.name, data.params, data.numChannels, data.sampleRate);
    postMessage({ id, ok: true, channels }, channels.map((c) => c.buffer));
  } catch (error) {
    postMessage({ id, ok: false, error: messageOf(module, error) });
  }
};
