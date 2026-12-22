# Audacity Web

Audacity in the browser: open audio files, edit them, apply effects, record, and export, with
everything on your device. Files are decoded, processed and encoded in the page; nothing is uploaded,
and there is no server.

The effects are Audacity's own DSP code, compiled from this repository to WebAssembly. The UI is an
Angular app modelled on [cvc5 online](https://github.com/cvc5/webapp).

## Why not Audacity's own GUI?

Audacity 4's GUI is Qt 6 / QML on the MuseScore framework (`muse`, a submodule). Running it in a
browser would need Qt for WebAssembly, a WebAssembly build of every dependency (wxWidgets parts,
SQLite, PortAudio replacements…), and threads in the browser. That is far beyond a port of the
DSP. So the web UI is new, and the audio engine under it is Audacity's.

## What it does

- **Import** every format Audacity imports, with the same libraries, in WebAssembly: libsndfile
  (WAV, AIFF, AU, CAF, W64, RF64, FLAC, Ogg, VOC, IRCAM, NIST, MAT, PAF, PVF, HTK, SDS, XI, AVR,
  WVE, IFF/8SVX…), mpg123 (MP3, MP2, MP1), libvorbis, libFLAC, opusfile, WavPack, and FFmpeg for
  the rest (M4A/AAC, ALAC, WMA, AC3/E-AC3, DTS, AMR, APE, TTA, TAK, Shorten, Musepack, MLP/TrueHD,
  RealAudio, the audio of MP4/MOV/MKV/WebM/AVI/FLV/MPEG files…). Several files at once, by the
  Open button or drag and drop. The first file sets the project rate; others are resampled to it.
- **Edit**: several tracks, with mute, solo, gain and pan; select by dragging (across tracks too,
  Shift to extend, Ctrl/⌘ to add a track); cut, copy, paste, delete, trim, silence, duplicate, split
  stereo; undo and redo with a history panel; zoom down to the samples.
- **Effects** (on the selection, or the whole track):

  | Effect                                  | Code in Audacity                                       |
  | --------------------------------------- | ------------------------------------------------------ |
  | Amplify, Normalize, Fade In/Out         | `src/effects/builtin_collection/{amplify,normalize,fade}` |
  | Loudness Normalization, Measure (LUFS)  | `au3-math/EBUR128` (compiled)                          |
  | Compressor, Limiter                     | `au3-dynamic-range-processor` (compiled)               |
  | Low-pass, High-pass (Butterworth)       | `au3-math/Biquad` (compiled)                           |
  | Reverb, with Audacity's 18 presets      | `au3-math/Reverb_libSoX.h` (compiled)                  |
  | Change Pitch, Change Tempo              | `au3-time-and-pitch` StaffPad (compiled)               |
  | Bass and Treble, Echo, Phaser, Wahwah   | kernels of `au3-builtin-effects/*Base.cpp`             |
  | Reverse, Invert, Repeat, Change Speed   | simple, in `native/src/engine.cpp`                     |
  | Tone, Noise, Silence generators         | `ToneGenBase`, `builtin_collection/noisegen`           |

  "Compiled" means the `.cpp` files of `au3/libraries` are built as they are. The kernels of Bass
  and Treble, Echo, Phaser and Wahwah are copied into `native/src/engine.cpp` with the same
  constants: their effect classes depend on the whole project model and on wxWidgets.
- **Preview** the first 6 seconds of an effect before applying it.
- **Record** from the microphone into a new track, at the cursor.
- **Export** the mix, or the selection, in every export format of Audacity, with its options:

  | Format                              | Library               | Options, as in Audacity                                   |
  | ----------------------------------- | --------------------- | --------------------------------------------------------- |
  | WAV, AIFF, other uncompressed files | libsndfile 1.2.2      | header and encoding (every one libsndfile offers)         |
  | MP3                                 | LAME 3.100            | preset, variable, average or constant bit rate            |
  | Ogg Vorbis                          | libvorbis 1.3.7       | quality 0–10                                              |
  | FLAC                                | libFLAC 1.4.3         | 16 or 24 bit, level 0–8                                   |
  | MP2                                 | twolame 0.3.13        | bit rate, MPEG-1 or MPEG-2 by the rate                    |
  | Opus                                | libopus 1.5.2         | bit rate, frame duration, VBR, application, cutoff        |
  | WavPack                             | WavPack 5.7.0         | quality, bit depth, hybrid mode and its correction file   |
  | M4A (AAC), AC3, AMR-NB, WMA 2       | FFmpeg 7.1.1          | bit rate or quality; AMR-NB with opencore-amr             |

  The versions are those that Audacity's `muse_deps` pins, checked against their SHA-256;
  Audacity uses the system's FFmpeg, so it has none, and 7.1.1 is checked against its signature.
  16-bit and 8-bit exports are dithered, as Audacity does by default.

Not yet: Noise Reduction (tied to `WaveTrack` in Audacity), Equalization, Nyquist and plug-ins,
spectrograms, clips that move in time, saving projects, metadata tags on export, Custom FFmpeg
export, and Import Raw Data (headerless files are read only when FFmpeg knows their format by
its name: `.ul`, `.al`, `.sw`, `.s16be`…).

## Develop

Needs Node 22.22 or later, and Emscripten (`emcc` on the `PATH`, or `EMSDK` pointing at an emsdk;
default `~/emsdk`).

```sh
cd web
npm install
npm run wasm       # Audacity's DSP and file format libraries to public/engine/ (about 10 minutes
                   # the first time: it downloads and builds LAME, FFmpeg… into .cache/codecs)
npm start          # http://localhost:4200/
```

```sh
npm run test:engine   # every effect of the wasm engine, in Node
node scripts/test-codecs.mjs    # every encoder and decoder, round trips, in Node
scripts/fixture-tools.sh        # a native FFmpeg and samples of its test suite, for:
node scripts/make-fixtures.mjs  # a file of each of Audacity's import extensions, in .cache/fixtures
node scripts/test-imports.mjs   # imports them through the real worker, in Node
npm test              # unit tests (Vitest)
npx playwright install chromium
npx playwright test   # end-to-end tests in Chromium: editing, recording with a fake microphone,
                      # importing every fixture and exporting to every format (e2e/formats.spec.ts),
                      # and a 10-minute recording converted on a phone (e2e/mobile.spec.ts)
npx playwright install firefox && npx playwright test -c playwright.firefox.config.ts
                      # the format and phone tests in Firefox, at a phone's size
LIVE_URL=https://…/ npx playwright test -c playwright.live.config.ts   # against a deployed site
node scripts/android/run.cjs <url>   # on an Android emulator or phone, by adb: see the script
```

`npm run build` writes the site to `dist/`. Its paths are relative and it needs no server of its own:
any static host works (the wasm must be served as `application/wasm`).

## Code

| Path                        | What                                                                       |
| --------------------------- | -------------------------------------------------------------------------- |
| `native/build.sh`           | Compiles the sources of `au3/libraries` and `native/src` with Emscripten   |
| `native/src/engine.cpp`     | The engine: effects, generators and analysis, bound to JS with embind      |
| `native/compat/wx`          | The two lines of wxWidgets that `Biquad.cpp` and `Reverb_libSoX.h` use     |
| `native/third_party/pffft`  | The FFT of StaffPad (Audacity fetches it through `muse_deps`)              |
| `native/codecs`             | The file format libraries: sources, their build, and the C++ that drives them |
| `public/engine`             | The Web Workers of the DSP and of the file formats, the recorder's worklet |
| `src/app/core`              | Project model and history, engine client, playback, recorder, WAV encoder  |
| `src/app/tracks`            | The tracks: ruler, headers, waveforms (canvas, with min/max summaries)     |
| `src/app/panels`            | The effects list, the effect form, history, export and about dialogs       |
| `e2e`                       | Playwright tests                                                           |

Long recordings fit in a phone: an imported file is read by the decoders on demand
(`FileReaderSync` in the worker, `native/codecs/stream.h`), never whole, and decoded straight into
the track's arrays; an export is encoded a slice of 10 seconds at a time (`Session`), so the mix is
never copied whole either. A 30-minute 32-bit float WAV (345 MB) converts to MP3 with the page at
about 620 MB, against 4 GB before.

Audio arrays are never modified in place: an edit makes new ones, so the undo history only keeps
references, and the waveform summaries are cached per array.
