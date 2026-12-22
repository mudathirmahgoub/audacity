#!/usr/bin/env bash
#
# Builds Audacity's DSP code for WebAssembly, into public/engine/:
#
#   public/engine/audacity-engine.js    Emscripten glue (MODULARIZE, for a Web Worker)
#   public/engine/audacity-engine.wasm
#
#   npm run wasm          (or: native/build.sh)
#
# Needs Emscripten: `emcc` on the PATH, or EMSDK pointing at an emsdk install
# (default ~/emsdk).

set -euo pipefail

WEB=$(cd "$(dirname "$0")/.." && pwd)
REPO=$(cd "$WEB/.." && pwd)
AU3="$REPO/au3/libraries"
NATIVE="$WEB/native"
OUT="$WEB/public/engine"
OBJ="$WEB/.cache/wasm-obj"

if ! command -v emcc >/dev/null; then
  # shellcheck disable=SC1091
  source "${EMSDK:-$HOME/emsdk}/emsdk_env.sh" >/dev/null 2>&1 || true
fi
command -v emcc >/dev/null || { echo "error: emcc not found; install emsdk or set EMSDK" >&2; exit 1; }

mkdir -p "$OUT" "$OBJ"

DEFINES=(-DUTILITY_API= -DMATH_API= -DTIME_AND_PITCH_API= -DDYNAMIC_RANGE_PROCESSOR_API=)
INCLUDES=(-I"$NATIVE/compat" -I"$AU3" -I"$AU3/au3-math" -I"$AU3/au3-time-and-pitch"
          -I"$AU3/au3-dynamic-range-processor" -I"$NATIVE/third_party/pffft")
# -msimd128 + -msse: pffft and StaffPad use SSE intrinsics, which Emscripten maps to wasm SIMD.
FLAGS=(-O3 -msimd128 -msse -msse2 -ffile-prefix-map="$REPO"=audacity)

CXX_SOURCES=(
  "$AU3/au3-math/Biquad.cpp"
  "$AU3/au3-math/EBUR128.cpp"
  "$AU3/au3-dynamic-range-processor/CompressorProcessor.cpp"
  "$AU3/au3-dynamic-range-processor/SimpleCompressor/GainReductionComputer.cpp"
  "$AU3/au3-dynamic-range-processor/SimpleCompressor/LookAheadGainReduction.cpp"
  "$AU3/au3-time-and-pitch/AudioContainer.cpp"
  "$AU3/au3-time-and-pitch/DummyFormantShifterLogger.cpp"
  "$AU3/au3-time-and-pitch/FormantShifter.cpp"
  "$AU3/au3-time-and-pitch/FormantShifterLogger.cpp"
  "$AU3/au3-time-and-pitch/StaffPadTimeAndPitch.cpp"
  "$AU3/au3-time-and-pitch/TimeAndPitchInterface.cpp"
  "$AU3/au3-time-and-pitch/StaffPad/TimeAndPitch.cpp"
  "$AU3/au3-time-and-pitch/StaffPad/FourierTransform_pffft.cpp"
  "$NATIVE/src/TimeAndPitchExperimentalSettings.cpp"
)

objects=()
for src in "${CXX_SOURCES[@]}"; do
  obj="$OBJ/$(basename "${src%.cpp}").o"
  if [ ! -f "$obj" ] || [ "$src" -nt "$obj" ]; then
    echo "  CXX  ${src#"$REPO"/}"
    em++ -std=c++20 "${FLAGS[@]}" "${DEFINES[@]}" "${INCLUDES[@]}" -c "$src" -o "$obj"
  fi
  objects+=("$obj")
done

if [ ! -f "$OBJ/pffft.o" ] || [ "$NATIVE/third_party/pffft/pffft.c" -nt "$OBJ/pffft.o" ]; then
  echo "  CC   web/native/third_party/pffft/pffft.c"
  emcc "${FLAGS[@]}" -c "$NATIVE/third_party/pffft/pffft.c" -o "$OBJ/pffft.o"
fi
objects+=("$OBJ/pffft.o")

echo "  LINK public/engine/audacity-engine.{js,wasm}"
em++ -std=c++20 "${FLAGS[@]}" "${DEFINES[@]}" "${INCLUDES[@]}" \
  "$NATIVE/src/engine.cpp" "${objects[@]}" \
  -lembind \
  -sMODULARIZE=1 -sEXPORT_NAME=AudacityEngine \
  -sENVIRONMENT=worker,node \
  -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sINITIAL_MEMORY=64MB \
  -sSTACK_SIZE=1MB \
  -sDISABLE_EXCEPTION_CATCHING=0 -sEXPORT_EXCEPTION_HANDLING_HELPERS=1 -sEXPORTED_RUNTIME_METHODS=getExceptionMessage \
  -sFILESYSTEM=0 \
  -o "$OUT/audacity-engine.js"

ls -l "$OUT"/audacity-engine.*

# --- The codecs: Audacity's file format libraries ------------------------------------------

"$NATIVE/codecs/build-libs.sh"
P="$WEB/.cache/codecs/prefix"
echo "  LINK public/engine/audacity-codecs.{js,wasm}"
em++ -std=c++20 -O3 -msimd128 -ffile-prefix-map="$REPO"=audacity -I"$P/include" -I"$P/include/opus" \
  "$NATIVE/codecs/codecs.cpp" \
  "$P/lib/libsndfile.a" "$P/lib/libmp3lame.a" "$P/lib/libmpg123.a" "$P/lib/libvorbisfile.a" "$P/lib/libvorbisenc.a" \
  "$P/lib/libvorbis.a" "$P/lib/libFLAC.a" "$P/lib/libopusfile.a" "$P/lib/libopusenc.a" "$P/lib/libopus.a" \
  "$P/lib/libogg.a" "$P/lib/libtwolame.a" "$P/lib/libwavpack.a" \
  -lembind \
  -sMODULARIZE=1 -sEXPORT_NAME=AudacityCodecs \
  -sENVIRONMENT=worker,node \
  -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sINITIAL_MEMORY=64MB -sSTACK_SIZE=2MB \
  -sDISABLE_EXCEPTION_CATCHING=0 -sEXPORT_EXCEPTION_HANDLING_HELPERS=1 \
  -sEXPORTED_RUNTIME_METHODS=getExceptionMessage \
  -o "$OUT/audacity-codecs.js"
ls -l "$OUT"/audacity-codecs.*

# --- FFmpeg: the formats Audacity reads and writes through FFmpeg ------------------------------

echo "  LINK public/engine/audacity-ffmpeg.{js,wasm}"
em++ -std=c++20 -O3 -msimd128 -ffile-prefix-map="$REPO"=audacity -I"$P/include" \
  "$NATIVE/codecs/ffmpeg.cpp" \
  "$P/lib/libavformat.a" "$P/lib/libavcodec.a" "$P/lib/libswresample.a" "$P/lib/libavutil.a" \
  "$P/lib/libopencore-amrnb.a" \
  -lembind \
  -sMODULARIZE=1 -sEXPORT_NAME=AudacityFFmpeg \
  -sENVIRONMENT=worker,node \
  -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sINITIAL_MEMORY=64MB -sSTACK_SIZE=2MB \
  -sDISABLE_EXCEPTION_CATCHING=0 -sEXPORT_EXCEPTION_HANDLING_HELPERS=1 \
  -sEXPORTED_RUNTIME_METHODS=getExceptionMessage \
  -o "$OUT/audacity-ffmpeg.js"
ls -l "$OUT"/audacity-ffmpeg.*
