#!/usr/bin/env bash
# What scripts/make-fixtures.mjs needs, besides the wasm build:
#  - a native FFmpeg, from the same source as the wasm one, in .cache/native-ffmpeg/src/ffmpeg
#  - samples of FFmpeg's test suite (https://fate-suite.ffmpeg.org) in .cache/fixtures/fate,
#    for formats that nothing here can write (Monkey's Audio, Shorten, TAK, Musepack…)
set -euo pipefail
WEB=$(cd "$(dirname "$0")/.." && pwd)
SRC="$WEB/.cache/native-ffmpeg/src"
if [ ! -x "$SRC/ffmpeg" ]; then
  mkdir -p "$SRC"
  tar -xf "$WEB/.cache/codecs/downloads/ffmpeg-7.1.1.tar.xz" -C "$SRC" --strip-components=1
  (cd "$SRC" && ./configure --disable-x86asm --disable-doc --disable-ffplay --disable-network --disable-autodetect >/dev/null \
    && make -j"$(getconf _NPROCESSORS_ONLN)" ffmpeg >/dev/null)
fi
FATE="$WEB/.cache/fixtures/fate"
mkdir -p "$FATE"
for p in lossless-audio/luckynight-partial.ape lossless-audio/luckynight-partial.shn lossless-audio/luckynight-partial.tak \
  lossless-audio/luckynight-partial.tta lossless-audio/luckynight-partial.mlp lossless-audio/luckynight-partial.wv \
  lossless-audio/luckynight-partial.wma lossless-audio/luckynight-partial.rmvb lossless-audio/inside.m4a \
  musepack/inside-mp7.mpc musepack/inside-mp8.mpc dts/dts_es.dts amrwb/seed-12k65.awb real/ra_cook.rm real/ra_288.rm \
  eac3/csi_miami_stereo_128_spx.eac3 truehd/ticket-1726-monocut.thd atrac3/mc_sich_at3_066_small.wav iff/8svx_fib.iff \
  sol/lsl7sample.sol qcp/evrc.qcp westwood-aud/excellent.aud xwma/ergon.xwma nistsphere/nist-ulaw.nist realaudio/ra3.ra \
  vqf/achterba.vqf; do
  [ -f "$FATE/$(basename "$p")" ] || curl -sSfL --retry 3 -o "$FATE/$(basename "$p")" "https://fate-suite.ffmpeg.org/$p"
done
[ -f "$FATE/gsm-ciao.wav" ] || curl -sSfL --retry 3 -o "$FATE/gsm-ciao.wav" https://fate-suite.ffmpeg.org/gsm/ciao.wav
echo "ready: node scripts/make-fixtures.mjs"
