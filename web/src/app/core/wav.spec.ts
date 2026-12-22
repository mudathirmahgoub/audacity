import { describe, expect, it } from 'vitest';

import { encodeWav } from './wav';

describe('encodeWav', () => {
  it('writes a 16-bit stereo header and clips', async () => {
    const blob = encodeWav([new Float32Array([0, 1, -1]), new Float32Array([0.5, 2, -2])], 48000, 'pcm16', false);
    const view = new DataView(await blob.arrayBuffer());
    expect(view.getUint32(24, true)).toBe(48000);
    expect(view.getUint16(22, true)).toBe(2);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(3 * 2 * 2);
    expect(view.getInt16(44 + 2, true)).toBe(16384); // 0.5, right channel of frame 0
    expect(view.getInt16(44 + 6, true)).toBe(32767); // 2 clipped
    expect(view.getInt16(44 + 10, true)).toBe(-32768); // −2 clipped
  });

  it('writes 32-bit float and 24-bit PCM', async () => {
    const f = new DataView(await encodeWav([new Float32Array([0.25])], 44100, 'float32').arrayBuffer());
    expect(f.getUint16(20, true)).toBe(3);
    expect(f.getFloat32(44, true)).toBe(0.25);
    const p = new DataView(await encodeWav([new Float32Array([-1])], 44100, 'pcm24').arrayBuffer());
    expect(p.getUint16(34, true)).toBe(24);
    expect(p.getUint8(44) | (p.getUint8(45) << 8) | (p.getInt8(46) << 16)).toBe(-8388607);
  });
});
