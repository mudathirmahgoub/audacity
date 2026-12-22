import { Injectable, inject, signal } from '@angular/core';

import { Project } from './project';

/**
 * Records from the microphone into a new track, with an AudioWorklet
 * (public/engine/recorder-worklet.js). The audio stays in the browser.
 */
@Injectable({ providedIn: 'root' })
export class Recorder {
  private readonly project = inject(Project);

  readonly recording = signal(false);
  /** Seconds recorded so far. */
  readonly elapsed = signal(0);
  /** Peak of the last block, 0 to 1, for the meter. */
  readonly level = signal(0);

  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: AudioWorkletNode | null = null;
  private chunks: Float32Array[][] = [];
  private frames = 0;
  private startAt = 0;

  async start(): Promise<void> {
    if (this.recording()) return;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
    } catch (e) {
      this.project.error(`The microphone is not available: ${(e as Error).message}`);
      return;
    }
    // At the rate of the project if the browser can; Firefox needs that of the device.
    try {
      this.context = new AudioContext({ sampleRate: this.project.rate() });
      this.context.createMediaStreamSource(this.stream);
    } catch {
      void this.context?.close();
      this.context = new AudioContext();
    }
    await this.context.audioWorklet.addModule('engine/recorder-worklet.js');
    const source = this.context.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.context, 'recorder-processor');
    this.chunks = [];
    this.frames = 0;
    this.startAt = this.project.selection().start;
    const rate = this.context.sampleRate;
    this.node.port.onmessage = ({ data }: MessageEvent<Float32Array[]>) => {
      this.chunks.push(data);
      this.frames += data[0].length;
      let peak = 0;
      for (const c of data) for (const s of c) peak = Math.max(peak, Math.abs(s));
      this.level.set(peak);
      this.elapsed.set(this.frames / rate);
    };
    source.connect(this.node);
    // Not connected to the speakers: no feedback.
    this.recording.set(true);
  }

  async stop(): Promise<void> {
    if (!this.recording() || !this.context) return;
    this.recording.set(false);
    this.node?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    const rate = this.context.sampleRate;
    void this.context.close();
    this.context = null;

    const numChannels = Math.min(2, this.chunks[0]?.length ?? 1);
    let channels: Float32Array[] = Array.from({ length: numChannels }, (_, c) => {
      const out = new Float32Array(this.frames);
      let offset = 0;
      for (const chunk of this.chunks) {
        out.set(chunk[Math.min(c, chunk.length - 1)], offset);
        offset += chunk[0].length;
      }
      return out;
    });
    this.chunks = [];
    if (!this.frames) return;
    if (rate !== this.project.rate()) {
      channels = await resample(channels, rate, this.project.rate());
    }
    // Placed at the cursor, as Audacity records into a new track there.
    const pad = Math.round(this.startAt * this.project.rate());
    if (pad > 0) {
      channels = channels.map((c) => {
        const out = new Float32Array(pad + c.length);
        out.set(c, pad);
        return out;
      });
    }
    const count = this.project.tracks().filter((t) => t.name.startsWith('Recording')).length + 1;
    this.project.addTrack(`Recording ${count}`, channels, 'Record');
    this.level.set(0);
  }
}

async function resample(channels: Float32Array[], from: number, to: number): Promise<Float32Array[]> {
  const length = Math.round((channels[0].length * to) / from);
  const offline = new OfflineAudioContext(channels.length, Math.max(1, length), to);
  const buffer = offline.createBuffer(channels.length, channels[0].length, from);
  channels.forEach((c, i) => buffer.copyToChannel(c as Float32Array<ArrayBuffer>, i));
  const source = offline.createBufferSource();
  source.buffer = buffer;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  return Array.from({ length: rendered.numberOfChannels }, (_, i) => rendered.getChannelData(i).slice());
}
