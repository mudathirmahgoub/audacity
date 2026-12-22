import { TestBed } from '@angular/core/testing';
import { describe, expect, it, beforeEach } from 'vitest';

import { effectById } from './effects';
import { Engine } from './engine';
import { Project, panGains } from './project';

/** An engine that doubles the samples (and reverses them for 'reverse'), without wasm. */
class FakeEngine {
  async process(name: string, _params: unknown, channels: Float32Array[]) {
    return channels.map((c) => (name === 'reverse' ? c.slice().reverse() : c.map((s) => s * 2)));
  }
  async generate(_name: string, params: { duration?: number }, numChannels: number, rate: number) {
    return Array.from({ length: numChannels }, () => new Float32Array(Math.round((params.duration ?? 1) * rate)).fill(0.25));
  }
  async analyze() {
    return { peakDb: -6, rmsDb: -9, dcOffset: 0, clippedSamples: 0, lufs: -10 };
  }
}

const ramp = (n: number) => Float32Array.from({ length: n }, (_, i) => i);

describe('Project', () => {
  let project: Project;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [{ provide: Engine, useClass: FakeEngine }] });
    project = TestBed.inject(Project);
    project.rate.set(10); // 10 samples per second: times are easy to read
    project.addTrack('ramp', [ramp(20)]);
  });

  const samples = () => Array.from(project.tracks()[0].channels[0]);

  it('cuts and pastes the selection', () => {
    project.select(0.5, 1); // samples 5..9
    project.cut();
    expect(samples()).toEqual([0, 1, 2, 3, 4, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    expect(project.selection()).toEqual({ start: 0.5, end: 0.5 });
    project.select(0, 0);
    project.paste();
    expect(samples().slice(0, 7)).toEqual([5, 6, 7, 8, 9, 0, 1]);
    expect(project.duration()).toBe(2);
  });

  it('trims, silences, and undoes and redoes', () => {
    project.select(1, 1.5);
    project.trim();
    expect(samples()).toEqual([10, 11, 12, 13, 14]);
    project.select(0.1, 0.3);
    project.silence();
    expect(samples()).toEqual([10, 0, 0, 13, 14]);
    project.undo();
    expect(samples()).toEqual([10, 11, 12, 13, 14]);
    project.undo();
    expect(samples().length).toBe(20);
    project.redo();
    expect(samples()).toEqual([10, 11, 12, 13, 14]);
    expect(project.history().labels).toEqual(['Add “ramp”', 'Trim', 'Silence']);
    expect(project.history().current).toBe(2);
  });

  it('applies an effect to the selection only, or to the whole track', async () => {
    project.select(0.2, 0.4);
    await project.apply(effectById('amplify')!, {});
    expect(samples().slice(0, 5)).toEqual([0, 1, 4, 6, 4]);
    project.select(0, 0);
    await project.apply(effectById('reverse')!, {});
    expect(samples()[0]).toBe(19);
  });

  it('generates into a new track when none is selected, else at the cursor', async () => {
    project.selectNone();
    await project.generate(effectById('silence')!, { duration: 1 });
    expect(project.tracks().length).toBe(2);
    expect(project.tracks()[1].channels[0].length).toBe(10);
    project.selectTracks(new Set([project.tracks()[0].id]));
    project.select(0.5, 0.5);
    await project.generate(effectById('tone')!, { duration: 0.2 });
    expect(samples().slice(4, 8)).toEqual([4, 0.25, 0.25, 5]);
  });

  it('keeps the mixer out of the history', () => {
    const id = project.tracks()[0].id;
    project.select(0, 0.5);
    project.deleteSelection();
    project.updateTrack(id, { mute: true, gainDb: -6 });
    project.undo();
    expect(project.tracks()[0].mute).toBe(true);
    expect(project.tracks()[0].gainDb).toBe(-6);
    expect(samples().length).toBe(20);
  });

  it('mixes with Audacity’s pan law', () => {
    expect(panGains(0)).toEqual([1, 1]);
    expect(panGains(-1)).toEqual([1, 0]);
    expect(panGains(0.5)).toEqual([0.5, 1]);
    const id = project.tracks()[0].id;
    project.updateTrack(id, { pan: 0.5 });
    const [l, r] = project.mixdown(1, 1.2, 2);
    expect(Array.from(l)).toEqual([5, 5.5]);
    expect(Array.from(r)).toEqual([10, 11]);
    const solo = project.addTrack('other', [ramp(20)]);
    project.updateTrack(solo.id, { solo: true });
    expect(project.audibleTracks().map((t) => t.name)).toEqual(['other']);
  });
});

describe('Project, past the end of a track', () => {
  it('pads with silence up to the cursor', async () => {
    TestBed.configureTestingModule({ providers: [{ provide: Engine, useClass: FakeEngine }] });
    const project = TestBed.inject(Project);
    project.rate.set(10);
    project.addTrack('short', [ramp(3)]);
    project.select(0.5, 0.5);
    await project.generate(effectById('tone')!, { duration: 0.1 });
    expect(Array.from(project.tracks()[0].channels[0])).toEqual([0, 1, 2, 0, 0, 0.25]);
  });
});
