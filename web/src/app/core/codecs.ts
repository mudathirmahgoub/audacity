import { Injectable, signal } from '@angular/core';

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
      this.worker = new Worker('engine/codecs-worker.js');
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

  decode(bytes: Uint8Array, name: string): Promise<DecodedAudio> {
    return this.call({ op: 'decode', bytes, name }, [bytes.buffer]);
  }

  /** `format`: sndfile, mp3, ogg, flac, opus, mp2, wavpack, or ffmpeg:m4a|ac3|amr|wma. */
  encode(format: string, options: Record<string, unknown>, channels: Float32Array[], sampleRate: number): Promise<Uint8Array[]> {
    return this.call({ op: 'encode', format, options, channels, sampleRate });
  }

  sndfileFormats(channels: number, sampleRate: number): Promise<SndfileFormat[]> {
    return this.call({ op: 'sndfileFormats', channels, sampleRate });
  }
}
