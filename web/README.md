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

- **Import**: WAV, MP3, FLAC, Ogg/Opus, M4A/AAC, AIFF, WebM (whatever the browser decodes), several
  files at once, by the Open button or drag and drop. The first file sets the project rate (read from
  WAV and FLAC headers), and others are resampled to it.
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
- **Export** the mix (or the selection) to WAV: 16-bit with triangular dither, 24-bit, or 32-bit float.

Not yet: Noise Reduction (tied to `WaveTrack` in Audacity), Equalization, Nyquist and plug-ins,
spectrograms, clips that move in time, saving projects, and MP3/FLAC/Ogg export.

## Develop

Needs Node 22.22 or later, and Emscripten (`emcc` on the `PATH`, or `EMSDK` pointing at an emsdk;
default `~/emsdk`).

```sh
cd web
npm install
npm run wasm       # Audacity's DSP to public/engine/audacity-engine.{js,wasm} (about 15 s)
npm start          # http://localhost:4200/
```

```sh
npm run test:engine   # every effect of the wasm engine, in Node
npm test              # unit tests (Vitest)
npx playwright install chromium
npx playwright test   # end-to-end tests in Chromium, including recording with a fake microphone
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
| `public/engine`             | The Web Worker that runs the wasm, and the recorder's AudioWorklet         |
| `src/app/core`              | Project model and history, engine client, playback, recorder, WAV encoder  |
| `src/app/tracks`            | The tracks: ruler, headers, waveforms (canvas, with min/max summaries)     |
| `src/app/panels`            | The effects list, the effect form, history, export and about dialogs       |
| `e2e`                       | Playwright tests                                                           |

Audio arrays are never modified in place: an edit makes new ones, so the undo history only keeps
references, and the waveform summaries are cached per array.
