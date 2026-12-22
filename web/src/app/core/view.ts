import { Injectable, computed, inject, signal } from '@angular/core';

import { Project } from './project';

const MIN_PPS = 0.5;
const MAX_PPS = 200_000;

/** A phone: the waveform goes down, and the track headers and the panel start hidden. */
const PHONE = '(max-width: 599px)';

/**
 * The view of the tracks: zoom (pixels per second) and scroll along the time
 * axis, which goes right, or down on a phone; and what is shown.
 */
@Injectable({ providedIn: 'root' })
export class ViewState {
  private readonly project = inject(Project);

  /** Pixels per second. */
  readonly pps = signal(100);
  /** The time at the start (left, or top) of the lanes, in seconds. */
  readonly scroll = signal(0);
  /** The length of the lanes along the time axis, in CSS pixels. */
  readonly width = signal(800);

  private readonly phoneQuery = window.matchMedia(PHONE);
  readonly phone = signal(this.phoneQuery.matches);
  /** Time goes down, tracks are columns: on a phone. */
  readonly vertical = computed(() => this.phone());
  /** The headers of the tracks (name, mute, solo, gain, pan): hidden at first on a phone. */
  readonly trackHeaders = signal(!this.phoneQuery.matches);
  /** The panel of the effects and the history: hidden at first on a phone. */
  readonly panelOpen = signal(!this.phoneQuery.matches);

  constructor() {
    this.phoneQuery.addEventListener('change', (e) => {
      this.phone.set(e.matches);
      this.trackHeaders.set(!e.matches);
      this.panelOpen.set(!e.matches);
    });
  }

  readonly visibleDuration = computed(() => this.width() / this.pps());
  /** What can be scrolled to: the project, and some room after it. */
  readonly extent = computed(() => Math.max(this.project.duration() * 1.1, this.visibleDuration()));

  timeAt(x: number): number {
    return Math.max(0, this.scroll() + x / this.pps());
  }

  xOf(time: number): number {
    return (time - this.scroll()) * this.pps();
  }

  setScroll(time: number): void {
    const max = Math.max(0, this.extent() - this.visibleDuration());
    this.scroll.set(Math.min(Math.max(0, time), max));
  }

  /** Zooms by `factor`, keeping `anchor` (a time) where it is on screen. */
  zoom(factor: number, anchor?: number): void {
    const old = this.pps();
    const pps = Math.min(MAX_PPS, Math.max(MIN_PPS, old * factor));
    const sel = this.project.selection();
    const at = anchor ?? (sel.start >= this.scroll() && sel.start <= this.scroll() + this.visibleDuration() ? sel.start : this.scroll() + this.visibleDuration() / 2);
    const x = (at - this.scroll()) * old;
    this.pps.set(pps);
    this.setScroll(at - x / pps);
  }

  zoomIn(): void {
    this.zoom(2);
  }

  zoomOut(): void {
    this.zoom(0.5);
  }

  /** The whole project in view. */
  fit(): void {
    const duration = this.project.duration();
    if (duration <= 0) return;
    this.pps.set(Math.min(MAX_PPS, Math.max(MIN_PPS, (this.width() - 20) / duration)));
    this.scroll.set(0);
  }

  zoomToSelection(): void {
    const { start, end } = this.project.selection();
    if (end <= start) return;
    this.pps.set(Math.min(MAX_PPS, Math.max(MIN_PPS, (this.width() * 0.9) / (end - start))));
    this.setScroll(start - (end - start) * 0.05);
  }

  /** Scrolls so that `time` is visible (for the playhead). */
  reveal(time: number): void {
    const s = this.scroll();
    const d = this.visibleDuration();
    if (time < s || time > s + d) this.setScroll(time - d * 0.1);
  }
}
