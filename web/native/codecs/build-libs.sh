#!/usr/bin/env bash
#
# Builds the codec libraries of Audacity for WebAssembly, at the versions its
# muse_deps recipes pin (sources.txt, checked against their SHA-256):
#
#   libogg, libvorbis, libFLAC, libopus, opusfile, libopusenc, LAME, mpg123,
#   twolame, WavPack, libsndfile
#
# into .cache/codecs/prefix/{include,lib}. Called by native/build.sh; each
# library is built once (delete its stamp in .cache/codecs/stamps to rebuild).
#
# The libraries without CMake (LAME, twolame, opusfile, libopusenc) are built
# with small CMakeLists.txt files as the muse_deps recipes write them.

set -euo pipefail

WEB=$(cd "$(dirname "$0")/../.." && pwd)
HERE="$WEB/native/codecs"
CACHE="$WEB/.cache/codecs"
DL="$CACHE/downloads"
SRC="$CACHE/src"
BUILD="$CACHE/build"
PREFIX="$CACHE/prefix"
STAMPS="$CACHE/stamps"
mkdir -p "$DL" "$SRC" "$BUILD" "$PREFIX" "$STAMPS"

if ! command -v emcc >/dev/null; then
  # shellcheck disable=SC1091
  source "${EMSDK:-$HOME/emsdk}/emsdk_env.sh" >/dev/null 2>&1 || true
fi
command -v emcmake >/dev/null || { echo "error: Emscripten not found" >&2; exit 1; }

JOBS=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)
export CFLAGS="-O3 -msimd128 -ffile-prefix-map=$CACHE=codecs"
export CXXFLAGS="$CFLAGS"
LOG="$CACHE/build.log"

quietly() { "$@" >>"$LOG" 2>&1 || { tail -n 40 "$LOG" >&2; echo "error: failed: $*" >&2; exit 1; }; }

# Downloads, checks and extracts library $1 into $SRC/$1; prints its folder.
fetch() {
  local name=$1 line ver url sha file
  line=$(grep -E "^$name " "$HERE/sources.txt")
  read -r _ ver url sha <<<"$line"
  file="$DL/$name-$ver.tar.${url##*.tar.}"
  [ -f "$file" ] || curl -sSL --retry 3 -o "$file" "$url"
  echo "$sha  $file" | sha256sum -c --quiet >&2 || { echo "error: bad checksum: $file" >&2; exit 1; }
  rm -rf "${SRC:?}/$name" && mkdir -p "$SRC/$name"
  tar -xf "$file" -C "$SRC/$name" --strip-components=1
  echo "$SRC/$name"
}

# CMake build and install of folder $1 (library $2), with extra arguments.
cmake_build() {
  local dir=$1 name=$2
  shift 2
  rm -rf "${BUILD:?}/$name"
  quietly emcmake cmake -S "$dir" -B "$BUILD/$name" -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$PREFIX" -DCMAKE_PREFIX_PATH="$PREFIX" -DCMAKE_FIND_ROOT_PATH="$PREFIX" \
    -DBUILD_SHARED_LIBS=OFF -DCMAKE_POLICY_VERSION_MINIMUM=3.5 "$@"
  quietly cmake --build "$BUILD/$name" -j"$JOBS"
  quietly cmake --install "$BUILD/$name"
}

build() {
  local name=$1
  [ -f "$STAMPS/$name" ] && return
  echo "  LIB  $name $(grep -E "^$name " "$HERE/sources.txt" | awk '{print $2}')"
  local dir
  dir=$(fetch "$name")
  "build_$name" "$dir"
  touch "$STAMPS/$name"
}

build_ogg() { cmake_build "$1" ogg -DINSTALL_DOCS=OFF -DBUILD_TESTING=OFF; }

build_vorbis() { cmake_build "$1" vorbis -DBUILD_TESTING=OFF; }

build_flac() {
  cmake_build "$1" flac -DBUILD_PROGRAMS=OFF -DBUILD_EXAMPLES=OFF -DBUILD_TESTING=OFF -DBUILD_DOCS=OFF \
    -DINSTALL_MANPAGES=OFF -DWITH_OGG=ON -DBUILD_CXXLIBS=OFF -DWITH_STACK_PROTECTOR=OFF -DWITH_FORTIFY_SOURCE=OFF
}

build_opus() {
  cmake_build "$1" opus -DOPUS_BUILD_PROGRAMS=OFF -DOPUS_BUILD_TESTING=OFF -DOPUS_DISABLE_INTRINSICS=ON \
    -DOPUS_STACK_PROTECTOR=OFF -DOPUS_FORTIFY_SOURCE=OFF
}

build_opusfile() {
  cat >"$1/CMakeLists.txt" <<EOF
cmake_minimum_required(VERSION 3.13)
project(opusfile C)
add_library(opusfile STATIC src/info.c src/internal.c src/opusfile.c src/stream.c)
target_include_directories(opusfile PRIVATE include src "$PREFIX/include" "$PREFIX/include/opus")
install(TARGETS opusfile ARCHIVE DESTINATION lib)
install(FILES include/opusfile.h DESTINATION include/opus)
EOF
  cmake_build "$1" opusfile
}

build_opusenc() {
  printf '#define PACKAGE_NAME "libopusenc"\n#define PACKAGE_VERSION "0.2.1"\n' >"$1/config.h"
  cat >"$1/CMakeLists.txt" <<EOF
cmake_minimum_required(VERSION 3.13)
project(opusenc C)
add_library(opusenc STATIC src/ogg_packer.c src/opus_header.c src/opusenc.c src/picture.c src/resample.c src/unicode_support.c)
target_compile_definitions(opusenc PRIVATE HAVE_CONFIG_H OUTSIDE_SPEEX RANDOM_PREFIX=opusenc_prefix)
target_include_directories(opusenc PRIVATE . include src "$PREFIX/include" "$PREFIX/include/opus")
install(TARGETS opusenc ARCHIVE DESTINATION lib)
install(FILES include/opusenc.h DESTINATION include/opus)
EOF
  cmake_build "$1" opusenc
}

build_lame() {
  cat >"$1/config.h" <<'EOF'
#define STDC_HEADERS 1
#define HAVE_ERRNO_H 1
#define HAVE_FCNTL_H 1
#define HAVE_LIMITS_H 1
#define HAVE_STDINT_H 1
#define HAVE_INTTYPES_H 1
#define HAVE_STRCHR 1
#define HAVE_MEMCPY 1
#define HAVE_MPGLIB 1
#define DECODE_ON_THE_FLY 1
#define USE_FAST_LOG 1
typedef float  ieee754_float32_t;
typedef double ieee754_float64_t;
EOF
  # lame.def lists lame_init_old, which 3.100 no longer has; it is not used here.
  cat >"$1/CMakeLists.txt" <<'EOF'
cmake_minimum_required(VERSION 3.13)
project(mp3lame C)
add_definitions(-DHAVE_CONFIG_H)
file(GLOB SRCS libmp3lame/*.c mpglib/*.c)
add_library(mp3lame STATIC ${SRCS})
target_include_directories(mp3lame PRIVATE . libmp3lame mpglib include)
install(TARGETS mp3lame ARCHIVE DESTINATION lib)
install(FILES include/lame.h DESTINATION include/lame)
EOF
  cmake_build "$1" lame
}

build_mpg123() {
  # Generic floating-point decoder: no assembly in WebAssembly.
  cmake_build "$1/ports/cmake" mpg123 -DBUILD_LIBOUT123=OFF -DBUILD_PROGRAMS=OFF -DCPU_TYPE=generic_float \
    -DNO_MOREINFO=ON -DUSE_MODULES=OFF -DCHECK_MODULES=OFF -DNETWORK=OFF -DNO_NTOM=OFF
}

build_twolame() {
  cat >"$1/config.h" <<'EOF'
#define HAVE_ASSERT_H 1
#define HAVE_UNISTD_H 1
#define HAVE_INTTYPES_H 1
#define HAVE_STDLIB_H 1
#define HAVE_STRING_H 1
#define SIZEOF_SHORT 2
#define SIZEOF_FLOAT 4
#define HAVE_LIBM 1
#define PACKAGE_VERSION "0.3.13"
#define VERSION "0.3.13"
#define PACKAGE_BUGREPORT "https://github.com/njh/twolame/issues"
EOF
  cat >"$1/CMakeLists.txt" <<'EOF'
cmake_minimum_required(VERSION 3.13)
project(twolame C)
set(S libtwolame)
add_library(twolame STATIC ${S}/ath.c ${S}/availbits.c ${S}/bitbuffer.c ${S}/crc.c ${S}/dab.c ${S}/encode.c
  ${S}/energy.c ${S}/fft.c ${S}/get_set.c ${S}/mem.c ${S}/psycho_0.c ${S}/psycho_1.c ${S}/psycho_2.c
  ${S}/psycho_3.c ${S}/psycho_4.c ${S}/psycho_n1.c ${S}/subband.c ${S}/twolame.c ${S}/util.c)
target_include_directories(twolame PRIVATE ${S} .)
target_compile_options(twolame PRIVATE -include ${CMAKE_CURRENT_SOURCE_DIR}/config.h -DLIBTWOLAME_STATIC)
install(TARGETS twolame ARCHIVE DESTINATION lib)
install(FILES ${S}/twolame.h DESTINATION include)
EOF
  cmake_build "$1" twolame
}

build_wavpack() {
  cmake_build "$1" wavpack -DWAVPACK_BUILD_PROGRAMS=OFF -DWAVPACK_BUILD_DOCS=OFF -DBUILD_TESTING=OFF \
    -DWAVPACK_ENABLE_ASM=OFF -DWAVPACK_INSTALL_DOCS=OFF -DWAVPACK_BUILD_COOLEDIT_PLUGIN=OFF -DWAVPACK_BUILD_WINAMP_PLUGIN=OFF
}

build_libsndfile() {
  cmake_build "$1" libsndfile -DBUILD_PROGRAMS=OFF -DBUILD_EXAMPLES=OFF -DBUILD_TESTING=OFF -DENABLE_CPACK=OFF \
    -DENABLE_EXTERNAL_LIBS=ON -DENABLE_MPEG=OFF -DBUILD_REGTEST=OFF -DINSTALL_MANPAGES=OFF -DENABLE_PACKAGE_CONFIG=OFF
}

build_opencore() {
  (cd "$1" && quietly emconfigure ./configure --prefix="$PREFIX" --disable-shared --enable-static \
    --disable-examples --disable-dependency-tracking --host=wasm32-unknown-emscripten \
    && quietly emmake make -j"$JOBS" && quietly emmake make install)
}

# FFmpeg's libraries, as Audacity's mod-ffmpeg uses them: every audio decoder and demuxer
# (ffmpeg-audio-decoders.txt, the decoders of AVMEDIA_TYPE_AUDIO in its source), and the
# encoders and muxers of Audacity's FFmpeg export formats: M4A (AAC), AC3, AMR-NB, WMA.
# No threads, no programs, no assembly.
build_ffmpeg() {
  (cd "$1" && quietly emconfigure ./configure --prefix="$PREFIX" \
    --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
    --target-os=none --arch=x86_32 --enable-cross-compile \
    --disable-asm --disable-x86asm --disable-inline-asm --disable-stripping --disable-runtime-cpudetect \
    --disable-autodetect --disable-network --disable-pthreads --disable-w32threads --disable-os2threads \
    --disable-doc --disable-debug --disable-programs --disable-avdevice --disable-avfilter --disable-swscale \
    --disable-postproc --enable-version3 --enable-libopencore-amrnb \
    --disable-everything \
    --enable-decoder="$(cat "$HERE/ffmpeg-audio-decoders.txt")" \
    --enable-demuxers --enable-parsers --enable-bsf=aac_adtstoasc \
    --enable-encoder=aac,ac3,wmav2,libopencore_amrnb \
    --enable-muxer=ipod,mp4,ac3,amr,asf \
    --extra-cflags="$CFLAGS -I$PREFIX/include" --extra-ldflags="-L$PREFIX/lib" \
    && quietly emmake make -j"$JOBS" && quietly emmake make install)
}

: >"$LOG"
for lib in ogg vorbis flac opus opusfile opusenc lame mpg123 twolame wavpack libsndfile opencore ffmpeg; do
  build "$lib"
done
