import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';

import { Codecs, SndfileFormat } from '../core/codecs';
import { formatTime } from '../core/format';
import { EXPORT_FORMATS, ExportFormat, ExportOption, OptionValue, OptionValues, defaultRate } from '../core/formats';
import { Project } from '../core/project';
import { readStored, writeStored } from '../core/storage';

const PREFS_KEY = 'audacity-web.export';
const SF_WAV = 0x010000;
const SF_AIFF = 0x020000;
const SF_SD2 = 0x160000;
const SF_WVE = 0x190000;
const SF_PCM_16 = 0x0002;
const COMMON_RATES = [8000, 11025, 16000, 22050, 32000, 44100, 48000, 88200, 96000, 176400, 192000];

interface Prefs {
  format?: string;
  values?: Record<string, OptionValues>;
  sndfile?: Record<string, { major: number; encoding: number }>;
}

/** Export the mix in any of Audacity's export formats, encoded in the browser. */
@Component({
  selector: 'app-export-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './export-dialog.html',
  styleUrl: './dialog.css',
})
export class ExportDialog {
  protected readonly project = inject(Project);
  private readonly codecs = inject(Codecs);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  private readonly nameInput = viewChild.required<ElementRef<HTMLInputElement>>('name');

  protected readonly formats = EXPORT_FORMATS;
  private readonly prefs = signal<Prefs>(readStored<Prefs>(PREFS_KEY) ?? {});
  protected readonly format = signal<ExportFormat>(EXPORT_FORMATS[0]);
  protected readonly values = signal<OptionValues>({});
  protected readonly rate = signal(44100);
  protected readonly channels = signal<1 | 2>(2);
  protected readonly scope = signal<'all' | 'selection'>('all');
  protected readonly busy = signal(false);

  /** libsndfile's formats and their encodings, for the channels and rate. */
  protected readonly sndfileFormats = signal<SndfileFormat[]>([]);
  protected readonly major = signal(SF_WAV);
  protected readonly encoding = signal(SF_PCM_16);

  protected readonly rates = computed(() => {
    // Psion's WVE is 8 kHz A-law only, whatever libsndfile is given.
    if (this.format().sndfile && this.major() === SF_WVE) return [8000];
    const allowed = this.format().rates?.(this.values());
    if (allowed) return allowed;
    const project = this.project.rate();
    return COMMON_RATES.includes(project) ? COMMON_RATES : [...COMMON_RATES, project].sort((a, b) => a - b);
  });
  protected readonly majors = computed(() => {
    const kind = this.format().sndfile;
    const all = this.sndfileFormats();
    if (kind === 'wav') return all.filter((f) => f.format === SF_WAV);
    if (kind === 'aiff') return all.filter((f) => f.format === SF_AIFF);
    // Sound Designer II keeps its audio description in a resource fork, which only macOS writes.
    return all.filter((f) => f.format !== SF_SD2);
  });
  protected readonly encodings = computed(() => this.majors().find((f) => f.format === this.major())?.encodings ?? []);
  protected readonly extension = computed(() => {
    const f = this.format();
    if (f.sndfile === 'other') return this.majors().find((m) => m.format === this.major())?.extension ?? 'wav';
    return f.extension;
  });
  protected readonly visibleOptions = computed(() => {
    const values = { ...this.values(), rate: this.rate() };
    return this.format().options.filter((o) => !o.visible || o.visible(values));
  });
  protected readonly seconds = computed(() => {
    const s = this.project.selection();
    return this.scope() === 'selection' && s.end > s.start ? s.end - s.start : this.project.duration();
  });
  protected readonly formatTime = formatTime;

  constructor() {
    // The encodings of libsndfile depend on the channels and the rate.
    effect(() => {
      const channels = this.channels();
      const rate = this.rate();
      if (!this.format().sndfile) return;
      void this.codecs.sndfileFormats(channels, rate).then((list) => {
        this.sndfileFormats.set(list);
        untracked(() => this.fixSndfileChoice());
      });
    });
  }

  show(): void {
    if (!this.project.tracks().length) {
      this.project.error('There is nothing to export yet.');
      return;
    }
    const tracks = this.project.tracks();
    const stereo = tracks.some((t) => t.channels.length === 2 || t.pan !== 0);
    const id = this.prefs().format ?? 'wav';
    this.pickFormat(EXPORT_FORMATS.find((f) => f.id === id) ?? EXPORT_FORMATS[0], stereo ? 2 : 1);
    this.scope.set('all');
    this.dialog().nativeElement.showModal();
  }

  protected onFormatChange(event: Event): void {
    const f = EXPORT_FORMATS.find((x) => x.id === (event.target as HTMLSelectElement).value);
    if (f) this.pickFormat(f, this.channels());
  }

  private pickFormat(format: ExportFormat, channels: 1 | 2): void {
    this.format.set(format);
    const saved = this.prefs().values?.[format.id] ?? {};
    this.values.set({ ...Object.fromEntries(format.options.map((o) => [o.key, o.default])), ...saved });
    this.rate.set(defaultRate(format.rates?.(this.values()), this.project.rate()));
    this.channels.set(format.maxChannels < 2 ? 1 : channels);
    const sf = this.prefs().sndfile?.[format.id];
    this.major.set(sf?.major ?? (format.sndfile === 'aiff' ? SF_AIFF : SF_WAV));
    this.encoding.set(sf?.encoding ?? SF_PCM_16);
    this.fixSndfileChoice();
  }

  /** Keeps the header and encoding to ones libsndfile offers. */
  private fixSndfileChoice(): void {
    const majors = this.majors();
    if (!majors.length) return;
    if (!majors.some((m) => m.format === this.major())) this.major.set(majors[0].format);
    const encodings = this.encodings();
    if (!encodings.some((e) => e.format === this.encoding())) {
      this.encoding.set((encodings.find((e) => e.format === SF_PCM_16) ?? encodings[0]).format);
    }
  }

  protected setMajor(event: Event): void {
    this.major.set(Number((event.target as HTMLSelectElement).value));
    this.fixSndfileChoice();
    if (!this.rates().includes(this.rate())) this.rate.set(defaultRate(this.rates(), this.project.rate()));
  }

  protected setEncoding(event: Event): void {
    this.encoding.set(Number((event.target as HTMLSelectElement).value));
  }

  protected setRate(event: Event): void {
    this.rate.set(Number((event.target as HTMLSelectElement).value));
  }

  protected value(o: ExportOption): OptionValue {
    return this.values()[o.key] ?? o.default;
  }

  protected setOption(o: ExportOption, event: Event): void {
    const target = event.target as HTMLInputElement | HTMLSelectElement;
    let v: OptionValue;
    if (o.kind === 'bool') {
      v = (target as HTMLInputElement).checked;
    } else if (o.kind === 'range') {
      v = Math.min(o.max ?? Infinity, Math.max(o.min ?? -Infinity, Number(target.value)));
    } else {
      // Option values keep their type: numbers stay numbers.
      const raw = target.value;
      v = o.options?.find((x) => String(x.value) === raw)?.value ?? raw;
    }
    this.values.update((vs) => ({ ...vs, [o.key]: v }));
  }

  protected close(): void {
    this.dialog().nativeElement.close();
  }

  protected async export(): Promise<void> {
    if (this.busy()) return;
    const format = this.format();
    const fileName = this.nameInput().nativeElement.value.trim() || 'audio';
    this.prefs.update((p) => ({
      format: format.id,
      values: { ...p.values, [format.id]: this.values() },
      sndfile: format.sndfile ? { ...p.sndfile, [format.id]: { major: this.major(), encoding: this.encoding() } } : p.sndfile,
    }));
    writeStored(PREFS_KEY, this.prefs());
    this.busy.set(true);
    const ok = await this.project.exportFile({
      format,
      values: this.values(),
      sndfileFormat: this.major() | this.encoding(),
      extension: this.extension(),
      rate: this.rate(),
      channels: this.channels(),
      scope: this.scope(),
      fileName,
    });
    this.busy.set(false);
    if (ok) this.close();
  }
}
