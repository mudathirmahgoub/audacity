/*  SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * Audacity Web: the audio engine, in WebAssembly.
 *
 * The DSP here is Audacity's own code, compiled from this repository:
 *
 *   au3-math/Biquad              filters, shelving EQ building blocks
 *   au3-math/EBUR128             loudness measurement (LUFS)
 *   au3-math/Reverb_libSoX.h     Reverb
 *   au3-dynamic-range-processor  Compressor and Limiter (CompressorProcessor)
 *   au3-time-and-pitch           StaffPad time stretching and pitch shifting
 *
 * The per-sample kernels of Bass & Treble, Echo, Phaser and Wahwah are those of
 * au3-builtin-effects/*Base.cpp; their effect classes need the whole project
 * model (tracks, settings, wxWidgets), so the kernels are reproduced below
 * with the same constants and the same arithmetic.
 *
 * JS calls (see public/engine/engine-worker.js):
 *
 *   Module.process(name, params, [Float32Array...], sampleRate) -> [Float32Array...]
 *   Module.generate(name, params, numChannels, sampleRate)     -> [Float32Array...]
 *   Module.analyze([Float32Array...], sampleRate)              -> {peakDb, rmsDb, lufs, ...}
 */

#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <random>
#include <stdexcept>
#include <string>
#include <vector>

#include "au3-math/Biquad.h"
#include "au3-math/EBUR128.h"
#include "au3-math/Reverb_libSoX.h"
#include "au3-dynamic-range-processor/CompressorProcessor.h"
#include "au3-dynamic-range-processor/DynamicRangeProcessorTypes.h"
#include "au3-time-and-pitch/StaffPadTimeAndPitch.h"

using emscripten::val;
using Channels = std::vector<std::vector<float> >;

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

namespace {

// --- JS <-> C++ ---------------------------------------------------------------

Channels ReadChannels(const val& array)
{
    Channels channels;
    const auto n = array["length"].as<unsigned>();
    for (unsigned c = 0; c < n; ++c) {
        channels.push_back(emscripten::convertJSArrayToNumberVector<float>(array[c]));
    }
    if (channels.empty()) {
        throw std::runtime_error("no audio");
    }
    return channels;
}

val WriteChannels(const Channels& channels)
{
    auto result = val::array();
    for (const auto& channel : channels) {
        // Copied into a JS-owned Float32Array, so the wasm memory can be freed.
        auto view = val(emscripten::typed_memory_view(channel.size(), channel.data()));
        auto copy = val::global("Float32Array").new_(channel.size());
        copy.call<void>("set", view);
        result.call<void>("push", copy);
    }
    return result;
}

double Num(const val& params, const char* key, double fallback)
{
    const auto v = params[key];
    if (v.isUndefined() || v.isNull()) {
        return fallback;
    }
    if (v.isTrue()) {
        return 1;
    }
    if (v.isFalse()) {
        return 0;
    }
    const auto d = v.as<double>();
    return std::isfinite(d) ? d : fallback;
}

bool Flag(const val& params, const char* key, bool fallback)
{
    return Num(params, key, fallback ? 1 : 0) != 0;
}

std::string Str(const val& params, const char* key, const std::string& fallback)
{
    const auto v = params[key];
    return v.isString() ? v.as<std::string>() : fallback;
}

double DbToLinear(double db) { return std::pow(10.0, db / 20.0); }

double LinearToDb(double x)
{
    return x > 0 ? 20.0 * std::log10(x) : -std::numeric_limits<double>::infinity();
}

size_t Frames(const Channels& ch) { return ch.empty() ? 0 : ch[0].size(); }

// --- Volume ---------------------------------------------------------------------

void Amplify(Channels& ch, const val& p)
{
    const float gain = DbToLinear(Num(p, "gainDb", 0));
    for (auto& c : ch) {
        for (auto& s : c) {
            s *= gain;
        }
    }
}

// As NormalizeBase: optionally remove the DC offset, then scale the peak.
void Normalize(Channels& ch, const val& p)
{
    const bool removeDc = Flag(p, "removeDc", true);
    const bool stereoIndependent = Flag(p, "stereoIndependent", false);
    const double target = DbToLinear(Num(p, "peakDb", -1));

    std::vector<double> offsets(ch.size(), 0), peaks(ch.size(), 0);
    for (size_t c = 0; c < ch.size(); ++c) {
        if (removeDc && !ch[c].empty()) {
            double sum = 0;
            for (auto s : ch[c]) {
                sum += s;
            }
            offsets[c] = -sum / ch[c].size();
        }
        for (auto s : ch[c]) {
            peaks[c] = std::max(peaks[c], std::abs(s + offsets[c]));
        }
    }
    const double jointPeak = *std::max_element(peaks.begin(), peaks.end());
    for (size_t c = 0; c < ch.size(); ++c) {
        const double peak = stereoIndependent ? peaks[c] : jointPeak;
        const double mult = peak > 0 ? target / peak : 1.0;
        for (auto& s : ch[c]) {
            s = (s + offsets[c]) * mult;
        }
    }
}

double IntegratedLoudness(const Channels& ch, double rate)
{
    EBUR128 meter(rate, ch.size());
    const auto n = Frames(ch);
    for (size_t i = 0; i < n; ++i) {
        for (size_t c = 0; c < ch.size(); ++c) {
            meter.ProcessSampleFromChannel(ch[c][i], c);
        }
        meter.NextSample();
    }
    return meter.IntegrativeLoudness();
}

// As NormalizeLoudnessEffect, perceived loudness (LUFS) mode.
void LoudnessNormalize(Channels& ch, const val& p, double rate)
{
    const double lufs = std::clamp(Num(p, "lufs", -23), -145.0, 0.0);
    const bool dualMono = Flag(p, "dualMono", true);
    const double extent = IntegratedLoudness(ch, rate);
    if (!(extent > 0)) {
        throw std::runtime_error("The selection is too short or silent to measure its loudness.");
    }
    double mult = DbToLinear(lufs * 2) / extent;
    if (ch.size() == 1 && dualMono) {
        mult /= 2.0;
    }
    mult = std::sqrt(mult);
    for (auto& c : ch) {
        for (auto& s : c) {
            s *= mult;
        }
    }
}

void Fade(Channels& ch, bool in, const val& p)
{
    const auto n = Frames(ch);
    if (n == 0) {
        return;
    }
    const std::string curve = Str(p, "curve", "linear");
    for (size_t i = 0; i < n; ++i) {
        double x = n == 1 ? 1.0 : double(i) / (n - 1);
        if (!in) {
            x = 1.0 - x;
        }
        double g = x;
        if (curve == "exponential") {
            g = x * x * x;
        } else if (curve == "logarithmic") {
            g = std::sqrt(x);
        } else if (curve == "cosine") {
            g = 0.5 - 0.5 * std::cos(M_PI * x);
        }
        for (auto& c : ch) {
            c[i] *= g;
        }
    }
}

// --- EQ and filters -------------------------------------------------------------

// BassTrebleBase::Instance::Coefficients and DoFilter.
struct BassTreble {
    enum { kBass, kTreble };
    double a0b = 1, a1b = 0, a2b = 0, b0b = 0, b1b = 0, b2b = 0;
    double a0t = 1, a1t = 0, a2t = 0, b0t = 0, b1t = 0, b2t = 0;
    double xn1b = 0, xn2b = 0, yn1b = 0, yn2b = 0;
    double xn1t = 0, xn2t = 0, yn1t = 0, yn2t = 0;

    static void Coefficients(double hz, double slope, double gain, double rate, int type,
                             double& a0, double& a1, double& a2, double& b0, double& b1, double& b2)
    {
        double w = 2 * M_PI * hz / rate;
        double a = std::exp(std::log(10.0) * gain / 40);
        double b = std::sqrt((a * a + 1) / slope - (std::pow((a - 1), 2)));
        if (type == kBass) {
            b0 = a * ((a + 1) - (a - 1) * std::cos(w) + b * std::sin(w));
            b1 = 2 * a * ((a - 1) - (a + 1) * std::cos(w));
            b2 = a * ((a + 1) - (a - 1) * std::cos(w) - b * std::sin(w));
            a0 = ((a + 1) + (a - 1) * std::cos(w) + b * std::sin(w));
            a1 = -2 * ((a - 1) + (a + 1) * std::cos(w));
            a2 = (a + 1) + (a - 1) * std::cos(w) - b * std::sin(w);
        } else {
            b0 = a * ((a + 1) + (a - 1) * std::cos(w) + b * std::sin(w));
            b1 = -2 * a * ((a - 1) + (a + 1) * std::cos(w));
            b2 = a * ((a + 1) + (a - 1) * std::cos(w) - b * std::sin(w));
            a0 = ((a + 1) - (a - 1) * std::cos(w) + b * std::sin(w));
            a1 = 2 * ((a - 1) - (a + 1) * std::cos(w));
            a2 = (a + 1) - (a - 1) * std::cos(w) - b * std::sin(w);
        }
    }

    float DoFilter(float in)
    {
        float out = (b0b * in + b1b * xn1b + b2b * xn2b - a1b * yn1b - a2b * yn2b) / a0b;
        xn2b = xn1b;
        xn1b = in;
        yn2b = yn1b;
        yn1b = out;
        in = out;
        out = (b0t * in + b1t * xn1t + b2t * xn2t - a1t * yn1t - a2t * yn2t) / a0t;
        xn2t = xn1t;
        xn1t = in;
        yn2t = yn1t;
        yn1t = out;
        return out;
    }
};

void ApplyBassTreble(Channels& ch, const val& p, double rate)
{
    const double bass = Num(p, "bass", 0), treble = Num(p, "treble", 0);
    const double gain = DbToLinear(Num(p, "gain", 0));
    const double slope = 0.4, hzBass = 250.0, hzTreble = 4000.0;
    for (auto& c : ch) {
        BassTreble f;
        BassTreble::Coefficients(hzBass, slope, bass, rate, BassTreble::kBass,
                                 f.a0b, f.a1b, f.a2b, f.b0b, f.b1b, f.b2b);
        BassTreble::Coefficients(hzTreble, slope, treble, rate, BassTreble::kTreble,
                                 f.a0t, f.a1t, f.a2t, f.b0t, f.b1t, f.b2t);
        for (auto& s : c) {
            s = f.DoFilter(s) * gain;
        }
    }
}

// As ScienFilterBase, Butterworth: cascaded Biquad sections of au3-math.
void ApplyFilter(Channels& ch, const val& p, double rate, int subtype)
{
    const int order = std::clamp(int(Num(p, "order", 2)), 1, 10);
    const double nyquist = rate / 2.0;
    const double cutoff = std::clamp(Num(p, "cutoff", subtype == Biquad::kLowPass ? 1000 : 100),
                                     1.0, nyquist * 0.999);
    for (auto& c : ch) {
        auto biquads = Biquad::CalcButterworthFilter(order, nyquist, cutoff, subtype);
        for (int i = 0; i < (order + 1) / 2; ++i) {
            biquads[i].Reset();
            biquads[i].Process(c.data(), c.data(), int(c.size()));
        }
    }
}

// --- Delay and modulation -------------------------------------------------------

// EchoBase::Instance::ProcessBlock
void ApplyEcho(Channels& ch, const val& p, double rate)
{
    const double delay = std::clamp(Num(p, "delay", 1.0), 0.001, 60.0);
    const double decay = std::clamp(Num(p, "decay", 0.5), 0.0, 1.0);
    const size_t histLen = std::max<size_t>(1, size_t(rate * delay));
    for (auto& c : ch) {
        std::vector<float> history(histLen, 0.f);
        size_t histPos = 0;
        for (auto& s : c) {
            if (histPos == histLen) {
                histPos = 0;
            }
            history[histPos] = s = s + history[histPos] * decay;
            ++histPos;
        }
    }
}

// PhaserBase::Instance::InstanceProcess
void ApplyPhaser(Channels& ch, const val& p, double rate)
{
    constexpr int numStages = 24, lfoskipsamples = 20;
    constexpr double phaserlfoshape = 4.0;
    const int stages = std::clamp(int(Num(p, "stages", 2)), 2, numStages) & ~1;
    const int dryWet = std::clamp(int(Num(p, "dryWet", 128)), 0, 255);
    const double freq = std::clamp(Num(p, "freq", 0.4), 0.001, 4.0);
    const double phaseDeg = std::clamp(Num(p, "phase", 0.0), 0.0, 360.0);
    const int depth = std::clamp(int(Num(p, "depth", 100)), 0, 255);
    const int feedback = std::clamp(int(Num(p, "feedback", 0)), -100, 100);
    const double outgain = DbToLinear(std::clamp(Num(p, "outGain", -6.0), -30.0, 30.0));

    for (size_t channel = 0; channel < ch.size(); ++channel) {
        double old[numStages] = {};
        long long skipcount = 0;
        double gain = 0, fbout = 0;
        const double lfoskip = freq * 2 * M_PI / rate;
        // Audacity offsets the phase of the right channel in realtime stereo by
        // nothing in destructive mode; each channel gets the same LFO.
        const double phase = phaseDeg * M_PI / 180;
        for (auto& s : ch[channel]) {
            double in = s;
            double m = in + fbout * feedback / 101;
            if (((skipcount++) % lfoskipsamples) == 0) {
                gain = (1.0 + std::cos(double(skipcount) * lfoskip + phase)) / 2.0;
                gain = std::expm1(gain * phaserlfoshape) / std::expm1(phaserlfoshape);
                gain = 1.0 - gain / 255.0 * depth;
            }
            for (int j = 0; j < stages; j++) {
                double tmp = old[j];
                old[j] = gain * tmp + m;
                m = tmp - gain * old[j];
            }
            fbout = m;
            s = float(outgain * (m * dryWet + in * (255 - dryWet)) / 255);
        }
    }
}

// WahWahBase::Instance::InstanceProcess
void ApplyWahwah(Channels& ch, const val& p, double rate)
{
    constexpr int lfoskipsamples = 30;
    const double freq = std::clamp(Num(p, "freq", 1.5), 0.1, 4.0);
    const double phase = std::clamp(Num(p, "phase", 0.0), 0.0, 360.0) * M_PI / 180.0;
    const double depth = std::clamp(Num(p, "depth", 70), 0.0, 100.0) / 100.0;
    const double res = std::clamp(Num(p, "res", 2.5), 0.1, 10.0);
    const double freqofs = std::clamp(Num(p, "freqOfs", 30), 0.0, 100.0) / 100.0;
    const double outgain = DbToLinear(std::clamp(Num(p, "outGain", -6.0), -30.0, 30.0));
    const double lfoskip = freq * 2 * M_PI / rate;

    for (auto& c : ch) {
        long long skipcount = 0;
        double xn1 = 0, xn2 = 0, yn1 = 0, yn2 = 0;
        double b0 = 0, b1 = 0, b2 = 0, a0 = 0, a1 = 0, a2 = 0;
        for (auto& s : c) {
            double in = s;
            if ((skipcount++) % lfoskipsamples == 0) {
                double frequency = (1 + std::cos(skipcount * lfoskip + phase)) / 2;
                frequency = frequency * depth * (1 - freqofs) + freqofs;
                frequency = std::exp((frequency - 1) * 6);
                double omega = M_PI * frequency;
                double sn = std::sin(omega), cs = std::cos(omega);
                double alpha = sn / (2 * res);
                b0 = (1 - cs) / 2;
                b1 = 1 - cs;
                b2 = (1 - cs) / 2;
                a0 = 1 + alpha;
                a1 = -2 * cs;
                a2 = 1 - alpha;
            }
            double out = (b0 * in + b1 * xn1 + b2 * xn2 - a1 * yn1 - a2 * yn2) / a0;
            xn2 = xn1;
            xn1 = in;
            yn2 = yn1;
            yn1 = out;
            s = float(out * outgain);
        }
    }
}

// As ReverbEffect::Instance (src/effects/builtin_collection/reverb), with
// au3-math/Reverb_libSoX.h. The tail is kept: the output is longer than the
// input by `tail` seconds when asked.
void ApplyReverb(Channels& ch, const val& p, double rate)
{
    constexpr size_t BLOCK = 16384;
    const double roomSize = std::clamp(Num(p, "roomSize", 75), 0.0, 100.0);
    const double preDelay = std::clamp(Num(p, "preDelay", 10), 0.0, 200.0);
    const double reverberance = std::clamp(Num(p, "reverberance", 50), 0.0, 100.0);
    const double hfDamping = std::clamp(Num(p, "hfDamping", 50), 0.0, 100.0);
    const double toneLow = std::clamp(Num(p, "toneLow", 100), 0.0, 100.0);
    const double toneHigh = std::clamp(Num(p, "toneHigh", 100), 0.0, 100.0);
    const double wetGain = std::clamp(Num(p, "wetGain", -1), -20.0, 10.0);
    const double dryGain = std::clamp(Num(p, "dryGain", -1), -20.0, 10.0);
    const double stereoWidth = std::clamp(Num(p, "stereoWidth", 100), 0.0, 100.0);
    const bool wetOnly = Flag(p, "wetOnly", false);
    const double tail = std::clamp(Num(p, "tail", 0), 0.0, 30.0);

    const size_t numChans = std::min<size_t>(ch.size(), 2);
    const bool isStereo = numChans == 2;
    const size_t extra = size_t(tail * rate);
    for (auto& c : ch) {
        c.resize(c.size() + extra, 0.f);
    }

    struct Priv {
        reverb_t reverb;
        float* dry;
        float* wet[2];
    };
    Priv priv[2] = {};
    for (size_t i = 0; i < numChans; ++i) {
        reverb_create(&priv[i].reverb, rate, wetGain, roomSize, reverberance, hfDamping, preDelay,
                      stereoWidth * (isStereo ? 1 : 0), toneLow, toneHigh, BLOCK, priv[i].wet);
    }

    const float dryMult = wetOnly ? 0 : dB_to_linear(dryGain);
    const size_t total = Frames(ch);
    size_t pos = 0;
    while (pos < total) {
        const size_t len = std::min(total - pos, BLOCK);
        for (size_t c = 0; c < numChans; ++c) {
            priv[c].dry = (float*)fifo_write(&priv[c].reverb.input_fifo, len, ch[c].data() + pos);
            reverb_process(&priv[c].reverb, len);
        }
        if (numChans == 2) {
            for (size_t i = 0; i < len; ++i) {
                for (int w = 0; w < 2; ++w) {
                    ch[w][pos + i] = dryMult * priv[w].dry[i]
                                     + 0.5 * (priv[0].wet[w][i] + priv[1].wet[w][i]);
                }
            }
        } else {
            for (size_t i = 0; i < len; ++i) {
                ch[0][pos + i] = dryMult * priv[0].dry[i] + priv[0].wet[0][i];
            }
        }
        pos += len;
    }
    for (size_t i = 0; i < numChans; ++i) {
        reverb_delete(&priv[i].reverb);
    }
}

// --- Dynamics -------------------------------------------------------------------

// As CompressorInstance: the processor delays its output by the look-ahead,
// which is dropped here so the result lines up with the input.
void ApplyDynamics(Channels& ch, const DynamicRangeProcessorSettings& settings, double rate)
{
    const int numChannels = int(std::min<size_t>(ch.size(), 2));
    constexpr int blockSize = 512;
    CompressorProcessor processor(settings);
    processor.Init(int(rate), numChannels, blockSize);

    const size_t n = Frames(ch);
    const size_t latency = size_t(settings.lookaheadMs * rate / 1000.0);
    std::vector<std::vector<float> > in(numChannels, std::vector<float>(blockSize)),
    out(numChannels, std::vector<float>(blockSize));
    std::vector<std::vector<float> > result(numChannels);
    for (auto& r : result) {
        r.reserve(n + latency + blockSize);
    }
    const float* inPtrs[2];
    float* outPtrs[2];
    for (int c = 0; c < numChannels; ++c) {
        inPtrs[c] = in[c].data();
        outPtrs[c] = out[c].data();
    }
    for (size_t pos = 0; pos < n + latency; pos += blockSize) {
        const int len = int(std::min<size_t>(blockSize, n + latency - pos));
        for (int c = 0; c < numChannels; ++c) {
            for (int i = 0; i < len; ++i) {
                in[c][i] = pos + i < n ? ch[c][pos + i] : 0.f;
            }
        }
        processor.Process(inPtrs, outPtrs, len);
        for (int c = 0; c < numChannels; ++c) {
            result[c].insert(result[c].end(), out[c].begin(), out[c].begin() + len);
        }
    }
    for (int c = 0; c < numChannels; ++c) {
        std::copy_n(result[c].begin() + latency, n, ch[c].begin());
    }
}

void ApplyCompressor(Channels& ch, const val& p, double rate)
{
    CompressorSettings s;
    s.thresholdDb = std::clamp(Num(p, "thresholdDb", compressorThresholdDbDefault), -60.0, 0.0);
    s.makeupGainDb = std::clamp(Num(p, "makeupGainDb", compressorMakeupGainDbDefault), 0.0, 30.0);
    s.kneeWidthDb = std::clamp(Num(p, "kneeWidthDb", compressorKneeWidthDbDefault), 0.0, 30.0);
    s.compressionRatio = std::clamp(Num(p, "ratio", compressorCompressionRatioDefault), 1.001, 100.0);
    s.lookaheadMs = std::clamp(Num(p, "lookaheadMs", compressorLookaheadMsDefault), 0.0, compressorMaxLookaheadMs);
    s.attackMs = std::clamp(Num(p, "attackMs", compressorAttackMsDefault), 0.0, 100.0);
    s.releaseMs = std::clamp(Num(p, "releaseMs", compressorReleaseMsDefault), 0.0, 1000.0);
    ApplyDynamics(ch, DynamicRangeProcessorSettings { s }, rate);
}

void ApplyLimiter(Channels& ch, const val& p, double rate)
{
    LimiterSettings s;
    s.thresholdDb = std::clamp(Num(p, "thresholdDb", limiterThresholdDbDefault), -30.0, 0.0);
    s.makeupTargetDb = std::clamp(Num(p, "makeupTargetDb", limiterMakeupTargetDbDefault), -30.0, 0.0);
    s.kneeWidthDb = std::clamp(Num(p, "kneeWidthDb", limiterKneeWidthDbDefault), 0.0, 10.0);
    s.lookaheadMs = std::clamp(Num(p, "lookaheadMs", limiterLookaheadMsDefault), 0.0, limiterMaxLookaheadMs);
    s.releaseMs = std::clamp(Num(p, "releaseMs", limiterReleaseMsDefault), 0.0, 1000.0);
    ApplyDynamics(ch, DynamicRangeProcessorSettings { s }, rate);
}

// --- Time and pitch -------------------------------------------------------------

class BufferSource final : public TimeAndPitchSource
{
public:
    explicit BufferSource(const Channels& ch)
        : mCh(ch) {}
    void Pull(float* const* buffers, size_t n) override
    {
        for (size_t c = 0; c < mCh.size(); ++c) {
            for (size_t i = 0; i < n; ++i) {
                const size_t k = mPos + i;
                buffers[c][i] = k < mCh[c].size() ? mCh[c][k] : 0.f;
            }
        }
        mPos += n;
    }

private:
    const Channels& mCh;
    size_t mPos = 0;
};

// StaffPad, as Audacity's clip stretching (ClipStretchingNode) drives it.
void StretchAndShift(Channels& ch, double timeRatio, double pitchRatio, bool preserveFormants,
                     double rate)
{
    if (ch.size() > 2) {
        throw std::runtime_error("Time and pitch work on mono or stereo audio.");
    }
    const Channels input = ch;
    BufferSource source(input);
    TimeAndPitchInterface::Parameters params;
    params.timeRatio = timeRatio;
    params.pitchRatio = pitchRatio;
    params.preserveFormants = preserveFormants;
    StaffPadTimeAndPitch stretcher(int(rate), input.size(), source, params);

    const size_t outLen = size_t(std::llround(Frames(input) * timeRatio));
    for (auto& c : ch) {
        c.assign(outLen, 0.f);
    }
    constexpr size_t block = 1024;
    std::vector<float*> ptrs(ch.size());
    for (size_t pos = 0; pos < outLen; pos += block) {
        const size_t len = std::min(block, outLen - pos);
        for (size_t c = 0; c < ch.size(); ++c) {
            ptrs[c] = ch[c].data() + pos;
        }
        stretcher.GetSamples(ptrs.data(), len);
    }
}

// Windowed-sinc resampling, for Change Speed (Audacity uses libsoxr there).
void ChangeSpeed(Channels& ch, double factor)
{
    constexpr int halfTaps = 16;
    const size_t n = Frames(ch);
    const size_t outLen = size_t(std::llround(n / factor));
    const double cutoff = std::min(1.0, 1.0 / factor);
    for (auto& c : ch) {
        std::vector<float> out(outLen);
        for (size_t i = 0; i < outLen; ++i) {
            const double t = i * factor;
            const long long center = (long long)std::floor(t);
            double acc = 0, norm = 0;
            for (long long k = center - halfTaps + 1; k <= center + halfTaps; ++k) {
                const double x = t - k;
                const double sx = x * cutoff;
                const double sinc = sx == 0 ? 1.0 : std::sin(M_PI * sx) / (M_PI * sx);
                const double win = 0.5 + 0.5 * std::cos(M_PI * x / halfTaps); // Hann
                const double w = std::abs(x) < halfTaps ? sinc * win : 0.0;
                norm += w;
                if (k >= 0 && size_t(k) < n) {
                    acc += c[k] * w;
                }
            }
            out[i] = float(norm != 0 ? acc / norm : 0);
        }
        c.swap(out);
    }
}

// --- Generators -----------------------------------------------------------------

// As ToneGenBase, for a constant frequency and amplitude.
Channels Tone(const val& p, int numChannels, double rate)
{
    const std::string waveform = Str(p, "waveform", "sine");
    const double freq = std::clamp(Num(p, "frequency", 440), 1.0, rate / 2);
    const double amplitude = std::clamp(Num(p, "amplitude", 0.8), 0.0, 1.0);
    const size_t n = size_t(std::clamp(Num(p, "duration", 1), 0.0, 3600.0) * rate);
    std::vector<float> c(n);
    const double pre2PI = 2.0 * M_PI;
    double position = 0;
    const double step = freq / rate;
    for (size_t i = 0; i < n; ++i) {
        double f;
        const double ph = position - std::floor(position);
        if (waveform == "square") {
            f = ph < 0.5 ? 1.0 : -1.0;
        } else if (waveform == "sawtooth") {
            f = 2.0 * ph - 1.0;
        } else if (waveform == "triangle") {
            f = ph < 0.5 ? 4.0 * ph - 1.0 : 3.0 - 4.0 * ph;
        } else {
            f = std::sin(pre2PI * ph);
        }
        c[i] = float(amplitude * f);
        position += step;
    }
    return Channels(numChannels, c);
}

// As noisegen/noisegenerator.cpp: white, pink (Paul Kellet's refined method) and Brownian.
Channels Noise(const val& p, int numChannels, double rate)
{
    const std::string type = Str(p, "type", "white");
    const double amplitude = std::clamp(Num(p, "amplitude", 0.8), 0.0, 1.0);
    const size_t n = size_t(std::clamp(Num(p, "duration", 1), 0.0, 3600.0) * rate);
    std::mt19937 rng(std::random_device {}());
    std::uniform_real_distribution<float> uni(-1.f, 1.f);
    Channels ch(numChannels, std::vector<float>(n));
    for (auto& c : ch) {
        double b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, y = 0;
        // Brownian: leaky integrator, as src/effects/builtin_collection/noisegen.
        const double leakage = std::min(0.9999, (rate - 144.0) / rate);
        const double scaling = std::max(0.01, 9.0 / std::sqrt(rate));
        for (auto& s : c) {
            const double white = uni(rng);
            if (type == "pink") {
                b0 = 0.99886 * b0 + white * 0.0555179;
                b1 = 0.99332 * b1 + white * 0.0750759;
                b2 = 0.96900 * b2 + white * 0.1538520;
                b3 = 0.86650 * b3 + white * 0.3104856;
                b4 = 0.55000 * b4 + white * 0.5329522;
                b5 = -0.7616 * b5 - white * 0.0168980;
                double pink = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362;
                b6 = white * 0.115926;
                s = float(amplitude * pink * 0.129);
            } else if (type == "brownian") {
                const double z = leakage * y + white * scaling;
                y = std::abs(z) > 1.0 ? leakage * y - white * scaling : z;
                s = float(amplitude * y);
            } else {
                s = float(amplitude * white);
            }
        }
    }
    return ch;
}

// --- Entry points -----------------------------------------------------------------

val Process(const std::string& name, const val& params, const val& channels, double rate)
{
    auto ch = ReadChannels(channels);
    if (name == "amplify") {
        Amplify(ch, params);
    } else if (name == "normalize") {
        Normalize(ch, params);
    } else if (name == "loudness") {
        LoudnessNormalize(ch, params, rate);
    } else if (name == "fadeIn") {
        Fade(ch, true, params);
    } else if (name == "fadeOut") {
        Fade(ch, false, params);
    } else if (name == "reverse") {
        for (auto& c : ch) {
            std::reverse(c.begin(), c.end());
        }
    } else if (name == "invert") {
        for (auto& c : ch) {
            for (auto& s : c) {
                s = -s;
            }
        }
    } else if (name == "repeat") {
        const int count = std::clamp(int(Num(params, "count", 1)), 1, 100);
        for (auto& c : ch) {
            const auto original = c;
            for (int i = 0; i < count; ++i) {
                c.insert(c.end(), original.begin(), original.end());
            }
        }
    } else if (name == "bassTreble") {
        ApplyBassTreble(ch, params, rate);
    } else if (name == "lowPass") {
        ApplyFilter(ch, params, rate, Biquad::kLowPass);
    } else if (name == "highPass") {
        ApplyFilter(ch, params, rate, Biquad::kHighPass);
    } else if (name == "echo") {
        ApplyEcho(ch, params, rate);
    } else if (name == "phaser") {
        ApplyPhaser(ch, params, rate);
    } else if (name == "wahwah") {
        ApplyWahwah(ch, params, rate);
    } else if (name == "reverb") {
        ApplyReverb(ch, params, rate);
    } else if (name == "compressor") {
        ApplyCompressor(ch, params, rate);
    } else if (name == "limiter") {
        ApplyLimiter(ch, params, rate);
    } else if (name == "changeTempo") {
        const double percent = std::clamp(Num(params, "percent", 0), -90.0, 400.0);
        StretchAndShift(ch, 100.0 / (100.0 + percent), 1.0, false, rate);
    } else if (name == "changePitch") {
        const double semitones = std::clamp(Num(params, "semitones", 0), -12.0, 12.0);
        StretchAndShift(ch, 1.0, std::pow(2.0, semitones / 12.0),
                        Flag(params, "preserveFormants", false), rate);
    } else if (name == "changeSpeed") {
        const double percent = std::clamp(Num(params, "percent", 0), -90.0, 400.0);
        ChangeSpeed(ch, (100.0 + percent) / 100.0);
    } else {
        throw std::runtime_error("Unknown effect: " + name);
    }
    return WriteChannels(ch);
}

val Generate(const std::string& name, const val& params, int numChannels, double rate)
{
    numChannels = std::clamp(numChannels, 1, 2);
    if (name == "tone") {
        return WriteChannels(Tone(params, numChannels, rate));
    } else if (name == "noise") {
        return WriteChannels(Noise(params, numChannels, rate));
    } else if (name == "silence") {
        const size_t n = size_t(std::clamp(Num(params, "duration", 1), 0.0, 3600.0) * rate);
        return WriteChannels(Channels(numChannels, std::vector<float>(n, 0.f)));
    }
    throw std::runtime_error("Unknown generator: " + name);
}

val Analyze(const val& channels, double rate)
{
    const auto ch = ReadChannels(channels);
    double peak = 0, sumSq = 0, sum = 0;
    size_t clipped = 0, count = 0;
    for (const auto& c : ch) {
        for (auto s : c) {
            const double a = std::abs(s);
            peak = std::max(peak, a);
            sumSq += double(s) * s;
            sum += s;
            clipped += a >= 1.0;
            ++count;
        }
    }
    auto result = val::object();
    result.set("peakDb", LinearToDb(peak));
    result.set("rmsDb", count ? LinearToDb(std::sqrt(sumSq / count)) : -INFINITY);
    result.set("dcOffset", count ? sum / count : 0.0);
    result.set("clippedSamples", double(clipped));
    const double loudness = IntegratedLoudness(ch, rate);
    double lufs = loudness > 0 ? 10 * std::log10(loudness) : -INFINITY;
    if (ch.size() == 1 && loudness > 0) {
        lufs += 10 * std::log10(2.0); // as dual mono, like the Loudness effect
    }
    result.set("lufs", lufs);
    return result;
}

std::string Version() { return "Audacity DSP (au3) for WebAssembly"; }

} // namespace

EMSCRIPTEN_BINDINGS(audacity_engine) {
    emscripten::function("process", &Process);
    emscripten::function("generate", &Generate);
    emscripten::function("analyze", &Analyze);
    emscripten::function("version", &Version);
}
