import { Injectable, signal } from '@angular/core';

import { ENGINE_VERSION } from './engine-version';

export interface DecodedAudio {
  channels: Float32Array[];
  sampleRate: number;
  /** The format, e.g. "MPEG-1 Layer 3" or "WAV (Microsoft), Signed 24 bit PCM". */
  info: string;
  /** Which library read it: sndfile, mpg123, vorbis, flac, opus, wavpack, ffmpeg. */
  decoder: string;
}

export interface SndfileFormat {
  format: number;
  name: string;
  extension: string;
  encodings: { format: number; name: string }[];
}

/**
 * Audacity's file format libraries in WebAssembly, in a Web Worker
 * (public/engine/codecs-worker.js): libsndfile, LAME, mpg123, libvorbis,
 * libFLAC, libopus, twolame and WavPack, and FFmpeg for the rest. Files are
 * read and written in the browser.
 */
@Injectable({ providedIn: 'root' })
export class Codecs {
  readonly busy = signal(0);
  private worker: Worker | null = null;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private nextId = 1;

  private get w(): Worker {
    if (!this.worker) {
      this.worker = new Worker(`engine/codecs-worker.js?v=${ENGINE_VERSION}`);
      this.worker.onmessage = ({ data }) => {
        const job = this.pending.get(data.id);
        if (!job) return;
        this.pending.delete(data.id);
        this.busy.update((n) => n - 1);
        if (data.ok) job.resolve(data.result);
        else job.reject(new Error(data.error));
      };
      this.worker.onerror = (event) => {
        event.preventDefault();
        for (const job of this.pending.values()) job.reject(new Error(event.message || 'The file formats module failed to load.'));
        this.pending.clear();
        this.busy.set(0);
        this.worker?.terminate();
        this.worker = null;
      };
    }
    return this.worker;
  }

  private call<T>(message: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
    const id = this.nextId++;
    this.busy.update((n) => n + 1);
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.w.postMessage({ id, ...message }, transfer);
    });
  }

  /** The file is read by the worker on demand, never whole: long recordings fit in a phone. */
  decode(file: Blob, name: string): Promise<DecodedAudio> {
    return this.call({ op: 'decode', file, name });
  }

  /**
   * Encodes, in `format` (sndfile, mp3, ogg, flac, opus, mp2, wavpack, or ffmpeg:m4a|ac3|amr|wma),
   * `frames` frames, read a slice at a time by `read(from, to)`, so that a
   * long recording is never copied whole: only a slice is in flight at a time.
   */
  async encodeStream(
    format: string,
    options: Record<string, unknown>,
    numChannels: number,
    sampleRate: number,
    frames: number,
    read: (from: number, to: number) => Float32Array[],
    progress?: (fraction: number) => void,
  ): Promise<Uint8Array[]> {
    const session = this.nextSession++;
    await this.call({ op: 'encodeStart', session, format, options, channels: numChannels, sampleRate, frames });
    const slice = Math.max(1, Math.round(sampleRate * 10));
    for (let from = 0; from < frames; from += slice) {
      const to = Math.min(frames, from + slice);
      const channels = read(from, to);
      await this.call({ op: 'encodeWrite', session, channels }, channels.map((c) => c.buffer));
      progress?.(to / frames);
    }
    return this.call({ op: 'encodeFinish', session });
  }

  private nextSession = 1;

  sndfileFormats(channels: number, sampleRate: number): Promise<SndfileFormat[]> {
    return this.call({ op: 'sndfileFormats', channels, sampleRate });
  }
}
