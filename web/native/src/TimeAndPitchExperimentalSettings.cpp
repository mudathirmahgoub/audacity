// Browser replacement for au3-time-and-pitch/TimeAndPitchExperimentalSettings.cpp.
// The original reads Audacity's preferences and tuning files from disk; in the
// browser there are none, so every override is absent and the defaults apply.
#include "TimeAndPitchExperimentalSettings.h"

namespace TimeAndPitchExperimentalSettings {
std::string GetLogDir() { return "/tmp"; }
std::optional<int> GetLogSample(int) { return {}; }
std::optional<double> GetCutoffQuefrencyOverride() { return {}; }
std::optional<int> GetFftSizeOverride() { return {}; }
std::optional<bool> GetReduceImagingOverride() { return {}; }
} // namespace TimeAndPitchExperimentalSettings
