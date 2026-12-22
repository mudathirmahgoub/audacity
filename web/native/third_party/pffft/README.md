# pffft

`pffft.c`, `pffft.h` and `pfsimd_macros.h` of https://github.com/marton78/pffft at commit
653f77bc79f2a800c625278245f688626fc35ff7 (2020-03-25), the last one with this flat layout, which
Audacity's `thirdparty/pffft/CMakeLists.txt` expects. Audacity gets it through `muse_deps`.

Its license (FFTPACK's, and Julien Pommier's, BSD-like) is at the top of `pffft.c` and `pffft.h`.

One change: `pfsimd_macros.h` also takes its SSE path when `__EMSCRIPTEN__` and `__SSE__` are
defined (`-msimd128 -msse`), so that Emscripten turns its SSE intrinsics into WebAssembly SIMD.
