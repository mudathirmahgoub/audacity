/**
 * Drawing of waveforms on a canvas. A summary of min/max per block of samples
 * is kept per channel, so a zoomed-out view of an hour of audio is fast.
 */

const LEVELS = [64, 1024, 16384];

interface Summary {
  block: number;
  min: Float32Array;
  max: Float32Array;
  rms: Float32Array;
}

const summaries = new WeakMap<Float32Array, Summary[]>();

function summarize(data: Float32Array): Summary[] {
  let cached = summaries.get(data);
  if (cached) return cached;
  cached = [];
  // The first level from the samples, each next from the one before.
  let prev: Summary | null = null;
  for (const block of LEVELS) {
    const n = Math.ceil(data.length / block);
    const min = new Float32Array(n);
    const max = new Float32Array(n);
    const rms = new Float32Array(n);
    if (!prev) {
      for (let b = 0; b < n; b++) {
        let lo = Infinity, hi = -Infinity, sq = 0;
        const end = Math.min(data.length, (b + 1) * block);
        for (let i = b * block; i < end; i++) {
          const s = data[i];
          if (s < lo) lo = s;
          if (s > hi) hi = s;
          sq += s * s;
        }
        min[b] = lo;
        max[b] = hi;
        rms[b] = Math.sqrt(sq / Math.max(1, end - b * block));
      }
    } else {
      const ratio = block / prev.block;
      for (let b = 0; b < n; b++) {
        let lo = Infinity, hi = -Infinity, sq = 0, count = 0;
        const end = Math.min(prev.min.length, (b + 1) * ratio);
        for (let i = b * ratio; i < end; i++) {
          if (prev.min[i] < lo) lo = prev.min[i];
          if (prev.max[i] > hi) hi = prev.max[i];
          sq += prev.rms[i] * prev.rms[i];
          count++;
        }
        min[b] = lo;
        max[b] = hi;
        rms[b] = Math.sqrt(sq / Math.max(1, count));
      }
    }
    prev = { block, min, max, rms };
    cached.push(prev);
  }
  summaries.set(data, cached);
  return cached;
}

export interface WaveColors {
  background: string;
  selected: string;
  wave: string;
  rms: string;
  center: string;
  clip: string;
}

/**
 * Draws `data` between `top` and `top + height`, from time `t0` at `pps`
 * pixels per second, over `width` device pixels (`dpr` per CSS pixel).
 */
export function drawChannel(
  g: CanvasRenderingContext2D,
  data: Float32Array,
  rate: number,
  t0: number,
  pps: number,
  width: number,
  top: number,
  height: number,
  dpr: number,
  colors: WaveColors,
  gain = 1,
): void {
  const mid = top + height / 2;
  const half = (height / 2) * 0.95;
  const spp = rate / (pps * dpr); // samples per device pixel
  const first = t0 * rate;

  g.fillStyle = colors.center;
  g.fillRect(0, Math.round(mid), width, Math.max(1, dpr));

  if (spp < 1) {
    // Zoomed in: the samples themselves, joined, with dots when far apart.
    const i0 = Math.max(0, Math.floor(first) - 1);
    const i1 = Math.min(data.length, Math.ceil(first + width * spp) + 2);
    g.strokeStyle = colors.wave;
    g.lineWidth = Math.max(1, dpr);
    g.beginPath();
    for (let i = i0; i < i1; i++) {
      const x = (i - first) / spp;
      const y = mid - Math.max(-1, Math.min(1, data[i] * gain)) * half;
      if (i === i0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();
    if (spp < 0.15) {
      g.fillStyle = colors.wave;
      const r = 2 * dpr;
      for (let i = i0; i < i1; i++) {
        const x = (i - first) / spp;
        const y = mid - Math.max(-1, Math.min(1, data[i] * gain)) * half;
        g.fillRect(x - r, y - r, 2 * r, 2 * r);
      }
    }
    return;
  }

  const levels = summarize(data);
  const level = [...levels].reverse().find((l) => l.block <= spp) ?? null;
  for (let x = 0; x < width; x++) {
    const a = first + x * spp;
    const b = a + spp;
    if (b <= 0) continue;
    if (a >= data.length) break;
    let lo = Infinity, hi = -Infinity, rmsSq = 0, count = 0;
    if (!level) {
      const end = Math.min(data.length, Math.ceil(b));
      for (let i = Math.max(0, Math.floor(a)); i < end; i++) {
        const s = data[i];
        if (s < lo) lo = s;
        if (s > hi) hi = s;
        rmsSq += s * s;
        count++;
      }
    } else {
      const end = Math.min(level.min.length, Math.ceil(b / level.block));
      for (let k = Math.max(0, Math.floor(a / level.block)); k < end; k++) {
        if (level.min[k] < lo) lo = level.min[k];
        if (level.max[k] > hi) hi = level.max[k];
        rmsSq += level.rms[k] * level.rms[k];
        count++;
      }
    }
    if (!count) continue;
    lo *= gain;
    hi *= gain;
    const clipped = hi > 1 || lo < -1;
    const yTop = mid - Math.min(1, hi) * half;
    const yBottom = mid - Math.max(-1, lo) * half;
    g.fillStyle = colors.wave;
    g.fillRect(x, yTop, 1, Math.max(1, yBottom - yTop));
    const rms = Math.sqrt(rmsSq / count) * gain;
    const r = Math.min(Math.min(1, hi), rms) * half;
    const rl = Math.min(-Math.max(-1, lo), rms) * half;
    if (r > 0 || rl > 0) {
      g.fillStyle = colors.rms;
      g.fillRect(x, mid - r, 1, r + rl);
    }
    if (clipped) {
      g.fillStyle = colors.clip;
      if (hi > 1) g.fillRect(x, top, 1, 2 * dpr);
      if (lo < -1) g.fillRect(x, top + height - 2 * dpr, 1, 2 * dpr);
    }
  }
}

/** A step for the ticks of the ruler, so that labels are at least `minPx` apart. */
export function rulerStep(pps: number, minPx = 90): number {
  const steps = [0.0001, 0.0002, 0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  return steps.find((s) => s * pps >= minPx) ?? 7200;
}

export function rulerLabel(t: number, step: number): string {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : step >= 0.001 ? 3 : 4;
  const ss = s.toFixed(decimals).padStart(decimals ? decimals + 3 : 2, '0');
  return `${m}:${ss}`;
}
