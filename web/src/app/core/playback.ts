import { Injectable, inject, signal } from '@angular/core';

import { Project, Track, panGains } from './project';

interface Voice {
  source: AudioBufferSourceNode;
  left: GainNode;
  right: GainNode;
}

/**
 * Plays the project with Web Audio: each audible track through its gain and
 * pan, from `start` to `end`, looping if asked. `position` follows the playhead.
 */
@Injectable({ providedIn: 'root' })
export class Playback {
  private readonly project = inject(Project);

  readonly playing = signal(false);
  readonly looping = signal(false);
  readonly previewing = signal(false);
  /** The playhead, in seconds; null when stopped. */
  readonly position = signal<number | null>(null);

  private context: AudioContext | null = null;
  private readonly buffers = new WeakMap<Float32Array, AudioBuffer>();
  private voices = new Map<number, Voice>();
  private startedAt = 0;
  private from = 0;
  private to = 0;
  private frame = 0;

  private ctx(): AudioContext {
    const rate = this.project.rate();
    if (!this.context || this.context.sampleRate !== rate) {
      void this.context?.close();
      this.context = new AudioContext({ sampleRate: rate, latencyHint: 'interactive' });
    }
    return this.context;
  }

  private buffer(ctx: AudioContext, channels: readonly Float32Array[]): AudioBuffer {
    const cached = this.buffers.get(channels[0]);
    if (cached && cached.numberOfChannels === channels.length && cached.sampleRate === ctx.sampleRate) return cached;
    const buffer = ctx.createBuffer(channels.length, Math.max(1, channels[0].length), ctx.sampleRate);
    channels.forEach((c, i) => buffer.copyToChannel(c as Float32Array<ArrayBuffer>, i));
    this.buffers.set(channels[0], buffer);
    return buffer;
  }

  private connect(ctx: AudioContext, buffer: AudioBuffer, gain: number, pan: number): Voice {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const merger = ctx.createChannelMerger(2);
    const left = ctx.createGain();
    const right = ctx.createGain();
    if (buffer.numberOfChannels === 1) {
      source.connect(left);
      source.connect(right);
    } else {
      const splitter = ctx.createChannelSplitter(2);
      source.connect(splitter);
      splitter.connect(left, 0);
      splitter.connect(right, 1);
    }
    left.connect(merger, 0, 0);
    right.connect(merger, 0, 1);
    merger.connect(ctx.destination);
    const [gl, gr] = panGains(pan);
    left.gain.value = gain * gl;
    right.gain.value = gain * gr;
    return { source, left, right };
  }

  /** Plays the project from `start`; to `end`, or to its end. */
  async play(start: number, end?: number): Promise<void> {
    this.stop();
    const ctx = this.ctx();
    await ctx.resume();
    const duration = this.project.duration();
    if (duration <= 0) return;
    this.from = Math.min(Math.max(0, start), duration);
    this.to = end !== undefined && end > this.from ? Math.min(end, duration) : duration;
    if (this.to - this.from < 0.005) {
      this.from = 0;
      this.to = duration;
    }
    const when = ctx.currentTime + 0.03;
    for (const t of this.project.audibleTracks()) {
      if (!t.channels[0]?.length) continue;
      const voice = this.connect(ctx, this.buffer(ctx, t.channels), 10 ** (t.gainDb / 20), t.pan);
      if (this.looping()) {
        voice.source.loop = true;
        voice.source.loopStart = this.from;
        voice.source.loopEnd = this.to;
        voice.source.start(when, this.from);
      } else {
        voice.source.start(when, this.from, this.to - this.from);
      }
      this.voices.set(t.id, voice);
    }
    this.startedAt = when;
    this.playing.set(true);
    this.tick();
  }

  /** Plays audio that is not in the project (the preview of an effect). */
  async playClips(clips: { channels: Float32Array[]; gain: number; pan: number }[]): Promise<void> {
    this.stop();
    const ctx = this.ctx();
    await ctx.resume();
    const when = ctx.currentTime + 0.03;
    let longest = 0;
    let id = -1;
    for (const clip of clips) {
      const voice = this.connect(ctx, this.buffer(ctx, clip.channels), clip.gain, clip.pan);
      voice.source.start(when);
      longest = Math.max(longest, clip.channels[0].length / ctx.sampleRate);
      this.voices.set(id--, voice);
    }
    this.previewing.set(true);
    this.playing.set(true);
    this.from = this.project.selection().start;
    this.to = this.from + longest;
    this.startedAt = when;
    this.tick();
  }

  stop(): void {
    for (const voice of this.voices.values()) {
      try {
        voice.source.stop();
      } catch {
        // Not started yet.
      }
      voice.source.disconnect();
    }
    this.voices.clear();
    cancelAnimationFrame(this.frame);
    this.playing.set(false);
    this.previewing.set(false);
    this.position.set(null);
  }

  /** Mute, solo, gain and pan, while playing. */
  updateMix(tracks: readonly Track[]): void {
    if (!this.playing() || this.previewing()) return;
    const solo = tracks.some((t) => t.solo);
    for (const t of tracks) {
      const voice = this.voices.get(t.id);
      if (!voice) continue;
      const audible = solo ? t.solo : !t.mute;
      const gain = audible ? 10 ** (t.gainDb / 20) : 0;
      const [gl, gr] = panGains(t.pan);
      voice.left.gain.value = gain * gl;
      voice.right.gain.value = gain * gr;
    }
  }

  private tick = (): void => {
    this.frame = requestAnimationFrame(() => {
      if (!this.playing() || !this.context) return;
      const elapsed = Math.max(0, this.context.currentTime - this.startedAt);
      const span = this.to - this.from;
      if (this.looping() && !this.previewing()) {
        this.position.set(this.from + (span > 0 ? elapsed % span : 0));
      } else if (elapsed >= span) {
        this.stop();
        return;
      } else {
        this.position.set(this.from + elapsed);
      }
      this.tick();
    });
  };
}
