/**
 * WAV (RIFF) encoding, in the browser.
 *
 *   encodeWav([left, right], 44100, 'pcm16')   // Blob, audio/wav
 */

export type WavFormat = 'pcm16' | 'pcm24' | 'float32';

export function encodeWav(channels: Float32Array[], sampleRate: number, format: WavFormat, dither = true): Blob {
  const numChannels = channels.length;
  const frames = channels[0]?.length ?? 0;
  const bytesPerSample = format === 'pcm16' ? 2 : format === 'pcm24' ? 3 : 4;
  const blockAlign = numChannels * bytesPerSample;
  const dataBytes = frames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const text = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  text(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, format === 'float32' ? 3 : 1, true); // 3: IEEE float, 1: PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bytesPerSample * 8, true);
  text(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  // Triangular (TPDF) dither of one LSB, as Audacity's default for 16-bit export.
  const tpdf = () => Math.random() - Math.random();
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < numChannels; c++) {
      const s = channels[c][i];
      if (format === 'float32') {
        view.setFloat32(offset, s, true);
      } else if (format === 'pcm16') {
        let v = s * 32767 + (dither ? tpdf() : 0);
        v = Math.max(-32768, Math.min(32767, Math.round(v)));
        view.setInt16(offset, v, true);
      } else {
        let v = Math.round(s * 8388607);
        v = Math.max(-8388608, Math.min(8388607, v));
        view.setUint8(offset, v & 0xff);
        view.setUint8(offset + 1, (v >> 8) & 0xff);
        view.setUint8(offset + 2, (v >> 16) & 0xff);
      }
      offset += bytesPerSample;
    }
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

export function download(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
