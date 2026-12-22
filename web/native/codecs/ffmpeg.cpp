/*  SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * Audacity Web: FFmpeg, as Audacity's mod-ffmpeg uses it, in WebAssembly.
 *
 * Import: any file FFmpeg reads (M4A/AAC, WMA, AC3, AMR, ALAC, APE, DTS, MKA,
 * the audio of videos…), the best audio stream, decoded to float.
 * Export: Audacity's FFmpeg formats, with their options (ExportFFmpeg.cpp):
 *
 *   m4a   M4A (AAC), muxer ipod, quality 98–160 kbps per channel, AAC-LC
 *   ac3   AC3, bit rate 32–640 kbps, at 32, 44.1 or 48 kHz
 *   amr   AMR narrow band, 4.75–12.2 kbps, mono at 8 kHz (opencore-amr)
 *   wma   WMA version 2, bit rate 24–320 kbps, at 8–44.1 kHz
 *
 *   Module.decode(Uint8Array, name) -> { channels, sampleRate, info }
 *   Module.encode(format, options, [Float32Array...], sampleRate) -> Uint8Array
 */

#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <algorithm>
#include <cstring>
#include <memory>
#include <stdexcept>
#include <string>
#include <tuple>
#include <vector>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/audio_fifo.h>
#include <libavutil/channel_layout.h>
#include <libavutil/opt.h>
#include <libswresample/swresample.h>
}

using emscripten::val;
using Bytes = std::vector<uint8_t>;

namespace {

std::string AvError(int code)
{
    char buf[AV_ERROR_MAX_STRING_SIZE] = {};
    av_strerror(code, buf, sizeof(buf));
    return buf;
}

void Check(int code, const std::string& what)
{
    if (code < 0) {
        throw std::runtime_error("FFmpeg: " + what + ": " + AvError(code));
    }
}

double Num(const val& o, const char* key, double fallback)
{
    const auto v = o[key];
    if (v.isNumber()) {
        return v.as<double>();
    }
    if (v.isString()) {
        try {
            return std::stod(v.as<std::string>());
        } catch (...) {
        }
    }
    return fallback;
}

/** A file in memory, for FFmpeg's custom I/O. */
struct MemFile {
    Bytes data;
    int64_t pos = 0;
};

int MemRead(void* opaque, uint8_t* buf, int size)
{
    auto& f = *(MemFile*)opaque;
    const int64_t n = std::min<int64_t>(size, int64_t(f.data.size()) - f.pos);
    if (n <= 0) {
        return AVERROR_EOF;
    }
    std::memcpy(buf, f.data.data() + f.pos, n);
    f.pos += n;
    return int(n);
}

int MemWrite(void* opaque, const uint8_t* buf, int size)
{
    auto& f = *(MemFile*)opaque;
    if (f.pos + size > int64_t(f.data.size())) {
        f.data.resize(f.pos + size);
    }
    std::memcpy(f.data.data() + f.pos, buf, size);
    f.pos += size;
    return size;
}

int64_t MemSeek(void* opaque, int64_t offset, int whence)
{
    auto& f = *(MemFile*)opaque;
    if (whence & AVSEEK_SIZE) {
        return int64_t(f.data.size());
    }
    whence &= ~AVSEEK_FORCE;
    const int64_t base = whence == SEEK_SET ? 0 : whence == SEEK_CUR ? f.pos : int64_t(f.data.size());
    if (base + offset < 0) {
        return -1;
    }
    f.pos = base + offset;
    return f.pos;
}

struct IoDeleter {
    void operator()(AVIOContext* io) const
    {
        if (io) {
            av_freep(&io->buffer);
            avio_context_free(&io);
        }
    }
};

using Io = std::unique_ptr<AVIOContext, IoDeleter>;

Io MakeIo(MemFile& file, bool write)
{
    constexpr int size = 1 << 16;
    auto* buffer = (uint8_t*)av_malloc(size);
    AVIOContext* io = avio_alloc_context(buffer, size, write ? 1 : 0, &file, write ? nullptr : MemRead,
                                         write ? MemWrite : nullptr, MemSeek);
    if (!io) {
        av_free(buffer);
        throw std::runtime_error("FFmpeg: out of memory");
    }
    return Io(io);
}

// --- Import (ImportFFmpeg) --------------------------------------------------------------

void Quiet() { av_log_set_level(AV_LOG_ERROR); }

val Decode(const val& bytes, const std::string& name)
{
    Quiet();
    MemFile file { emscripten::convertJSArrayToNumberVector<uint8_t>(bytes) };
    Io io;
    auto open = [&](const AVInputFormat* forced) {
        // A new reader for each attempt: one that probed keeps bytes in its buffer.
        file.pos = 0;
        io = MakeIo(file, false);
        AVFormatContext* f = avformat_alloc_context();
        f->pb = io.get();
        f->flags |= AVFMT_FLAG_CUSTOM_IO;
        // The name is not opened (the I/O is custom); FFmpeg probes headerless formats by its extension.
        const int r = avformat_open_input(&f, name.c_str(), forced, nullptr);
        return std::make_pair(r < 0 ? nullptr : f, r);
    };
    auto [fmt, r] = open(nullptr);
    if (!fmt) {
        // Audacity lists names of FFmpeg formats as extensions (.s16be, .u8…): a format of that name.
        const auto dot = name.rfind('.');
        const AVInputFormat* named = dot == std::string::npos ? nullptr : av_find_input_format(name.substr(dot + 1).c_str());
        if (named) {
            std::tie(fmt, r) = open(named);
        }
    }
    if (!fmt) {
        throw std::runtime_error("FFmpeg cannot read this file: " + AvError(r));
    }
    std::unique_ptr<AVFormatContext, void (*)(AVFormatContext*)> fmtGuard(fmt, [](AVFormatContext* f) { avformat_close_input(&f); });
    avformat_find_stream_info(fmt, nullptr);
    const AVCodec* codec = nullptr;
    const int index = av_find_best_stream(fmt, AVMEDIA_TYPE_AUDIO, -1, -1, &codec, 0);
    if (index < 0 || !codec) {
        throw std::runtime_error(index == AVERROR_DECODER_NOT_FOUND ? "FFmpeg has no decoder for the audio of this file."
                                                                    : "This file has no audio stream.");
    }
    AVStream* stream = fmt->streams[index];
    AVCodecContext* ctx = avcodec_alloc_context3(codec);
    std::unique_ptr<AVCodecContext, void (*)(AVCodecContext*)> ctxGuard(ctx, [](AVCodecContext* c) { avcodec_free_context(&c); });
    Check(avcodec_parameters_to_context(ctx, stream->codecpar), "parameters");
    ctx->pkt_timebase = stream->time_base;
    Check(avcodec_open2(ctx, codec, nullptr), "opening the decoder");

    const int nc = ctx->ch_layout.nb_channels;
    const int rate = ctx->sample_rate;
    if (nc <= 0 || rate <= 0) {
        throw std::runtime_error("FFmpeg: the audio stream has no channels or rate.");
    }
    SwrContext* swr = nullptr;
    AVChannelLayout layout;
    av_channel_layout_default(&layout, nc);
    std::vector<std::vector<float> > ch(nc);
    AVPacket* pkt = av_packet_alloc();
    AVFrame* frame = av_frame_alloc();
    std::vector<float*> outPtrs(nc);
    auto receive = [&]() {
        while (avcodec_receive_frame(ctx, frame) == 0) {
            if (!swr) {
                // As the first frame says: a stream may say otherwise than its frames.
                Check(swr_alloc_set_opts2(&swr, &layout, AV_SAMPLE_FMT_FLTP, rate, &frame->ch_layout,
                                          AVSampleFormat(frame->format), frame->sample_rate, 0, nullptr),
                      "resampler");
                Check(swr_init(swr), "resampler");
            }
            const int out = swr_get_out_samples(swr, frame->nb_samples);
            for (int c = 0; c < nc; ++c) {
                ch[c].resize(ch[c].size() + out);
            }
            const size_t before = ch[0].size() - out;
            for (int c = 0; c < nc; ++c) {
                outPtrs[c] = ch[c].data() + before;
            }
            const int got = swr_convert(swr, (uint8_t**)outPtrs.data(), out, (const uint8_t**)frame->extended_data, frame->nb_samples);
            for (int c = 0; c < nc; ++c) {
                ch[c].resize(before + std::max(0, got));
            }
            av_frame_unref(frame);
        }
    };
    while (av_read_frame(fmt, pkt) >= 0) {
        if (pkt->stream_index == index) {
            if (avcodec_send_packet(ctx, pkt) >= 0) {
                receive();
            }
        }
        av_packet_unref(pkt);
    }
    avcodec_send_packet(ctx, nullptr);
    receive();
    av_packet_free(&pkt);
    av_frame_free(&frame);
    swr_free(&swr);

    if (ch[0].empty()) {
        throw std::runtime_error("FFmpeg decoded no audio from this file.");
    }
    auto channels = val::array();
    for (const auto& c : ch) {
        auto copy = val::global("Float32Array").new_(c.size());
        copy.call<void>("set", val(emscripten::typed_memory_view(c.size(), c.data())));
        channels.call<void>("push", copy);
    }
    auto result = val::object();
    result.set("channels", channels);
    result.set("sampleRate", rate);
    result.set("info", std::string(fmt->iformat->long_name ? fmt->iformat->long_name : fmt->iformat->name) + ", "
                       + (codec->long_name ? codec->long_name : codec->name) + " (FFmpeg)");
    return result;
}

// --- Export (ExportFFmpeg) ----------------------------------------------------------------

val Encode(const std::string& format, const val& options, const val& input, double sampleRate)
{
    std::vector<std::vector<float> > ch;
    for (unsigned c = 0; c < input["length"].as<unsigned>(); ++c) {
        ch.push_back(emscripten::convertJSArrayToNumberVector<float>(input[c]));
    }
    if (ch.empty() || ch[0].empty()) {
        throw std::runtime_error("There is no audio to export.");
    }
    Quiet();
    const int nc = int(ch.size());
    const int rate = int(std::lround(sampleRate));

    const char* muxer = nullptr;
    const char* encoder = nullptr;
    int64_t bitRate = 0;
    if (format == "m4a") {
        muxer = "ipod";
        encoder = "aac";
        const int q = std::clamp(int(Num(options, "quality", 256)), 98 * nc, 160 * nc);
        bitRate = int64_t(q) * 1000;
    } else if (format == "ac3") {
        muxer = "ac3";
        encoder = "ac3";
        bitRate = int64_t(Num(options, "bitrate", 160000));
    } else if (format == "amr") {
        muxer = "amr";
        encoder = "libopencore_amrnb";
        bitRate = int64_t(Num(options, "bitrate", 12200));
        if (nc != 1 || rate != 8000) {
            throw std::runtime_error("AMR narrow band is mono at 8000 Hz.");
        }
    } else if (format == "wma") {
        muxer = "asf";
        encoder = "wmav2";
        bitRate = int64_t(Num(options, "bitrate", 128000));
        if (nc > 2) {
            throw std::runtime_error("WMA holds at most two channels.");
        }
    } else {
        throw std::runtime_error("Unknown FFmpeg format: " + format);
    }

    const AVCodec* codec = avcodec_find_encoder_by_name(encoder);
    if (!codec) {
        throw std::runtime_error(std::string("FFmpeg has no encoder ") + encoder);
    }
    MemFile file;
    Io io = MakeIo(file, true);
    AVFormatContext* fmt = nullptr;
    Check(avformat_alloc_output_context2(&fmt, nullptr, muxer, nullptr), "muxer");
    std::unique_ptr<AVFormatContext, void (*)(AVFormatContext*)> fmtGuard(fmt, avformat_free_context);
    fmt->pb = io.get();
    fmt->flags |= AVFMT_FLAG_CUSTOM_IO;
    fmt->url = av_strdup(("audio." + format).c_str());
    av_dict_set(&fmt->metadata, "encoder", "Audacity Web", 0);
    AVStream* stream = avformat_new_stream(fmt, nullptr);
    AVCodecContext* ctx = avcodec_alloc_context3(codec);
    std::unique_ptr<AVCodecContext, void (*)(AVCodecContext*)> ctxGuard(ctx, [](AVCodecContext* c) { avcodec_free_context(&c); });
    ctx->sample_rate = rate;
    av_channel_layout_default(&ctx->ch_layout, nc);
    ctx->bit_rate = bitRate;
    ctx->time_base = AVRational { 1, rate };
    // The first sample format of the encoder, as ExportFFmpeg does.
    const AVSampleFormat* fmts = nullptr;
    avcodec_get_supported_config(ctx, codec, AV_CODEC_CONFIG_SAMPLE_FORMAT, 0, (const void**)&fmts, nullptr);
    ctx->sample_fmt = fmts ? fmts[0] : AV_SAMPLE_FMT_FLTP;
    if (format == "m4a") {
        ctx->profile = AV_PROFILE_AAC_LOW;
        ctx->cutoff = 0;
    }
    if (fmt->oformat->flags & AVFMT_GLOBALHEADER) {
        ctx->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
    }
    int r = avcodec_open2(ctx, codec, nullptr);
    if (r < 0) {
        throw std::runtime_error("FFmpeg cannot encode with these settings (" + AvError(r) + "): check the rate and bit rate.");
    }
    Check(avcodec_parameters_from_context(stream->codecpar, ctx), "parameters");
    stream->time_base = ctx->time_base;
    Check(avformat_write_header(fmt, nullptr), "writing the header");

    SwrContext* swr = nullptr;
    AVChannelLayout layout;
    av_channel_layout_default(&layout, nc);
    Check(swr_alloc_set_opts2(&swr, &ctx->ch_layout, ctx->sample_fmt, rate, &layout, AV_SAMPLE_FMT_FLTP, rate, 0, nullptr), "resampler");
    Check(swr_init(swr), "resampler");

    const int frameSize = ctx->frame_size > 0 ? ctx->frame_size : 1024;
    const bool smallLast = codec->capabilities & (AV_CODEC_CAP_SMALL_LAST_FRAME | AV_CODEC_CAP_VARIABLE_FRAME_SIZE);
    AVFrame* frame = av_frame_alloc();
    AVPacket* pkt = av_packet_alloc();
    auto drain = [&]() {
        while (avcodec_receive_packet(ctx, pkt) == 0) {
            pkt->stream_index = stream->index;
            av_packet_rescale_ts(pkt, ctx->time_base, stream->time_base);
            av_interleaved_write_frame(fmt, pkt);
        }
    };
    const size_t n = ch[0].size();
    std::vector<float> pad(frameSize, 0.f);
    std::vector<const float*> in(nc);
    int64_t pts = 0;
    for (size_t pos = 0; pos < n; pos += frameSize) {
        const int len = int(std::min<size_t>(frameSize, n - pos));
        const int samples = smallLast ? len : frameSize;
        std::vector<std::vector<float> > last;
        for (int c = 0; c < nc; ++c) {
            if (len < samples) {
                last.emplace_back(samples, 0.f);
                std::copy_n(ch[c].data() + pos, len, last.back().data());
                in[c] = last.back().data();
            } else {
                in[c] = ch[c].data() + pos;
            }
        }
        frame->nb_samples = samples;
        frame->format = ctx->sample_fmt;
        av_channel_layout_copy(&frame->ch_layout, &ctx->ch_layout);
        frame->sample_rate = rate;
        Check(av_frame_get_buffer(frame, 0), "frame");
        swr_convert(swr, frame->extended_data, samples, (const uint8_t**)in.data(), samples);
        frame->pts = pts;
        pts += samples;
        Check(avcodec_send_frame(ctx, frame), "encoding");
        av_frame_unref(frame);
        drain();
    }
    avcodec_send_frame(ctx, nullptr);
    drain();
    Check(av_write_trailer(fmt), "writing the trailer");
    av_frame_free(&frame);
    av_packet_free(&pkt);
    swr_free(&swr);
    avio_flush(io.get());

    auto out = val::global("Uint8Array").new_(file.data.size());
    out.call<void>("set", val(emscripten::typed_memory_view(file.data.size(), file.data.data())));
    return out;
}

std::string Version() { return std::string("FFmpeg ") + av_version_info(); }

} // namespace

EMSCRIPTEN_BINDINGS(audacity_ffmpeg) {
    emscripten::function("decode", &Decode);
    emscripten::function("encode", &Encode);
    emscripten::function("version", &Version);
}
