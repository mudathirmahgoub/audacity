import { Injectable, signal } from '@angular/core';

import { Params } from './effects';
import { ENGINE_VERSION } from './engine-version';

export interface Analysis {
  peakDb: number;
  rmsDb: number;
  dcOffset: number;
  clippedSamples: number;
  lufs: number;
}

interface Pending {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
}

/**
 * Audacity's DSP in WebAssembly (public/engine/audacity-engine.wasm), in a Web
 * Worker (public/engine/engine-worker.js). Audio is sent to the worker and
 * back; it never leaves the browser.
 *
 *   const out = await engine.process('echo', { delay: 0.5 }, [left, right], 44100);
 */
@Injectable({ providedIn: 'root' })
export class Engine {
  readonly state = signal<'loading' | 'ready' | 'failed'>('loading');
  readonly version = signal<string | null>(null);
  readonly error = signal<string | null>(null);
  /** Number of jobs in the worker. */
  readonly busy = signal(0);

  private readonly worker = new Worker(`engine/engine-worker.js?v=${ENGINE_VERSION}`);
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  constructor() {
    this.worker.onmessage = ({ data }) => {
      if (data.type === 'ready') {
        this.version.set(data.version);
        this.state.set('ready');
        return;
      }
      if (data.type === 'failed') {
        this.state.set('failed');
        this.error.set(data.error);
        return;
      }
      const job = this.pending.get(data.id);
      if (!job) return;
      this.pending.delete(data.id);
      this.busy.update((n) => n - 1);
      if (data.ok) {
        job.resolve(data.channels ?? data.result);
      } else {
        job.reject(new Error(data.error));
      }
    };
    this.worker.onerror = (event) => {
      event.preventDefault();
      this.state.set('failed');
      this.error.set(event.message || 'The audio engine could not be loaded.');
      for (const job of this.pending.values()) {
        job.reject(new Error('The audio engine stopped.'));
      }
      this.pending.clear();
      this.busy.set(0);
    };
  }

  process(name: string, params: Params, channels: Float32Array[], sampleRate: number): Promise<Float32Array[]> {
    return this.call({ op: 'process', name, params, channels, sampleRate });
  }

  generate(name: string, params: Params, numChannels: number, sampleRate: number): Promise<Float32Array[]> {
    return this.call({ op: 'generate', name, params, numChannels, sampleRate });
  }

  analyze(channels: Float32Array[], sampleRate: number): Promise<Analysis> {
    return this.call({ op: 'analyze', channels, sampleRate });
  }

  private call<T>(message: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    this.busy.update((n) => n + 1);
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      // Channels are copied, not transferred: the project keeps its own.
      this.worker.postMessage({ id, ...message });
    });
  }
}
