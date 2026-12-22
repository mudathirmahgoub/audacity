import { Injectable, computed, inject, signal } from '@angular/core';

import { Project } from './project';

const MIN_PPS = 0.5;
const MAX_PPS = 200_000;

/** The horizontal view of the tracks: zoom (pixels per second) and scroll. */
@Injectable({ providedIn: 'root' })
export class ViewState {
  private readonly project = inject(Project);

  /** Pixels per second. */
  readonly pps = signal(100);
  /** The time at the left edge, in seconds. */
  readonly scroll = signal(0);
  /** The width of the lanes, in CSS pixels. */
  readonly width = signal(800);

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
