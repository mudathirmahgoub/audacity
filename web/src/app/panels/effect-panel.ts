import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';

import { EffectDef, NumberParam, Param, ParamValue, Params, defaultsOf } from '../core/effects';
import { formatDb, formatTime } from '../core/format';
import { Playback } from '../core/playback';
import { Project, TrackAnalysis } from '../core/project';
import { readStored, writeStored } from '../core/storage';

const PARAMS_KEY = 'audacity-web.params';
const PREVIEW_SECONDS = 6;

/** The parameters of an effect, its preview, and Apply. */
@Component({
  selector: 'app-effect-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './effect-panel.html',
  styleUrl: './effect-panel.css',
})
export class EffectPanel {
  readonly effect = input<EffectDef | null>(null);

  protected readonly project = inject(Project);
  protected readonly playback = inject(Playback);

  protected readonly params = signal<Params>({});
  protected readonly preset = signal('');
  protected readonly results = signal<TrackAnalysis[] | null>(null);
  protected readonly busy = signal(false);
  protected readonly formatDb = formatDb;
  protected readonly formatTime = formatTime;

  /** What the effect applies to, in words. */
  protected readonly scope = computed(() => {
    const project = this.project;
    const tracks = project.tracks();
    if (!tracks.length) return 'No audio yet.';
    const fx = this.effect();
    const selected = project.selectedTracks();
    const sel = project.selection();
    if (fx?.kind === 'generate') {
      return selected.length
        ? `Inserts at ${formatTime(sel.start)} in ${selected.length === 1 ? `“${selected[0].name}”` : `${selected.length} tracks`}${sel.end > sel.start ? ', replacing the selection' : ''}.`
        : 'Makes a new track (no track is selected).';
    }
    const targets = selected.length ? selected : tracks;
    const which = targets.length === 1 ? `“${targets[0].name}”` : `${targets.length} tracks`;
    return sel.end > sel.start
      ? `${which}, ${formatTime(sel.start)} – ${formatTime(sel.end)} (${(sel.end - sel.start).toFixed(3)} s)`
      : `${which}, whole length (nothing is selected)`;
  });

  constructor() {
    effect(() => {
      const fx = this.effect();
      untracked(() => {
        this.results.set(null);
        this.preset.set('');
        if (!fx) return;
        const saved = readStored<Record<string, Params>>(PARAMS_KEY)?.[fx.id] ?? {};
        this.params.set({ ...defaultsOf(fx), ...saved });
        if (fx.id === 'amplify') void this.amplifyDefault();
      });
    });
  }

  /** As Audacity: the gain that brings the peak of the selection to 0 dB. */
  private async amplifyDefault(): Promise<void> {
    if (!this.project.tracks().length) return;
    const peak = await this.project.selectionPeakDb();
    if (peak !== null && Number.isFinite(peak) && this.effect()?.id === 'amplify') {
      this.set('gainDb', Math.round(-peak * 1000) / 1000);
    }
  }

  protected value(p: Param): ParamValue {
    return this.params()[p.key] ?? p.default;
  }

  protected numberValue(p: NumberParam): number {
    return Number(this.value(p));
  }

  protected set(key: string, value: ParamValue): void {
    this.params.update((ps) => ({ ...ps, [key]: value }));
    this.preset.set('');
  }

  protected setNumber(p: NumberParam, event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (!Number.isFinite(raw)) return;
    this.set(p.key, Math.min(p.max, Math.max(p.min, raw)));
  }

  protected setBool(key: string, event: Event): void {
    this.set(key, (event.target as HTMLInputElement).checked);
  }

  protected setSelect(key: string, event: Event): void {
    this.set(key, (event.target as HTMLSelectElement).value);
  }

  protected applyPreset(event: Event): void {
    const fx = this.effect();
    const name = (event.target as HTMLSelectElement).value;
    const preset = fx?.presets?.find((p) => p.name === name);
    if (!fx || !preset) return;
    this.params.set({ ...defaultsOf(fx), ...preset.values });
    this.preset.set(name);
  }

  protected reset(): void {
    const fx = this.effect();
    if (!fx) return;
    this.params.set(defaultsOf(fx));
    this.preset.set('');
    if (fx.id === 'amplify') void this.amplifyDefault();
  }

  protected decimals(p: NumberParam): number {
    const s = String(p.step);
    return s.includes('.') ? s.split('.')[1].length : 0;
  }

  private remember(fx: EffectDef): void {
    const all = readStored<Record<string, Params>>(PARAMS_KEY) ?? {};
    all[fx.id] = this.params();
    writeStored(PARAMS_KEY, all);
  }

  async apply(): Promise<void> {
    const fx = this.effect();
    if (!fx || this.busy()) return;
    this.playback.stop();
    this.busy.set(true);
    try {
      this.remember(fx);
      if (fx.kind === 'analyze') {
        this.results.set(await this.project.analyze());
      } else if (fx.kind === 'generate') {
        await this.project.generate(fx, this.params());
      } else if (await this.project.apply(fx, this.params())) {
        this.project.info(`${fx.name} applied. Undo with Ctrl/⌘ + Z.`);
      }
    } finally {
      this.busy.set(false);
    }
  }

  protected async preview(): Promise<void> {
    const fx = this.effect();
    if (!fx) return;
    if (this.playback.previewing()) {
      this.playback.stop();
      return;
    }
    if (!this.project.tracks().length) {
      this.project.error('The project has no audio to preview.');
      return;
    }
    this.busy.set(true);
    try {
      const clips = await this.project.preview(fx, this.params(), PREVIEW_SECONDS);
      if (clips.length) await this.playback.playClips(clips);
    } catch (e) {
      this.project.error(`Preview: ${(e as Error).message}`);
    } finally {
      this.busy.set(false);
    }
  }
}
