#include "moonlight_wasm.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdlib>

#include <emscripten.h>

#include "samsung/wasm/elementary_media_packet.h"

using std::chrono_literals::operator""s;
using std::chrono_literals::operator""ms;
using TimeStamp = samsung::wasm::Seconds;

#define MAX_CHANNEL_COUNT 8
#define FRAME_SIZE 240

static constexpr TimeStamp kAudioBufferMargin = 100ms;

// Number of decoded frames kept in the Web Audio slot pool. Frames are handed to the main
// thread by pointer, so a slot must stay untouched long enough for the scheduler to read it.
// The pool covers well over a second of audio, because a slot that is overwritten before the
// main thread got to it is played as the audio of a later frame rather than being skipped.
static constexpr int kAudioSlotCount = 128;

// Largest number of samples per channel the Web Audio slot pool can hold. The RTSP negotiation
// never asks for more than 10 ms of audio per packet, which is 480 samples at 48 kHz. This is
// also the distance between the channels of a frame, as the samples are stored per channel.
static constexpr size_t kAudioSlotStride = 480;

// Largest decoded frame the Web Audio slot pool can hold, over all of the possible channels
static constexpr size_t kAudioSlotElements = kAudioSlotStride * MAX_CHANNEL_COUNT;

// Jitter buffer target used by the Web Audio backend when the user has not selected one
static constexpr int kDefaultAudioJitterMs = 100;

static std::vector<opus_int16> s_DecodeBuffer;

static TimeStamp s_frameDuration;
static TimeStamp s_pktPts;
static TimeStamp s_estimatedAudioEnd;

static size_t s_samplesPerFrame;
static size_t s_channelCount;
static int s_sampleRate;

static std::chrono::time_point<std::chrono::steady_clock> s_firstAppend;

static bool s_hasFirstFrame = false;
static bool s_AudioSyncEnabled = false;

// Audio backend rendering the stream, latched when the audio stream is initialized so that
// the decoding callbacks cannot observe a backend change made while a stream is running
static AudioBackend s_AudioBackend = AudioBackend::Emss;

// Rotating pool of decoded frames for the Web Audio backend. This is statically allocated
// because the scheduler on the main thread reads a slot asynchronously, so the memory must
// stay valid for the lifetime of the application rather than that of a streaming session.
//
// The samples are stored per channel and already scaled to the -1.0 to 1.0 range that the Web
// Audio API expects, so the main thread only has to copy them into an audio buffer. Converting
// them here keeps that work on the audio thread, which is the one thread that Game Mode does
// not load with the video packets that are submitted to the elementary media pipeline.
static float s_AudioSlots[kAudioSlotCount][kAudioSlotElements];
static int s_AudioSlotIndex = 0;

// Ring buffer of interleaved stereo samples, which the audio thread of the browser reads on its own
// (see _audRingPlayer in "platform/audio.js"). Neither side ever waits for the other, and the main
// thread isn't involved, so nothing that keeps it busy can interrupt the sound. The positions count
// frames and wrap around, so only their difference is meaningful.
static constexpr int kRingFrames = 32768;
static float s_Ring[kRingFrames * 2];

// Shared state of the ring buffer. The order is known to "platform/audio.js".
enum RingField {
  RING_WRITE, RING_READ, RING_ACTIVE, RING_TARGET, RING_UNDERRUNS, RING_SHORTENED, RING_LENGTHENED,
  RING_MIN_FILL, RING_OVERFLOWS, RING_MAX_ARRIVAL_GAP_MS, RING_LOST_PACKETS, RING_FIELDS
};
static std::atomic<int32_t> s_RingState[RING_FIELDS];
static_assert(sizeof(std::atomic<int32_t>) == 4, "The ring buffer state is read as 32-bit integers");
static uint64_t s_RingLastWriteMs = 0;

static void WriteRing(const opus_int16* pcm, int frames) {
  int32_t write = s_RingState[RING_WRITE].load(std::memory_order_relaxed);
  int32_t fill = (int32_t)((uint32_t)write - (uint32_t)s_RingState[RING_READ].load(std::memory_order_acquire));

  // Track how evenly the audio arrives, which tells a stall of the stream from one of the playback
  uint64_t now = LiGetMillis();
  if (s_RingLastWriteMs != 0 && (int32_t)(now - s_RingLastWriteMs) > s_RingState[RING_MAX_ARRIVAL_GAP_MS].load()) {
    s_RingState[RING_MAX_ARRIVAL_GAP_MS] = (int32_t)(now - s_RingLastWriteMs);
  }
  s_RingLastWriteMs = now;

  // The player stopped reading, for example because the TV suspended its audio output
  if (fill < 0 || fill + frames > kRingFrames) {
    s_RingState[RING_OVERFLOWS]++;
    return;
  }

  for (int i = 0; i < frames; i++) {
    int index = (int)(((uint32_t)write + i) % kRingFrames) * 2;
    s_Ring[index] = pcm[i * 2] / 32768.0f;
    s_Ring[index + 1] = pcm[i * 2 + 1] / 32768.0f;
  }
  s_RingState[RING_WRITE].store((int32_t)((uint32_t)write + frames), std::memory_order_release);
}

// Interleaved samples of the frame that is being decoded, before it is split per channel
static opus_int16 s_AudioPcm[kAudioSlotElements];

// Index of the next frame handed to the scheduler, which reports the frames that never made
// it to the main thread as gaps in its statistics
static int s_AudioSequence = 0;

// Frames the Opus decoder rejected since the last time it was reported
static int s_AudioDecodeErrors = 0;

// Packets that the TV didn't accept, and packets dropped to keep the audio in sync
static int s_AudioAppendErrors = 0;
static int s_AudioSyncDrops = 0;

// Packets of the stream, and those of them that were lost by the network and had to be concealed
static int s_AudioPackets = 0;
static int s_AudioLostPackets = 0;

static inline TimeStamp FrameDuration(double samplesPerFrame, double sampleRate) {
  // Calculate the duration of a frame based on the number of samples per frame and the sample rate
  return TimeStamp(samplesPerFrame / sampleRate);
}

// Sums of the squared samples since the levels were last published
static double s_CenterEnergy = 0.0;
static double s_SidesEnergy = 0.0;
static int s_PeakSample = 0;
static int s_MeasuredSamples = 0;

// Levels published to the performance statistics, which are formatted on the decoder thread
static std::atomic<bool> s_LevelsValid(false);
static std::atomic<float> s_CenterLevel(0.0f);
static std::atomic<float> s_SidesLevel(0.0f);
static std::atomic<float> s_PeakLevel(0.0f);

static void ResetLevels() {
  s_CenterEnergy = 0.0;
  s_SidesEnergy = 0.0;
  s_PeakSample = 0;
  s_MeasuredSamples = 0;
}

static float EnergyToDecibels(double energy) {
  // Report silence as -99 dB rather than as minus infinity
  return energy > 1e-9 ? (float)(10.0 * log10(energy)) : -99.0f;
}

// Measures the levels of a decoded frame. Only the levels are kept, never the samples.
static void MeasureLevels(const opus_int16* pcm, int samples) {
  for (int i = 0; i < samples; i++, pcm += s_channelCount) {
    double left = pcm[0] / 32768.0;
    double right = pcm[1] / 32768.0;
    // Surround formats have a channel for the center, and stereo has it equally on both sides
    double center = s_channelCount > 2 ? pcm[2] / 32768.0 : (left + right) / 2;
    double sides = (left - right) / 2;
    s_CenterEnergy += center * center;
    s_SidesEnergy += sides * sides;
    for (size_t channel = 0; channel < s_channelCount; channel++) {
      s_PeakSample = MAX(s_PeakSample, abs((int)pcm[channel]));
    }
  }

  s_MeasuredSamples += samples;
  if (s_MeasuredSamples >= s_sampleRate) {
    double peak = s_PeakSample / 32768.0;
    s_CenterLevel = EnergyToDecibels(s_CenterEnergy / s_MeasuredSamples);
    s_SidesLevel = EnergyToDecibels(s_SidesEnergy / s_MeasuredSamples);
    s_PeakLevel = EnergyToDecibels(peak * peak);
    s_LevelsValid = true;
    ResetLevels();
  }
}

bool GetAudioLevels(AUDIO_LEVELS* levels) {
  levels->center = s_CenterLevel;
  levels->sides = s_SidesLevel;
  levels->peak = s_PeakLevel;
  return s_LevelsValid;
}

// Decodes a packet into the decode buffer and returns the number of samples per channel. A packet
// that can't be decoded is replaced by silence, so that it doesn't shorten the audio.
static int DecodePacket(OpusMSDecoder* decoder, const unsigned char* sampleData, int sampleLength, bool measureLevels) {
  int decodeLen = opus_multistream_decode(
    decoder, sampleData, sampleLength,
    s_DecodeBuffer.data(), s_samplesPerFrame, 0
  );

  // Check if audio decoding failed
  if (decodeLen <= 0) {
    if (++s_AudioDecodeErrors % 100 == 1) {
      MoonlightInstance::ClLogMessage("The Opus decoder rejected %d audio packets, last with error %d\n",
        s_AudioDecodeErrors, decodeLen);
    }
    std::fill(s_DecodeBuffer.begin(), s_DecodeBuffer.end(), 0);
    decodeLen = s_samplesPerFrame;
  }

  if (measureLevels) {
    MeasureLevels(s_DecodeBuffer.data(), decodeLen);
  }
  return decodeLen;
}

// Appends the decoded samples to the audio track and returns whether the TV accepted them
static bool AppendDecodedPacket(samsung::wasm::ElementaryMediaTrack* track, samsung::wasm::SessionId session_id, int decodeLen) {
  TimeStamp duration = FrameDuration(decodeLen, s_sampleRate);

  // Create an ElementaryMediaPacket with the decoded audio data
  samsung::wasm::ElementaryMediaPacket pkt {
    s_pktPts, // presentation timestamp
    s_pktPts, // decoding timestamp
    duration, // packet duration
    true, // bool value indicating if packet is a keyframe
    sizeof(opus_int16) * decodeLen * s_channelCount, // packet size
    s_DecodeBuffer.data(), // pointer to packet payload
    0, 0, 0, 1, // packet of width, height, framerate numerator and framerate denominator
    session_id // session identifier
  };

  // Attempt to append the packet to the audio track for rendering
  if (!track->AppendPacket(pkt)) {
    if (++s_AudioAppendErrors % 100 == 1) {
      MoonlightInstance::ClLogMessage("Append audio packet failed %d times\n", s_AudioAppendErrors);
    }
    return false;
  }

  // If successful, update the presentation timestamp for the next packet
  s_pktPts += duration;
  return true;
}

static void DecodeAndScheduleFrame(OpusMSDecoder* decoder, const unsigned char* sampleData, int sampleLength, bool measureLevels) {
  // Check if the Opus decoder failed to be created for this streaming session
  if (!decoder) {
    return;
  }

  // Decode the incoming audio packet using Opus decoder. The whole slot is offered to the
  // decoder rather than the negotiated frame size, so a packet that carries more audio than
  // the RTSP negotiation announced is still decoded instead of being rejected. A lost packet has
  // no data, and Opus conceals as many samples as it is offered, so only the negotiated frame
  // size is offered for it. Otherwise every lost packet would add to the audio delay.
  int decodeLen = opus_multistream_decode(
    decoder, sampleData, sampleLength,
    s_AudioPcm, sampleData ? kAudioSlotStride : s_samplesPerFrame, 0
  );

  // Check if audio decoding failed
  if (decodeLen <= 0) {
    // Report the rejected packets in batches, as logging every one of them from the audio thread would cost more time than decoding them
    if (++s_AudioDecodeErrors % 100 == 1) {
      MoonlightInstance::ClLogMessage("The Opus decoder rejected %d audio packets, last with error %d\n", s_AudioDecodeErrors, decodeLen);
    }
    return;
  }

  if (measureLevels) {
    MeasureLevels(s_AudioPcm, decodeLen);
  }

  // The audio thread of the browser plays stereo on its own if it supports that
  if (s_channelCount == 2 && s_RingState[RING_ACTIVE].load()) {
    WriteRing(s_AudioPcm, decodeLen);
    return;
  }

  // Take the next slot of the pool so the scheduler still has time to read the previous ones
  float* slot = s_AudioSlots[s_AudioSlotIndex];

  // Split the interleaved samples per channel and scale them to the -1.0 to 1.0 range that
  // the Web Audio API expects, so the main thread only has to copy them out of the heap
  for (size_t channel = 0; channel < s_channelCount; channel++) {
    float* output = slot + channel * kAudioSlotStride;
    // Copy and scale the samples for the current channel
    for (int sample = 0; sample < decodeLen; sample++) {
      output[sample] = s_AudioPcm[sample * s_channelCount + channel] / 32768.0f;
    }
  }

  // Advance to the next slot only once a frame was written, so a failed decode does not
  // consume the protection window that the already scheduled frames rely on
  s_AudioSlotIndex = (s_AudioSlotIndex + 1) % kAudioSlotCount;

  // Number this frame so the scheduler can report the ones that never reached the main thread
  int sequence = s_AudioSequence++;

  // Hand the decoded samples to the audio scheduler running on the main thread. This is
  // asynchronous, so the audio thread is never blocked waiting on the browser event loop.
  MAIN_THREAD_ASYNC_EM_ASM({
    // Check if the audio receive frame callback is available on the main thread
    if (typeof _audReceiveFrame === 'function') {
      _audReceiveFrame($0, $1, $2, $3, $4, $5);
    }
  }, (int)(size_t)slot, decodeLen, (int)s_channelCount, s_sampleRate, (int)kAudioSlotStride, sequence);
}

int MoonlightInstance::AudDecInit(int audioConfiguration, POPUS_MULTISTREAM_CONFIGURATION opusConfig, void* context, int arFlags) {
  ClLogMessage("Starting audio decoding initialization...\n");

  int rc;

  // Latch the audio backend selected for this streaming session
  s_AudioBackend = g_Instance->m_AudioBackend;

  // Don't report the audio levels of a previous stream
  ResetLevels();
  s_LevelsValid = false;
  s_AudioDecodeErrors = 0;
  s_AudioAppendErrors = 0;
  s_AudioSyncDrops = 0;
  s_AudioPackets = 0;
  s_AudioLostPackets = 0;

  // Skip creating the Opus decoder when the audio output is disabled, as every audio packet is discarded
  if (s_AudioBackend == AudioBackend::Disabled) {
    ClLogMessage("Audio output is disabled, so the audio stream will be discarded\n");
    return 0;
  }

  // Initialize packet timestamp to zero
  s_pktPts = 0s;

  // Initialize samples per frame (240 or 480), channels count (2, 6, 8) and sample rate (48000)
  s_samplesPerFrame = opusConfig->samplesPerFrame;
  s_channelCount = opusConfig->channelCount;
  s_sampleRate = opusConfig->sampleRate;

  // Resize the decode buffer based on the samples per frame and channels count
  s_DecodeBuffer.resize(s_samplesPerFrame * s_channelCount);

  // Calculate the frame duration based on the samples per frame (240) and sample rate (48000)
  s_frameDuration = FrameDuration(opusConfig->samplesPerFrame, opusConfig->sampleRate);

  // Create the Opus decoder with the provided configuration parameters
  g_Instance->m_OpusDecoder = opus_multistream_decoder_create(
    opusConfig->sampleRate, opusConfig->channelCount,
    opusConfig->streams, opusConfig->coupledStreams,
    opusConfig->mapping, &rc
  );
  if (!g_Instance->m_OpusDecoder) {
    ClLogMessage("Failed to create the Opus decoder: %d\n", rc);
    return -1;
  }

  // Initialize the estimated audio end time
  s_estimatedAudioEnd = 0s;

  // Flag indicating whether this is the first frame of audio to be decoded
  s_hasFirstFrame = false;

  // Set the audio synchronization flag based on instance configuration
  s_AudioSyncEnabled = g_Instance->m_AudioSyncEnabled;

  // Prepare the audio scheduler when the Web Audio backend is selected
  if (s_AudioBackend == AudioBackend::WebAudio) {
    // Refuse to stream audio that cannot fit in a slot of the pool, as writing a larger
    // frame would corrupt the neighboring slots that are waiting to be scheduled
    if (s_samplesPerFrame > kAudioSlotStride || s_channelCount > MAX_CHANNEL_COUNT) {
      ClLogMessage("Decoded audio frames of %d samples over %d channels are too large for the Web Audio backend!\n", (int)s_samplesPerFrame, (int)s_channelCount);
      opus_multistream_decoder_destroy(g_Instance->m_OpusDecoder);
      g_Instance->m_OpusDecoder = NULL;
      return -1;
    }

    // Report the audio format the RTSP negotiation settled on, so that a packet duration other
    // than the expected one can be told apart from the scheduler falling behind
    ClLogMessage("Negotiated %d samples per frame over %d channels at %d Hz, which is %.1f ms of audio per packet\n",
      (int)s_samplesPerFrame, (int)s_channelCount, s_sampleRate, s_frameDuration.count() * 1000.0);

    // Start writing decoded frames at the beginning of the slot pool
    s_AudioSlotIndex = 0;
    s_AudioSequence = 0;

    // Select the jitter buffer target requested by the user, or the default one when unset
    int audioJitterMs = g_Instance->m_AudioJitterMs > 0 ? g_Instance->m_AudioJitterMs : kDefaultAudioJitterMs;
    ClLogMessage("Selected the Web Audio backend with a jitter buffer of %d ms\n", audioJitterMs);

    // Publish the jitter buffer target to the audio scheduler in "platform/audio.js" file
    s_RingState[RING_ACTIVE] = 0;
    s_RingLastWriteMs = 0;
    MAIN_THREAD_ASYNC_EM_ASM({
      window._mlAudioTargetMs = $0;
      // Stereo is played by a thread of its own where possible, and by the scheduler otherwise
      if ($3 === 2 && typeof _audAttachRing === 'function') {
        _audAttachRing($1, $2, $4);
      }
    }, audioJitterMs, (int)(size_t)s_Ring, (int)(size_t)s_RingState, (int)s_channelCount, kRingFrames);
  } else {
    ClLogMessage("Selected the EMSS audio backend\n");
  }

  return 0;
}

void MoonlightInstance::AudDecCleanup(void) {
  ClLogMessage("Starting audio decoding cleanup...\n");
  ClLogMessage("Audio summary: %d packets, %d lost by the network, %d rejected by the decoder, %d not accepted by the TV, %d dropped to stay in sync\n",
    s_AudioPackets, s_AudioLostPackets, s_AudioDecodeErrors, s_AudioAppendErrors, s_AudioSyncDrops);

  // Stop the audio scheduler so it does not keep playing frames that were decoded
  // before the streaming session ended
  if (s_AudioBackend == AudioBackend::WebAudio) {
    s_RingState[RING_ACTIVE] = 0;
    MAIN_THREAD_ASYNC_EM_ASM({
      // Check if the stop audio scheduler callback is available on the main thread
      if (typeof stopAudioScheduler === 'function') {
        stopAudioScheduler();
      }
    });
  }

  // Release the Opus decoder, as every stream creates its own
  if (g_Instance->m_OpusDecoder) {
    opus_multistream_decoder_destroy(g_Instance->m_OpusDecoder);
    g_Instance->m_OpusDecoder = NULL;
  }

  // Clear the decode buffer
  s_DecodeBuffer.clear();

  // Shrink the decode buffer to fit its contents
  s_DecodeBuffer.shrink_to_fit();
}

void MoonlightInstance::AudDecDecodeAndPlaySample(char* sampleData, int sampleLength) {
  // Discard the audio packet without decoding it when the audio output is disabled
  if (s_AudioBackend == AudioBackend::Disabled) {
    return;
  }

  // A lost packet has no data
  s_AudioPackets++;
  if (!sampleData) {
    s_AudioLostPackets++;
    s_RingState[RING_LOST_PACKETS]++;
  }

  // Check if the Web Audio backend is rendering this streaming session
  if (s_AudioBackend == AudioBackend::WebAudio) {
    // Decode the audio packet and schedule it for playback on the main thread
    DecodeAndScheduleFrame(g_Instance->m_OpusDecoder, reinterpret_cast<unsigned char*>(sampleData), sampleLength,
      g_Instance->m_PerformanceStatsEnabled);
    return;
  }

  // Check if audio playback has not started
  if (!g_Instance->m_AudioStarted) {
    return;
  }

  // Check if this is the first audio frame
  if (!s_hasFirstFrame) {
    // Record the time of the first frame
    s_firstAppend = std::chrono::steady_clock::now();
    // Update the flag to indicate that the first frame has been processed
    s_hasFirstFrame = true;
  }

  // Get the current time and calculate the time elapsed since the first frame
  auto now = std::chrono::steady_clock::now();
  TimeStamp ntp = now - s_firstAppend;

  // Decode the packet even if it ends up being dropped, as the decoder needs every packet to
  // continue without a click
  int decodeLen = DecodePacket(g_Instance->m_OpusDecoder,
    reinterpret_cast<unsigned char*>(sampleData), sampleLength,
    g_Instance->m_PerformanceStatsEnabled
  );

  // Check if audio synchronization is enabled and if packet dropping is necessary to avoid overflow
  if (s_AudioSyncEnabled && ntp + kAudioBufferMargin < s_estimatedAudioEnd) {
    if (++s_AudioSyncDrops % 100 == 1) {
      ClLogMessage("Dropped %d audio packets to avoid overflow: PTS=%.03f NTP=%.03f\n", s_AudioSyncDrops, s_pktPts.count(), ntp.count());
    }
    return;
  }

  // Append the decoded audio to the audio track
  if (AppendDecodedPacket(&g_Instance->m_AudioTrack, g_Instance->m_AudioSessionId.load(), decodeLen)) {
    // Update the estimated audio end time to prevent future overflow
    s_estimatedAudioEnd = std::max(s_estimatedAudioEnd, ntp) + FrameDuration(decodeLen, s_sampleRate);
  }
}

// NOTE: The capabilities are updated before every connection in ConnectionThreadFunc, as the
// Web Audio backend also announces CAPABILITY_SUPPORTS_ARBITRARY_AUDIO_DURATION. The value
// below is the one used by the EMSS backend, which is the default audio backend.
AUDIO_RENDERER_CALLBACKS MoonlightInstance::s_ArCallbacks = {
  .init = MoonlightInstance::AudDecInit,
  .cleanup = MoonlightInstance::AudDecCleanup,
  .decodeAndPlaySample = MoonlightInstance::AudDecDecodeAndPlaySample,
  .capabilities = CAPABILITY_DIRECT_SUBMIT,
};
