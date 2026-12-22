/*  SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * Streaming between JS and the codecs, so that a long recording is never held
 * whole in WebAssembly memory (which a phone cannot afford, and which never
 * shrinks once grown):
 *
 *   Source  reads a file on demand, from a JS Blob (a File, in the worker, with
 *           FileReaderSync) or a Uint8Array, through a cache of 1 MB.
 *   Output  writes decoded samples straight into JS Float32Arrays, one per
 *           channel, allocated once when the length is known.
 *   Input   reads blocks of the samples to encode from JS Float32Arrays.
 */
#pragma once

#include <emscripten.h>
#include <emscripten/val.h>

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <vector>

// Reads up to `n` bytes at `pos` of the source `handle` into `dst`; returns how many.
EM_JS(int, codecs_source_read, (int handle, double pos, uint8_t* dst, int n), {
    const src = Module.sources[handle];
    const end = Math.min(src.size ?? src.length, pos + n);
    if (end <= pos) return 0;
    let bytes;
    if (src instanceof Uint8Array) {
        bytes = src.subarray(pos, end);
    } else {
        bytes = new Uint8Array(new FileReaderSync().readAsArrayBuffer(src.slice(pos, end)));
    }
    HEAPU8.set(bytes, dst);
    return bytes.length;
});

EM_JS(int, codecs_source_open, (emscripten::EM_VAL blob), {
    Module.sources ??= [];
    const handle = Module.sources.length;
    Module.sources.push(Emval.toValue(blob));
    return handle;
});

EM_JS(double, codecs_source_size, (int handle), {
    const src = Module.sources[handle];
    return src.size ?? src.length;
});

EM_JS(void, codecs_source_close, (int handle), {
    Module.sources[handle] = null;
});

/** A file read on demand, with seeks, from a JS Blob or Uint8Array. */
class Source
{
public:
    explicit Source(const emscripten::val& blob)
        : mHandle(codecs_source_open(blob.as_handle()))
        , mSize(int64_t(codecs_source_size(mHandle)))
    {
    }

    ~Source() { codecs_source_close(mHandle); }
    Source(const Source&) = delete;

    int64_t size() const { return mSize; }
    int64_t pos = 0;

    size_t Read(void* dst, size_t n)
    {
        auto* out = static_cast<uint8_t*>(dst);
        size_t done = 0;
        while (done < n && pos < mSize) {
            if (pos < mCacheStart || pos >= mCacheStart + int64_t(mCache.size())) {
                Fill(pos);
                if (mCache.empty()) {
                    break;
                }
            }
            const size_t offset = size_t(pos - mCacheStart);
            const size_t len = std::min(n - done, mCache.size() - offset);
            std::memcpy(out + done, mCache.data() + offset, len);
            done += len;
            pos += int64_t(len);
        }
        return done;
    }

    bool Seek(int64_t offset, int whence)
    {
        const int64_t base = whence == SEEK_SET ? 0 : whence == SEEK_CUR ? pos : mSize;
        if (base + offset < 0) {
            return false;
        }
        pos = base + offset;
        return true;
    }

    /** The first bytes, to sniff the format. */
    std::vector<uint8_t> Head(size_t n)
    {
        const int64_t keep = pos;
        pos = 0;
        std::vector<uint8_t> head(n);
        head.resize(Read(head.data(), n));
        pos = keep;
        return head;
    }

private:
    void Fill(int64_t at)
    {
        constexpr size_t kCache = 1 << 20;
        mCache.resize(kCache);
        mCacheStart = at;
        mCache.resize(size_t(codecs_source_read(mHandle, double(at), mCache.data(), int(kCache))));
    }

    int mHandle;
    int64_t mSize;
    std::vector<uint8_t> mCache;
    int64_t mCacheStart = 0;
};

/**
 * Decoded samples, written into JS Float32Arrays (one per channel) through a
 * small buffer. With `expected` frames known, the arrays are allocated once;
 * otherwise in chunks, joined at the end.
 */
class Output
{
public:
    Output(int channels, int64_t expected)
        : mChannels(channels)
        , mExpected(expected > 0 ? expected : 0)
        , mBuffer(size_t(channels) * kBlock)
    {
        if (mExpected) {
            for (int c = 0; c < channels; ++c) {
                mFinal.push_back(emscripten::val::global("Float32Array").new_(double(mExpected)));
            }
        } else {
            for (int c = 0; c < channels; ++c) {
                mChunks.push_back(emscripten::val::array());
            }
        }
    }

    int channels() const { return mChannels; }
    int64_t frames() const { return mFrames + mBuffered; }

    /** Interleaved samples. */
    void WriteInterleaved(const float* data, size_t frames)
    {
        while (frames) {
            const size_t n = std::min(frames, kBlock - mBuffered);
            for (size_t i = 0; i < n; ++i) {
                for (int c = 0; c < mChannels; ++c) {
                    mBuffer[size_t(c) * kBlock + mBuffered + i] = data[i * mChannels + c];
                }
            }
            data += n * mChannels;
            frames -= n;
            mBuffered += n;
            if (mBuffered == kBlock) {
                Flush();
            }
        }
    }

    /** One sample of channel `c`, for decoders that give channels apart: call Advance after each frame. */
    float* Slot(int c) { return &mBuffer[size_t(c) * kBlock + mBuffered]; }

    void Advance()
    {
        if (++mBuffered == kBlock) {
            Flush();
        }
    }

    /** The channels, as JS Float32Arrays. */
    emscripten::val Finish()
    {
        Flush();
        auto result = emscripten::val::array();
        for (int c = 0; c < mChannels; ++c) {
            if (mExpected) {
                result.call<void>("push", mFrames == mExpected ? mFinal[c] : mFinal[c].call<emscripten::val>("slice", 0, double(mFrames)));
            } else {
                // Join the chunks.
                auto all = emscripten::val::global("Float32Array").new_(double(mFrames));
                const int n = mChunks[c]["length"].as<int>();
                double offset = 0;
                for (int k = 0; k < n; ++k) {
                    auto chunk = mChunks[c][k];
                    all.call<void>("set", chunk, offset);
                    offset += chunk["length"].as<double>();
                }
                result.call<void>("push", all);
            }
        }
        return result;
    }

private:
    static constexpr size_t kBlock = 1 << 16;

    void Flush()
    {
        if (!mBuffered) {
            return;
        }
        if (mExpected && mFrames + int64_t(mBuffered) > mExpected) {
            // Longer than announced: from now on, in chunks.
            for (int c = 0; c < mChannels; ++c) {
                auto first = mFinal[c].call<emscripten::val>("slice", 0, double(mFrames));
                mChunks.push_back(emscripten::val::array());
                mChunks.back().call<void>("push", first);
            }
            mFinal.clear();
            mExpected = 0;
        }
        for (int c = 0; c < mChannels; ++c) {
            auto view = emscripten::val(emscripten::typed_memory_view(mBuffered, &mBuffer[size_t(c) * kBlock]));
            if (mExpected) {
                mFinal[c].call<void>("set", view, double(mFrames));
            } else {
                mChunks[c].call<void>("push", emscripten::val::global("Float32Array").new_(view));
            }
        }
        mFrames += int64_t(mBuffered);
        mBuffered = 0;
    }

    int mChannels;
    int64_t mExpected;
    int64_t mFrames = 0;
    size_t mBuffered = 0;
    std::vector<float> mBuffer;
    std::vector<emscripten::val> mFinal;
    std::vector<emscripten::val> mChunks;
};

/** The samples to encode, read from JS Float32Arrays a block at a time. */
class Input
{
public:
    explicit Input(const emscripten::val& channels)
        : mChannels(channels)
        , mCount(channels["length"].as<int>())
    {
        mFrames = mCount ? size_t(channels[0]["length"].as<double>()) : 0;
    }

    int channels() const { return mCount; }
    size_t frames() const { return mFrames; }

    /** Channel `c`, frames [pos, pos + n), into `dst`. */
    void Read(int c, size_t pos, size_t n, float* dst) const
    {
        auto sub = mChannels[c].call<emscripten::val>("subarray", double(pos), double(pos + n));
        emscripten::val(emscripten::typed_memory_view(n, dst)).call<void>("set", sub);
    }

private:
    emscripten::val mChannels;
    int mCount;
    size_t mFrames;
};
