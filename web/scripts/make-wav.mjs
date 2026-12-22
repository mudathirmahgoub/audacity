// Makes a long WAV, as a RØDE Wireless GO II records on board, for scripts/android/run.cjs:
//   node scripts/make-wav.mjs "00092_Wireless GO.WAV" 1800   (seconds; 1800 is 345 MB)
import { openSync, writeSync, closeSync } from 'node:fs';
// A 32-bit float, 48 kHz, mono WAV of argv[3] seconds, as a Wireless GO II records on board.
const [path, seconds] = [process.argv[2], Number(process.argv[3])];
const rate = 48000, n = rate * seconds, fd = openSync(path, 'w');
const h = Buffer.alloc(44);
h.write('RIFF', 0); h.writeUInt32LE(36 + n * 4, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(3, 20);
h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(32, 34);
h.write('data', 36); h.writeUInt32LE(n * 4, 40); writeSync(fd, h);
const block = new Float32Array(rate);
for (let s = 0; s < seconds; s++) {
  for (let i = 0; i < rate; i++) { const t = s * rate + i; block[i] = 0.25 * Math.sin(t * 0.0573) * (0.6 + 0.4 * Math.sin(t / 9000)) + 0.02 * (Math.random() - 0.5); }
  writeSync(fd, Buffer.from(block.buffer));
}
closeSync(fd);
