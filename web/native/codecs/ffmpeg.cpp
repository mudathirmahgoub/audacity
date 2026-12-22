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
 *   Module.decode(Blob | Uint8Array, name) -> { channels, sampleRate, info }  (read on demand)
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

#include "stream.h"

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

int SourceRead(void* opaque, uint8_t* buf, int size)
{
    const size_t n = ((Source*)opaque)->Read(buf, size_t(size));
    return n ? int(n) : AVERROR_EOF;
}

int64_t SourceSeek(void* opaque, int64_t offset, int whence)
{
    auto& s = *(Source*)opaque;
    if (whence & AVSEEK_SIZE) {
        return s.size();
    }
    return s.Seek(offset, whence & ~AVSEEK_FORCE) ? s.pos : -1;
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

Io MakeIo(void* opaque, bool write)
{
    constexpr int size = 1 << 16;
    auto* buffer = (uint8_t*)av_malloc(size);
    AVIOContext* io = write ? avio_alloc_context(buffer, size, 1, opaque, nullptr, MemWrite, MemSeek)
                            : avio_alloc_context(buffer, size, 0, opaque, SourceRead, nullptr, SourceSeek);
    if (!io) {
        av_free(buffer);
        throw std::runtime_error("FFmpeg: out of memory");
    }
    return Io(io);
}

// --- Import (ImportFFmpeg) --------------------------------------------------------------

void Quiet() { av_log_set_level(AV_LOG_ERROR); }

val Decode(const val& blob, const std::string& name)
{
    Quiet();
    Source file(blob);
    Io io;
    auto open = [&](const AVInputFormat* forced) {
        // A new reader for each attempt: one that probed keeps bytes in its buffer.
        file.pos = 0;
        io = MakeIo(&file, false);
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
    // Streamed into JS, as interleaved floats.
    Output out(nc, 0);
    std::vector<float> scratch;
    AVPacket* pkt = av_packet_alloc();
    AVFrame* frame = av_frame_alloc();
    auto receive = [&]() {
        while (avcodec_receive_frame(ctx, frame) == 0) {
            if (!swr) {
                // As the first frame says: a stream may say otherwise than its frames.
                Check(swr_alloc_set_opts2(&swr, &layout, AV_SAMPLE_FMT_FLT, rate, &frame->ch_layout,
                                          AVSampleFormat(frame->format), frame->sample_rate, 0, nullptr),
                      "resampler");
                Check(swr_init(swr), "resampler");
            }
            const int room = swr_get_out_samples(swr, frame->nb_samples);
            scratch.resize(size_t(std::max(room, 0)) * nc);
            uint8_t* dst[1] = { (uint8_t*)scratch.data() };
            const int got = swr_convert(swr, dst, room, (const uint8_t**)frame->extended_data, frame->nb_samples);
            if (got > 0) {
                out.WriteInterleaved(scratch.data(), size_t(got));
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

    if (out.frames() == 0) {
        throw std::runtime_error("FFmpeg decoded no audio from this file.");
    }
    auto result = val::object();
    result.set("channels", out.Finish());
    result.set("sampleRate", rate);
    result.set("info", std::string(fmt->iformat->long_name ? fmt->iformat->long_name : fmt->iformat->name) + ", "
                       + (codec->long_name ? codec->long_name : codec->name) + " (FFmpeg)");
    return result;
}

// --- Export (ExportFFmpeg) ----------------------------------------------------------------

/**
 * An export, as ExportFFmpeg makes it, written slice by slice (so that a long
 * recording is never copied whole into WebAssembly), then finished.
 *
 *   const s = new Module.Session('m4a', { quality: 256 }, 2, 44100);
 *   s.write([left, right]); ...
 *   const file = s.finish();   // Uint8Array
 */
class Session
{
public:
    Session(const std::string& format, const val& options, int nc, double sampleRate)
        : mChannels(nc)
        , mRate(int(std::lround(sampleRate)))
        , mFmt(nullptr, avformat_free_context)
        , mCtx(nullptr, [](AVCodecContext* c) { avcodec_free_context(&c); })
    {
        Quiet();
        if (nc <= 0) {
            throw std::runtime_error("There is no audio to export.");
        }
        const char* muxer = nullptr;
        const char* encoder = nullptr;
        int64_t bitRate = 0;
        if (format == "m4a") {
            muxer = "ipod";
            encoder = "aac";
            // ExportFFmpeg: 98 to 160 kbps per channel.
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
            if (nc != 1 || mRate != 8000) {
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

        mCodec = avcodec_find_encoder_by_name(encoder);
        if (!mCodec) {
            throw std::runtime_error(std::string("FFmpeg has no encoder ") + encoder);
        }
        mIo = MakeIo(&mFile, true);
        AVFormatContext* fmt = nullptr;
        Check(avformat_alloc_output_context2(&fmt, nullptr, muxer, nullptr), "muxer");
        mFmt.reset(fmt);
        fmt->pb = mIo.get();
        fmt->flags |= AVFMT_FLAG_CUSTOM_IO;
        fmt->url = av_strdup(("audio." + format).c_str());
        av_dict_set(&fmt->metadata, "encoder", "Audacity Web", 0);
        mStream = avformat_new_stream(fmt, nullptr);
        mCtx.reset(avcodec_alloc_context3(mCodec));
        AVCodecContext* ctx = mCtx.get();
        ctx->sample_rate = mRate;
        av_channel_layout_default(&ctx->ch_layout, nc);
        ctx->bit_rate = bitRate;
        ctx->time_base = AVRational { 1, mRate };
        // The first sample format of the encoder, as ExportFFmpeg does.
        const AVSampleFormat* fmts = nullptr;
        avcodec_get_supported_config(ctx, mCodec, AV_CODEC_CONFIG_SAMPLE_FORMAT, 0, (const void**)&fmts, nullptr);
        ctx->sample_fmt = fmts ? fmts[0] : AV_SAMPLE_FMT_FLTP;
        if (format == "m4a") {
            ctx->profile = AV_PROFILE_AAC_LOW;
            ctx->cutoff = 0;
        }
        if (fmt->oformat->flags & AVFMT_GLOBALHEADER) {
            ctx->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
        }
        const int r = avcodec_open2(ctx, mCodec, nullptr);
        if (r < 0) {
            throw std::runtime_error("FFmpeg cannot encode with these settings (" + AvError(r) + "): check the rate and bit rate.");
        }
        Check(avcodec_parameters_from_context(mStream->codecpar, ctx), "parameters");
        mStream->time_base = ctx->time_base;
        Check(avformat_write_header(fmt, nullptr), "writing the header");

        AVChannelLayout layout;
        av_channel_layout_default(&layout, nc);
        Check(swr_alloc_set_opts2(&mSwr, &ctx->ch_layout, ctx->sample_fmt, mRate, &layout, AV_SAMPLE_FMT_FLTP, mRate, 0, nullptr), "resampler");
        Check(swr_init(mSwr), "resampler");
        mFrameSize = ctx->frame_size > 0 ? ctx->frame_size : 1024;
        mSmallLast = mCodec->capabilities & (AV_CODEC_CAP_SMALL_LAST_FRAME | AV_CODEC_CAP_VARIABLE_FRAME_SIZE);
        mFrame = av_frame_alloc();
        mPkt = av_packet_alloc();
        mPending.assign(nc, {});
    }

    ~Session()
    {
        av_frame_free(&mFrame);
        av_packet_free(&mPkt);
        swr_free(&mSwr);
    }

    /** A slice of the audio: one Float32Array per channel. */
    void write(const val& channels)
    {
        const Input in(channels);
        if (in.channels() != mChannels) {
            throw std::runtime_error("The slice has another number of channels.");
        }
        // Appended, clipped, to what is left of the last slice; then every whole frame encoded.
        for (int c = 0; c < mChannels; ++c) {
            auto& p = mPending[c];
            const size_t before = p.size();
            p.resize(before + in.frames());
            in.Read(c, 0, in.frames(), p.data() + before);
            for (size_t i = before; i < p.size(); ++i) {
                p[i] = std::min(1.f, std::max(-1.f, p[i]));
            }
        }
        size_t pos = 0;
        while (mPending[0].size() - pos >= size_t(mFrameSize)) {
            EncodeFrame(pos, mFrameSize, mFrameSize);
            pos += mFrameSize;
        }
        for (auto& p : mPending) {
            p.erase(p.begin(), p.begin() + pos);
        }
    }

    val finish()
    {
        const int left = int(mPending[0].size());
        if (left > 0) {
            // The last frame, padded with silence if the encoder needs whole frames.
            const int samples = mSmallLast ? left : mFrameSize;
            for (auto& p : mPending) {
                p.resize(samples, 0.f);
            }
            EncodeFrame(0, left, samples);
        }
        avcodec_send_frame(mCtx.get(), nullptr);
        Drain();
        Check(av_write_trailer(mFmt.get()), "writing the trailer");
        avio_flush(mIo.get());
        auto out = val::global("Uint8Array").new_(mFile.data.size());
        out.call<void>("set", val(emscripten::typed_memory_view(mFile.data.size(), mFile.data.data())));
        return out;
    }

private:
    void EncodeFrame(size_t pos, int len, int samples)
    {
        std::vector<const float*> in(mChannels);
        for (int c = 0; c < mChannels; ++c) {
            in[c] = mPending[c].data() + pos;
        }
        mFrame->nb_samples = samples;
        mFrame->format = mCtx->sample_fmt;
        av_channel_layout_copy(&mFrame->ch_layout, &mCtx->ch_layout);
        mFrame->sample_rate = mRate;
        Check(av_frame_get_buffer(mFrame, 0), "frame");
        swr_convert(mSwr, mFrame->extended_data, samples, (const uint8_t**)in.data(), samples);
        mFrame->pts = mPts;
        mPts += len;
        Check(avcodec_send_frame(mCtx.get(), mFrame), "encoding");
        av_frame_unref(mFrame);
        Drain();
    }

    void Drain()
    {
        while (avcodec_receive_packet(mCtx.get(), mPkt) == 0) {
            mPkt->stream_index = mStream->index;
            av_packet_rescale_ts(mPkt, mCtx->time_base, mStream->time_base);
            av_interleaved_write_frame(mFmt.get(), mPkt);
        }
    }

    int mChannels;
    int mRate;
    MemFile mFile;
    Io mIo;
    std::unique_ptr<AVFormatContext, void (*)(AVFormatContext*)> mFmt;
    std::unique_ptr<AVCodecContext, void (*)(AVCodecContext*)> mCtx;
    const AVCodec* mCodec = nullptr;
    AVStream* mStream = nullptr;
    SwrContext* mSwr = nullptr;
    AVFrame* mFrame = nullptr;
    AVPacket* mPkt = nullptr;
    int mFrameSize = 1024;
    bool mSmallLast = false;
    int64_t mPts = 0;
    std::vector<std::vector<float> > mPending;
};

/** All at once, for tests. */
val Encode(const std::string& format, const val& options, const val& input, double sampleRate)
{
    const Input in(input);
    if (!in.channels() || !in.frames()) {
        throw std::runtime_error("There is no audio to export.");
    }
    Session session(format, options, in.channels(), sampleRate);
    session.write(input);
    return session.finish();
}

std::string Version() { return std::string("FFmpeg ") + av_version_info(); }

} // namespace

EMSCRIPTEN_BINDINGS(audacity_ffmpeg) {
    emscripten::class_<Session>("Session")
        .constructor<std::string, val, int, double>()
        .function("write", &Session::write)
        .function("finish", &Session::finish);
    emscripten::function("decode", &Decode);
    emscripten::function("encode", &Encode);
    emscripten::function("version", &Version);
}
