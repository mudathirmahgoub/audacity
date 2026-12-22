/**
 * The effects of the app: their parameters, defaults and presets, taken from
 * Audacity's own (au3-builtin-effects, src/effects/builtin_collection). Each
 * runs in the wasm engine under `id` (native/src/engine.cpp).
 */

export type ParamValue = number | boolean | string;
export type Params = Record<string, ParamValue>;

interface ParamBase {
  key: string;
  label: string;
  help?: string;
}

export interface NumberParam extends ParamBase {
  kind: 'number';
  min: number;
  max: number;
  step: number;
  default: number;
  unit?: string;
}

export interface SelectParam extends ParamBase {
  kind: 'select';
  options: { value: string; label: string }[];
  default: string;
}

export interface BoolParam extends ParamBase {
  kind: 'bool';
  default: boolean;
}

export type Param = NumberParam | SelectParam | BoolParam;

export type EffectKind = 'process' | 'generate' | 'analyze';

export interface EffectDef {
  id: string;
  name: string;
  group: string;
  icon: string;
  description: string;
  kind: EffectKind;
  params: Param[];
  presets?: { name: string; values: Params }[];
  /** Where the DSP comes from in Audacity's source. */
  source: string;
}

const num = (
  key: string,
  label: string,
  min: number,
  max: number,
  step: number,
  def: number,
  unit?: string,
  help?: string,
): NumberParam => ({ kind: 'number', key, label, min, max, step, default: def, unit, help });

const bool = (key: string, label: string, def: boolean, help?: string): BoolParam => ({
  kind: 'bool',
  key,
  label,
  default: def,
  help,
});

const select = (
  key: string,
  label: string,
  options: [string, string][],
  def: string,
): SelectParam => ({
  kind: 'select',
  key,
  label,
  options: options.map(([value, label]) => ({ value, label })),
  default: def,
});

const fadeCurve = select(
  'curve',
  'Curve',
  [
    ['linear', 'Linear'],
    ['cosine', 'S-curve (cosine)'],
    ['exponential', 'Exponential'],
    ['logarithmic', 'Logarithmic'],
  ],
  'linear',
);

// Reverb presets of src/effects/builtin_collection/reverb/reverbeffect.cpp:
// room size, pre-delay, reverberance, damping, tone low, tone high, wet, dry, width.
const reverbPreset = (name: string, v: number[]) => ({
  name,
  values: {
    roomSize: v[0],
    preDelay: v[1],
    reverberance: v[2],
    hfDamping: v[3],
    toneLow: v[4],
    toneHigh: v[5],
    wetGain: v[6],
    dryGain: v[7],
    stereoWidth: v[8],
    wetOnly: false,
  },
});

export const EFFECTS: EffectDef[] = [
  // --- Volume and compression ---------------------------------------------------
  {
    id: 'amplify',
    name: 'Amplify',
    group: 'Volume and compression',
    icon: 'codicon-arrow-both',
    kind: 'process',
    description: 'Increases or decreases the volume of the audio. Starts at the gain that brings the peak to 0 dB.',
    params: [num('gainDb', 'Amplification', -50, 50, 0.1, 0, 'dB')],
    source: 'builtin_collection/amplify',
  },
  {
    id: 'normalize',
    name: 'Normalize',
    group: 'Volume and compression',
    icon: 'codicon-symbol-ruler',
    kind: 'process',
    description: 'Sets the peak amplitude of the audio, and can remove its DC offset.',
    params: [
      num('peakDb', 'Peak amplitude', -145, 0, 0.1, -1, 'dB'),
      bool('removeDc', 'Remove DC offset (center on 0.0 vertically)', true),
      bool('stereoIndependent', 'Normalize stereo channels independently', false),
    ],
    source: 'builtin_collection/normalize',
  },
  {
    id: 'loudness',
    name: 'Loudness Normalization',
    group: 'Volume and compression',
    icon: 'codicon-graph-line',
    kind: 'process',
    description: 'Sets the perceived loudness (EBU R128, in LUFS) of the audio.',
    params: [
      num('lufs', 'Perceived loudness', -145, 0, 0.1, -23, 'LUFS'),
      bool('dualMono', 'Treat mono as dual-mono (recommended)', true),
    ],
    presets: [
      { name: 'Broadcast (EBU R128, −23 LUFS)', values: { lufs: -23 } },
      { name: 'Streaming (−14 LUFS)', values: { lufs: -14 } },
      { name: 'Podcast (−16 LUFS)', values: { lufs: -16 } },
    ],
    source: 'au3-math/EBUR128',
  },
  {
    id: 'compressor',
    name: 'Compressor',
    group: 'Volume and compression',
    icon: 'codicon-fold',
    kind: 'process',
    description: 'Reduces the dynamic range: loud parts are made quieter, then the whole is raised.',
    params: [
      num('thresholdDb', 'Threshold', -60, 0, 0.1, -12, 'dB'),
      num('makeupGainDb', 'Make-up gain', 0, 30, 0.1, 9, 'dB'),
      num('kneeWidthDb', 'Knee width', 0, 30, 0.1, 6, 'dB'),
      num('ratio', 'Ratio', 1.1, 100, 0.1, 4, ':1'),
      num('lookaheadMs', 'Lookahead', 0, 100, 0.1, 3, 'ms'),
      num('attackMs', 'Attack', 0, 100, 0.1, 3, 'ms'),
      num('releaseMs', 'Release', 0, 1000, 1, 100, 'ms'),
    ],
    presets: [
      { name: 'Default', values: { thresholdDb: -12, makeupGainDb: 9, kneeWidthDb: 6, ratio: 4, lookaheadMs: 3, attackMs: 3, releaseMs: 100 } },
      { name: 'Gentle voice', values: { thresholdDb: -18, makeupGainDb: 6, kneeWidthDb: 10, ratio: 2.5, lookaheadMs: 5, attackMs: 10, releaseMs: 150 } },
      { name: 'Heavy', values: { thresholdDb: -30, makeupGainDb: 18, kneeWidthDb: 4, ratio: 10, lookaheadMs: 3, attackMs: 1, releaseMs: 80 } },
    ],
    source: 'au3-dynamic-range-processor/CompressorProcessor',
  },
  {
    id: 'limiter',
    name: 'Limiter',
    group: 'Volume and compression',
    icon: 'codicon-debug-breakpoint-log-unverified',
    kind: 'process',
    description: 'Keeps the audio below a ceiling, and raises it to a target.',
    params: [
      num('thresholdDb', 'Threshold', -30, 0, 0.1, -6, 'dB'),
      num('makeupTargetDb', 'Make-up target', -30, 0, 0.1, -1, 'dB'),
      num('kneeWidthDb', 'Knee width', 0, 10, 0.1, 2, 'dB'),
      num('lookaheadMs', 'Lookahead', 0, 50, 0.1, 1, 'ms'),
      num('releaseMs', 'Release', 0, 1000, 1, 20, 'ms'),
    ],
    source: 'au3-dynamic-range-processor/CompressorProcessor',
  },
  {
    id: 'fadeIn',
    name: 'Fade In',
    group: 'Volume and compression',
    icon: 'codicon-arrow-up',
    kind: 'process',
    description: 'Fades the selection in, from silence to full volume.',
    params: [fadeCurve],
    source: 'builtin_collection/fade',
  },
  {
    id: 'fadeOut',
    name: 'Fade Out',
    group: 'Volume and compression',
    icon: 'codicon-arrow-down',
    kind: 'process',
    description: 'Fades the selection out, from full volume to silence.',
    params: [fadeCurve],
    source: 'builtin_collection/fade',
  },
  // --- EQ and filters -------------------------------------------------------------
  {
    id: 'bassTreble',
    name: 'Bass and Treble',
    group: 'EQ and filters',
    icon: 'codicon-settings',
    kind: 'process',
    description: 'Shelving filters at 250 Hz and 4 kHz, as Audacity’s Bass and Treble.',
    params: [
      num('bass', 'Bass', -30, 30, 0.1, 0, 'dB'),
      num('treble', 'Treble', -30, 30, 0.1, 0, 'dB'),
      num('gain', 'Volume', -30, 30, 0.1, 0, 'dB'),
    ],
    source: 'au3-builtin-effects/BassTrebleBase',
  },
  {
    id: 'lowPass',
    name: 'Low-Pass Filter',
    group: 'EQ and filters',
    icon: 'codicon-chevron-down',
    kind: 'process',
    description: 'Butterworth low-pass: keeps the frequencies below the cutoff.',
    params: [num('cutoff', 'Cutoff', 10, 22000, 1, 1000, 'Hz'), num('order', 'Order (dB/oct ÷ 6)', 1, 10, 1, 2)],
    source: 'au3-math/Biquad (Classic Filters)',
  },
  {
    id: 'highPass',
    name: 'High-Pass Filter',
    group: 'EQ and filters',
    icon: 'codicon-chevron-up',
    kind: 'process',
    description: 'Butterworth high-pass: removes rumble and the frequencies below the cutoff.',
    params: [num('cutoff', 'Cutoff', 10, 22000, 1, 100, 'Hz'), num('order', 'Order (dB/oct ÷ 6)', 1, 10, 1, 2)],
    source: 'au3-math/Biquad (Classic Filters)',
  },
  // --- Delay and reverb -----------------------------------------------------------
  {
    id: 'echo',
    name: 'Echo',
    group: 'Delay and reverb',
    icon: 'codicon-refresh',
    kind: 'process',
    description: 'Repeats the selected audio again and again, each time quieter.',
    params: [num('delay', 'Delay time', 0.001, 10, 0.001, 1, 's'), num('decay', 'Decay factor', 0, 1, 0.01, 0.5)],
    source: 'au3-builtin-effects/EchoBase',
  },
  {
    id: 'reverb',
    name: 'Reverb',
    group: 'Delay and reverb',
    icon: 'codicon-broadcast',
    kind: 'process',
    description: 'Adds ambience, from a small room to a cathedral (the reverb of SoX).',
    params: [
      num('roomSize', 'Room size', 0, 100, 1, 75, '%'),
      num('preDelay', 'Pre-delay', 0, 200, 1, 10, 'ms'),
      num('reverberance', 'Reverberance', 0, 100, 1, 50, '%'),
      num('hfDamping', 'Damping', 0, 100, 1, 50, '%'),
      num('toneLow', 'Tone low', 0, 100, 1, 100, '%'),
      num('toneHigh', 'Tone high', 0, 100, 1, 100, '%'),
      num('wetGain', 'Wet gain', -20, 10, 0.1, -1, 'dB'),
      num('dryGain', 'Dry gain', -20, 10, 0.1, -1, 'dB'),
      num('stereoWidth', 'Stereo width', 0, 100, 1, 100, '%'),
      bool('wetOnly', 'Wet only', false),
      num('tail', 'Keep the tail', 0, 30, 0.1, 0, 's', 'Extends the selection so the reverb can ring out.'),
    ],
    presets: [
      reverbPreset('Acoustic', [50, 10, 75, 100, 21, 100, -14, 0, 80]),
      reverbPreset('Ambience', [100, 55, 100, 50, 53, 38, 0, -10, 100]),
      reverbPreset('Artificial', [81, 99, 23, 62, 16, 19, -4, 0, 100]),
      reverbPreset('Clean', [50, 10, 75, 100, 55, 100, -18, 0, 75]),
      reverbPreset('Modern', [50, 10, 75, 100, 55, 100, -15, 0, 75]),
      reverbPreset('Vocal I', [70, 20, 40, 99, 100, 50, -12, 0, 70]),
      reverbPreset('Vocal II', [50, 0, 50, 99, 50, 100, -1, -1, 70]),
      reverbPreset('Dance Vocal', [90, 2, 60, 77, 30, 51, -10, 0, 100]),
      reverbPreset('Modern Vocal', [66, 27, 77, 8, 0, 51, -10, 0, 68]),
      reverbPreset('Voice Tail', [66, 27, 100, 8, 0, 51, -6, 0, 68]),
      reverbPreset('Bathroom', [16, 8, 80, 0, 0, 100, -6, 0, 100]),
      reverbPreset('Small Room Bright', [30, 10, 50, 50, 50, 100, -1, -1, 100]),
      reverbPreset('Small Room Dark', [30, 10, 50, 50, 100, 0, -1, -1, 100]),
      reverbPreset('Medium Room', [75, 10, 40, 50, 100, 70, -1, -1, 70]),
      reverbPreset('Large Room', [85, 10, 40, 50, 100, 80, 0, -6, 90]),
      reverbPreset('Church Hall', [90, 32, 60, 50, 100, 50, 0, -12, 100]),
      reverbPreset('Cathedral', [90, 16, 90, 50, 100, 0, 0, -20, 100]),
      reverbPreset('Big Cave', [100, 55, 100, 50, 53, 38, 5, -3, 100]),
    ],
    source: 'au3-math/Reverb_libSoX.h',
  },
  // --- Modulation -----------------------------------------------------------------
  {
    id: 'phaser',
    name: 'Phaser',
    group: 'Modulation',
    icon: 'codicon-pulse',
    kind: 'process',
    description: 'Mixes the audio with a phase-shifted copy whose shift sweeps with an LFO.',
    params: [
      num('stages', 'Stages', 2, 24, 2, 2),
      num('dryWet', 'Dry/wet', 0, 255, 1, 128),
      num('freq', 'LFO frequency', 0.001, 4, 0.001, 0.4, 'Hz'),
      num('phase', 'LFO start phase', 0, 360, 1, 0, '°'),
      num('depth', 'Depth', 0, 255, 1, 100),
      num('feedback', 'Feedback', -100, 100, 1, 0, '%'),
      num('outGain', 'Output gain', -30, 30, 0.1, -6, 'dB'),
    ],
    source: 'au3-builtin-effects/PhaserBase',
  },
  {
    id: 'wahwah',
    name: 'Wahwah',
    group: 'Modulation',
    icon: 'codicon-wand',
    kind: 'process',
    description: 'A moving band-pass filter, as the guitar pedal of the 1970s.',
    params: [
      num('freq', 'LFO frequency', 0.1, 4, 0.01, 1.5, 'Hz'),
      num('phase', 'LFO start phase', 0, 360, 1, 0, '°'),
      num('depth', 'Depth', 0, 100, 1, 70, '%'),
      num('res', 'Resonance', 0.1, 10, 0.1, 2.5),
      num('freqOfs', 'Wah frequency offset', 0, 100, 1, 30, '%'),
      num('outGain', 'Output gain', -30, 30, 0.1, -6, 'dB'),
    ],
    source: 'au3-builtin-effects/WahWahBase',
  },
  // --- Pitch and tempo ------------------------------------------------------------
  {
    id: 'changePitch',
    name: 'Change Pitch',
    group: 'Pitch and tempo',
    icon: 'codicon-arrow-swap',
    kind: 'process',
    description: 'Changes the pitch without changing the tempo (StaffPad, as Audacity’s clip pitch shift).',
    params: [
      num('semitones', 'Semitones', -12, 12, 0.01, 0, 'st'),
      bool('preserveFormants', 'Preserve formants (optimize for voice)', false),
    ],
    source: 'au3-time-and-pitch/StaffPadTimeAndPitch',
  },
  {
    id: 'changeTempo',
    name: 'Change Tempo',
    group: 'Pitch and tempo',
    icon: 'codicon-dashboard',
    kind: 'process',
    description: 'Changes the tempo, and so the length, without changing the pitch (StaffPad).',
    params: [num('percent', 'Percent change', -90, 400, 0.1, 0, '%')],
    source: 'au3-time-and-pitch/StaffPadTimeAndPitch',
  },
  {
    id: 'changeSpeed',
    name: 'Change Speed',
    group: 'Pitch and tempo',
    icon: 'codicon-rocket',
    kind: 'process',
    description: 'Changes the speed, and so both the tempo and the pitch, by resampling.',
    params: [num('percent', 'Percent change', -90, 400, 0.1, 0, '%')],
    source: 'resampling (windowed sinc)',
  },
  // --- Special --------------------------------------------------------------------
  {
    id: 'reverse',
    name: 'Reverse',
    group: 'Special',
    icon: 'codicon-arrow-left',
    kind: 'process',
    description: 'Reverses the selected audio: the end is heard first.',
    params: [],
    source: 'builtin_collection/reverse',
  },
  {
    id: 'invert',
    name: 'Invert',
    group: 'Special',
    icon: 'codicon-mirror',
    kind: 'process',
    description: 'Flips the audio upside down (inverts its polarity).',
    params: [],
    source: 'builtin_collection/invert',
  },
  {
    id: 'repeat',
    name: 'Repeat',
    group: 'Special',
    icon: 'codicon-sync',
    kind: 'process',
    description: 'Repeats the selection a number of times.',
    params: [num('count', 'Number of repeats to add', 1, 100, 1, 1)],
    source: 'au3-builtin-effects/RepeatBase',
  },
  // --- Generate -------------------------------------------------------------------
  {
    id: 'tone',
    name: 'Tone',
    group: 'Generate',
    icon: 'codicon-symbol-event',
    kind: 'generate',
    description: 'A sine, square, sawtooth or triangle wave.',
    params: [
      select(
        'waveform',
        'Waveform',
        [
          ['sine', 'Sine'],
          ['square', 'Square'],
          ['sawtooth', 'Sawtooth'],
          ['triangle', 'Triangle'],
        ],
        'sine',
      ),
      num('frequency', 'Frequency', 1, 20000, 1, 440, 'Hz'),
      num('amplitude', 'Amplitude', 0, 1, 0.01, 0.8),
      num('duration', 'Duration', 0.01, 3600, 0.01, 30, 's'),
    ],
    source: 'au3-builtin-effects/ToneGenBase',
  },
  {
    id: 'noise',
    name: 'Noise',
    group: 'Generate',
    icon: 'codicon-symbol-misc',
    kind: 'generate',
    description: 'White, pink or Brownian noise.',
    params: [
      select(
        'type',
        'Noise type',
        [
          ['white', 'White'],
          ['pink', 'Pink'],
          ['brownian', 'Brownian'],
        ],
        'white',
      ),
      num('amplitude', 'Amplitude', 0, 1, 0.01, 0.8),
      num('duration', 'Duration', 0.01, 3600, 0.01, 30, 's'),
    ],
    source: 'builtin_collection/noisegen',
  },
  {
    id: 'silence',
    name: 'Silence',
    group: 'Generate',
    icon: 'codicon-mute',
    kind: 'generate',
    description: 'Inserts silence at the cursor.',
    params: [num('duration', 'Duration', 0.01, 3600, 0.01, 30, 's')],
    source: 'au3-builtin-effects/SilenceBase',
  },
  // --- Analyze --------------------------------------------------------------------
  {
    id: 'measure',
    name: 'Measure Loudness',
    group: 'Analyze',
    icon: 'codicon-graph',
    kind: 'analyze',
    description: 'Peak, RMS, DC offset, clipping and integrated loudness (LUFS) of the selection.',
    params: [],
    source: 'au3-math/EBUR128',
  },
];

export const EFFECT_GROUPS = [...new Set(EFFECTS.map((e) => e.group))];

export function effectById(id: string): EffectDef | undefined {
  return EFFECTS.find((e) => e.id === id);
}

export function defaultsOf(effect: EffectDef): Params {
  return Object.fromEntries(effect.params.map((p) => [p.key, p.default]));
}
