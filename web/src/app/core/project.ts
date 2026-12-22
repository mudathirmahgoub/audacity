import { Injectable, computed, inject, signal } from '@angular/core';

import { EffectDef, Params } from './effects';
import { Analysis, Engine } from './engine';
import { resample } from './audio';
import { Codecs } from './codecs';
import { download } from './download';
import { ExportFormat, OptionValues } from './formats';

/**
 * A track of the project. Its audio is never changed in place: an edit makes
 * new arrays. Snapshots of the history can then share them.
 */
export interface Track {
  readonly id: number;
  readonly name: string;
  readonly channels: readonly Float32Array[];
  readonly gainDb: number;
  /** −1 (left) to 1 (right). */
  readonly pan: number;
  readonly mute: boolean;
  readonly solo: boolean;
  readonly selected: boolean;
}

/** In seconds; start === end is a cursor. */
export interface Selection {
  readonly start: number;
  readonly end: number;
}

interface Snapshot {
  readonly label: string;
  readonly tracks: readonly Track[];
  readonly selection: Selection;
}

export interface Toast {
  kind: 'info' | 'error';
  text: string;
}

export interface TrackAnalysis extends Analysis {
  track: string;
  duration: number;
}

const MAX_HISTORY = 100;
export const SAMPLE_RATES = [8000, 11025, 16000, 22050, 32000, 44100, 48000, 88200, 96000];

let nextTrackId = 1;

/** Audacity's pan law: a balance, so a centered mono track is at full level on both sides. */
export function panGains(pan: number): [number, number] {
  return [pan > 0 ? 1 - pan : 1, pan < 0 ? 1 + pan : 1];
}

export function trackLength(track: Track): number {
  return track.channels[0]?.length ?? 0;
}

function splice(data: Float32Array, start: number, end: number, insert?: Float32Array): Float32Array {
  start = Math.max(0, start);
  end = Math.max(start, end);
  const head = Math.min(start, data.length);
  const tailStart = Math.min(end, data.length);
  const insertLen = insert?.length ?? 0;
  // Inserting after the end pads with silence up to `start`.
  const result = new Float32Array(Math.max(start, head) + insertLen + (data.length - tailStart));
  result.set(data.subarray(0, head), 0);
  if (insert) result.set(insert, start);
  result.set(data.subarray(tailStart), start + insertLen);
  return result;
}

/** Fits audio to `count` channels: mono is copied, more are averaged. */
function fitChannels(channels: readonly Float32Array[], count: number): Float32Array[] {
  if (channels.length === count) return [...channels];
  if (channels.length === 1) return Array.from({ length: count }, () => channels[0]);
  const mono = new Float32Array(channels[0].length);
  for (const c of channels) for (let i = 0; i < mono.length; i++) mono[i] += c[i] / channels.length;
  return Array.from({ length: count }, () => mono);
}

/**
 * The open project: its tracks, the selection, the clipboard and the history.
 * Every change of the audio goes through `commit`, and can be undone.
 */
@Injectable({ providedIn: 'root' })
export class Project {
  private readonly engine = inject(Engine);
  private readonly codecs = inject(Codecs);

  readonly rate = signal(44100);
  readonly tracks = signal<readonly Track[]>([]);
  readonly selection = signal<Selection>({ start: 0, end: 0 });
  readonly name = signal('Untitled');
  readonly toast = signal<Toast | null>(null);
  /** What the engine is doing, e.g. "Applying Reverb…". */
  readonly task = signal<string | null>(null);
  /** What the last import read, for the message and the tests. */
  readonly lastImport = signal<{ file: string; info: string; decoder: string; rate: number; channels: number } | null>(null);

  private readonly undoStack = signal<readonly Snapshot[]>([]);
  private readonly redoStack = signal<readonly Snapshot[]>([]);
  private clipboard: { channels: Float32Array[][]; } | null = null;
  readonly hasClipboard = signal(false);

  readonly canUndo = computed(() => this.undoStack().length > 0);
  readonly canRedo = computed(() => this.redoStack().length > 0);
  readonly undoLabel = computed(() => this.undoStack().at(-1)?.label ?? null);
  readonly redoLabel = computed(() => this.redoStack().at(-1)?.label ?? null);
  /** The history, oldest first, and the index of the current state in it. */
  readonly history = computed(() => {
    const undo = this.undoStack();
    const redo = this.redoStack();
    const labels = [...undo.map((s) => s.label), ...[...redo].reverse().map((s) => s.label)];
    return { labels, current: undo.length };
  });
  readonly dirty = computed(() => this.undoStack().length > 0);

  readonly duration = computed(() => {
    const rate = this.rate();
    return this.tracks().reduce((max, t) => Math.max(max, trackLength(t) / rate), 0);
  });
  readonly selectedTracks = computed(() => this.tracks().filter((t) => t.selected));
  readonly hasSelection = computed(() => {
    const s = this.selection();
    return s.end > s.start;
  });

  // --- History ----------------------------------------------------------------

  private snapshot(label: string): Snapshot {
    return { label, tracks: this.tracks(), selection: this.selection() };
  }

  /** Makes `tracks` the new state, undoable as `label`. */
  commit(label: string, tracks: readonly Track[], selection?: Selection): void {
    this.undoStack.update((s) => [...s, this.snapshot(label)].slice(-MAX_HISTORY));
    this.redoStack.set([]);
    this.tracks.set(tracks);
    if (selection) this.selection.set(this.clampSelection(selection));
  }

  undo(): void {
    const snapshot = this.undoStack().at(-1);
    if (!snapshot) return;
    this.undoStack.update((s) => s.slice(0, -1));
    this.redoStack.update((s) => [...s, this.snapshot(snapshot.label)]);
    this.restore(snapshot);
  }

  redo(): void {
    const snapshot = this.redoStack().at(-1);
    if (!snapshot) return;
    this.redoStack.update((s) => s.slice(0, -1));
    this.undoStack.update((s) => [...s, this.snapshot(snapshot.label)]);
    this.restore(snapshot);
  }

  /** Goes to the state after `index` steps of the history. */
  jumpTo(index: number): void {
    while (this.history().current > index && this.canUndo()) this.undo();
    while (this.history().current < index && this.canRedo()) this.redo();
  }

  /** The mixer (mute, solo, gain, pan, selection of tracks) is not part of the history. */
  private restore(snapshot: Snapshot): void {
    const current = new Map(this.tracks().map((t) => [t.id, t]));
    this.tracks.set(
      snapshot.tracks.map((t) => {
        const now = current.get(t.id);
        return now
          ? { ...t, gainDb: now.gainDb, pan: now.pan, mute: now.mute, solo: now.solo, selected: now.selected }
          : t;
      }),
    );
    this.selection.set(snapshot.selection);
  }

  newProject(): void {
    this.tracks.set([]);
    this.selection.set({ start: 0, end: 0 });
    this.undoStack.set([]);
    this.redoStack.set([]);
    this.name.set('Untitled');
  }

  // --- Selection --------------------------------------------------------------

  private clampSelection(s: Selection): Selection {
    const start = Math.max(0, Math.min(s.start, s.end));
    const end = Math.max(0, Math.max(s.start, s.end));
    return { start, end };
  }

  select(start: number, end: number): void {
    this.selection.set(this.clampSelection({ start, end }));
  }

  selectAll(): void {
    this.tracks.update((ts) => ts.map((t) => ({ ...t, selected: true })));
    this.selection.set({ start: 0, end: this.duration() });
  }

  selectNone(): void {
    this.tracks.update((ts) => ts.map((t) => (t.selected ? { ...t, selected: false } : t)));
    this.selection.update((s) => ({ start: s.start, end: s.start }));
  }

  /** Selects the tracks in `ids`, and only them. */
  selectTracks(ids: Set<number>): void {
    this.tracks.update((ts) =>
      ts.map((t) => (t.selected === ids.has(t.id) ? t : { ...t, selected: ids.has(t.id) })),
    );
  }

  /** The tracks an edit applies to: the selected ones, or all if none is. */
  targets(): readonly Track[] {
    const selected = this.selectedTracks();
    return selected.length ? selected : this.tracks();
  }

  /** The samples of the selection in `track`; the whole track if nothing is selected. */
  private range(track: Track, wholeIfEmpty = true): [number, number] {
    const rate = this.rate();
    const { start, end } = this.selection();
    const len = trackLength(track);
    if (end <= start && wholeIfEmpty) return [0, len];
    const a = Math.min(len, Math.round(start * rate));
    const b = Math.min(len, Math.round(end * rate));
    return [a, b];
  }

  // --- Tracks -----------------------------------------------------------------

  addTrack(name: string, channels: Float32Array[], label = `Add “${name}”`): Track {
    const track: Track = {
      id: nextTrackId++,
      name,
      channels,
      gainDb: 0,
      pan: 0,
      mute: false,
      solo: false,
      selected: true,
    };
    this.commit(
      label,
      [...this.tracks().map((t) => (t.selected ? { ...t, selected: false } : t)), track],
    );
    return track;
  }

  updateTrack(id: number, change: Partial<Omit<Track, 'id' | 'channels'>>): void {
    if ('name' in change) {
      const old = this.tracks().find((t) => t.id === id);
      if (!old || old.name === change.name) return;
      this.commit(`Rename “${old.name}”`, this.tracks().map((t) => (t.id === id ? { ...t, ...change } : t)));
      return;
    }
    this.tracks.update((ts) => ts.map((t) => (t.id === id ? { ...t, ...change } : t)));
  }

  removeTrack(id: number): void {
    const track = this.tracks().find((t) => t.id === id);
    if (track) this.commit(`Remove “${track.name}”`, this.tracks().filter((t) => t.id !== id));
  }

  moveTrack(id: number, delta: number): void {
    const ts = [...this.tracks()];
    const i = ts.findIndex((t) => t.id === id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= ts.length) return;
    [ts[i], ts[j]] = [ts[j], ts[i]];
    this.commit(`Move “${ts[j].name}”`, ts);
  }

  // --- Import -----------------------------------------------------------------

  /**
   * Imports files as Audacity does: each with the importer that reads it
   * (libsndfile, mpg123, Ogg Vorbis, FLAC, Opus, WavPack, else FFmpeg), all in
   * the browser. The first file of an empty project sets its rate; the others
   * are resampled to it.
   */
  async importFiles(files: File[]): Promise<void> {
    let imported = 0;
    const failed: string[] = [];
    for (const file of files) {
      this.task.set(`Importing ${file.name}…`);
      try {
        let decoded;
        try {
          decoded = await this.codecs.decode(file, file.name);
        } catch (e) {
          // Last, what the browser itself decodes.
          try {
            const buffer = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(await file.arrayBuffer());
            const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c).slice());
            decoded = { channels, sampleRate: buffer.sampleRate, info: 'decoded by the browser', decoder: 'browser' };
          } catch {
            throw e;
          }
        }
        if (!this.tracks().length && decoded.sampleRate >= 1000 && decoded.sampleRate <= 768000) {
          this.rate.set(decoded.sampleRate);
        }
        const channels = await resample(decoded.channels, decoded.sampleRate, this.rate());
        const name = file.name.replace(/\.[^.]+$/, '');
        if (!this.tracks().length) this.name.set(name);
        if (channels.length <= 2) {
          this.addTrack(name, channels, `Import “${file.name}”`);
        } else {
          // As Audacity 4: more than two channels are imported as mono tracks.
          channels.forEach((c, i) => this.addTrack(`${name} (${i + 1})`, [c], `Import “${file.name}”`));
        }
        imported++;
        this.lastImport.set({ file: file.name, info: decoded.info, decoder: decoded.decoder, rate: decoded.sampleRate, channels: decoded.channels.length });
      } catch (e) {
        failed.push(`${file.name}: ${(e as Error).message}`);
      }
    }
    this.task.set(null);
    if (failed.length) {
      this.error(`Could not import ${failed.join('; ')}`);
    } else if (imported === 1) {
      const last = this.lastImport()!;
      this.info(`Imported ${last.file} (${last.info}, ${last.rate} Hz, ${last.channels === 1 ? 'mono' : last.channels === 2 ? 'stereo' : `${last.channels} channels`}).`);
    } else if (imported) {
      this.info(`Imported ${imported} files.`);
    }
  }

  setRate(rate: number): void {
    if (this.tracks().length) {
      this.error('The sample rate can be changed only in an empty project.');
      return;
    }
    this.rate.set(rate);
  }

  // --- Editing ----------------------------------------------------------------

  private requireSelection(what: string): boolean {
    if (!this.tracks().length) {
      this.error('The project has no audio yet: open a file, record, or generate a tone.');
      return false;
    }
    if (!this.hasSelection()) {
      this.error(`Select some audio to ${what}: drag over a track.`);
      return false;
    }
    return true;
  }

  copy(): boolean {
    if (!this.requireSelection('copy')) return false;
    this.clipboard = {
      channels: this.targets().map((t) => {
        const [a, b] = this.range(t, false);
        return t.channels.map((c) => c.slice(a, b));
      }),
    };
    this.hasClipboard.set(true);
    return true;
  }

  cut(): void {
    if (this.copy()) this.deleteSelection('Cut');
  }

  deleteSelection(label = 'Delete'): void {
    if (!this.requireSelection(label.toLowerCase())) return;
    const ids = new Set(this.targets().map((t) => t.id));
    const start = this.selection().start;
    this.commit(
      label,
      this.tracks().map((t) => {
        if (!ids.has(t.id)) return t;
        const [a, b] = this.range(t, false);
        return { ...t, channels: t.channels.map((c) => splice(c, a, b)) };
      }),
      { start, end: start },
    );
  }

  paste(): void {
    const clip = this.clipboard;
    if (!clip) {
      this.error('Nothing to paste: cut or copy some audio first.');
      return;
    }
    const rate = this.rate();
    const start = this.selection().start;
    const targets = this.selectedTracks();
    const longest = Math.max(...clip.channels.map((c) => c[0]?.length ?? 0));
    if (!targets.length) {
      // New tracks, at the cursor.
      const added: Track[] = clip.channels.map((channels, i) => ({
        id: nextTrackId++,
        name: `Pasted ${i + 1}`,
        channels: channels.map((c) => splice(new Float32Array(0), Math.round(start * rate), Math.round(start * rate), c)),
        gainDb: 0,
        pan: 0,
        mute: false,
        solo: false,
        selected: true,
      }));
      this.commit('Paste', [...this.tracks(), ...added], { start, end: start + longest / rate });
      return;
    }
    const byId = new Map(targets.map((t, i) => [t.id, clip.channels[Math.min(i, clip.channels.length - 1)]]));
    this.commit(
      'Paste',
      this.tracks().map((t) => {
        const source = byId.get(t.id);
        if (!source) return t;
        const [, b] = this.range(t, false);
        const insert = fitChannels(source, t.channels.length);
        const at = Math.round(start * rate);
        return {
          ...t,
          // Past the end of the track, `splice` pads with silence up to the cursor.
          channels: t.channels.map((c, i) => splice(c, at, Math.max(b, at), insert[i])),
        };
      }),
      { start, end: start + longest / rate },
    );
  }

  /** Keeps only the selection, which then starts at 0. */
  trim(): void {
    if (!this.requireSelection('trim to')) return;
    const ids = new Set(this.targets().map((t) => t.id));
    const { start, end } = this.selection();
    this.commit(
      'Trim',
      this.tracks().map((t) => {
        if (!ids.has(t.id)) return t;
        const [a, b] = this.range(t, false);
        return { ...t, channels: t.channels.map((c) => c.slice(a, b)) };
      }),
      { start: 0, end: end - start },
    );
  }

  silence(): void {
    if (!this.requireSelection('silence')) return;
    const ids = new Set(this.targets().map((t) => t.id));
    this.commit(
      'Silence',
      this.tracks().map((t) => {
        if (!ids.has(t.id)) return t;
        const [a, b] = this.range(t, false);
        return { ...t, channels: t.channels.map((c) => splice(c, a, b, new Float32Array(b - a))) };
      }),
    );
  }

  /** The selection of each target, as a new track. */
  duplicate(): void {
    if (!this.requireSelection('duplicate')) return;
    const rate = this.rate();
    const { start } = this.selection();
    const added: Track[] = this.targets().map((t) => {
      const [a, b] = this.range(t, false);
      return {
        ...t,
        id: nextTrackId++,
        name: `${t.name} (copy)`,
        // Kept at its place in time: silence before it.
        channels: t.channels.map((c) => splice(new Float32Array(0), Math.round(start * rate), Math.round(start * rate), c.slice(a, b))),
        selected: false,
      };
    });
    this.commit('Duplicate', [...this.tracks(), ...added]);
  }

  /** Each stereo target becomes two mono tracks, panned left and right. */
  splitStereo(): void {
    const ids = new Set(this.targets().filter((t) => t.channels.length === 2).map((t) => t.id));
    if (!ids.size) {
      this.error('Select a stereo track to split.');
      return;
    }
    const tracks: Track[] = [];
    for (const t of this.tracks()) {
      if (!ids.has(t.id)) {
        tracks.push(t);
        continue;
      }
      tracks.push({ ...t, name: `${t.name} (L)`, channels: [t.channels[0]], pan: -1 });
      tracks.push({ ...t, id: nextTrackId++, name: `${t.name} (R)`, channels: [t.channels[1]], pan: 1 });
    }
    this.commit('Split stereo to mono', tracks);
  }

  // --- Effects ----------------------------------------------------------------

  /** Runs `effect` on the selection of each target; the result replaces it. */
  async apply(effect: EffectDef, params: Params): Promise<boolean> {
    if (!this.tracks().length) {
      this.error('The project has no audio yet: open a file, record, or generate a tone.');
      return false;
    }
    const rate = this.rate();
    const targets = this.targets();
    const wasEmpty = !this.hasSelection();
    const start = wasEmpty ? 0 : this.selection().start;
    this.task.set(`Applying ${effect.name}…`);
    try {
      const results = new Map<number, Float32Array[]>();
      const ranges = new Map<number, [number, number]>();
      for (const t of targets) {
        const [a, b] = this.range(t);
        if (b <= a) continue;
        ranges.set(t.id, [a, b]);
        results.set(t.id, await this.engine.process(effect.id, params, t.channels.map((c) => c.slice(a, b)), rate));
      }
      if (!results.size) {
        this.error('The selection holds no audio.');
        return false;
      }
      let longest = 0;
      const tracks = this.tracks().map((t) => {
        const out = results.get(t.id);
        if (!out) return t;
        const [a, b] = ranges.get(t.id)!;
        longest = Math.max(longest, out[0].length);
        return { ...t, channels: t.channels.map((c, i) => splice(c, a, b, out[i])) };
      });
      this.commit(effect.name, tracks, wasEmpty ? this.selection() : { start, end: start + longest / rate });
      return true;
    } catch (e) {
      this.error(`${effect.name}: ${(e as Error).message}`);
      return false;
    } finally {
      this.task.set(null);
    }
  }

  /** The first `seconds` of the selection, processed by `effect`, for a preview. */
  async preview(effect: EffectDef, params: Params, seconds: number): Promise<{ channels: Float32Array[]; gain: number; pan: number }[]> {
    const rate = this.rate();
    const result = [];
    for (const t of this.targets()) {
      if (t.mute) continue;
      const [a, b0] = this.range(t);
      const b = Math.min(b0, a + Math.round(seconds * rate));
      if (b <= a) continue;
      const channels = await this.engine.process(effect.id, params, t.channels.map((c) => c.slice(a, b)), rate);
      result.push({ channels, gain: 10 ** (t.gainDb / 20), pan: t.pan });
    }
    return result;
  }

  /** Generates audio: at the cursor of the selected tracks, or as a new track. */
  async generate(effect: EffectDef, params: Params): Promise<boolean> {
    const rate = this.rate();
    const selected = this.selectedTracks();
    this.task.set(`Generating ${effect.name}…`);
    try {
      if (!selected.length) {
        const channels = await this.engine.generate(effect.id, params, 1, rate);
        this.addTrack(effect.name, channels, `Generate ${effect.name}`);
        this.selection.set({ start: 0, end: channels[0].length / rate });
        return true;
      }
      const { start } = this.selection();
      let length = 0;
      const generated = new Map<number, Float32Array[]>();
      for (const t of selected) {
        const out = await this.engine.generate(effect.id, params, t.channels.length, rate);
        generated.set(t.id, out);
        length = out[0].length;
      }
      this.commit(
        `Generate ${effect.name}`,
        this.tracks().map((t) => {
          const out = generated.get(t.id);
          if (!out) return t;
          const [, b] = this.range(t, false);
          const at = Math.round(start * rate);
          return { ...t, channels: t.channels.map((c, i) => splice(c, at, Math.max(b, at), out[i])) };
        }),
        { start, end: start + length / rate },
      );
      return true;
    } catch (e) {
      this.error(`${effect.name}: ${(e as Error).message}`);
      return false;
    } finally {
      this.task.set(null);
    }
  }

  async analyze(): Promise<TrackAnalysis[]> {
    const rate = this.rate();
    const results: TrackAnalysis[] = [];
    this.task.set('Measuring…');
    try {
      for (const t of this.targets()) {
        const [a, b] = this.range(t);
        if (b <= a) continue;
        const analysis = await this.engine.analyze(t.channels.map((c) => c.slice(a, b)), rate);
        results.push({ ...analysis, track: t.name, duration: (b - a) / rate });
      }
      return results;
    } catch (e) {
      this.error(`Measure: ${(e as Error).message}`);
      return [];
    } finally {
      this.task.set(null);
    }
  }

  /** The peak of the selection in dB, for the default of Amplify. */
  async selectionPeakDb(): Promise<number | null> {
    const results = await this.analyze();
    if (!results.length) return null;
    return Math.max(...results.map((r) => r.peakDb));
  }

  // --- Export -----------------------------------------------------------------

  audibleTracks(): readonly Track[] {
    const tracks = this.tracks();
    const solo = tracks.some((t) => t.solo);
    return tracks.filter((t) => (solo ? t.solo : !t.mute));
  }

  /** The audible tracks mixed, with their gain and pan, between `start` and `end` seconds. */
  mixdown(start: number, end: number, numChannels: 1 | 2): Float32Array[] {
    const rate = this.rate();
    const first = Math.round(start * rate);
    return this.mixFrames(first, Math.max(0, Math.round(end * rate) - first), numChannels);
  }

  /** The mix of `count` frames from frame `first`: exports read it a slice at a time. */
  private mixFrames(first: number, count: number, numChannels: 1 | 2): Float32Array[] {
    const audible = this.audibleTracks();
    const only = audible[0];
    if (audible.length === 1 && only.gainDb === 0 && only.pan === 0 && only.channels.length === numChannels) {
      // The mix is the track itself.
      return only.channels.map((c) => {
        const out = new Float32Array(count);
        out.set(c.subarray(first, first + count));
        return out;
      });
    }
    const out = Array.from({ length: numChannels }, () => new Float32Array(count));
    const add = (dest: Float32Array, src: Float32Array, g: number) => {
      const len = Math.min(count, src.length - first);
      if (g !== 0) for (let i = 0; i < len; i++) dest[i] += src[first + i] * g;
    };
    for (const t of audible) {
      const gain = 10 ** (t.gainDb / 20);
      const [l, r] = t.channels;
      if (numChannels === 1) {
        for (const c of t.channels) add(out[0], c, gain / t.channels.length);
        continue;
      }
      const [gl, gr] = panGains(t.pan);
      add(out[0], l, gain * gl);
      add(out[1], r ?? l, gain * gr);
    }
    return out;
  }

  /**
   * Exports the mix of the audible tracks (or of the selection) in `format`,
   * at `rate`, with Audacity's options for it; all in the browser.
   */
  async exportFile(options: {
    format: ExportFormat;
    values: OptionValues;
    sndfileFormat?: number;
    extension: string;
    rate: number;
    channels: 1 | 2;
    scope: 'all' | 'selection';
    fileName: string;
  }): Promise<boolean> {
    const { format } = options;
    const { start, end } =
      options.scope === 'selection' && this.hasSelection() ? this.selection() : { start: 0, end: this.duration() };
    this.task.set(`Exporting as ${format.name}…`);
    try {
      const rate = this.rate();
      const first = Math.round(start * rate);
      const frames = Math.max(0, Math.round(end * rate) - first);
      // libopusenc resamples to 48 kHz itself: Opus is given the project's rate, and streamed too.
      const encodeRate = format.id === 'opus' && options.rate === 48000 ? rate : options.rate;
      const encoderOptions =
        format.encoder === 'sndfile'
          ? { format: options.sndfileFormat }
          : (format.encoderOptions?.({ ...options.values, rate: options.rate }) ?? options.values);
      // The mix, a slice at a time (a long recording is never copied whole), unless it must be
      // resampled to a rate the format takes.
      let total = frames;
      let read = (from: number, to: number) => this.mixFrames(first + from, to - from, options.channels);
      if (encodeRate !== rate) {
        const whole = await resample(this.mixFrames(first, frames, options.channels), rate, encodeRate);
        total = whole[0].length;
        read = (from, to) => whole.map((c) => c.slice(from, to));
      }
      const files = await this.codecs.encodeStream(format.encoder, encoderOptions, options.channels, encodeRate, total, read, (p) =>
        this.task.set(`Exporting as ${format.name}… ${Math.round(p * 100)}%`),
      );
      const base = options.fileName.replace(new RegExp(`\\.${options.extension}$`, 'i'), '');
      const name = `${base}.${options.extension}`;
      download(new Blob([files[0] as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }), name);
      if (files[1]) {
        // The WavPack correction file, next to it.
        download(new Blob([files[1] as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }), `${base}.wvc`);
      }
      this.info(`Exported ${name}${files[1] ? ` and ${base}.wvc` : ''} (${format.name}).`);
      return true;
    } catch (e) {
      this.error(`Export failed: ${(e as Error).message}`);
      return false;
    } finally {
      this.task.set(null);
    }
  }

  // --- Messages ---------------------------------------------------------------

  info(text: string): void {
    this.toast.set({ kind: 'info', text });
  }

  error(text: string): void {
    this.toast.set({ kind: 'error', text });
  }
}
