import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';

import { Playback } from '../core/playback';
import { Project, Track } from '../core/project';
import { ThemeService } from '../core/theme';
import { ViewState } from '../core/view';
import { Lane } from './lane';
import { WaveColors, rulerLabel, rulerStep } from './waveform';

/** The width of the track headers: narrower on a phone. */
const HEADER_WIDTH = 188;
const NARROW_HEADER_WIDTH = 124;
const NARROW = '(max-width: 599px)';

interface Drag {
  kind: 'select' | 'ruler' | 'thumb';
  anchorTime: number;
  anchorTrack: number;
  toggle: boolean;
  moved: boolean;
  startX: number;
  startScroll: number;
}

@Component({
  selector: 'app-tracks-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Lane],
  templateUrl: './tracks-view.html',
  styleUrl: './tracks-view.css',
})
export class TracksView {
  protected readonly project = inject(Project);
  protected readonly view = inject(ViewState);
  protected readonly playback = inject(Playback);
  private readonly theme = inject(ThemeService);

  /** Asks the app to open files, record or generate, from the empty state. */
  readonly openFiles = output<void>();
  readonly record = output<void>();
  readonly generate = output<string>();

  private readonly narrowQuery = window.matchMedia(NARROW);
  protected readonly narrow = signal(this.narrowQuery.matches);
  protected readonly headerWidth = computed(() => (this.narrow() ? NARROW_HEADER_WIDTH : HEADER_WIDTH));
  private readonly ruler = viewChild<ElementRef<HTMLCanvasElement>>('ruler');
  private readonly lanesArea = viewChild.required<ElementRef<HTMLElement>>('lanes');
  private readonly scrollbar = viewChild<ElementRef<HTMLElement>>('scrollbar');
  private readonly rulerSize = signal({ width: 0, height: 0, dpr: 1 });
  protected readonly editing = signal<number | null>(null);
  private drag: Drag | null = null;

  protected readonly colors = computed<WaveColors>(() => {
    this.theme.theme();
    const css = getComputedStyle(document.documentElement);
    const v = (name: string) => css.getPropertyValue(name).trim();
    return {
      background: v('--lane-bg'),
      selected: v('--lane-selected'),
      wave: v('--wave'),
      rms: v('--wave-rms'),
      center: v('--lane-line'),
      clip: v('--failed'),
    };
  });

  /** Where the cursor, the playhead and the selection are, in px from the left of the lanes. */
  protected readonly cursorX = computed(() => {
    const s = this.project.selection();
    return s.end <= s.start ? this.view.xOf(s.start) : null;
  });
  protected readonly playheadX = computed(() => {
    const p = this.playback.position();
    return p === null ? null : this.view.xOf(p);
  });
  protected readonly selectionBox = computed(() => {
    const s = this.project.selection();
    if (s.end <= s.start) return null;
    return { left: this.view.xOf(s.start), width: (s.end - s.start) * this.view.pps() };
  });
  protected readonly thumb = computed(() => {
    const extent = this.view.extent();
    const visible = this.view.visibleDuration();
    const ratio = Math.min(1, visible / extent);
    return { left: (this.view.scroll() / extent) * 100, width: Math.max(2, ratio * 100), hidden: ratio >= 0.999 };
  });

  constructor() {
    const host = inject(ElementRef<HTMLElement>);
    this.narrowQuery.addEventListener('change', (e) => this.narrow.set(e.matches));
    afterNextRender(() => {
      const observer = new ResizeObserver(() => {
        const lanes = this.lanesArea().nativeElement.getBoundingClientRect();
        this.view.width.set(Math.max(100, lanes.width - this.headerWidth()));
        const ruler = this.ruler()?.nativeElement.getBoundingClientRect();
        if (ruler) this.rulerSize.set({ width: ruler.width, height: ruler.height, dpr: window.devicePixelRatio || 1 });
      });
      observer.observe(host.nativeElement);
    });
    effect(() => this.drawRuler());
    // Follows the playhead.
    effect(() => {
      const p = this.playback.position();
      if (p !== null && !this.playback.previewing()) this.view.reveal(p);
    });
    effect(() => this.playback.updateMix(this.project.tracks()));
  }

  // --- Ruler ------------------------------------------------------------------

  private drawRuler(): void {
    const canvas = this.ruler()?.nativeElement;
    const { width, height, dpr } = this.rulerSize();
    const t0 = this.view.scroll();
    const pps = this.view.pps();
    const sel = this.project.selection();
    const colors = this.colors();
    this.theme.theme();
    if (!canvas || !width) return;
    const css = getComputedStyle(document.documentElement);
    const w = Math.round(width * dpr);
    const h = Math.round(height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const g = canvas.getContext('2d')!;
    g.fillStyle = css.getPropertyValue('--surface-1');
    g.fillRect(0, 0, w, h);
    if (sel.end > sel.start) {
      g.fillStyle = colors.selected;
      const x0 = (sel.start - t0) * pps * dpr;
      g.fillRect(x0, 0, (sel.end - sel.start) * pps * dpr, h);
    }
    const step = rulerStep(pps);
    const minor = step / 5;
    g.fillStyle = css.getPropertyValue('--text-faint');
    const first = Math.floor(t0 / minor) * minor;
    const t1 = t0 + width / pps;
    for (let t = first; t <= t1; t += minor) {
      const x = Math.round((t - t0) * pps * dpr);
      const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
      const tick = (major ? 9 : 4) * dpr;
      g.fillRect(x, h - tick, Math.max(1, dpr), tick);
    }
    g.fillStyle = css.getPropertyValue('--text-muted');
    g.font = `${11 * dpr}px ${css.getPropertyValue('--font-mono')}`;
    g.textBaseline = 'top';
    for (let t = Math.floor(t0 / step) * step; t <= t1; t += step) {
      const x = Math.round((t - t0) * pps * dpr);
      if (t >= 0) g.fillText(rulerLabel(t + 1e-9, step), x + 4 * dpr, 4 * dpr);
    }
    g.fillStyle = css.getPropertyValue('--border');
    g.fillRect(0, h - dpr, w, dpr);
  }

  // --- Pointer ----------------------------------------------------------------

  private laneX(event: PointerEvent | MouseEvent): number {
    const rect = this.lanesArea().nativeElement.getBoundingClientRect();
    return event.clientX - rect.left - this.headerWidth();
  }

  private trackIndexAt(clientY: number): number {
    const rows = this.lanesArea().nativeElement.querySelectorAll<HTMLElement>('.row');
    let index = 0;
    rows.forEach((row, i) => {
      if (clientY >= row.getBoundingClientRect().top) index = i;
    });
    return index;
  }

  protected onLaneDown(event: PointerEvent, index: number): void {
    if (event.button !== 0) return;
    event.preventDefault();
    const tracks = this.project.tracks();
    const t = this.view.timeAt(this.laneX(event));
    const sel = this.project.selection();
    const toggle = event.ctrlKey || event.metaKey;
    let anchorTime = t;
    if (event.shiftKey) {
      anchorTime = Math.abs(t - sel.start) < Math.abs(t - sel.end) ? sel.end : sel.start;
      this.project.select(anchorTime, t);
      const ids = new Set(this.project.selectedTracks().map((x) => x.id));
      ids.add(tracks[index].id);
      this.project.selectTracks(ids);
    } else {
      this.project.select(t, t);
      if (toggle) {
        const ids = new Set(this.project.selectedTracks().map((x) => x.id));
        if (ids.has(tracks[index].id)) ids.delete(tracks[index].id);
        else ids.add(tracks[index].id);
        this.project.selectTracks(ids);
      } else {
        this.project.selectTracks(new Set([tracks[index].id]));
      }
    }
    this.drag = { kind: 'select', anchorTime, anchorTrack: index, toggle: toggle || event.shiftKey, moved: false, startX: event.clientX, startScroll: 0 };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  protected onRulerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    const t = this.view.timeAt(this.laneX(event));
    this.drag = { kind: 'ruler', anchorTime: t, anchorTrack: 0, toggle: false, moved: false, startX: event.clientX, startScroll: 0 };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  protected onThumbDown(event: PointerEvent): void {
    event.stopPropagation();
    this.drag = { kind: 'thumb', anchorTime: 0, anchorTrack: 0, toggle: false, moved: false, startX: event.clientX, startScroll: this.view.scroll() };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  protected onScrollbarDown(event: PointerEvent): void {
    const bar = this.scrollbar()?.nativeElement.getBoundingClientRect();
    if (!bar) return;
    const ratio = (event.clientX - bar.left) / bar.width;
    this.view.setScroll(ratio * this.view.extent() - this.view.visibleDuration() / 2);
  }

  protected onPointerMove(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag) return;
    if (Math.abs(event.clientX - drag.startX) > 3) drag.moved = true;
    if (drag.kind === 'thumb') {
      const bar = this.scrollbar()?.nativeElement.getBoundingClientRect();
      if (bar) this.view.setScroll(drag.startScroll + ((event.clientX - drag.startX) / bar.width) * this.view.extent());
      return;
    }
    const x = this.laneX(event);
    // Scrolls when dragging past an edge.
    const width = this.view.width();
    if (x > width) this.view.setScroll(this.view.scroll() + (x - width) / this.view.pps() / 4);
    if (x < 0) this.view.setScroll(this.view.scroll() + x / this.view.pps() / 4);
    const t = this.view.timeAt(Math.min(width, Math.max(0, x)));
    if (!drag.moved) return;
    this.project.select(drag.anchorTime, t);
    if (drag.kind === 'select' && !drag.toggle) {
      const tracks = this.project.tracks();
      const i = this.trackIndexAt(event.clientY);
      const [a, b] = [Math.min(i, drag.anchorTrack), Math.max(i, drag.anchorTrack)];
      this.project.selectTracks(new Set(tracks.slice(a, b + 1).map((tr) => tr.id)));
    }
  }

  protected onPointerUp(): void {
    const drag = this.drag;
    this.drag = null;
    if (!drag || drag.kind === 'thumb') return;
    if (!drag.moved) {
      // A click: the cursor; while playing, the playback starts again from it.
      if (this.playback.playing() && !this.playback.previewing()) void this.playback.play(drag.anchorTime);
    }
  }

  protected selectWholeTrack(track: Track): void {
    this.project.selectTracks(new Set([track.id]));
    this.project.select(0, track.channels[0].length / this.project.rate());
  }

  protected onHeaderClick(event: MouseEvent, track: Track): void {
    if ((event.target as HTMLElement).closest('button, input')) return;
    const ids = new Set(this.project.selectedTracks().map((t) => t.id));
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      if (ids.has(track.id)) ids.delete(track.id);
      else ids.add(track.id);
      this.project.selectTracks(ids);
    } else {
      this.project.selectTracks(new Set([track.id]));
    }
  }

  protected onWheel(event: WheelEvent): void {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      const anchor = this.view.timeAt(this.laneX(event));
      this.view.zoom(Math.exp(-event.deltaY * 0.0025), anchor);
      return;
    }
    const horizontal = event.shiftKey ? event.deltaY || event.deltaX : event.deltaX;
    if (horizontal && (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY))) {
      event.preventDefault();
      this.view.setScroll(this.view.scroll() + horizontal / this.view.pps());
    }
  }

  // --- Headers ----------------------------------------------------------------

  protected rename(track: Track, value: string): void {
    this.editing.set(null);
    const name = value.trim();
    if (name) this.project.updateTrack(track.id, { name });
  }

  protected numberOf(event: Event): number {
    return Number((event.target as HTMLInputElement).value);
  }

  protected describe(track: Track): string {
    const rate = this.project.rate();
    const kind = track.channels.length === 2 ? 'Stereo' : 'Mono';
    return `${kind}, ${rate >= 1000 ? `${(rate / 1000).toFixed(rate % 1000 ? 1 : 0)} kHz` : `${rate} Hz`}, 32-bit float`;
  }

  protected panLabel(pan: number): string {
    if (Math.abs(pan) < 0.005) return 'Center';
    return `${Math.round(Math.abs(pan) * 100)}% ${pan < 0 ? 'left' : 'right'}`;
  }
}
