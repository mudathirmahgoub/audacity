import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';

import { effectById } from './core/effects';
import { IMPORT_EXTENSIONS } from './core/formats';
import { Engine } from './core/engine';
import { formatTime } from './core/format';
import { Playback } from './core/playback';
import { Project, SAMPLE_RATES } from './core/project';
import { Recorder } from './core/recorder';
import { readStored, writeStored } from './core/storage';
import { ThemeService } from './core/theme';
import { ViewState } from './core/view';
import { AboutDialog } from './panels/about-dialog';
import { EffectPanel } from './panels/effect-panel';
import { EffectsList } from './panels/effects-list';
import { ExportDialog } from './panels/export-dialog';
import { HistoryPanel } from './panels/history-panel';
import { TracksView } from './tracks/tracks-view';

type PanelTab = 'effect' | 'history';

interface LayoutPrefs {
  panelSize?: number;
  sidebar?: boolean;
}

const LAYOUT_KEY = 'audacity-web.layout';
const NARROW = '(max-width: 899px)';

@Component({
  selector: 'app-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AboutDialog, EffectPanel, EffectsList, ExportDialog, HistoryPanel, TracksView],
  templateUrl: './app.html',
  styleUrl: './app.css',
  host: {
    '(document:keydown)': 'onKey($event)',
    '(window:beforeunload)': 'onBeforeUnload($event)',
    '(document:dragover)': 'onDragOver($event)',
    '(document:dragleave)': 'onDragLeave($event)',
    '(document:drop)': 'onDrop($event)',
  },
})
export class App {
  protected readonly project = inject(Project);
  protected readonly engine = inject(Engine);
  protected readonly playback = inject(Playback);
  protected readonly recorder = inject(Recorder);
  protected readonly view = inject(ViewState);
  protected readonly themes = inject(ThemeService);
  protected readonly sampleRates = SAMPLE_RATES;
  protected readonly formatTime = formatTime;
  /** Audacity's import extensions; any other file is tried too, when dropped. */
  protected readonly accept = window.matchMedia('(pointer: coarse)').matches
    ? '' // Android's picker filters by MIME type and would hide .wv, .opus, .ape…: all files, then.
    : ['audio/*', 'video/*', ...IMPORT_EXTENSIONS.map((e) => `.${e}`)].join(',');

  private readonly prefs = readStored<LayoutPrefs>(LAYOUT_KEY) ?? {};
  private readonly narrowQuery = window.matchMedia(NARROW);
  protected readonly narrow = signal(this.narrowQuery.matches);
  protected readonly sidebarOpen = signal(this.narrowQuery.matches ? false : (this.prefs.sidebar ?? true));
  protected readonly panelSize = signal(this.prefs.panelSize ?? 380);
  protected readonly tab = signal<PanelTab>('effect');
  protected readonly effectId = signal<string | null>(null);
  protected readonly activeEffect = computed(() => {
    const id = this.effectId();
    return id ? (effectById(id) ?? null) : null;
  });
  protected readonly dragging = signal(false);

  private readonly fileInput = viewChild.required<ElementRef<HTMLInputElement>>('file');
  private readonly exportDialog = viewChild.required(ExportDialog);
  private readonly aboutDialog = viewChild.required(AboutDialog);
  private readonly effectPanel = viewChild(EffectPanel);
  private toastTimer: ReturnType<typeof setTimeout> | undefined;

  /** The time shown in the top bar: the playhead, or the cursor. */
  protected readonly clock = computed(() => {
    if (this.recorder.recording()) return this.project.selection().start + this.recorder.elapsed();
    return this.playback.position() ?? this.project.selection().start;
  });

  protected readonly statusText = computed(() => {
    if (this.recorder.recording()) return `Recording… ${formatTime(this.recorder.elapsed(), 1)}`;
    const task = this.project.task();
    if (task) return task;
    switch (this.engine.state()) {
      case 'loading':
        return 'Loading Audacity’s audio engine…';
      case 'failed':
        return `The audio engine failed: ${this.engine.error()}`;
    }
    if (this.playback.previewing()) return 'Previewing…';
    if (this.playback.playing()) return this.playback.looping() ? 'Playing in a loop' : 'Playing';
    return 'Ready, all processing stays on this device';
  });
  protected readonly statusKind = computed(() => {
    if (this.recorder.recording()) return 'recording';
    if (this.project.task() || this.engine.state() === 'loading') return 'running';
    if (this.engine.state() === 'failed') return 'failed';
    return 'ready';
  });

  protected readonly selectionText = computed(() => {
    const s = this.project.selection();
    if (s.end <= s.start) return `Cursor ${formatTime(s.start)}`;
    return `${formatTime(s.start)} – ${formatTime(s.end)} (${formatTime(s.end - s.start)})`;
  });

  constructor() {
    this.narrowQuery.addEventListener('change', (e) => {
      this.narrow.set(e.matches);
      if (e.matches) this.sidebarOpen.set(false);
    });
    effect(() => {
      writeStored(LAYOUT_KEY, { panelSize: this.panelSize(), sidebar: this.sidebarOpen() });
    });
    effect(() => {
      const toast = this.project.toast();
      clearTimeout(this.toastTimer);
      if (toast) {
        this.toastTimer = setTimeout(() => this.project.toast.set(null), toast.kind === 'error' ? 8000 : 4000);
      }
    });
    // A new import: fit it in the view.
    let count = 0;
    effect(() => {
      const n = this.project.tracks().length;
      if (n > count && n === 1) queueMicrotask(() => this.view.fit());
      count = n;
    });
  }

  // --- Files ------------------------------------------------------------------

  protected openFiles(): void {
    this.fileInput().nativeElement.click();
  }

  protected async onFileChosen(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length) await this.project.importFiles(files);
  }

  protected newProject(): void {
    if (this.project.dirty() && !confirm('Close this project? Its audio and history will be lost.')) return;
    this.playback.stop();
    this.project.newProject();
  }

  protected exportAudio(): void {
    this.exportDialog().show();
  }

  protected openAbout(): void {
    this.aboutDialog().show();
  }

  protected setRate(event: Event): void {
    this.project.setRate(Number((event.target as HTMLSelectElement).value));
  }

  // --- Transport --------------------------------------------------------------

  protected togglePlay(loop = false): void {
    if (this.recorder.recording()) {
      void this.recorder.stop();
      return;
    }
    if (this.playback.playing()) {
      this.playback.stop();
      return;
    }
    if (!this.project.tracks().length) {
      this.project.error('There is nothing to play yet: open an audio file.');
      return;
    }
    if (loop) this.playback.looping.set(true);
    const s = this.project.selection();
    void this.playback.play(s.start, s.end > s.start ? s.end : undefined);
  }

  protected toggleRecord(): void {
    if (this.recorder.recording()) {
      void this.recorder.stop();
    } else {
      this.playback.stop();
      void this.recorder.start();
    }
  }

  protected toStart(): void {
    this.playback.stop();
    this.project.select(0, 0);
    this.view.setScroll(0);
  }

  protected toEnd(): void {
    this.playback.stop();
    const end = this.project.duration();
    this.project.select(end, end);
    this.view.reveal(end);
  }

  // --- Panels -----------------------------------------------------------------

  protected pickEffect(id: string): void {
    this.effectId.set(id);
    this.tab.set('effect');
    this.view.panelOpen.set(true);
    if (this.narrow()) this.sidebarOpen.set(false);
  }

  protected generateFromEmpty(id: string): void {
    this.pickEffect(id);
  }

  protected onSplitterDown(event: PointerEvent): void {
    event.preventDefault();
    const start = event.clientX;
    const size = this.panelSize();
    const target = event.target as HTMLElement;
    target.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => {
      this.panelSize.set(Math.min(Math.max(280, size - (e.clientX - start)), window.innerWidth * 0.6));
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
  }

  // --- Keyboard ---------------------------------------------------------------

  protected onKey(event: KeyboardEvent): void {
    const target = event.target as HTMLElement;
    const typing = target.closest('input:not([type=range]):not([type=checkbox]):not([type=radio]), textarea, select, [contenteditable]');
    if (typing || document.querySelector('dialog[open]')) return;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    const run = (action: () => void) => {
      event.preventDefault();
      action();
    };
    if (mod && key === 'z' && !event.shiftKey) return run(() => this.project.undo());
    if (mod && (key === 'y' || (key === 'z' && event.shiftKey))) return run(() => this.project.redo());
    if (mod && key === 'x') return run(() => this.project.cut());
    if (mod && key === 'c') return run(() => this.project.copy());
    if (mod && key === 'v') return run(() => this.project.paste());
    if (mod && key === 'a') return run(() => this.project.selectAll());
    if (mod && key === 't') return run(() => this.project.trim());
    if (mod && key === 'l') return run(() => this.project.silence());
    if (mod && key === 'd') return run(() => this.project.duplicate());
    if (mod && key === 'f') return run(() => this.view.fit());
    if (mod && key === 'e' && event.shiftKey) return run(() => this.exportAudio());
    if (mod && key === 'e') return run(() => this.view.zoomToSelection());
    if (mod && key === 'o') return run(() => this.openFiles());
    if (mod && key === '1') return run(() => this.view.zoomIn());
    if (mod && key === '3') return run(() => this.view.zoomOut());
    if (mod) return;
    if (key === ' ') return run(() => this.togglePlay(event.shiftKey));
    if (key === 'delete' || key === 'backspace') return run(() => this.project.deleteSelection());
    if (key === '=' || key === '+') return run(() => this.view.zoomIn());
    if (key === '-' || key === '_') return run(() => this.view.zoomOut());
    if (key === 'home' || key === 'j') return run(() => this.toStart());
    if (key === 'end' || key === 'k') return run(() => this.toEnd());
    if (key === 'r' && !event.shiftKey) return run(() => this.toggleRecord());
    if (key === 'escape') {
      if (this.playback.playing()) return run(() => this.playback.stop());
      return run(() => this.project.selectNone());
    }
    if (key === 'enter' && this.activeEffect()) return run(() => void this.effectPanel()?.apply());
  }

  // --- Drop ---------------------------------------------------------------------

  protected onDragOver(event: DragEvent): void {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    this.dragging.set(true);
  }

  protected onDragLeave(event: DragEvent): void {
    if (!event.relatedTarget) this.dragging.set(false);
  }

  protected onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragging.set(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length) void this.project.importFiles(files);
  }

  protected onBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.project.dirty()) {
      event.preventDefault();
    }
  }
}
