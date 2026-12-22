/*  SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * Audacity Web: the file formats of Audacity, in WebAssembly.
 *
 * Audacity's importers and exporters (au3/modules/import-export/mod-*) drive
 * these libraries; this file drives the same libraries, with the same options,
 * on memory instead of files, so that a page can read and write audio files:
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
 * JS (see public/engine/codecs-worker.js):
 *
 *   Module.encode(format, options, [Float32Array...], sampleRate) -> [Uint8Array...]
 *   Module.decode(decoder, Uint8Array) -> { channels: [Float32Array...], sampleRate, info }
 *   Module.sndfileFormats() -> [{ format, name, extension, encodings: [{ format, name }] }]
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

using emscripten::val;
using Channels = std::vector<std::vector<float> >;
using Bytes = std::vector<unsigned char>;

namespace {

// --- JS <-> C++ ---------------------------------------------------------------

Channels ReadChannels(const val& array)
{
    Channels channels;
    const auto n = array["length"].as<unsigned>();
    for (unsigned c = 0; c < n; ++c) {
        channels.push_back(emscripten::convertJSArrayToNumberVector<float>(array[c]));
    }
    if (channels.empty() || channels[0].empty()) {
        throw std::runtime_error("There is no audio to export.");
    }
    return channels;
}

val ToFloat32Array(const std::vector<float>& data)
{
    auto copy = val::global("Float32Array").new_(data.size());
    copy.call<void>("set", val(emscripten::typed_memory_view(data.size(), data.data())));
    return copy;
}

val ToUint8Array(const Bytes& data)
{
    auto copy = val::global("Uint8Array").new_(data.size());
    copy.call<void>("set", val(emscripten::typed_memory_view(data.size(), data.data())));
    return copy;
}

Bytes ReadBytes(const val& array)
{
    return emscripten::convertJSArrayToNumberVector<unsigned char>(array);
}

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

size_t Frames(const Channels& ch) { return ch[0].size(); }

float Clip(float s) { return std::min(1.f, std::max(-1.f, s)); }

/** Interleaved samples, clipped. */
std::vector<float> Interleave(const Channels& ch)
{
    const size_t n = Frames(ch), nc = ch.size();
    std::vector<float> out(n * nc);
    for (size_t i = 0; i < n; ++i) {
        for (size_t c = 0; c < nc; ++c) {
            out[i * nc + c] = Clip(ch[c][i]);
        }
    }
    return out;
}

Channels Deinterleave(const std::vector<float>& data, size_t nc)
{
    const size_t n = nc ? data.size() / nc : 0;
    Channels ch(nc, std::vector<float>(n));
    for (size_t i = 0; i < n; ++i) {
        for (size_t c = 0; c < nc; ++c) {
            ch[c][i] = data[i * nc + c];
        }
    }
    return ch;
}

val Decoded(const Channels& ch, double rate, const std::string& info)
{
    if (ch.empty() || ch[0].empty()) {
        throw std::runtime_error("The file holds no audio.");
    }
    auto channels = val::array();
    for (const auto& c : ch) {
        channels.call<void>("push", ToFloat32Array(c));
    }
    auto result = val::object();
    result.set("channels", channels);
    result.set("sampleRate", rate);
    result.set("info", info);
    return result;
}

/** Triangular dither of one step of `bits` bits, as Audacity's default for export. */
void Dither(Channels& ch, int bits)
{
    std::mt19937 rng(12345);
    std::uniform_real_distribution<float> uni(0.f, 1.f);
    const float lsb = 1.f / float(1 << (bits - 1));
    for (auto& c : ch) {
        for (auto& s : c) {
            s += (uni(rng) - uni(rng)) * lsb;
        }
    }
}

// --- Memory files -------------------------------------------------------------

/** A file in memory, read and written with a position, for the callbacks of the libraries. */
struct MemFile {
    Bytes data;
    size_t pos = 0;

    size_t Read(void* dst, size_t n)
    {
        n = std::min(n, data.size() - std::min(pos, data.size()));
        std::memcpy(dst, data.data() + pos, n);
        pos += n;
        return n;
    }

    size_t Write(const void* src, size_t n)
    {
        if (pos + n > data.size()) {
            data.resize(pos + n);
        }
        std::memcpy(data.data() + pos, src, n);
        pos += n;
        return n;
    }

    bool Seek(long long offset, int whence)
    {
        long long base = whence == SEEK_SET ? 0 : whence == SEEK_CUR ? (long long)pos : (long long)data.size();
        long long p = base + offset;
        if (p < 0) {
            return false;
        }
        pos = size_t(p);
        return true;
    }
};

// --- libsndfile (mod-pcm) -----------------------------------------------------

sf_count_t SfLength(void* f) { return ((MemFile*)f)->data.size(); }
sf_count_t SfSeek(sf_count_t offset, int whence, void* f)
{
    ((MemFile*)f)->Seek(offset, whence);
    return ((MemFile*)f)->pos;
}

sf_count_t SfRead(void* ptr, sf_count_t count, void* f) { return ((MemFile*)f)->Read(ptr, count); }
sf_count_t SfWrite(const void* ptr, sf_count_t count, void* f) { return ((MemFile*)f)->Write(ptr, count); }
sf_count_t SfTell(void* f) { return ((MemFile*)f)->pos; }

SF_VIRTUAL_IO kSfIo { SfLength, SfSeek, SfRead, SfWrite, SfTell };

std::string SfFormatName(int format, int command)
{
    SF_FORMAT_INFO info {};
    info.format = format;
    sf_command(nullptr, command, &info, sizeof(info));
    return info.name ? info.name : "";
}

std::string SfExtension(int format)
{
    SF_FORMAT_INFO info {};
    info.format = format & SF_FORMAT_TYPEMASK;
    sf_command(nullptr, SFC_GET_FORMAT_INFO, &info, sizeof(info));
    return info.extension ? info.extension : "";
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

Bytes EncodeSndfile(const Channels& input, double rate, int format)
{
    Channels ch = input;
    const int sub = format & SF_FORMAT_SUBMASK;
    if (sub == SF_FORMAT_PCM_16 || sub == SF_FORMAT_PCM_S8 || sub == SF_FORMAT_PCM_U8) {
        Dither(ch, sub == SF_FORMAT_PCM_16 ? 16 : 8);
    }
    SF_INFO info {};
    info.channels = int(ch.size());
    info.samplerate = int(std::lround(rate));
    info.format = format;
    if (!sf_format_check(&info)) {
        throw std::runtime_error("This combination of format, encoding, channels and rate is not possible.");
    }
    MemFile file;
    SNDFILE* sf = sf_open_virtual(&kSfIo, SFM_WRITE, &info, &file);
    if (!sf) {
        throw std::runtime_error(std::string("libsndfile: ") + sf_strerror(nullptr));
    }
    sf_command(sf, SFC_SET_CLIPPING, nullptr, SF_TRUE);
    sf_command(sf, SFC_SET_NORM_FLOAT, nullptr, SF_TRUE);
    const auto interleaved = Interleave(ch);
    const sf_count_t written = sf_writef_float(sf, interleaved.data(), Frames(ch));
    const std::string error = sf_strerror(sf);
    sf_close(sf);
    if (written != sf_count_t(Frames(ch))) {
        throw std::runtime_error("libsndfile: " + error);
    }
    return file.data;
}

val DecodeSndfile(const Bytes& bytes)
{
    MemFile file { bytes };
    SF_INFO info {};
    SNDFILE* sf = sf_open_virtual(&kSfIo, SFM_READ, &info, &file);
    if (!sf) {
        throw std::runtime_error(std::string("libsndfile: ") + sf_strerror(nullptr));
    }
    sf_command(sf, SFC_SET_SCALE_INT_FLOAT_WRITE, nullptr, SF_TRUE);
    std::vector<float> data;
    std::vector<float> block(size_t(4096) * info.channels);
    for (;;) {
        sf_count_t n = sf_readf_float(sf, block.data(), 4096);
        if (n <= 0) {
            break;
        }
        data.insert(data.end(), block.begin(), block.begin() + n * info.channels);
    }
    sf_close(sf);
    const std::string desc = SfFormatName(info.format & SF_FORMAT_TYPEMASK, SFC_GET_FORMAT_INFO) + ", "
                             + SfFormatName(info.format & SF_FORMAT_SUBMASK, SFC_GET_FORMAT_INFO);
    return Decoded(Deinterleave(data, info.channels), info.samplerate, desc);
}

// --- MP3: LAME (mod-mp3) --------------------------------------------------------

// ExportMP3.cpp: PRESET_* and the presets of LAME they map to.
Bytes EncodeMp3(const Channels& ch, double rate, const val& o)
{
    if (ch.size() > 2) {
        throw std::runtime_error("MP3 holds at most two channels.");
    }
    const std::string mode = Str(o, "mode", "SET");
    lame_global_flags* gf = lame_init();
    if (!gf) {
        throw std::runtime_error("LAME could not start.");
    }
    lame_set_error_protection(gf, 0);
    lame_set_num_channels(gf, int(ch.size()));
    lame_set_in_samplerate(gf, int(std::lround(rate)));
    lame_set_out_samplerate(gf, int(std::lround(rate)));
    lame_set_disable_reservoir(gf, 0);
    lame_set_bWriteVbrTag(gf, 1);
    if (mode == "SET") {
        const int q = int(Num(o, "quality", 2));
        const int preset = q == 0 ? INSANE : q == 1 ? EXTREME_FAST : q == 2 ? STANDARD_FAST : 1007 /* MEDIUM_FAST */;
        lame_set_preset(gf, preset);
    } else if (mode == "VBR") {
        lame_set_VBR(gf, vbr_mtrh);
        lame_set_VBR_q(gf, int(Num(o, "quality", 2)));
    } else if (mode == "ABR") {
        lame_set_preset(gf, int(Num(o, "bitrate", 192)));
    } else {
        lame_set_VBR(gf, vbr_off);
        lame_set_brate(gf, int(Num(o, "bitrate", 192)));
    }
    lame_set_mode(gf, ch.size() == 1 ? MPEG_mode(MONO) : MPEG_mode(JOINT_STEREO));
    if (lame_init_params(gf) < 0) {
        lame_close(gf);
        throw std::runtime_error("LAME does not accept these settings (rate or bit rate).");
    }
    Bytes out;
    const size_t n = Frames(ch);
    constexpr size_t chunk = 8192;
    std::vector<unsigned char> buffer(chunk * 5 / 4 + 7200);
    std::vector<float> left(chunk), right(chunk);
    for (size_t pos = 0; pos < n; pos += chunk) {
        const size_t len = std::min(chunk, n - pos);
        for (size_t i = 0; i < len; ++i) {
            left[i] = Clip(ch[0][pos + i]);
            right[i] = Clip(ch[ch.size() > 1 ? 1 : 0][pos + i]);
        }
        const int bytes = lame_encode_buffer_ieee_float(gf, left.data(), right.data(), int(len), buffer.data(), int(buffer.size()));
        if (bytes < 0) {
            lame_close(gf);
            throw std::runtime_error("LAME failed to encode.");
        }
        out.insert(out.end(), buffer.begin(), buffer.begin() + bytes);
    }
    const int bytes = lame_encode_flush(gf, buffer.data(), int(buffer.size()));
    if (bytes > 0) {
        out.insert(out.end(), buffer.begin(), buffer.begin() + bytes);
    }
    // The Xing/LAME tag, with the length and seek table, over the first frame.
    unsigned char tag[2880];
    const size_t tagLen = lame_get_lametag_frame(gf, tag, sizeof(tag));
    if (tagLen > 0 && tagLen <= out.size()) {
        std::memcpy(out.data(), tag, tagLen);
    }
    lame_close(gf);
    return out;
}

// --- MP3, MP2, MP1: mpg123 (mod-mpg123) -------------------------------------------

val DecodeMpg123(const Bytes& bytes)
{
    mpg123_init();
    int err = 0;
    mpg123_handle* h = mpg123_new(nullptr, &err);
    if (!h) {
        throw std::runtime_error("mpg123 could not start.");
    }
    mpg123_param(h, MPG123_FLAGS, MPG123_GAPLESS | MPG123_FORCE_FLOAT, 0.0);
    mpg123_format_none(h);
    const long* rates = nullptr;
    size_t nrates = 0;
    mpg123_rates(&rates, &nrates);
    for (size_t i = 0; i < nrates; ++i) {
        mpg123_format(h, rates[i], MPG123_MONO | MPG123_STEREO, MPG123_ENC_FLOAT_32);
    }
    if (mpg123_open_feed(h) != MPG123_OK || mpg123_feed(h, bytes.data(), bytes.size()) != MPG123_OK) {
        mpg123_delete(h);
        throw std::runtime_error("mpg123 could not read the file.");
    }
    long rate = 0;
    int channels = 0, encoding = 0;
    std::vector<float> data;
    std::vector<unsigned char> buffer(1 << 16);
    for (;;) {
        size_t done = 0;
        int r = mpg123_read(h, buffer.data(), buffer.size(), &done);
        if (r == MPG123_NEW_FORMAT) {
            mpg123_getformat(h, &rate, &channels, &encoding);
            continue;
        }
        if (done) {
            const float* f = reinterpret_cast<const float*>(buffer.data());
            data.insert(data.end(), f, f + done / sizeof(float));
        }
        if (r == MPG123_NEED_MORE || r == MPG123_DONE) {
            break;
        }
        if (r != MPG123_OK) {
            std::string message = mpg123_strerror(h);
            mpg123_delete(h);
            if (data.empty()) {
                throw std::runtime_error("mpg123: " + message);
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
    mpg123_delete(h);
    if (!channels) {
        throw std::runtime_error("mpg123 found no MPEG audio in the file.");
    }
    return Decoded(Deinterleave(data, channels), rate, desc);
}

// --- Ogg Vorbis (mod-ogg) ---------------------------------------------------------

Bytes EncodeVorbis(const Channels& ch, double rate, const val& o)
{
    const float quality = float(Num(o, "quality", 6)) / 10.f;
    vorbis_info info;
    vorbis_info_init(&info);
    if (vorbis_encode_init_vbr(&info, int(ch.size()), int(rate + 0.5), quality)) {
        vorbis_info_clear(&info);
        throw std::runtime_error("Unable to export - rate or quality problem");
    }
    vorbis_comment comment;
    vorbis_comment_init(&comment);
    vorbis_comment_add_tag(&comment, "ENCODER", "Audacity Web");
    vorbis_dsp_state dsp;
    vorbis_block block;
    vorbis_analysis_init(&dsp, &info);
    vorbis_block_init(&dsp, &block);
    ogg_stream_state stream;
    ogg_stream_init(&stream, int(std::time(nullptr)));

    Bytes out;
    ogg_page page;
    auto writePage = [&](const ogg_page& p) {
        out.insert(out.end(), p.header, p.header + p.header_len);
        out.insert(out.end(), p.body, p.body + p.body_len);
    };
    ogg_packet header, headerComment, headerCode;
    vorbis_analysis_headerout(&dsp, &comment, &header, &headerComment, &headerCode);
    ogg_stream_packetin(&stream, &header);
    ogg_stream_packetin(&stream, &headerComment);
    ogg_stream_packetin(&stream, &headerCode);
    while (ogg_stream_flush(&stream, &page)) {
        writePage(page);
    }

    const size_t n = Frames(ch);
    constexpr size_t chunk = 4096;
    bool eos = false;
    for (size_t pos = 0; !eos;) {
        const size_t len = std::min(chunk, n - pos);
        if (len == 0) {
            vorbis_analysis_wrote(&dsp, 0);
        } else {
            float** buffer = vorbis_analysis_buffer(&dsp, int(len));
            for (size_t c = 0; c < ch.size(); ++c) {
                for (size_t i = 0; i < len; ++i) {
                    buffer[c][i] = Clip(ch[c][pos + i]);
                }
            }
            vorbis_analysis_wrote(&dsp, int(len));
            pos += len;
        }
        while (vorbis_analysis_blockout(&dsp, &block) == 1) {
            vorbis_analysis(&block, nullptr);
            vorbis_bitrate_addblock(&block);
            ogg_packet packet;
            while (vorbis_bitrate_flushpacket(&dsp, &packet)) {
                ogg_stream_packetin(&stream, &packet);
                while (!eos && ogg_stream_pageout(&stream, &page)) {
                    writePage(page);
                    eos = ogg_page_eos(&page);
                }
            }
        }
        if (len == 0) {
            while (!eos && ogg_stream_flush(&stream, &page)) {
                writePage(page);
                eos = ogg_page_eos(&page);
            }
            eos = true;
        }
    }
    ogg_stream_clear(&stream);
    vorbis_block_clear(&block);
    vorbis_dsp_clear(&dsp);
    vorbis_comment_clear(&comment);
    vorbis_info_clear(&info);
    return out;
}

size_t OvRead(void* ptr, size_t size, size_t n, void* f) { return ((MemFile*)f)->Read(ptr, size * n) / (size ? size : 1); }
int OvSeek(void* f, ogg_int64_t offset, int whence) { return ((MemFile*)f)->Seek(offset, whence) ? 0 : -1; }
long OvTell(void* f) { return long(((MemFile*)f)->pos); }

val DecodeVorbis(const Bytes& bytes)
{
    MemFile file { bytes };
    OggVorbis_File vf;
    ov_callbacks callbacks { OvRead, OvSeek, nullptr, OvTell };
    if (ov_open_callbacks(&file, &vf, nullptr, 0, callbacks) < 0) {
        throw std::runtime_error("This is not an Ogg Vorbis file.");
    }
    const vorbis_info* info = ov_info(&vf, -1);
    const int nc = info->channels;
    const double rate = info->rate;
    Channels ch(nc);
    int section = 0;
    for (;;) {
        float** pcm = nullptr;
        long n = ov_read_float(&vf, &pcm, 4096, &section);
        if (n <= 0) {
            break;
        }
        const vorbis_info* vi = ov_info(&vf, section);
        for (int c = 0; c < nc && c < vi->channels; ++c) {
            ch[c].insert(ch[c].end(), pcm[c], pcm[c] + n);
        }
    }
    ov_clear(&vf);
    return Decoded(ch, rate, "Ogg Vorbis");
}

// --- FLAC (mod-flac) ----------------------------------------------------------------

// ExportFLAC.cpp: the levels of the flac command line.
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

FLAC__StreamEncoderWriteStatus FlacWrite(const FLAC__StreamEncoder*, const FLAC__byte buffer[], size_t bytes, uint32_t, uint32_t, void* f)
{
    ((MemFile*)f)->Write(buffer, bytes);
    return FLAC__STREAM_ENCODER_WRITE_STATUS_OK;
}

FLAC__StreamEncoderSeekStatus FlacSeek(const FLAC__StreamEncoder*, FLAC__uint64 offset, void* f)
{
    return ((MemFile*)f)->Seek(offset, SEEK_SET) ? FLAC__STREAM_ENCODER_SEEK_STATUS_OK : FLAC__STREAM_ENCODER_SEEK_STATUS_ERROR;
}

FLAC__StreamEncoderTellStatus FlacTell(const FLAC__StreamEncoder*, FLAC__uint64* offset, void* f)
{
    *offset = ((MemFile*)f)->pos;
    return FLAC__STREAM_ENCODER_TELL_STATUS_OK;
}

Bytes EncodeFlac(const Channels& input, double rate, const val& o)
{
    const int bits = Str(o, "bitDepth", "16") == "24" ? 24 : 16;
    int level = int(Num(o, "level", 5));
    if (level < 0 || level > 8) {
        level = 5;
    }
    Channels ch = input;
    if (bits == 16) {
        Dither(ch, 16);
    }
    const auto& L = kFlacLevels[level];
    FLAC__StreamEncoder* enc = FLAC__stream_encoder_new();
    bool ok = FLAC__stream_encoder_set_channels(enc, unsigned(ch.size()))
              && FLAC__stream_encoder_set_sample_rate(enc, unsigned(std::lround(rate)))
              && FLAC__stream_encoder_set_bits_per_sample(enc, bits)
              && FLAC__stream_encoder_set_do_exhaustive_model_search(enc, L.exhaustive)
              && FLAC__stream_encoder_set_do_escape_coding(enc, L.escape)
              && FLAC__stream_encoder_set_do_mid_side_stereo(enc, ch.size() == 2 && L.midSide)
              && FLAC__stream_encoder_set_loose_mid_side_stereo(enc, ch.size() == 2 && L.looseMidSide)
              && FLAC__stream_encoder_set_qlp_coeff_precision(enc, L.qlp)
              && FLAC__stream_encoder_set_min_residual_partition_order(enc, L.minPartition)
              && FLAC__stream_encoder_set_max_residual_partition_order(enc, L.maxPartition)
              && FLAC__stream_encoder_set_rice_parameter_search_dist(enc, L.riceDist)
              && FLAC__stream_encoder_set_max_lpc_order(enc, L.maxLpc)
              && FLAC__stream_encoder_set_total_samples_estimate(enc, Frames(ch));
    MemFile file;
    if (!ok || FLAC__stream_encoder_init_stream(enc, FlacWrite, FlacSeek, FlacTell, nullptr, &file)
        != FLAC__STREAM_ENCODER_INIT_STATUS_OK) {
        FLAC__stream_encoder_delete(enc);
        throw std::runtime_error("FLAC does not accept these settings (rate or channels).");
    }
    const size_t n = Frames(ch), nc = ch.size();
    const double scale = bits == 16 ? 32767.0 : 8388607.0;
    const FLAC__int32 lo = bits == 16 ? -32768 : -8388608, hi = bits == 16 ? 32767 : 8388607;
    constexpr size_t chunk = 4096;
    std::vector<FLAC__int32> buffer(chunk * nc);
    for (size_t pos = 0; pos < n; pos += chunk) {
        const size_t len = std::min(chunk, n - pos);
        for (size_t i = 0; i < len; ++i) {
            for (size_t c = 0; c < nc; ++c) {
                buffer[i * nc + c] = std::clamp<FLAC__int32>(FLAC__int32(std::lround(ch[c][pos + i] * scale)), lo, hi);
            }
        }
        if (!FLAC__stream_encoder_process_interleaved(enc, buffer.data(), unsigned(len))) {
            FLAC__stream_encoder_delete(enc);
            throw std::runtime_error("FLAC failed to encode.");
        }
    }
    FLAC__stream_encoder_finish(enc);
    FLAC__stream_encoder_delete(enc);
    return file.data;
}

struct FlacDecoding {
    MemFile file;
    Channels ch;
    double rate = 0;
    unsigned bits = 16;
};

FLAC__StreamDecoderReadStatus FlacDRead(const FLAC__StreamDecoder*, FLAC__byte buffer[], size_t* bytes, void* d)
{
    auto& f = ((FlacDecoding*)d)->file;
    *bytes = f.Read(buffer, *bytes);
    return *bytes ? FLAC__STREAM_DECODER_READ_STATUS_CONTINUE : FLAC__STREAM_DECODER_READ_STATUS_END_OF_STREAM;
}

FLAC__StreamDecoderSeekStatus FlacDSeek(const FLAC__StreamDecoder*, FLAC__uint64 offset, void* d)
{
    return ((FlacDecoding*)d)->file.Seek(offset, SEEK_SET) ? FLAC__STREAM_DECODER_SEEK_STATUS_OK : FLAC__STREAM_DECODER_SEEK_STATUS_ERROR;
}

FLAC__StreamDecoderTellStatus FlacDTell(const FLAC__StreamDecoder*, FLAC__uint64* offset, void* d)
{
    *offset = ((FlacDecoding*)d)->file.pos;
    return FLAC__STREAM_DECODER_TELL_STATUS_OK;
}

FLAC__StreamDecoderLengthStatus FlacDLength(const FLAC__StreamDecoder*, FLAC__uint64* length, void* d)
{
    *length = ((FlacDecoding*)d)->file.data.size();
    return FLAC__STREAM_DECODER_LENGTH_STATUS_OK;
}

FLAC__bool FlacDEof(const FLAC__StreamDecoder*, void* d)
{
    auto& f = ((FlacDecoding*)d)->file;
    return f.pos >= f.data.size();
}

FLAC__StreamDecoderWriteStatus FlacDWrite(const FLAC__StreamDecoder*, const FLAC__Frame* frame, const FLAC__int32* const buffer[], void* d)
{
    auto& dec = *(FlacDecoding*)d;
    const unsigned nc = frame->header.channels;
    if (dec.ch.size() < nc) {
        dec.ch.resize(nc);
    }
    const float scale = 1.f / float(1u << (frame->header.bits_per_sample - 1));
    for (unsigned c = 0; c < nc; ++c) {
        for (unsigned i = 0; i < frame->header.blocksize; ++i) {
            dec.ch[c].push_back(buffer[c][i] * scale);
        }
    }
    dec.rate = frame->header.sample_rate;
    dec.bits = frame->header.bits_per_sample;
    return FLAC__STREAM_DECODER_WRITE_STATUS_CONTINUE;
}

void FlacDError(const FLAC__StreamDecoder*, FLAC__StreamDecoderErrorStatus, void*) {}

val DecodeFlac(const Bytes& bytes, bool ogg)
{
    FlacDecoding dec { MemFile { bytes } };
    FLAC__StreamDecoder* d = FLAC__stream_decoder_new();
    auto init = ogg ? FLAC__stream_decoder_init_ogg_stream : FLAC__stream_decoder_init_stream;
    if (init(d, FlacDRead, FlacDSeek, FlacDTell, FlacDLength, FlacDEof, FlacDWrite, nullptr, FlacDError, &dec)
        != FLAC__STREAM_DECODER_INIT_STATUS_OK) {
        FLAC__stream_decoder_delete(d);
        throw std::runtime_error("libFLAC could not start.");
    }
    FLAC__stream_decoder_process_until_end_of_stream(d);
    FLAC__stream_decoder_delete(d);
    return Decoded(dec.ch, dec.rate, std::string(ogg ? "Ogg FLAC" : "FLAC") + ", " + std::to_string(dec.bits) + "-bit");
}

// --- Opus (mod-opus) -----------------------------------------------------------------

int OpeWrite(void* f, const unsigned char* ptr, opus_int32 len)
{
    ((MemFile*)f)->Write(ptr, len);
    return 0;
}

int OpeClose(void*) { return 0; }

// ExportOpus.cpp: bit rate, frame duration, VBR mode, application and cutoff; complexity 10.
Bytes EncodeOpus(const Channels& ch, double rate, const val& o)
{
    MemFile file;
    OpusEncCallbacks callbacks { OpeWrite, OpeClose };
    OggOpusComments* comments = ope_comments_create();
    ope_comments_add(comments, "ENCODER", "Audacity Web");
    int error = 0;
    const int family = ch.size() <= 2 ? 0 : 1;
    OggOpusEnc* enc = ope_encoder_create_callbacks(&callbacks, &file, comments, opus_int32(std::lround(rate)),
                                                   int(ch.size()), family, &error);
    ope_comments_destroy(comments);
    if (!enc) {
        throw std::runtime_error(std::string("Opus: ") + ope_strerror(error));
    }
    const int bitrate = int(Num(o, "bitrate", OPUS_AUTO));
    const int frame = int(Num(o, "frameDuration", 200)); // in tenths of ms, as Audacity
    const int vbr = int(Num(o, "vbrMode", 1));           // 0 CBR, 1 VBR, 2 constrained VBR
    const int application = int(Num(o, "application", OPUS_APPLICATION_AUDIO));
    const int cutoff = int(Num(o, "cutoff", OPUS_AUTO));
    const int frameSize = frame == 25 ? OPUS_FRAMESIZE_2_5_MS : frame == 50 ? OPUS_FRAMESIZE_5_MS
                          : frame == 100 ? OPUS_FRAMESIZE_10_MS : frame == 400 ? OPUS_FRAMESIZE_40_MS
                          : frame == 600 ? OPUS_FRAMESIZE_60_MS : OPUS_FRAMESIZE_20_MS;
    ope_encoder_ctl(enc, OPUS_SET_APPLICATION(application));
    ope_encoder_ctl(enc, OPUS_SET_BITRATE(bitrate));
    ope_encoder_ctl(enc, OPUS_SET_COMPLEXITY(10));
    ope_encoder_ctl(enc, OPUS_SET_BANDWIDTH(cutoff));
    ope_encoder_ctl(enc, OPUS_SET_VBR(vbr == 0 ? 0 : 1));
    ope_encoder_ctl(enc, OPUS_SET_VBR_CONSTRAINT(vbr == 2 ? 1 : 0));
    ope_encoder_ctl(enc, OPUS_SET_EXPERT_FRAME_DURATION(frameSize));
    const auto interleaved = Interleave(ch);
    error = ope_encoder_write_float(enc, interleaved.data(), int(Frames(ch)));
    if (error == OPE_OK) {
        error = ope_encoder_drain(enc);
    }
    ope_encoder_destroy(enc);
    if (error != OPE_OK) {
        throw std::runtime_error(std::string("Opus: ") + ope_strerror(error));
    }
    return file.data;
}

val DecodeOpus(const Bytes& bytes)
{
    int error = 0;
    OggOpusFile* of = op_open_memory(bytes.data(), bytes.size(), &error);
    if (!of) {
        throw std::runtime_error("This is not an Ogg Opus file.");
    }
    const int nc = op_channel_count(of, -1);
    std::vector<float> data;
    std::vector<float> buffer(size_t(5760) * std::max(nc, 2) * 2);
    for (;;) {
        int n = op_read_float(of, buffer.data(), int(buffer.size()), nullptr);
        if (n <= 0) {
            break;
        }
        data.insert(data.end(), buffer.begin(), buffer.begin() + size_t(n) * nc);
    }
    op_free(of);
    // Opus decodes at 48 kHz, whatever the rate of the input was.
    return Decoded(Deinterleave(data, nc), 48000, "Ogg Opus");
}

// --- MP2: twolame (mod-mp2) ------------------------------------------------------------

Bytes EncodeMp2(const Channels& ch, double rate, const val& o)
{
    if (ch.size() > 2) {
        throw std::runtime_error("MP2 holds at most two channels.");
    }
    twolame_options* opts = twolame_init();
    const bool mpeg1 = rate >= 32000;
    twolame_set_version(opts, mpeg1 ? TWOLAME_MPEG1 : TWOLAME_MPEG2);
    twolame_set_in_samplerate(opts, int(std::lround(rate)));
    twolame_set_out_samplerate(opts, int(std::lround(rate)));
    twolame_set_bitrate(opts, int(Num(o, "bitrate", mpeg1 ? 192 : 96)));
    twolame_set_num_channels(opts, int(ch.size()));
    twolame_set_mode(opts, ch.size() == 2 ? TWOLAME_STEREO : TWOLAME_MONO);
    if (twolame_init_params(opts) != 0) {
        twolame_close(&opts);
        throw std::runtime_error("twolame does not accept these settings (rate or bit rate).");
    }
    Bytes out;
    const size_t n = Frames(ch);
    constexpr size_t chunk = 1152 * 8;
    std::vector<unsigned char> buffer(16384 * 4);
    std::vector<float> left(chunk), right(chunk);
    for (size_t pos = 0; pos < n; pos += chunk) {
        const size_t len = std::min(chunk, n - pos);
        for (size_t i = 0; i < len; ++i) {
            left[i] = Clip(ch[0][pos + i]);
            right[i] = Clip(ch[ch.size() > 1 ? 1 : 0][pos + i]);
        }
        int bytes = twolame_encode_buffer_float32(opts, left.data(), right.data(), int(len), buffer.data(), int(buffer.size()));
        if (bytes < 0) {
            twolame_close(&opts);
            throw std::runtime_error("twolame failed to encode.");
        }
        out.insert(out.end(), buffer.begin(), buffer.begin() + bytes);
    }
    int bytes = twolame_encode_flush(opts, buffer.data(), int(buffer.size()));
    if (bytes > 0) {
        out.insert(out.end(), buffer.begin(), buffer.begin() + bytes);
    }
    twolame_close(&opts);
    return out;
}

// --- WavPack (mod-wavpack) ---------------------------------------------------------------

int WvBlockOut(void* f, void* data, int32_t bcount)
{
    ((MemFile*)f)->Write(data, bcount);
    return 1;
}

// ExportWavPack.cpp: quality, bit depth (32 is float), hybrid mode with a bit rate, correction file.
std::vector<Bytes> EncodeWavPack(const Channels& ch, double rate, const val& o)
{
    const int quality = int(Num(o, "quality", 1));
    const int bits = int(Num(o, "bitDepth", 16));
    const bool hybrid = Num(o, "hybrid", 0) != 0;
    const bool correction = hybrid && Num(o, "correction", 0) != 0;
    const double bitRate = Num(o, "bitRate", 40);
    MemFile main, wvc;
    WavpackContext* wpc = WavpackOpenFileOutput(WvBlockOut, &main, correction ? &wvc : nullptr);
    WavpackConfig config {};
    config.num_channels = int(ch.size());
    config.sample_rate = int(std::lround(rate));
    config.bits_per_sample = bits;
    config.bytes_per_sample = bits / 8;
    config.float_norm_exp = bits == 32 ? 127 : 0;
    config.channel_mask = ch.size() <= 2 ? 0x5 - int(ch.size()) : (ch.size() <= 18 ? (1U << ch.size()) - 1 : 0x3FFFF);
    if (quality == 0) {
        config.flags |= CONFIG_FAST_FLAG;
    } else if (quality == 2) {
        config.flags |= CONFIG_HIGH_FLAG;
    } else if (quality == 3) {
        config.flags |= CONFIG_HIGH_FLAG | CONFIG_VERY_HIGH_FLAG;
    }
    if (hybrid) {
        config.flags |= CONFIG_HYBRID_FLAG;
        config.bitrate = float(bitRate / 10.0);
        if (correction) {
            config.flags |= CONFIG_CREATE_WVC;
        }
    }
    if (!WavpackSetConfiguration64(wpc, &config, Frames(ch), nullptr) || !WavpackPackInit(wpc)) {
        std::string message = WavpackGetErrorMessage(wpc);
        WavpackCloseFile(wpc);
        throw std::runtime_error("WavPack: " + message);
    }
    Channels input = ch;
    if (bits == 16) {
        Dither(input, 16);
    }
    const size_t n = Frames(ch), nc = ch.size();
    constexpr size_t chunk = 4096;
    std::vector<int32_t> buffer(chunk * nc);
    const double scale = bits == 16 ? 32767.0 : 8388607.0;
    for (size_t pos = 0; pos < n; pos += chunk) {
        const size_t len = std::min(chunk, n - pos);
        for (size_t i = 0; i < len; ++i) {
            for (size_t c = 0; c < nc; ++c) {
                const float s = input[c][pos + i];
                if (bits == 32) {
                    float f = s;
                    std::memcpy(&buffer[i * nc + c], &f, 4);
                } else {
                    buffer[i * nc + c] = int32_t(std::clamp(std::lround(s * scale), long(-scale - 1), long(scale)));
                }
            }
        }
        if (!WavpackPackSamples(wpc, buffer.data(), uint32_t(len))) {
            std::string message = WavpackGetErrorMessage(wpc);
            WavpackCloseFile(wpc);
            throw std::runtime_error("WavPack: " + message);
        }
    }
    WavpackFlushSamples(wpc);
    WavpackCloseFile(wpc);
    std::vector<Bytes> files { main.data };
    if (correction) {
        files.push_back(wvc.data);
    }
    return files;
}

int32_t WvRead(void* f, void* data, int32_t bcount) { return int32_t(((MemFile*)f)->Read(data, bcount)); }
int64_t WvGetPos(void* f) { return ((MemFile*)f)->pos; }
int WvSetPosAbs(void* f, int64_t pos) { return ((MemFile*)f)->Seek(pos, SEEK_SET) ? 0 : -1; }
int WvSetPosRel(void* f, int64_t delta, int mode) { return ((MemFile*)f)->Seek(delta, mode) ? 0 : -1; }
int WvPushBack(void* f, int c)
{
    auto& m = *(MemFile*)f;
    if (m.pos == 0) {
        return EOF;
    }
    m.data[--m.pos] = (unsigned char)c;
    return c;
}

int64_t WvLength(void* f) { return ((MemFile*)f)->data.size(); }
int WvCanSeek(void*) { return 1; }
int WvTruncate(void*) { return 0; }
int WvClose(void*) { return 0; }

val DecodeWavPack(const Bytes& bytes)
{
    MemFile file { bytes };
    WavpackStreamReader64 reader { WvRead, nullptr, WvGetPos, WvSetPosAbs, WvSetPosRel, WvPushBack,
                                   WvLength, WvCanSeek, WvTruncate, WvClose };
    char error[80] = {};
    WavpackContext* wpc = WavpackOpenFileInputEx64(&reader, &file, nullptr, error, OPEN_NORMALIZE, 0);
    if (!wpc) {
        throw std::runtime_error(std::string("WavPack: ") + error);
    }
    const int nc = WavpackGetNumChannels(wpc);
    const int bytesPerSample = WavpackGetBytesPerSample(wpc);
    const bool isFloat = WavpackGetMode(wpc) & MODE_FLOAT;
    const double rate = WavpackGetSampleRate(wpc);
    const float scale = 1.f / float(1u << (bytesPerSample * 8 - 1));
    Channels ch(nc);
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
                ch[c].push_back(s);
            }
        }
    }
    const std::string desc = "WavPack, " + std::string(isFloat ? "32-bit float" : std::to_string(WavpackGetBitsPerSample(wpc)) + "-bit");
    WavpackCloseFile(wpc);
    return Decoded(ch, rate, desc);
}

// --- Entry points ------------------------------------------------------------------

val Encode(const std::string& format, const val& options, const val& channels, double rate)
{
    const auto ch = ReadChannels(channels);
    std::vector<Bytes> files;
    if (format == "sndfile") {
        files.push_back(EncodeSndfile(ch, rate, int(Num(options, "format", SF_FORMAT_WAV | SF_FORMAT_PCM_16))));
    } else if (format == "mp3") {
        files.push_back(EncodeMp3(ch, rate, options));
    } else if (format == "ogg") {
        files.push_back(EncodeVorbis(ch, rate, options));
    } else if (format == "flac") {
        files.push_back(EncodeFlac(ch, rate, options));
    } else if (format == "opus") {
        files.push_back(EncodeOpus(ch, rate, options));
    } else if (format == "mp2") {
        files.push_back(EncodeMp2(ch, rate, options));
    } else if (format == "wavpack") {
        files = EncodeWavPack(ch, rate, options);
    } else {
        throw std::runtime_error("Unknown format: " + format);
    }
    auto result = val::array();
    for (const auto& f : files) {
        result.call<void>("push", ToUint8Array(f));
    }
    return result;
}

val Decode(const std::string& decoder, const val& bytes)
{
    const auto data = ReadBytes(bytes);
    if (decoder == "sndfile") {
        return DecodeSndfile(data);
    } else if (decoder == "mpg123") {
        return DecodeMpg123(data);
    } else if (decoder == "vorbis") {
        return DecodeVorbis(data);
    } else if (decoder == "flac") {
        return DecodeFlac(data, false);
    } else if (decoder == "oggflac") {
        return DecodeFlac(data, true);
    } else if (decoder == "opus") {
        return DecodeOpus(data);
    } else if (decoder == "wavpack") {
        return DecodeWavPack(data);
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
    emscripten::function("encode", &Encode);
    emscripten::function("decode", &Decode);
    emscripten::function("sndfileFormats", &SndfileFormats);
    emscripten::function("versions", &Versions);
}
