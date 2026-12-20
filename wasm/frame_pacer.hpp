#pragma once

#include <stdint.h>

// Decides how long a video frame is held back before it is submitted to the decoder.
//
// All of the times are in seconds on one clock that starts at the first frame. The lateness of a
// frame is the distance between its arrival and its timestamp. Frames that arrive earlier than the
// baseline lateness are held back until then, which evens out the jitter of the network.
//
// The baseline is the average lateness of the previous second, limited to half of a frame above
// the earliest arrival of that second. It is computed from when the frames arrived rather than from
// when they were submitted, because the latter includes the delay added here: a single late frame
// would then raise the baseline, and the baseline would keep itself raised from there on.
//
// This header doesn't depend on the platform. The port in tools/tests/frame-pacer.test.js must be
// kept in line with it.
class FramePacer {
  public:
  void Reset(double frameDuration) {
    m_FrameDuration = frameDuration;
    m_Baseline = 0.0;
    m_WindowStart = 0.0;
    ClearWindow();
  }

  // Returns how long to wait before submitting the frame. The wait never exceeds one frame, and
  // there is none while several newer frames are queued, so that a backlog drains right away.
  double GetDelay(double now, double arrival, double pts, int pendingFrames) {
    double lateness = arrival - pts;
    if (m_Count == 0 || lateness < m_MinLateness) {
      m_MinLateness = lateness;
    }
    m_SumLateness += lateness;
    m_Count++;

    if (now > m_WindowStart + kWindow) {
      double average = m_SumLateness / m_Count;
      double limit = m_MinLateness + m_FrameDuration / 2;
      m_Baseline = average < limit ? average : limit;
      m_WindowStart = now;
      ClearWindow();
    }

    double delay = pts + m_Baseline - now - kMargin;
    if (delay <= 0.0 || pendingFrames >= kBacklogFrames) {
      return 0.0;
    }
    return delay < m_FrameDuration ? delay : m_FrameDuration;
  }

  private:
  static constexpr double kMargin = 0.0005;
  static constexpr double kWindow = 1.0;
  static constexpr int kBacklogFrames = 2;

  void ClearWindow() {
    m_MinLateness = 0.0;
    m_SumLateness = 0.0;
    m_Count = 0;
  }

  double m_FrameDuration = 0.0;
  double m_Baseline = 0.0;
  double m_WindowStart = 0.0;
  double m_MinLateness = 0.0;
  double m_SumLateness = 0.0;
  int m_Count = 0;
};

// Distribution of a duration, with a resolution of 1 ms up to 63 ms. It has a fixed size and only
// consists of counters, so it can be cleared with memset and costs one increment per frame.
struct LatencyHistogram {
  static constexpr int kBuckets = 64;

  uint32_t counts[kBuckets];
  uint32_t total;
  uint32_t max;

  void Add(uint32_t ms) {
    int bucket = ms < (uint32_t)kBuckets ? (int)ms : kBuckets - 1;
    counts[bucket]++;
    total++;
    if (ms > max) {
      max = ms;
    }
  }

  void Merge(const LatencyHistogram& other) {
    for (int i = 0; i < kBuckets; i++) {
      counts[i] += other.counts[i];
    }
    total += other.total;
    if (other.max > max) {
      max = other.max;
    }
  }

  // Returns the duration that the given percentage of the samples doesn't exceed. The last bucket
  // holds everything from 63 ms on, so the maximum is returned for it.
  uint32_t Percentile(uint32_t percent) const {
    uint64_t rank = ((uint64_t)total * percent + 99) / 100;
    uint64_t seen = 0;
    for (int i = 0; i < kBuckets - 1; i++) {
      seen += counts[i];
      if (seen >= rank) {
        return i;
      }
    }
    return max;
  }
};
