// Minimal stand-in for <wx/utils.h>: the only parts used by au3-math/Biquad.cpp.
#pragma once
#include <algorithm>
#include <cassert>
#ifndef wxMax
#define wxMax(a, b) (((a) > (b)) ? (a) : (b))
#endif
#ifndef wxMin
#define wxMin(a, b) (((a) < (b)) ? (a) : (b))
#endif
#ifndef wxASSERT
#define wxASSERT(x) assert(x)
#endif
