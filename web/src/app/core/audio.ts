/** Resamples with the browser's (Web Audio) resampler, as needed between rates of files and of the project. */
export async function resample(channels: Float32Array[], from: number, to: number): Promise<Float32Array[]> {
  if (from === to || !channels.length) return channels;
  const length = Math.max(1, Math.round((channels[0].length * to) / from));
  const offline = new OfflineAudioContext(channels.length, length, to);
  const buffer = offline.createBuffer(channels.length, Math.max(1, channels[0].length), from);
  channels.forEach((c, i) => buffer.copyToChannel(c as Float32Array<ArrayBuffer>, i));
  const source = offline.createBufferSource();
  source.buffer = buffer;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  return Array.from({ length: rendered.numberOfChannels }, (_, i) => rendered.getChannelData(i).slice());
}
