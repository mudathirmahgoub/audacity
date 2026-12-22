/*  SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * Audacity Web: the file formats of Audacity, in WebAssembly.
 *
 * Audacity's importers and exporters (au3/modules/import-export/mod-*) drive
 * these libraries; this file drives the same libraries, with the same options,
 * so that a page can read and write audio files:
 *
 *   libsndfile  WAV, AIFF and the other uncompressed formats   (mod-pcm)
 *   LAME        MP3 export                                     (mod-mp3)
 *   mpg123      MP3, MP2 and MP1 import                        (mod-mpg123)
 *   libvorbis   Ogg Vorbis import and export                   (mod-ogg)
 *   libFLAC     FLAC import and export                         (mod-flac)
 *   libopus     Opus import (opusfile) and export (libopusenc) (mod-opus)
 *   twolame     MP2 export                                     (mod-mp2)
 *   WavPack     WavPack import and export                      (mod-wavpack)
 *
 * Files are read on demand and samples are streamed (stream.h): a recording of
 * hours is never held whole in WebAssembly memory.
 *
 * JS (see public/engine/codecs-worker.js):
 *
 *   new Module.Session(format, options, channels, sampleRate, frames): .write([Float32Array...]) per slice,
 *       then .finish() -> [Uint8Array...]   (Module.encode does all at once)
 *   Module.decode(decoder, Blob | Uint8Array) -> { channels: [Float32Array...], sampleRate, info }
 *   Module.sndfileFormats(channels, rate) -> [{ format, name, extension, encodings: [{ format, name }] }]
 */

#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <ctime>
#include <memory>
#include <random>
#include <stdexcept>
#include <string>
#include <vector>

#include <sndfile.h>
#include <lame/lame.h>
#include <mpg123.h>
#include <vorbis/vorbisenc.h>
#include <vorbis/vorbisfile.h>
#include <FLAC/stream_decoder.h>
#include <FLAC/stream_encoder.h>
#include <opus/opusfile.h>
#include <opus/opusenc.h>
#include <twolame.h>
#include <wavpack/wavpack.h>

#include "stream.h"

using emscripten::val;
using Bytes = std::vector<unsigned char>;

namespace {

constexpr size_t kBlock = 8192;

double Num(const val& options, const char* key, double fallback)
{
    const auto v = options[key];
    if (v.isNumber()) {
        return v.as<double>();
    }
    if (v.isTrue()) {
        return 1;
    }
    if (v.isFalse()) {
        return 0;
    }
    if (v.isString()) {
        try {
            return std::stod(v.as<std::string>());
        } catch (...) {
        }
    }
    return fallback;
}

std::string Str(const val& options, const char* key, const std::string& fallback)
{
    const auto v = options[key];
    if (v.isString()) {
        return v.as<std::string>();
    }
    if (v.isNumber()) {
        auto d = v.as<double>();
        return d == std::floor(d) ? std::to_string((long long)d) : std::to_string(d);
    }
    return fallback;
}

float Clip(float s) { return std::min(1.f, std::max(-1.f, s)); }

val ToUint8Array(const Bytes& data)
{
    auto copy = val::global("Uint8Array").new_(data.size());
    copy.call<void>("set", val(emscripten::typed_memory_view(data.size(), data.data())));
    return copy;
}

val Decoded(Output& out, double rate, const std::string& info)
{
    if (out.frames() == 0) {
        throw std::runtime_error("The file holds no audio.");
    }
    auto result = val::object();
    result.set("channels", out.Finish());
    result.set("sampleRate", rate);
    result.set("info", info);
    return result;
}

/** A file written in memory (the encoders seek back to fix their headers). */
struct MemFile {
    Bytes data;
    size_t pos = 0;

    size_t Write(const void* src, size_t n)
    {
        if (pos + n > data.size()) {
            data.resize(pos + n);
        }
        std::memcpy(data.data() + pos, src, n);
        pos += n;
        return n;
    }

    size_t Read(void* dst, size_t n)
    {
        n = std::min(n, data.size() - std::min(pos, data.size()));
        std::memcpy(dst, data.data() + pos, n);
        pos += n;
        return n;
    }

    bool Seek(long long offset, int whence)
    {
        long long base = whence == SEEK_SET ? 0 : whence == SEEK_CUR ? (long long)pos : (long long)data.size();
        if (base + offset < 0) {
            return false;
        }
        pos = size_t(base + offset);
        return true;
    }
};

// --- libsndfile (mod-pcm) -----------------------------------------------------

template<class F>
SF_VIRTUAL_IO SfIo()
{
    return {
        [](void* f) -> sf_count_t {
            if constexpr (std::is_same_v<F, Source>) {
                return ((F*)f)->size();
            } else {
                return ((F*)f)->data.size();
            }
        },
        [](sf_count_t offset, int whence, void* f) -> sf_count_t {
            ((F*)f)->Seek(offset, whence);
            return ((F*)f)->pos;
        },
        [](void* ptr, sf_count_t count, void* f) -> sf_count_t { return ((F*)f)->Read(ptr, count); },
        [](const void* ptr, sf_count_t count, void* f) -> sf_count_t {
            if constexpr (std::is_same_v<F, Source>) {
                return 0;
            } else {
                return ((F*)f)->Write(ptr, count);
            }
        },
        [](void* f) -> sf_count_t { return ((F*)f)->pos; },
    };
}

std::string SfFormatName(int format)
{
    SF_FORMAT_INFO info {};
    info.format = format;
    sf_command(nullptr, SFC_GET_FORMAT_INFO, &info, sizeof(info));
    return info.name ? info.name : "";
}

/** As FileFormats.cpp: every major format of libsndfile, with its encodings for `channels`. */
val SndfileFormats(int channels, int rate)
{
    auto result = val::array();
    int majors = 0, subtypes = 0;
    sf_command(nullptr, SFC_GET_FORMAT_MAJOR_COUNT, &majors, sizeof(int));
    sf_command(nullptr, SFC_GET_FORMAT_SUBTYPE_COUNT, &subtypes, sizeof(int));
    for (int m = 0; m < majors; ++m) {
        SF_FORMAT_INFO major {};
        major.format = m;
        sf_command(nullptr, SFC_GET_FORMAT_MAJOR, &major, sizeof(major));
        auto encodings = val::array();
        for (int s = 0; s < subtypes; ++s) {
            SF_FORMAT_INFO sub {};
            sub.format = s;
            sf_command(nullptr, SFC_GET_FORMAT_SUBTYPE, &sub, sizeof(sub));
            SF_INFO check {};
            check.channels = channels;
            check.samplerate = rate;
            check.format = (major.format & SF_FORMAT_TYPEMASK) | sub.format;
            if (sf_format_check(&check)) {
                auto e = val::object();
                e.set("format", sub.format);
                e.set("name", std::string(sub.name));
                encodings.call<void>("push", e);
            }
        }
        if (encodings["length"].as<int>() == 0) {
            continue;
        }
        auto f = val::object();
        f.set("format", major.format);
        f.set("name", std::string(major.name));
        f.set("extension", std::string(major.extension));
        f.set("encodings", encodings);
        result.call<void>("push", f);
    }
    return result;
}


val DecodeSndfile(Source& src)
{
    SF_INFO info {};
    auto io = SfIo<Source>();
    SNDFILE* sf = sf_open_virtual(&io, SFM_READ, &info, &src);
    if (!sf) {
        throw std::runtime_error(std::string("libsndfile: ") + sf_strerror(nullptr));
    }
    sf_command(sf, SFC_SET_SCALE_INT_FLOAT_WRITE, nullptr, SF_TRUE);
    const bool known = info.frames > 0 && info.frames < (sf_count_t(1) << 40);
    Output out(info.channels, known ? info.frames : 0);
    std::vector<float> block(kBlock * info.channels);
    for (;;) {
        sf_count_t n = sf_readf_float(sf, block.data(), kBlock);
        if (n <= 0) {
            break;
        }
        out.WriteInterleaved(block.data(), size_t(n));
    }
    sf_close(sf);
    return Decoded(out, info.samplerate,
                   SfFormatName(info.format & SF_FORMAT_TYPEMASK) + ", " + SfFormatName(info.format & SF_FORMAT_SUBMASK));
}


// --- MP3, MP2, MP1: mpg123 (mod-mpg123) -------------------------------------------

val DecodeMpg123(Source& src)
{
    mpg123_init();
    int err = 0;
    mpg123_handle* h = mpg123_new(nullptr, &err);
    if (!h) {
        throw std::runtime_error("mpg123 could not start.");
    }
    std::unique_ptr<mpg123_handle, void (*)(mpg123_handle*)> guard(h, mpg123_delete);
    mpg123_param(h, MPG123_FLAGS, MPG123_GAPLESS | MPG123_FORCE_FLOAT, 0.0);
    mpg123_format_none(h);
    const long* rates = nullptr;
    size_t nrates = 0;
    mpg123_rates(&rates, &nrates);
    for (size_t i = 0; i < nrates; ++i) {
        mpg123_format(h, rates[i], MPG123_MONO | MPG123_STEREO, MPG123_ENC_FLOAT_32);
    }
    if (mpg123_open_feed(h) != MPG123_OK) {
        throw std::runtime_error("mpg123 could not read the file.");
    }
    long rate = 0;
    int channels = 0, encoding = 0;
    std::unique_ptr<Output> out;
    std::vector<unsigned char> input(1 << 16), buffer(1 << 16);
    bool eof = false;
    for (;;) {
        size_t done = 0;
        int r = mpg123_read(h, buffer.data(), buffer.size(), &done);
        if (r == MPG123_NEW_FORMAT) {
            mpg123_getformat(h, &rate, &channels, &encoding);
            if (!out) {
                out = std::make_unique<Output>(channels, 0);
            }
            continue;
        }
        if (done && out) {
            out->WriteInterleaved(reinterpret_cast<const float*>(buffer.data()), done / sizeof(float) / out->channels());
        }
        if (r == MPG123_NEED_MORE) {
            if (eof) {
                break;
            }
            // The file, fed a piece at a time.
            const size_t n = src.Read(input.data(), input.size());
            if (n == 0) {
                eof = true;
                continue;
            }
            mpg123_feed(h, input.data(), n);
            continue;
        }
        if (r == MPG123_DONE) {
            break;
        }
        if (r != MPG123_OK) {
            if (!out || out->frames() == 0) {
                throw std::runtime_error(std::string("mpg123: ") + mpg123_strerror(h));
            }
            break;
        }
    }
    mpg123_frameinfo2 fi {};
    std::string desc = "MPEG audio";
    if (mpg123_info2(h, &fi) == MPG123_OK) {
        desc = "MPEG-" + std::string(fi.version == MPG123_1_0 ? "1" : fi.version == MPG123_2_0 ? "2" : "2.5")
               + " Layer " + std::to_string(fi.layer);
    }
    if (!out) {
        throw std::runtime_error("mpg123 found no MPEG audio in the file.");
    }
    return Decoded(*out, rate, desc);
}

// --- Ogg Vorbis (mod-ogg) ---------------------------------------------------------


val DecodeVorbis(Source& src)
{
    OggVorbis_File vf;
    ov_callbacks callbacks {
        [](void* ptr, size_t size, size_t n, void* f) -> size_t { return ((Source*)f)->Read(ptr, size * n) / (size ? size : 1); },
        [](void* f, ogg_int64_t offset, int whence) -> int { return ((Source*)f)->Seek(offset, whence) ? 0 : -1; },
        nullptr,
        [](void* f) -> long { return long(((Source*)f)->pos); },
    };
    if (ov_open_callbacks(&src, &vf, nullptr, 0, callbacks) < 0) {
        throw std::runtime_error("This is not an Ogg Vorbis file.");
    }
    const vorbis_info* info = ov_info(&vf, -1);
    const int nc = info->channels;
    const double rate = info->rate;
    const ogg_int64_t total = ov_pcm_total(&vf, -1);
    Output out(nc, total > 0 ? total : 0);
    int section = 0;
    for (;;) {
        float** pcm = nullptr;
        long n = ov_read_float(&vf, &pcm, 4096, &section);
        if (n <= 0) {
            break;
        }
        const int have = ov_info(&vf, section)->channels;
        for (long i = 0; i < n; ++i) {
            for (int c = 0; c < nc; ++c) {
                *out.Slot(c) = c < have ? pcm[c][i] : 0.f;
            }
            out.Advance();
        }
    }
    ov_clear(&vf);
    return Decoded(out, rate, "Ogg Vorbis");
}

// --- FLAC (mod-flac) ----------------------------------------------------------------



struct FlacDecoding {
    Source& src;
    std::unique_ptr<Output> out;
    FLAC__uint64 total = 0;
    double rate = 0;
    unsigned bits = 16;
};

val DecodeFlac(Source& src, bool ogg)
{
    FlacDecoding dec { src };
    auto read = [](const FLAC__StreamDecoder*, FLAC__byte buffer[], size_t* bytes, void* d) {
        *bytes = ((FlacDecoding*)d)->src.Read(buffer, *bytes);
        return *bytes ? FLAC__STREAM_DECODER_READ_STATUS_CONTINUE : FLAC__STREAM_DECODER_READ_STATUS_END_OF_STREAM;
    };
    auto seek = [](const FLAC__StreamDecoder*, FLAC__uint64 offset, void* d) {
        return ((FlacDecoding*)d)->src.Seek(offset, SEEK_SET) ? FLAC__STREAM_DECODER_SEEK_STATUS_OK : FLAC__STREAM_DECODER_SEEK_STATUS_ERROR;
    };
    auto tell = [](const FLAC__StreamDecoder*, FLAC__uint64* offset, void* d) {
        *offset = ((FlacDecoding*)d)->src.pos;
        return FLAC__STREAM_DECODER_TELL_STATUS_OK;
    };
    auto length = [](const FLAC__StreamDecoder*, FLAC__uint64* len, void* d) {
        *len = ((FlacDecoding*)d)->src.size();
        return FLAC__STREAM_DECODER_LENGTH_STATUS_OK;
    };
    auto eof = [](const FLAC__StreamDecoder*, void* d) -> FLAC__bool {
        auto& s = ((FlacDecoding*)d)->src;
        return s.pos >= s.size();
    };
    auto write = [](const FLAC__StreamDecoder*, const FLAC__Frame* frame, const FLAC__int32* const buffer[], void* d) {
        auto& dec = *(FlacDecoding*)d;
        const unsigned nc = frame->header.channels;
        if (!dec.out) {
            dec.out = std::make_unique<Output>(int(nc), int64_t(dec.total));
        }
        const int outChannels = dec.out->channels();
        const float scale = 1.f / float(1u << (frame->header.bits_per_sample - 1));
        for (unsigned i = 0; i < frame->header.blocksize; ++i) {
            for (int c = 0; c < outChannels; ++c) {
                *dec.out->Slot(c) = unsigned(c) < nc ? buffer[c][i] * scale : 0.f;
            }
            dec.out->Advance();
        }
        dec.rate = frame->header.sample_rate;
        dec.bits = frame->header.bits_per_sample;
        return FLAC__STREAM_DECODER_WRITE_STATUS_CONTINUE;
    };
    auto metadata = [](const FLAC__StreamDecoder*, const FLAC__StreamMetadata* m, void* d) {
        if (m->type == FLAC__METADATA_TYPE_STREAMINFO) {
            ((FlacDecoding*)d)->total = m->data.stream_info.total_samples;
        }
    };
    auto error = [](const FLAC__StreamDecoder*, FLAC__StreamDecoderErrorStatus, void*) {};
    FLAC__StreamDecoder* d = FLAC__stream_decoder_new();
    auto init = ogg ? FLAC__stream_decoder_init_ogg_stream : FLAC__stream_decoder_init_stream;
    if (init(d, read, seek, tell, length, eof, write, metadata, error, &dec) != FLAC__STREAM_DECODER_INIT_STATUS_OK) {
        FLAC__stream_decoder_delete(d);
        throw std::runtime_error("libFLAC could not start.");
    }
    FLAC__stream_decoder_process_until_end_of_stream(d);
    FLAC__stream_decoder_delete(d);
    if (!dec.out) {
        throw std::runtime_error("libFLAC found no audio in the file.");
    }
    return Decoded(*dec.out, dec.rate, std::string(ogg ? "Ogg FLAC" : "FLAC") + ", " + std::to_string(dec.bits) + "-bit");
}

// --- Opus (mod-opus) -----------------------------------------------------------------


val DecodeOpus(Source& src)
{
    OpusFileCallbacks callbacks {
        [](void* f, unsigned char* ptr, int n) -> int { return int(((Source*)f)->Read(ptr, size_t(n))); },
        [](void* f, opus_int64 offset, int whence) -> int { return ((Source*)f)->Seek(offset, whence) ? 0 : -1; },
        [](void* f) -> opus_int64 { return ((Source*)f)->pos; },
        nullptr,
    };
    int error = 0;
    OggOpusFile* of = op_open_callbacks(&src, &callbacks, nullptr, 0, &error);
    if (!of) {
        throw std::runtime_error("This is not an Ogg Opus file.");
    }
    const int nc = op_channel_count(of, -1);
    const ogg_int64_t total = op_pcm_total(of, -1);
    Output out(nc, total > 0 ? total : 0);
    std::vector<float> buffer(size_t(5760) * std::max(nc, 2) * 2);
    for (;;) {
        int n = op_read_float(of, buffer.data(), int(buffer.size()), nullptr);
        if (n <= 0) {
            break;
        }
        out.WriteInterleaved(buffer.data(), size_t(n));
    }
    op_free(of);
    // Opus decodes at 48 kHz, whatever the rate of the input was.
    return Decoded(out, 48000, "Ogg Opus");
}


// --- WavPack (mod-wavpack) ---------------------------------------------------------------


val DecodeWavPack(Source& src)
{
    WavpackStreamReader64 reader {
        [](void* f, void* data, int32_t bcount) -> int32_t { return int32_t(((Source*)f)->Read(data, bcount)); },
        nullptr,
        [](void* f) -> int64_t { return ((Source*)f)->pos; },
        [](void* f, int64_t pos) -> int { return ((Source*)f)->Seek(pos, SEEK_SET) ? 0 : -1; },
        [](void* f, int64_t delta, int mode) -> int { return ((Source*)f)->Seek(delta, mode) ? 0 : -1; },
        // The source can read again what was read: pushing a byte back is stepping back.
        [](void* f, int c) -> int {
            auto& s = *(Source*)f;
            if (s.pos == 0) {
                return EOF;
            }
            --s.pos;
            return c;
        },
        [](void* f) -> int64_t { return ((Source*)f)->size(); },
        [](void*) -> int { return 1; },
        [](void*) -> int { return 0; },
        [](void*) -> int { return 0; },
    };
    char error[80] = {};
    WavpackContext* wpc = WavpackOpenFileInputEx64(&reader, &src, nullptr, error, OPEN_NORMALIZE, 0);
    if (!wpc) {
        throw std::runtime_error(std::string("WavPack: ") + error);
    }
    const int nc = WavpackGetNumChannels(wpc);
    const int bytesPerSample = WavpackGetBytesPerSample(wpc);
    const bool isFloat = WavpackGetMode(wpc) & MODE_FLOAT;
    const double rate = WavpackGetSampleRate(wpc);
    const int64_t total = WavpackGetNumSamples64(wpc);
    const float scale = 1.f / float(1u << (bytesPerSample * 8 - 1));
    Output out(nc, total > 0 ? total : 0);
    std::vector<int32_t> buffer(size_t(4096) * nc);
    for (;;) {
        uint32_t n = WavpackUnpackSamples(wpc, buffer.data(), 4096);
        if (!n) {
            break;
        }
        for (uint32_t i = 0; i < n; ++i) {
            for (int c = 0; c < nc; ++c) {
                const int32_t v = buffer[size_t(i) * nc + c];
                float s;
                if (isFloat) {
                    std::memcpy(&s, &v, 4);
                } else {
                    s = v * scale;
                }
                *out.Slot(c) = s;
            }
            out.Advance();
        }
    }
    const std::string desc = "WavPack, " + std::string(isFloat ? "32-bit float" : std::to_string(WavpackGetBitsPerSample(wpc)) + "-bit");
    WavpackCloseFile(wpc);
    return Decoded(out, rate, desc);
}

// --- Encoders -------------------------------------------------------------------------
//
// Each is written to a block at a time (Session, below, feeds them): set up in its
// constructor, Write for each block of planar samples, Finish for the file(s).

using Planar = std::vector<std::vector<float> >;

class Encoder
{
public:
    virtual ~Encoder() = default;
    virtual void Write(const Planar& ch, size_t n) = 0;
    virtual std::vector<Bytes> Finish() = 0;
    /** Triangular dither of one step of this many bits, as Audacity's default; 0 for none. */
    int ditherBits = 0;
};

void Interleave(const Planar& ch, size_t n, std::vector<float>& out)
{
    const size_t nc = ch.size();
    out.resize(n * nc);
    for (size_t i = 0; i < n; ++i) {
        for (size_t c = 0; c < nc; ++c) {
            out[i * nc + c] = ch[c][i];
        }
    }
}

// libsndfile (mod-pcm)
class SndfileEncoder final : public Encoder
{
public:
    SndfileEncoder(int nc, double rate, int format)
    {
        const int sub = format & SF_FORMAT_SUBMASK;
        ditherBits = sub == SF_FORMAT_PCM_16 ? 16 : (sub == SF_FORMAT_PCM_S8 || sub == SF_FORMAT_PCM_U8) ? 8 : 0;
        SF_INFO info {};
        info.channels = nc;
        info.samplerate = int(std::lround(rate));
        info.format = format;
        if (!sf_format_check(&info)) {
            throw std::runtime_error("This combination of format, encoding, channels and rate is not possible.");
        }
        mSf = sf_open_virtual(&mIo, SFM_WRITE, &info, &mFile);
        if (!mSf) {
            throw std::runtime_error(std::string("libsndfile: ") + sf_strerror(nullptr));
        }
        sf_command(mSf, SFC_SET_CLIPPING, nullptr, SF_TRUE);
        sf_command(mSf, SFC_SET_NORM_FLOAT, nullptr, SF_TRUE);
    }

    ~SndfileEncoder() override
    {
        if (mSf) {
            sf_close(mSf);
        }
    }

    void Write(const Planar& ch, size_t n) override
    {
        Interleave(ch, n, mInterleaved);
        if (sf_writef_float(mSf, mInterleaved.data(), n) != sf_count_t(n)) {
            throw std::runtime_error(std::string("libsndfile: ") + sf_strerror(mSf));
        }
    }

    std::vector<Bytes> Finish() override
    {
        sf_close(mSf);
        mSf = nullptr;
        return { std::move(mFile.data) };
    }

private:
    MemFile mFile;
    SF_VIRTUAL_IO mIo = SfIo<MemFile>();
    SNDFILE* mSf = nullptr;
    std::vector<float> mInterleaved;
};

// LAME (mod-mp3): ExportMP3.cpp's modes, and the presets of LAME its PRESET_* map to.
class Mp3Encoder final : public Encoder
{
public:
    Mp3Encoder(int nc, double rate, const val& o)
    {
        if (nc > 2) {
            throw std::runtime_error("MP3 holds at most two channels.");
        }
        const std::string mode = Str(o, "mode", "SET");
        mGf = lame_init();
        if (!mGf) {
            throw std::runtime_error("LAME could not start.");
        }
        lame_set_error_protection(mGf, 0);
        lame_set_num_channels(mGf, nc);
        lame_set_in_samplerate(mGf, int(std::lround(rate)));
        lame_set_out_samplerate(mGf, int(std::lround(rate)));
        lame_set_disable_reservoir(mGf, 0);
        lame_set_bWriteVbrTag(mGf, 1);
        if (mode == "SET") {
            const int q = int(Num(o, "quality", 2));
            lame_set_preset(mGf, q == 0 ? INSANE : q == 1 ? EXTREME_FAST : q == 2 ? STANDARD_FAST : 1007 /* MEDIUM_FAST */);
        } else if (mode == "VBR") {
            lame_set_VBR(mGf, vbr_mtrh);
            lame_set_VBR_q(mGf, int(Num(o, "quality", 2)));
        } else if (mode == "ABR") {
            lame_set_preset(mGf, int(Num(o, "bitrate", 192)));
        } else {
            lame_set_VBR(mGf, vbr_off);
            lame_set_brate(mGf, int(Num(o, "bitrate", 192)));
        }
        lame_set_mode(mGf, nc == 1 ? MPEG_mode(MONO) : MPEG_mode(JOINT_STEREO));
        if (lame_init_params(mGf) < 0) {
            throw std::runtime_error("LAME does not accept these settings (rate or bit rate).");
        }
    }

    ~Mp3Encoder() override { lame_close(mGf); }

    void Write(const Planar& ch, size_t n) override
    {
        mBuffer.resize(n * 5 / 4 + 7200);
        const float* right = ch[ch.size() > 1 ? 1 : 0].data();
        const int bytes = lame_encode_buffer_ieee_float(mGf, ch[0].data(), right, int(n), mBuffer.data(), int(mBuffer.size()));
        if (bytes < 0) {
            throw std::runtime_error("LAME failed to encode.");
        }
        mOut.insert(mOut.end(), mBuffer.begin(), mBuffer.begin() + bytes);
    }

    std::vector<Bytes> Finish() override
    {
        mBuffer.resize(7200);
        const int bytes = lame_encode_flush(mGf, mBuffer.data(), int(mBuffer.size()));
        if (bytes > 0) {
            mOut.insert(mOut.end(), mBuffer.begin(), mBuffer.begin() + bytes);
        }
        // The Xing/LAME tag, with the length and seek table, over the first frame.
        unsigned char tag[2880];
        const size_t tagLen = lame_get_lametag_frame(mGf, tag, sizeof(tag));
        if (tagLen > 0 && tagLen <= mOut.size()) {
            std::memcpy(mOut.data(), tag, tagLen);
        }
        return { std::move(mOut) };
    }

private:
    lame_global_flags* mGf = nullptr;
    Bytes mOut;
    std::vector<unsigned char> mBuffer;
};

// libvorbis (mod-ogg): quality 0-10.
class VorbisEncoder final : public Encoder
{
public:
    VorbisEncoder(int nc, double rate, const val& o)
        : mChannels(nc)
    {
        vorbis_info_init(&mInfo);
        if (vorbis_encode_init_vbr(&mInfo, nc, int(rate + 0.5), float(Num(o, "quality", 6)) / 10.f)) {
            vorbis_info_clear(&mInfo);
            throw std::runtime_error("Unable to export - rate or quality problem");
        }
        mReady = true;
        vorbis_comment_init(&mComment);
        vorbis_comment_add_tag(&mComment, "ENCODER", "Audacity Web");
        vorbis_analysis_init(&mDsp, &mInfo);
        vorbis_block_init(&mDsp, &mBlock);
        ogg_stream_init(&mStream, int(std::time(nullptr)));
        ogg_packet header, headerComment, headerCode;
        vorbis_analysis_headerout(&mDsp, &mComment, &header, &headerComment, &headerCode);
        ogg_stream_packetin(&mStream, &header);
        ogg_stream_packetin(&mStream, &headerComment);
        ogg_stream_packetin(&mStream, &headerCode);
        ogg_page page;
        while (ogg_stream_flush(&mStream, &page)) {
            WritePage(page);
        }
    }

    ~VorbisEncoder() override
    {
        if (mReady) {
            ogg_stream_clear(&mStream);
            vorbis_block_clear(&mBlock);
            vorbis_dsp_clear(&mDsp);
            vorbis_comment_clear(&mComment);
            vorbis_info_clear(&mInfo);
        }
    }

    void Write(const Planar& ch, size_t n) override
    {
        float** buffer = vorbis_analysis_buffer(&mDsp, int(n));
        for (int c = 0; c < mChannels; ++c) {
            std::memcpy(buffer[c], ch[c].data(), n * sizeof(float));
        }
        vorbis_analysis_wrote(&mDsp, int(n));
        Drain();
    }

    std::vector<Bytes> Finish() override
    {
        vorbis_analysis_wrote(&mDsp, 0);
        Drain();
        ogg_page page;
        while (!mEos && ogg_stream_flush(&mStream, &page)) {
            WritePage(page);
            mEos = ogg_page_eos(&page);
        }
        return { std::move(mOut) };
    }

private:
    void WritePage(const ogg_page& p)
    {
        mOut.insert(mOut.end(), p.header, p.header + p.header_len);
        mOut.insert(mOut.end(), p.body, p.body + p.body_len);
    }

    void Drain()
    {
        while (vorbis_analysis_blockout(&mDsp, &mBlock) == 1) {
            vorbis_analysis(&mBlock, nullptr);
            vorbis_bitrate_addblock(&mBlock);
            ogg_packet packet;
            while (vorbis_bitrate_flushpacket(&mDsp, &packet)) {
                ogg_stream_packetin(&mStream, &packet);
                ogg_page page;
                while (!mEos && ogg_stream_pageout(&mStream, &page)) {
                    WritePage(page);
                    mEos = ogg_page_eos(&page);
                }
            }
        }
    }

    int mChannels;
    bool mReady = false;
    bool mEos = false;
    vorbis_info mInfo;
    vorbis_comment mComment;
    vorbis_dsp_state mDsp;
    vorbis_block mBlock;
    ogg_stream_state mStream;
    Bytes mOut;
};

// libFLAC (mod-flac): 16 or 24 bit, and ExportFLAC.cpp's levels (those of the flac command line).
struct FlacLevel {
    bool exhaustive, escape, midSide, looseMidSide;
    unsigned qlp, minPartition, maxPartition, riceDist, maxLpc;
};
const FlacLevel kFlacLevels[] = {
    { false, false, false, false, 0, 2, 2, 0, 0 },
    { false, false, true, true, 0, 2, 2, 0, 0 },
    { false, false, true, false, 0, 0, 3, 0, 0 },
    { false, false, false, false, 0, 3, 3, 0, 6 },
    { false, false, true, true, 0, 3, 3, 0, 8 },
    { false, false, true, false, 0, 3, 3, 0, 8 },
    { false, false, true, false, 0, 0, 4, 0, 8 },
    { true, false, true, false, 0, 0, 6, 0, 8 },
    { true, false, true, false, 0, 0, 6, 0, 12 },
};

class FlacEncoder final : public Encoder
{
public:
    FlacEncoder(int nc, double rate, size_t frames, const val& o)
        : mChannels(nc)
        , mBits(Str(o, "bitDepth", "16") == "24" ? 24 : 16)
    {
        int level = int(Num(o, "level", 5));
        if (level < 0 || level > 8) {
            level = 5;
        }
        ditherBits = mBits == 16 ? 16 : 0;
        const auto& L = kFlacLevels[level];
        mEnc = FLAC__stream_encoder_new();
        bool ok = FLAC__stream_encoder_set_channels(mEnc, unsigned(nc))
                  && FLAC__stream_encoder_set_sample_rate(mEnc, unsigned(std::lround(rate)))
                  && FLAC__stream_encoder_set_bits_per_sample(mEnc, mBits)
                  && FLAC__stream_encoder_set_do_exhaustive_model_search(mEnc, L.exhaustive)
                  && FLAC__stream_encoder_set_do_escape_coding(mEnc, L.escape)
                  && FLAC__stream_encoder_set_do_mid_side_stereo(mEnc, nc == 2 && L.midSide)
                  && FLAC__stream_encoder_set_loose_mid_side_stereo(mEnc, nc == 2 && L.looseMidSide)
                  && FLAC__stream_encoder_set_qlp_coeff_precision(mEnc, L.qlp)
                  && FLAC__stream_encoder_set_min_residual_partition_order(mEnc, L.minPartition)
                  && FLAC__stream_encoder_set_max_residual_partition_order(mEnc, L.maxPartition)
                  && FLAC__stream_encoder_set_rice_parameter_search_dist(mEnc, L.riceDist)
                  && FLAC__stream_encoder_set_max_lpc_order(mEnc, L.maxLpc)
                  && FLAC__stream_encoder_set_total_samples_estimate(mEnc, frames);
        auto write = [](const FLAC__StreamEncoder*, const FLAC__byte buffer[], size_t bytes, uint32_t, uint32_t, void* f) {
            ((MemFile*)f)->Write(buffer, bytes);
            return FLAC__STREAM_ENCODER_WRITE_STATUS_OK;
        };
        auto seek = [](const FLAC__StreamEncoder*, FLAC__uint64 offset, void* f) {
            return ((MemFile*)f)->Seek(offset, SEEK_SET) ? FLAC__STREAM_ENCODER_SEEK_STATUS_OK : FLAC__STREAM_ENCODER_SEEK_STATUS_ERROR;
        };
        auto tell = [](const FLAC__StreamEncoder*, FLAC__uint64* offset, void* f) {
            *offset = ((MemFile*)f)->pos;
            return FLAC__STREAM_ENCODER_TELL_STATUS_OK;
        };
        if (!ok || FLAC__stream_encoder_init_stream(mEnc, write, seek, tell, nullptr, &mFile) != FLAC__STREAM_ENCODER_INIT_STATUS_OK) {
            throw std::runtime_error("FLAC does not accept these settings (rate or channels).");
        }
    }

    ~FlacEncoder() override { FLAC__stream_encoder_delete(mEnc); }

    void Write(const Planar& ch, size_t n) override
    {
        const double scale = mBits == 16 ? 32767.0 : 8388607.0;
        const FLAC__int32 lo = mBits == 16 ? -32768 : -8388608, hi = mBits == 16 ? 32767 : 8388607;
        mBuffer.resize(n * mChannels);
        for (size_t i = 0; i < n; ++i) {
            for (int c = 0; c < mChannels; ++c) {
                mBuffer[i * mChannels + c] = std::clamp<FLAC__int32>(FLAC__int32(std::lround(ch[c][i] * scale)), lo, hi);
            }
        }
        if (!FLAC__stream_encoder_process_interleaved(mEnc, mBuffer.data(), unsigned(n))) {
            throw std::runtime_error("FLAC failed to encode.");
        }
    }

    std::vector<Bytes> Finish() override
    {
        FLAC__stream_encoder_finish(mEnc);
        return { std::move(mFile.data) };
    }

private:
    int mChannels;
    int mBits;
    FLAC__StreamEncoder* mEnc = nullptr;
    MemFile mFile;
    std::vector<FLAC__int32> mBuffer;
};

// libopus (mod-opus), with libopusenc: ExportOpus.cpp's bit rate, frame duration, VBR mode,
// application and cutoff; complexity 10.
class OpusEncoder final : public Encoder
{
public:
    OpusEncoder(int nc, double rate, const val& o)
    {
        OpusEncCallbacks callbacks {
            [](void* f, const unsigned char* ptr, opus_int32 len) {
                ((MemFile*)f)->Write(ptr, len);
                return 0;
            },
            [](void*) { return 0; },
        };
        OggOpusComments* comments = ope_comments_create();
        ope_comments_add(comments, "ENCODER", "Audacity Web");
        int error = 0;
        mEnc = ope_encoder_create_callbacks(&callbacks, &mFile, comments, opus_int32(std::lround(rate)), nc, nc <= 2 ? 0 : 1, &error);
        ope_comments_destroy(comments);
        if (!mEnc) {
            throw std::runtime_error(std::string("Opus: ") + ope_strerror(error));
        }
        const int frame = int(Num(o, "frameDuration", 200)); // in tenths of ms, as Audacity
        const int vbr = int(Num(o, "vbrMode", 1));           // 0 CBR, 1 VBR, 2 constrained VBR
        const int frameSize = frame == 25 ? OPUS_FRAMESIZE_2_5_MS : frame == 50 ? OPUS_FRAMESIZE_5_MS
                              : frame == 100 ? OPUS_FRAMESIZE_10_MS : frame == 400 ? OPUS_FRAMESIZE_40_MS
                              : frame == 600 ? OPUS_FRAMESIZE_60_MS : OPUS_FRAMESIZE_20_MS;
        ope_encoder_ctl(mEnc, OPUS_SET_APPLICATION(int(Num(o, "application", OPUS_APPLICATION_AUDIO))));
        ope_encoder_ctl(mEnc, OPUS_SET_BITRATE(int(Num(o, "bitrate", OPUS_AUTO))));
        ope_encoder_ctl(mEnc, OPUS_SET_COMPLEXITY(10));
        ope_encoder_ctl(mEnc, OPUS_SET_BANDWIDTH(int(Num(o, "cutoff", OPUS_AUTO))));
        ope_encoder_ctl(mEnc, OPUS_SET_VBR(vbr == 0 ? 0 : 1));
        ope_encoder_ctl(mEnc, OPUS_SET_VBR_CONSTRAINT(vbr == 2 ? 1 : 0));
        ope_encoder_ctl(mEnc, OPUS_SET_EXPERT_FRAME_DURATION(frameSize));
    }

    ~OpusEncoder() override { ope_encoder_destroy(mEnc); }

    void Write(const Planar& ch, size_t n) override
    {
        Interleave(ch, n, mInterleaved);
        const int error = ope_encoder_write_float(mEnc, mInterleaved.data(), int(n));
        if (error != OPE_OK) {
            throw std::runtime_error(std::string("Opus: ") + ope_strerror(error));
        }
    }

    std::vector<Bytes> Finish() override
    {
        const int error = ope_encoder_drain(mEnc);
        if (error != OPE_OK) {
            throw std::runtime_error(std::string("Opus: ") + ope_strerror(error));
        }
        return { std::move(mFile.data) };
    }

private:
    MemFile mFile;
    OggOpusEnc* mEnc = nullptr;
    std::vector<float> mInterleaved;
};

// twolame (mod-mp2): MPEG-1 at 32 kHz and above, MPEG-2 below.
class Mp2Encoder final : public Encoder
{
public:
    Mp2Encoder(int nc, double rate, const val& o)
    {
        if (nc > 2) {
            throw std::runtime_error("MP2 holds at most two channels.");
        }
        mOpts = twolame_init();
        const bool mpeg1 = rate >= 32000;
        twolame_set_version(mOpts, mpeg1 ? TWOLAME_MPEG1 : TWOLAME_MPEG2);
        twolame_set_in_samplerate(mOpts, int(std::lround(rate)));
        twolame_set_out_samplerate(mOpts, int(std::lround(rate)));
        twolame_set_bitrate(mOpts, int(Num(o, "bitrate", mpeg1 ? 192 : 96)));
        twolame_set_num_channels(mOpts, nc);
        twolame_set_mode(mOpts, nc == 2 ? TWOLAME_STEREO : TWOLAME_MONO);
        if (twolame_init_params(mOpts) != 0) {
            throw std::runtime_error("twolame does not accept these settings (rate or bit rate).");
        }
    }

    ~Mp2Encoder() override { twolame_close(&mOpts); }

    void Write(const Planar& ch, size_t n) override
    {
        mBuffer.resize(n * 4 + 16384);
        const float* right = ch[ch.size() > 1 ? 1 : 0].data();
        const int bytes = twolame_encode_buffer_float32(mOpts, ch[0].data(), right, int(n), mBuffer.data(), int(mBuffer.size()));
        if (bytes < 0) {
            throw std::runtime_error("twolame failed to encode.");
        }
        mOut.insert(mOut.end(), mBuffer.begin(), mBuffer.begin() + bytes);
    }

    std::vector<Bytes> Finish() override
    {
        mBuffer.resize(16384);
        const int bytes = twolame_encode_flush(mOpts, mBuffer.data(), int(mBuffer.size()));
        if (bytes > 0) {
            mOut.insert(mOut.end(), mBuffer.begin(), mBuffer.begin() + bytes);
        }
        return { std::move(mOut) };
    }

private:
    twolame_options* mOpts = nullptr;
    Bytes mOut;
    std::vector<unsigned char> mBuffer;
};

// WavPack (mod-wavpack): ExportWavPack.cpp's quality, bit depth (32 is float), hybrid mode with a
// bit rate, and its correction file.
class WavPackEncoder final : public Encoder
{
public:
    WavPackEncoder(int nc, double rate, size_t frames, const val& o)
        : mChannels(nc)
        , mBits(int(Num(o, "bitDepth", 16)))
    {
        const int quality = int(Num(o, "quality", 1));
        const bool hybrid = Num(o, "hybrid", 0) != 0;
        mCorrection = hybrid && Num(o, "correction", 0) != 0;
        ditherBits = mBits == 16 ? 16 : 0;
        auto blockOut = [](void* f, void* data, int32_t bcount) {
            ((MemFile*)f)->Write(data, bcount);
            return 1;
        };
        mWpc = WavpackOpenFileOutput(blockOut, &mMain, mCorrection ? &mWvc : nullptr);
        WavpackConfig config {};
        config.num_channels = nc;
        config.sample_rate = int(std::lround(rate));
        config.bits_per_sample = mBits;
        config.bytes_per_sample = mBits / 8;
        config.float_norm_exp = mBits == 32 ? 127 : 0;
        config.channel_mask = nc <= 2 ? 0x5 - nc : (nc <= 18 ? (1U << nc) - 1 : 0x3FFFF);
        if (quality == 0) {
            config.flags |= CONFIG_FAST_FLAG;
        } else if (quality == 2) {
            config.flags |= CONFIG_HIGH_FLAG;
        } else if (quality == 3) {
            config.flags |= CONFIG_HIGH_FLAG | CONFIG_VERY_HIGH_FLAG;
        }
        if (hybrid) {
            config.flags |= CONFIG_HYBRID_FLAG;
            config.bitrate = float(Num(o, "bitRate", 40) / 10.0);
            if (mCorrection) {
                config.flags |= CONFIG_CREATE_WVC;
            }
        }
        if (!WavpackSetConfiguration64(mWpc, &config, int64_t(frames), nullptr) || !WavpackPackInit(mWpc)) {
            throw std::runtime_error(std::string("WavPack: ") + WavpackGetErrorMessage(mWpc));
        }
    }

    ~WavPackEncoder() override
    {
        if (mWpc) {
            WavpackCloseFile(mWpc);
        }
    }

    void Write(const Planar& ch, size_t n) override
    {
        const double scale = mBits == 16 ? 32767.0 : 8388607.0;
        mBuffer.resize(n * mChannels);
        for (size_t i = 0; i < n; ++i) {
            for (int c = 0; c < mChannels; ++c) {
                const float s = ch[c][i];
                if (mBits == 32) {
                    std::memcpy(&mBuffer[i * mChannels + c], &s, 4);
                } else {
                    mBuffer[i * mChannels + c] = int32_t(std::clamp(std::lround(s * scale), long(-scale - 1), long(scale)));
                }
            }
        }
        if (!WavpackPackSamples(mWpc, mBuffer.data(), uint32_t(n))) {
            throw std::runtime_error(std::string("WavPack: ") + WavpackGetErrorMessage(mWpc));
        }
    }

    std::vector<Bytes> Finish() override
    {
        WavpackFlushSamples(mWpc);
        WavpackCloseFile(mWpc);
        mWpc = nullptr;
        std::vector<Bytes> files;
        files.push_back(std::move(mMain.data));
        if (mCorrection) {
            files.push_back(std::move(mWvc.data));
        }
        return files;
    }

private:
    int mChannels;
    int mBits;
    bool mCorrection = false;
    MemFile mMain, mWvc;
    WavpackContext* mWpc = nullptr;
    std::vector<int32_t> mBuffer;
};

/**
 * An export: made with the format and options, then written slice by slice
 * (so that a long recording is never copied whole), then finished.
 *
 *   const s = new Module.Session('mp3', { mode: 'SET' }, 2, 44100, frames);
 *   s.write([left, right]); ...   // any number of slices
 *   const files = s.finish();     // [Uint8Array...]
 */
class Session
{
public:
    Session(const std::string& format, const val& o, int channels, double rate, double frames)
        : mPlanar(channels, std::vector<float>(kBlock))
    {
        if (channels <= 0 || frames <= 0) {
            throw std::runtime_error("There is no audio to export.");
        }
        const size_t total = size_t(frames);
        if (format == "sndfile") {
            mEnc = std::make_unique<SndfileEncoder>(channels, rate, int(Num(o, "format", SF_FORMAT_WAV | SF_FORMAT_PCM_16)));
        } else if (format == "mp3") {
            mEnc = std::make_unique<Mp3Encoder>(channels, rate, o);
        } else if (format == "ogg") {
            mEnc = std::make_unique<VorbisEncoder>(channels, rate, o);
        } else if (format == "flac") {
            mEnc = std::make_unique<FlacEncoder>(channels, rate, total, o);
        } else if (format == "opus") {
            mEnc = std::make_unique<OpusEncoder>(channels, rate, o);
        } else if (format == "mp2") {
            mEnc = std::make_unique<Mp2Encoder>(channels, rate, o);
        } else if (format == "wavpack") {
            mEnc = std::make_unique<WavPackEncoder>(channels, rate, total, o);
        } else {
            throw std::runtime_error("Unknown format: " + format);
        }
        if (mEnc->ditherBits) {
            mLsb = 1.f / float(1 << (mEnc->ditherBits - 1));
        }
        // One generator per channel: the noise follows the samples, however they are sliced.
        for (int c = 0; c < channels; ++c) {
            mRng.emplace_back(12345u + unsigned(c));
        }
    }

    /** A slice of the audio: one Float32Array per channel. */
    void write(const val& channels)
    {
        const Input in(channels);
        if (in.channels() != int(mPlanar.size())) {
            throw std::runtime_error("The slice has another number of channels.");
        }
        for (size_t pos = 0; pos < in.frames(); pos += kBlock) {
            const size_t n = std::min(kBlock, in.frames() - pos);
            for (int c = 0; c < in.channels(); ++c) {
                float* p = mPlanar[c].data();
                in.Read(c, pos, n, p);
                for (size_t i = 0; i < n; ++i) {
                    float s = p[i];
                    if (mLsb) {
                        s += (mUni(mRng[c]) - mUni(mRng[c])) * mLsb;
                    }
                    p[i] = Clip(s);
                }
            }
            mEnc->Write(mPlanar, n);
        }
    }

    val finish()
    {
        auto files = mEnc->Finish();
        auto result = val::array();
        for (auto& f : files) {
            result.call<void>("push", ToUint8Array(f));
            Bytes().swap(f);
        }
        return result;
    }

private:
    std::unique_ptr<Encoder> mEnc;
    Planar mPlanar;
    float mLsb = 0.f;
    std::vector<std::mt19937> mRng;
    std::uniform_real_distribution<float> mUni { 0.f, 1.f };
};

/** All at once, for tests: a session written in one slice. */
val Encode(const std::string& format, const val& options, const val& channels, double rate)
{
    const Input in(channels);
    Session session(format, options, in.channels(), rate, double(in.frames()));
    session.write(channels);
    return session.finish();
}

// --- Entry points ------------------------------------------------------------------


val Decode(const std::string& decoder, const val& file)
{
    Source src(file);
    if (decoder == "sndfile") {
        return DecodeSndfile(src);
    } else if (decoder == "mpg123") {
        return DecodeMpg123(src);
    } else if (decoder == "vorbis") {
        return DecodeVorbis(src);
    } else if (decoder == "flac") {
        return DecodeFlac(src, false);
    } else if (decoder == "oggflac") {
        return DecodeFlac(src, true);
    } else if (decoder == "opus") {
        return DecodeOpus(src);
    } else if (decoder == "wavpack") {
        return DecodeWavPack(src);
    }
    throw std::runtime_error("Unknown decoder: " + decoder);
}

std::string Versions()
{
    return std::string(sf_version_string()) + ", LAME " + get_lame_version() + ", mpg123 " + mpg123_distversion(nullptr, nullptr, nullptr)
           + ", " + vorbis_version_string() + ", libFLAC " + FLAC__VERSION_STRING + ", " + opus_get_version_string()
           + ", twolame " + get_twolame_version() + ", WavPack " + WavpackGetLibraryVersionString();
}

} // namespace

EMSCRIPTEN_BINDINGS(audacity_codecs) {
    emscripten::class_<Session>("Session")
        .constructor<std::string, val, int, double, double>()
        .function("write", &Session::write)
        .function("finish", &Session::finish);
    emscripten::function("encode", &Encode);
    emscripten::function("decode", &Decode);
    emscripten::function("sndfileFormats", &SndfileFormats);
    emscripten::function("versions", &Versions);
}
