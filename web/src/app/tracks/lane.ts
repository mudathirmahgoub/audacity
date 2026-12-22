import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterNextRender,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';

import { Selection, Track } from '../core/project';
import { WaveColors, drawChannel } from './waveform';

/** The waveform of one track, with its part of the selection. */
@Component({
  selector: 'app-lane',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<canvas #canvas></canvas>`,
  styles: `
    :host {
      position: relative;
      display: block;
      overflow: hidden;
    }
    canvas {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      display: block;
    }
  `,
})
export class Lane {
  readonly track = input.required<Track>();
  readonly rate = input.required<number>();
  readonly scroll = input.required<number>();
  readonly pps = input.required<number>();
  readonly selection = input.required<Selection>();
  readonly colors = input.required<WaveColors>();
  /** Time goes down (on a phone): drawn transposed. */
  readonly vertical = input(false);

  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly size = signal({ width: 0, height: 0, dpr: 1 });

  constructor() {
    const host = inject(ElementRef<HTMLElement>);
    afterNextRender(() => {
      const observer = new ResizeObserver(() => {
        const r = host.nativeElement.getBoundingClientRect();
        this.size.set({ width: r.width, height: r.height, dpr: window.devicePixelRatio || 1 });
      });
      observer.observe(host.nativeElement);
    });
    effect(() => this.draw());
  }

  private draw(): void {
    const { width, height, dpr } = this.size();
    const track = this.track();
    const rate = this.rate();
    const t0 = this.scroll();
    const pps = this.pps();
    const sel = this.selection();
    const colors = this.colors();
    const vertical = this.vertical();
    if (!width || !height) return;
    const canvas = this.canvas().nativeElement;
    const cw = Math.round(width * dpr);
    const ch = Math.round(height * dpr);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const g = canvas.getContext('2d', { alpha: false })!;
    // Drawn along x (time) and y (amplitude); vertical, transposed: time goes down, the first
    // channel is on the left.
    g.setTransform(vertical ? 0 : 1, vertical ? 1 : 0, vertical ? 1 : 0, vertical ? 0 : 1, 0, 0);
    const w = vertical ? ch : cw;
    const h = vertical ? cw : ch;
    g.fillStyle = colors.background;
    g.fillRect(0, 0, w, h);

    // The part of the track that has audio, a little lighter than after it.
    const end = (track.channels[0]?.length ?? 0) / rate;
    if (track.selected && sel.end > sel.start) {
      const x0 = Math.max(0, (sel.start - t0) * pps * dpr);
      const x1 = Math.min(w, (sel.end - t0) * pps * dpr);
      if (x1 > x0) {
        g.fillStyle = colors.selected;
        g.fillRect(x0, 0, x1 - x0, h);
      }
    }
    const xEnd = (end - t0) * pps * dpr;
    const channels = track.channels;
    const gap = channels.length > 1 ? Math.round(2 * dpr) : 0;
    const laneH = (h - gap * (channels.length - 1)) / channels.length;
    channels.forEach((data, i) => {
      const top = i * (laneH + gap);
      drawChannel(g, data, rate, t0, pps, Math.min(w, Math.max(0, Math.ceil(xEnd))), top, laneH, dpr, colors);
      if (i > 0) {
        g.fillStyle = colors.center;
        g.fillRect(0, top - gap, w, gap);
      }
    });
    if (xEnd < w) {
      // After the end of the track.
      g.fillStyle = colors.center;
      g.globalAlpha = 0.25;
      g.fillRect(Math.max(0, xEnd), 0, w - Math.max(0, xEnd), h);
      g.globalAlpha = 1;
    }
  }
}
