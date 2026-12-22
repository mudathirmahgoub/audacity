/**
 * The export formats of Audacity, with their options, defaults and sample
 * rates, as au3/modules/import-export/mod-* define them. `encoder` and
 * `encoderOptions` say how the codecs module (native/codecs) writes each.
 */

export type OptionValue = string | number | boolean;
export type OptionValues = Record<string, OptionValue>;

export interface ExportOption {
  key: string;
  label: string;
  kind: 'select' | 'range' | 'bool';
  options?: { value: OptionValue; label: string }[];
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  default: OptionValue;
  /** Shown only when this says so (e.g. the bit rate of MP3 in CBR mode). */
  visible?: (values: OptionValues) => boolean;
}

export interface ExportFormat {
  id: string;
  /** As in Audacity's export dialog. */
  name: string;
  extension: string;
  /** Library used, for the About text. */
  library: string;
  /** Most channels the format holds. */
  maxChannels: number;
  /** The rates it accepts; undefined for any. */
  rates?: (values: OptionValues) => number[];
  options: ExportOption[];
  encoder: string;
  encoderOptions?: (values: OptionValues) => Record<string, unknown>;
  /** libsndfile formats: the header and encoding are picked from what libsndfile offers. */
  sndfile?: 'wav' | 'aiff' | 'other';
}

const kbps = (values: number[], unit = 'kbps', scale = 1) =>
  values.map((v) => ({ value: v, label: `${v / scale} ${unit}` }));

const MP3_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
const MP3_BITRATES = [320, 256, 224, 192, 160, 144, 128, 112, 96, 80, 64, 56, 48, 40, 32, 24, 16, 8];

export const EXPORT_FORMATS: ExportFormat[] = [
  {
    id: 'wav',
    name: 'WAV (Microsoft)',
    extension: 'wav',
    library: 'libsndfile',
    maxChannels: 255,
    options: [],
    encoder: 'sndfile',
    sndfile: 'wav',
  },
  {
    id: 'aiff',
    name: 'AIFF (Apple/SGI)',
    extension: 'aiff',
    library: 'libsndfile',
    maxChannels: 255,
    options: [],
    encoder: 'sndfile',
    sndfile: 'aiff',
  },
  {
    id: 'other',
    name: 'Other uncompressed files',
    extension: '',
    library: 'libsndfile',
    maxChannels: 255,
    options: [],
    encoder: 'sndfile',
    sndfile: 'other',
  },
  {
    id: 'mp3',
    name: 'MP3 Files',
    extension: 'mp3',
    library: 'LAME',
    maxChannels: 2,
    rates: () => MP3_RATES,
    options: [
      {
        key: 'mode',
        label: 'Bit Rate Mode',
        kind: 'select',
        default: 'SET',
        options: [
          { value: 'SET', label: 'Preset' },
          { value: 'VBR', label: 'Variable' },
          { value: 'ABR', label: 'Average' },
          { value: 'CBR', label: 'Constant' },
        ],
      },
      {
        key: 'preset',
        label: 'Quality',
        kind: 'select',
        default: 2,
        visible: (v) => v['mode'] === 'SET',
        options: [
          { value: 0, label: 'Excessive, 320 kbps' },
          { value: 1, label: 'Extreme, 220-260 kbps' },
          { value: 2, label: 'Standard, 170-210 kbps' },
          { value: 3, label: 'Medium, 145-185 kbps' },
        ],
      },
      {
        key: 'vbr',
        label: 'Quality',
        kind: 'select',
        default: 2,
        visible: (v) => v['mode'] === 'VBR',
        options: [
          '220-260 kbps (Best Quality)',
          '200-250 kbps',
          '170-210 kbps',
          '155-195 kbps',
          '145-185 kbps',
          '110-150 kbps',
          '95-135 kbps',
          '80-120 kbps',
          '65-105 kbps',
          '45-85 kbps (Smaller files)',
        ].map((label, value) => ({ value, label })),
      },
      {
        key: 'bitrate',
        label: 'Quality',
        kind: 'select',
        default: 192,
        visible: (v) => v['mode'] === 'ABR' || v['mode'] === 'CBR',
        options: kbps(MP3_BITRATES),
      },
    ],
    encoder: 'mp3',
    encoderOptions: (v) => ({
      mode: v['mode'],
      quality: v['mode'] === 'SET' ? v['preset'] : v['vbr'],
      bitrate: v['bitrate'],
    }),
  },
  {
    id: 'ogg',
    name: 'Ogg Vorbis Files',
    extension: 'ogg',
    library: 'libvorbis',
    maxChannels: 255,
    options: [
      {
        key: 'quality',
        label: 'Quality',
        kind: 'select',
        default: 6,
        options: [64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 500].map((b, q) => ({
          value: q,
          label: `Quality ${q} (~${b} kbit/s)`,
        })),
      },
    ],
    encoder: 'ogg',
  },
  {
    id: 'flac',
    name: 'FLAC Files',
    extension: 'flac',
    library: 'libFLAC',
    maxChannels: 8,
    options: [
      {
        key: 'bitDepth',
        label: 'Bit Depth',
        kind: 'select',
        default: '16',
        options: [
          { value: '16', label: '16 bit' },
          { value: '24', label: '24 bit' },
        ],
      },
      {
        key: 'level',
        label: 'Level',
        kind: 'select',
        default: 5,
        options: Array.from({ length: 9 }, (_, i) => ({
          value: i,
          label: i === 0 ? '0 (fastest)' : i === 8 ? '8 (best)' : String(i),
        })),
      },
    ],
    encoder: 'flac',
  },
  {
    id: 'mp2',
    name: 'MP2 Files',
    extension: 'mp2',
    library: 'twolame',
    maxChannels: 2,
    // MPEG-1 at 32, 44.1 and 48 kHz; MPEG-2 at half of those.
    rates: () => [16000, 22050, 24000, 32000, 44100, 48000],
    options: [
      {
        key: 'bitrate',
        label: 'Bit Rate (MPEG-1: 32, 44.1, 48 kHz)',
        kind: 'select',
        default: 192,
        visible: (v) => Number(v['rate']) >= 32000,
        options: kbps([32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384]),
      },
      {
        key: 'bitrate2',
        label: 'Bit Rate (MPEG-2: 16, 22.05, 24 kHz)',
        kind: 'select',
        default: 96,
        visible: (v) => Number(v['rate']) < 32000,
        options: kbps([8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]),
      },
    ],
    encoder: 'mp2',
    encoderOptions: (v) => ({ bitrate: Number(v['rate']) >= 32000 ? v['bitrate'] : v['bitrate2'] }),
  },
  {
    id: 'opus',
    name: 'Opus Files',
    extension: 'opus',
    library: 'libopus',
    maxChannels: 255,
    rates: () => [8000, 12000, 16000, 24000, 48000],
    options: [
      {
        key: 'bitrate',
        label: 'Quality',
        kind: 'select',
        default: -1000,
        options: [
          ...kbps([6000, 8000, 16000, 24000, 32000, 40000, 48000, 64000, 80000, 96000, 128000, 160000, 192000, 256000], 'kbit/s', 1000),
          { value: -1000, label: 'Auto' },
          { value: -1, label: 'Maximum' },
        ],
      },
      {
        key: 'frameDuration',
        label: 'Frame Duration',
        kind: 'select',
        default: 200,
        options: [25, 50, 100, 200, 400, 600].map((v) => ({ value: v, label: `${v / 10} ms` })),
      },
      {
        key: 'vbrMode',
        label: 'VBR Mode',
        kind: 'select',
        default: 1,
        options: [
          { value: 0, label: 'Off' },
          { value: 1, label: 'On' },
          { value: 2, label: 'Constrained' },
        ],
      },
      {
        key: 'application',
        label: 'Optimize for',
        kind: 'select',
        default: 2049,
        options: [
          { value: 2048, label: 'Speech' },
          { value: 2049, label: 'Audio' },
          { value: 2051, label: 'Low Delay' },
        ],
      },
      {
        key: 'cutoff',
        label: 'Cutoff',
        kind: 'select',
        default: -1000,
        options: [
          { value: -1000, label: 'Auto' },
          { value: 1101, label: 'Narrowband' },
          { value: 1102, label: 'Mediumband' },
          { value: 1103, label: 'Wideband' },
          { value: 1104, label: 'Super Wideband' },
          { value: 1105, label: 'Fullband' },
        ],
      },
    ],
    encoder: 'opus',
  },
  {
    id: 'wavpack',
    name: 'WavPack Files',
    extension: 'wv',
    library: 'WavPack',
    maxChannels: 255,
    options: [
      {
        key: 'quality',
        label: 'Quality',
        kind: 'select',
        default: 1,
        options: ['Low Quality (Fast)', 'Normal Quality', 'High Quality (Slow)', 'Very High Quality (Slowest)'].map(
          (label, value) => ({ value, label }),
        ),
      },
      {
        key: 'bitDepth',
        label: 'Bit Depth',
        kind: 'select',
        default: 16,
        options: [
          { value: 16, label: '16 bit' },
          { value: 24, label: '24 bit' },
          { value: 32, label: '32 bit float' },
        ],
      },
      { key: 'hybrid', label: 'Hybrid Mode', kind: 'bool', default: false },
      {
        key: 'bitRate',
        label: 'Bit Rate',
        kind: 'select',
        default: 40,
        visible: (v) => !!v['hybrid'],
        options: [22, 25, 30, 35, 40, 45, 50, 60, 70, 80].map((v) => ({ value: v, label: `${(v / 10).toFixed(1)} bps` })),
      },
      {
        key: 'correction',
        label: 'Create Correction (.wvc) File',
        kind: 'bool',
        default: false,
        visible: (v) => !!v['hybrid'],
      },
    ],
    encoder: 'wavpack',
  },
  {
    id: 'm4a',
    name: 'M4A (AAC) Files (FFmpeg)',
    extension: 'm4a',
    library: 'FFmpeg',
    maxChannels: 48,
    rates: () => [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 64000, 88200, 96000],
    options: [{ key: 'quality', label: 'Quality (kbps)', kind: 'range', min: 98, max: 320, step: 1, default: 256, unit: 'kbps' }],
    encoder: 'ffmpeg:m4a',
  },
  {
    id: 'ac3',
    name: 'AC3 Files (FFmpeg)',
    extension: 'ac3',
    library: 'FFmpeg',
    maxChannels: 6,
    rates: () => [32000, 44100, 48000],
    options: [
      {
        key: 'bitrate',
        label: 'Bit Rate',
        kind: 'select',
        default: 160000,
        options: kbps(
          [32000, 40000, 48000, 56000, 64000, 80000, 96000, 112000, 128000, 160000, 192000, 224000, 256000, 320000, 384000, 448000, 512000, 576000, 640000],
          'kbps',
          1000,
        ),
      },
    ],
    encoder: 'ffmpeg:ac3',
  },
  {
    id: 'amr',
    name: 'AMR (narrow band) Files (FFmpeg)',
    extension: 'amr',
    library: 'FFmpeg, opencore-amr',
    maxChannels: 1,
    rates: () => [8000],
    options: [
      {
        key: 'bitrate',
        label: 'Bit Rate',
        kind: 'select',
        default: 12200,
        options: [4750, 5150, 5900, 6700, 7400, 7950, 10200, 12200].map((v) => ({ value: v, label: `${(v / 1000).toFixed(2)} kbps` })),
      },
    ],
    encoder: 'ffmpeg:amr',
  },
  {
    id: 'wma',
    name: 'WMA (version 2) Files (FFmpeg)',
    extension: 'wma',
    library: 'FFmpeg',
    maxChannels: 2,
    rates: () => [8000, 11025, 16000, 22050, 44100],
    options: [
      {
        key: 'bitrate',
        label: 'Bit Rate',
        kind: 'select',
        default: 128000,
        options: kbps([24000, 32000, 40000, 48000, 64000, 80000, 96000, 128000, 160000, 192000, 256000, 320000], 'kbps', 1000),
      },
    ],
    encoder: 'ffmpeg:wma',
  },
];

/** The rate to export at: the project's if the format takes it, else the nearest it takes. */
export function defaultRate(rates: number[] | undefined, projectRate: number): number {
  if (!rates?.length || rates.includes(projectRate)) return projectRate;
  return rates.reduce((best, r) => (Math.abs(r - projectRate) < Math.abs(best - projectRate) ? r : best), rates[0]);
}

/**
 * The extensions Audacity imports: those of libsndfile and of its other
 * importers (mpg123, Ogg, FLAC, Opus, WavPack), and of FFmpeg's importer.
 */
export const IMPORT_EXTENSIONS = [
  // libsndfile (sf_get_all_extensions, with Audacity's extras)
  'wav', 'aiff', 'aif', 'aifc', 'au', 'snd', 'caf', 'w64', 'rf64', 'flac', 'oga', 'ogg', 'paf', 'svx', 'svx8', 'sv16',
  'nist', 'sph', 'voc', 'ircam', 'sf', 'mat', 'mat4', 'mat5', 'pvf', 'xi', 'htk', 'sds', 'avr', 'wve', 'mpc', 'sd2', 'iff',
  // mpg123, Ogg, FLAC, Opus, WavPack
  'mp3', 'mp2', 'mpa', 'mp1', 'mogg', 'flc', 'opus', 'wv',
  // FFmpeg (ImportFFmpeg.cpp)
  'aac', 'ac3', 'eac3', 'amr', 'ape', 'apl', 'mac', 'asf', 'wma', 'wmv', 'avi', 'dts', 'dtshd', 'dsf', 'dff', 'dsd', 'dv',
  'flv', 'm4a', 'm4b', 'm4r', 'mp4', 'mov', '3gp', '3g2', 'mj2', 'mkv', 'mka', 'webm', 'mpg', 'mpeg', 'ts', 'm2t', 'm2ts',
  'mts', 'mpc8', 'shn', 'tta', 'tak', 'ra', 'rm', 'mmf', 'thp', 'nut', 'mxf', 'nsv', 'sol', 'son', 'al', 'ul', 'sw', 'uw',
  'sb', 'ub', 's8', 'u8', 's16be', 'u16be', '302', 'xwma', 'gsm', 'adx', 'ast', 'wsaud', 'qcp', 'loas', 'latm', 'ofr', 'ogv',
];
