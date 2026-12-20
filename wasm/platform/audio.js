// Audio scheduler for the Web Audio backend.
//
// The WASM module decodes each Opus packet on its own audio thread, converts it to planar
// 32-bit float samples and then calls _audReceiveFrame() on the main thread with a pointer to
// those samples. The frames are scheduled against the audio hardware clock instead of being
// polled by a timer, so the TV throttling the timers while an overlay is on screen cannot
// interrupt playback.
//
// The audio context is created by startAudioScheduler() from the user gesture that starts
// the stream, because the autoplay policy blocks contexts created outside of a gesture.
//
// Two properties of the schedule matter for the playback to stay free of artifacts:
//
// - Frames must be scheduled far enough ahead of the audio hardware clock that a stall of the
//   main thread cannot push the start of a frame into the past. That distance is the jitter
//   buffer, and it is both the target the schedule is primed to and the delay the audio is
//   played with. Scheduling a frame in the past leaves a hole in the output that is heard as
//   a click, so the schedule is primed to the whole jitter buffer again whenever it happens.
//
// - Frames must be handed to the audio hardware at its own sample rate. A frame submitted at a
//   different rate is resampled by the browser on its own, without any state carried over from
//   the frame before it, which is heard as a continuous buzz on the boundary of every frame.
//   The scheduler therefore resamples the stream itself whenever the audio context could not
//   be opened at the sample rate of the stream.

// Interval between two lines of scheduler statistics, in milliseconds
var AUD_STATS_INTERVAL_MS = 5000;

// Jitter buffer target used when the WASM module has not published one yet, in milliseconds
var AUD_DEFAULT_TARGET_MS = 100;

// Audio context rendering the stream, or null while the EMSS backend is selected
var _audContext = null;

// Time on the audio hardware clock, in seconds, at which the next frame should start playing
var _audNextTime = 0.0;

// Whether frames are currently being accepted, so that frames decoded just before the stream
// ended are dropped instead of being played over the user interface
var _audRunning = false;

// Sample rate of the stream in Hz, as reported by the WASM module with the frames it decodes
var _audStreamRate = 0;

// Number of samples of the stream consumed for every sample handed to the audio hardware. This
// is 1 while the audio context runs at the sample rate of the stream, which is the usual case.
var _audRatio = 1.0;

// Position of the next output sample within the current frame, in samples of the stream. It is
// carried over from one frame to the next so that resampling never restarts mid stream.
var _audPhase = 0.0;

// Last sample of the previous frame of each channel, which the first output sample of the next
// frame interpolates from, or null while no frame has been resampled yet
var _audTail = null;

// Counters of the current statistics interval, described in _audLogStatistics()
var _audStats = null;

// Player of the ring buffer that the WASM module fills with stereo audio. It runs on the audio thread
// of the browser, so it can't use anything outside of this function, which is loaded by its source.
//
// The TV doesn't fetch the sound evenly but in bursts, of 43 ms on a 2020 model. The player measures
// them first, as the jitter buffer must remain filled after a burst and not just before it. The clocks of the host
// and the TV never run at exactly the same speed, so the buffer slowly fills up or runs empty. Before
// that is heard, a few milliseconds are left out or repeated where the sound matches best.
function _audRingPlayer() {
  var WRITE = 0, READ = 1, TARGET = 3, UNDERRUNS = 4, SHORTENED = 5, LENGTHENED = 6, MIN_FILL = 7;
  var FADE = 96;       // 2 ms, which hides the edge of an interruption
  var OVERLAP = 240;   // 5 ms over which a correction blends
  var WINDOW = 48000;  // 1 s between two corrections
  var MEASURE = 14400; // 300 ms during which the bursts are measured

  class RingPlayer extends AudioWorkletProcessor {
    constructor() {
      super();
      this.state = null;
      this.stopped = false;
      this.port.onmessage = (event) => {
        if (event.data === 'stop') {
          this.stopped = true;
          return;
        }
        var ring = event.data;
        this.samples = new Float32Array(ring.memory, ring.samples, ring.frames * 2);
        this.mask = ring.frames - 1;
        this.read = 0;
        this.playing = false;
        this.fadeIn = 0;
        this.burst = 0;     // Most frames fetched at once
        this.run = 0;       // Frames fetched since the last audio arrived
        this.measured = 0;
        this.lastWritten = 0;
        this.extra = 0;     // Added to the jitter buffer after interruptions
        this.blend = new Float32Array(OVERLAP * 2);
        this.blendAt = OVERLAP;
        this.windowLeft = WINDOW;
        this.windowMin = Infinity;
        this.last = [0, 0];
        this.state = new Int32Array(ring.memory, ring.state, 10);
      };
    }

    // Leaves out (direction 1) or repeats (direction -1) 2.5 to 7.5 ms of the sound
    correct(direction) {
      var samples = this.samples, mask = this.mask, read = this.read, best = 120, bestMatch = -Infinity;
      for (var shift = 120; shift <= 360; shift += 2) {
        var cross = 0, energy = 1e-9;
        for (var i = 0; i < OVERLAP; i += 4) {
          var a = samples[((read + i) & mask) * 2], b = samples[((read + direction * shift + i) & mask) * 2];
          cross += a * b;
          energy += b * b;
        }
        var match = cross / Math.sqrt(energy);
        if (match > bestMatch) {
          bestMatch = match;
          best = shift;
        }
      }
      for (var k = 0; k < OVERLAP; k++) {
        var weight = (k + 1) / (OVERLAP + 1);
        for (var channel = 0; channel < 2; channel++) {
          this.blend[k * 2 + channel] = samples[((read + k) & mask) * 2 + channel] * (1 - weight) +
            samples[((read + direction * best + k) & mask) * 2 + channel] * weight;
        }
      }
      this.blendAt = 0;
      this.read = (read + OVERLAP + direction * best) | 0;
      Atomics.add(this.state, direction > 0 ? SHORTENED : LENGTHENED, 1);
    }

    process(inputs, outputs) {
      if (this.stopped) {
        return false;
      }
      if (!this.state) {
        return true;
      }
      var state = this.state, left = outputs[0][0], right = outputs[0][1] || outputs[0][0], count = left.length;
      var target = Atomics.load(state, TARGET) + this.extra, written = Atomics.load(state, WRITE);
      var ready = (written - this.read) | 0;

      if (written !== this.lastWritten) {
        this.lastWritten = written;
        this.run = 0;
      }
      this.run += count;
      if (!this.playing && written !== 0 && this.measured < MEASURE) {
        this.measured += count;
        this.burst = Math.max(this.burst, Math.min(this.run, 4096));
      }

      // Start over with the newest audio after an interruption, instead of playing the old one late
      if (this.playing && ready > target + this.burst + 9600) {
        this.playing = false;
      }
      if (!this.playing) {
        if (this.measured < MEASURE || ready < target + this.burst) {
          return true;
        }
        this.read = (written - target - this.burst) | 0;
        ready = target + this.burst;
        this.playing = true;
        this.fadeIn = FADE;
        this.blendAt = OVERLAP;
        this.windowLeft = WINDOW;
        this.windowMin = Infinity;
      }

      var fill = ready + OVERLAP - this.blendAt;
      this.windowMin = Math.min(this.windowMin, fill);
      this.windowLeft -= count;
      if (this.windowLeft <= 0 && this.blendAt === OVERLAP) {
        if (this.windowMin < Atomics.load(state, MIN_FILL)) {
          Atomics.store(state, MIN_FILL, this.windowMin);
        }
        if (this.windowMin > target + 480 && ready >= 2 * OVERLAP + 360) {
          this.correct(1);
        } else if (this.windowMin < target / 2 && ready >= OVERLAP) {
          this.correct(-1);
        }
        // Catch up quickly with a backlog, like the one that builds up while a stream starts
        this.windowLeft = this.windowMin > target + 1920 ? WINDOW / 10 : WINDOW;
        this.windowMin = Infinity;
      }

      for (var i = 0; i < count; i++) {
        if (this.blendAt < OVERLAP) {
          this.last[0] = this.blend[this.blendAt * 2];
          this.last[1] = this.blend[this.blendAt * 2 + 1];
          this.blendAt++;
        } else if (((written - this.read) | 0) > 0) {
          var index = (this.read & this.mask) * 2;
          this.last[0] = this.samples[index];
          this.last[1] = this.samples[index + 1];
          this.read = (this.read + 1) | 0;
        } else {
          // The buffer ran empty, so let the sound die away and fill the buffer again
          for (; i < count; i++) {
            this.last[0] *= 0.95;
            this.last[1] *= 0.95;
            left[i] = this.last[0];
            right[i] = this.last[1];
          }
          this.playing = false;
          this.extra = Math.min(this.extra + 480, 1920);
          Atomics.add(state, UNDERRUNS, 1);
          break;
        }
        var gain = 1;
        if (this.fadeIn > 0) {
          gain = 1 - this.fadeIn / FADE;
          this.fadeIn--;
        }
        left[i] = this.last[0] * gain;
        right[i] = this.last[1] * gain;
      }
      Atomics.store(state, READ, this.read);
      return true;
    }
  }
  registerProcessor('ring-player', RingPlayer);
}

// Node that plays the ring buffer, or null while the scheduler below is used
var _audRingNode = null;

// Audio context whose audio thread has loaded the player
var _audRingContext = null;

// Interval that reports the state of the ring buffer
var _audRingTimer = null;

// Load the player into the audio thread, where the TV supports that
function _audLoadRingPlayer(context) {
  if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined' || typeof SharedArrayBuffer === 'undefined' ||
    !(Module.HEAP8.buffer instanceof SharedArrayBuffer) || context.sampleRate !== 48000) {
    return;
  }
  var url = URL.createObjectURL(new Blob(['(' + _audRingPlayer.toString() + ')()'], { type: 'application/javascript' }));
  context.audioWorklet.addModule(url).then(function() {
    _audRingContext = context;
  }, function(error) {
    console.warn('%c[audio.js, _audLoadRingPlayer]', 'color: orange;', 'The audio thread is not available: ' + error);
  }).then(function() {
    URL.revokeObjectURL(url);
  });
}

// Hand the ring buffer of the WASM module over to the player. Called before the first audio arrives.
// Without a player, nothing changes and the WASM module keeps calling _audReceiveFrame().
function _audAttachRing(samples, stateOffset, frames) {
  if (!_audRunning || !_audContext || _audRingContext !== _audContext) {
    return;
  }
  var memory = Module.HEAP8.buffer;
  var state = new Int32Array(memory, stateOffset, 11);
  for (var field = 0; field < state.length; field++) {
    Atomics.store(state, field, 0);
  }
  var targetMs = window._mlAudioTargetMs || AUD_DEFAULT_TARGET_MS;
  Atomics.store(state, 3, Math.round(targetMs * 48));
  Atomics.store(state, 7, 0x7fffffff);

  var node = new AudioWorkletNode(_audContext, 'ring-player', { numberOfInputs: 0, outputChannelCount: [2] });
  node.onprocessorerror = function() {
    // Let the scheduler take over
    console.error('%c[audio.js, _audAttachRing]', 'color: red;', 'The audio thread failed, so the scheduler is used instead.');
    Atomics.store(state, 2, 0);
    _audDetachRing();
  };
  node.port.postMessage({ memory: memory, samples: samples, state: stateOffset, frames: frames });
  node.connect(_audContext.destination);
  _audRingNode = node;
  Atomics.store(state, 2, 1);
  console.log('%c[audio.js, _audAttachRing]', 'color: green;', 'Playing on the audio thread with a jitter buffer of ' + targetMs + ' ms.');

  var context = _audContext;
  _audRingTimer = setInterval(function() {
    // The TV may suspend the audio output while it reconfigures it
    if (context.state === 'suspended') {
      context.resume();
    }
    console.log('%c[audio.js, ring]', 'color: green;',
      'buffered=' + (((Atomics.load(state, 0) - Atomics.load(state, 1)) | 0) / 48).toFixed(1) +
      ' lowest=' + (Atomics.exchange(state, 7, 0x7fffffff) / 48).toFixed(1) + ' ms' +
      ' | interruptions=' + Atomics.load(state, 4) + ' shortened=' + Atomics.load(state, 5) +
      ' lengthened=' + Atomics.load(state, 6) + ' overflows=' + Atomics.load(state, 8) + ' lost=' + Atomics.load(state, 10) +
      ' | longest gap between packets=' + Atomics.exchange(state, 9, 0) + ' ms');
  }, AUD_STATS_INTERVAL_MS);
}

function _audDetachRing() {
  clearInterval(_audRingTimer);
  _audRingTimer = null;
  if (_audRingNode) {
    _audRingNode.onprocessorerror = null;
    _audRingNode.port.postMessage('stop');
    _audRingNode.disconnect();
    _audRingNode = null;
  }
}

// Reset the counters of the statistics interval
function _audResetStatistics() {
  // Initialize all counters and headroom measurements for a new statistics interval
  _audStats = {
    since: Date.now(),
    received: 0,
    scheduled: 0,
    droppedFull: 0,
    droppedEmpty: 0,
    notRunning: 0,
    resyncs: 0,
    underruns: 0,
    decoderGaps: 0,
    lastSequence: -1,
    headroomMin: Infinity,
    headroomMax: -Infinity,
    headroomSum: 0.0,
    // Distribution of the distance between the start of a frame and the audio hardware clock,
    // in the buckets below zero, 0 to 10, 10 to 25, 25 to 50, 50 to 100 and over 100 ms
    histogram: [0, 0, 0, 0, 0, 0],
  };
}

// Record the distance between the start of a scheduled frame and the audio hardware clock
function _audRecordHeadroom(headroomSeconds) {
  var headroom = headroomSeconds * 1000.0;
  var stats = _audStats;
  stats.headroomSum += headroom;

  // Track the smallest headroom recorded during this statistics interval
  if (headroom < stats.headroomMin) {
    stats.headroomMin = headroom;
  }
  // Track the largest headroom recorded during this statistics interval
  if (headroom > stats.headroomMax) {
    stats.headroomMax = headroom;
  }

  // Classify the headroom into a millisecond range for the statistics histogram
  var bucket = headroom < 0 ? 0
    : headroom < 10 ? 1
    : headroom < 25 ? 2
    : headroom < 50 ? 3
    : headroom < 100 ? 4
    : 5;
  stats.histogram[bucket]++;
}

// Log one line of scheduler statistics once the interval elapsed, or immediately when forced.
// The line carries everything needed to tell the failure modes of the scheduler apart:
//
//   rate      sample rate of the stream and of the audio context, which must be equal for the
//             browser not to resample every frame on its own
//   latency   the latency the audio context reports, which is the delay the frames are played
//             with on top of the jitter buffer
//   frames    frames received, scheduled, dropped because the jitter buffer was full, dropped
//             because resampling produced no samples, and received while the context was not
//             running
//   resync    times the schedule was primed to the jitter buffer again, of which underruns are
//             the ones that happened after playback had already started, so each one of them
//             is a hole in the output
//   gaps      frames the WASM module decoded that never reached the scheduler, which means the
//             main thread was not serviced long enough for the slot pool to wrap around
//   headroom  distance between the start of a frame and the audio hardware clock, which is how
//             much of the jitter buffer was left when the frame was scheduled
function _audLogStatistics(force) {
  var stats = _audStats;

  // Avoid logging until the interval has elapsed unless an immediate report was requested
  if (!force && Date.now() - stats.since < AUD_STATS_INTERVAL_MS) {
    return;
  }

  var context = _audContext;
  var average = stats.scheduled > 0 ? stats.headroomSum / stats.scheduled : 0;

  // Format finite measurements to one decimal place and mark unavailable values as n/a
  var format = function(value) {
    return isFinite(value) ? value.toFixed(1) : 'n/a';
  };

  console.log('%c[audio.js, _audLogStatistics]', 'color: green;',
    'rate=' + _audStreamRate + '/' + (context ? context.sampleRate : 0) + ' Hz' +
    ' ratio=' + _audRatio.toFixed(4) +
    ' | latency base=' + format(context ? context.baseLatency * 1000.0 : NaN) + ' ms' +
    ' output=' + format(context && context.outputLatency ? context.outputLatency * 1000.0 : NaN) + ' ms' +
    ' | frames received=' + stats.received +
    ' scheduled=' + stats.scheduled +
    ' dropped=' + stats.droppedFull +
    ' empty=' + stats.droppedEmpty +
    ' idle=' + stats.notRunning +
    ' | resync=' + stats.resyncs +
    ' underrun=' + stats.underruns +
    ' gaps=' + stats.decoderGaps +
    ' | headroom min=' + format(stats.headroomMin) +
    ' avg=' + format(average) +
    ' max=' + format(stats.headroomMax) + ' ms' +
    ' | histogram <0=' + stats.histogram[0] +
    ' 0-10=' + stats.histogram[1] +
    ' 10-25=' + stats.histogram[2] +
    ' 25-50=' + stats.histogram[3] +
    ' 50-100=' + stats.histogram[4] +
    ' 100+=' + stats.histogram[5]);

  // Preserve the last sequence number so gaps can still be detected across reporting intervals
  var lastSequence = stats.lastSequence;
  _audResetStatistics();
  _audStats.lastSequence = lastSequence;
}

// Create the audio context and start accepting decoded frames. This must be called from a
// user gesture handler, as the audio context is otherwise blocked by the autoplay policy.
function startAudioScheduler() {
  // Clean up any existing scheduler before creating a new audio context
  stopAudioScheduler();

  var AudioContextConstructor = window.AudioContext || window.webkitAudioContext;

  // Abort startup if this device does not provide the Web Audio API
  if (!AudioContextConstructor) {
    console.error('%c[audio.js, startAudioScheduler]', 'color: red;', 'Error: The Web Audio API is not available on this device!');
    return;
  }

  try {
    // Request the stream sample rate and the lowest latency the device can provide
    _audContext = new AudioContextConstructor({ sampleRate: 48000, latencyHint: 'interactive' });
  } catch (error) {
    console.error('%c[audio.js, startAudioScheduler]', 'color: red;', 'Falling back to the default audio context options: ' + error);
    _audContext = new AudioContextConstructor();
  }

  // Reset the scheduling timeline, stream format, resampling state, and statistics for the new stream
  _audNextTime = 0.0;
  _audRunning = true;
  _audStreamRate = 0;
  _audRatio = 1.0;
  _audPhase = 0.0;
  _audTail = null;
  _audResetStatistics();

  _audLoadRingPlayer(_audContext);

  // Report the state of the audio path, which the TV may reopen at a different sample rate or
  // suspend altogether when a picture mode such as Game Mode reroutes its audio output
  _audContext.onstatechange = function() {
    console.log('%c[audio.js, startAudioScheduler]', 'color: green;', 'The audio context changed its state to ' + _audContext.state + '.');
    // Prime the schedule again once the context comes back, as the audio hardware clock kept
    // running while the output was interrupted
    _audNextTime = 0.0;
  };

  console.log('%c[audio.js, startAudioScheduler]', 'color: green;',
    'Started the audio scheduler with a sample rate of ' + _audContext.sampleRate + ' Hz,' +
    ' a base latency of ' + (_audContext.baseLatency * 1000.0).toFixed(1) + ' ms,' +
    ' an output latency of ' + ((_audContext.outputLatency || 0) * 1000.0).toFixed(1) + ' ms and' +
    ' up to ' + _audContext.destination.maxChannelCount + ' output channels.');
}

// Stop accepting decoded frames and release the audio context
function stopAudioScheduler() {
  // Emit the final statistics report before discarding the current counters
  if (_audContext && _audStats) {
    _audLogStatistics(true);
  }

  // Stop frame processing and clear the scheduler's timing, format, and resampling state
  _audRunning = false;
  _audNextTime = 0.0;
  _audStreamRate = 0;
  _audRatio = 1.0;
  _audPhase = 0.0;
  _audTail = null;
  _audStats = null;

  _audDetachRing();
  _audRingContext = null;

  // Detach the state-change handler and close the audio context if one exists
  if (_audContext) {
    try {
      _audContext.onstatechange = null;
      _audContext.close();
    } catch (error) {
      console.error('%c[audio.js, stopAudioScheduler]', 'color: red;', 'Failed to close the audio context: ' + error);
    }
    _audContext = null;
    console.log('%c[audio.js, stopAudioScheduler]', 'color: green;', 'Stopped the audio scheduler.');
  }
}

// Adopt the format of the stream, which is only known once the first frame has been decoded
function _audAdoptStreamFormat(sampleRate, channels) {
  // The destination mixes everything down to stereo unless it is told to use more channels
  if (channels > 2 && _audContext.destination.maxChannelCount >= channels) {
    _audContext.destination.channelCount = channels;
  }

  // Set the stream's sample rate and reset resampling state for the newly detected format
  _audStreamRate = sampleRate;
  _audRatio = sampleRate / _audContext.sampleRate;
  _audPhase = 0.0;
  _audTail = null;

  // Warn when the stream and audio context rates differ, requiring the scheduler to resample frames
  if (_audRatio !== 1.0) {
    console.warn('%c[audio.js, _audAdoptStreamFormat]', 'color: orange;',
      'The audio context runs at ' + _audContext.sampleRate + ' Hz while the stream is ' + sampleRate + ' Hz,' +
      ' so the frames are resampled by the scheduler.');
  }

  console.log('%c[audio.js, _audAdoptStreamFormat]', 'color: green;',
    'Rendering ' + channels + ' channels of ' + sampleRate + ' Hz audio' +
    ' with a jitter buffer of ' + (window._mlAudioTargetMs || AUD_DEFAULT_TARGET_MS) + ' ms.');
}

// Copy one frame out of the WASM heap into an audio buffer, resampling it to the sample rate of
// the audio context when the two differ. The resampler interpolates from the last sample of the
// previous frame and carries its position over, so no discontinuity is introduced at the frame
// boundaries. Returns the buffer to schedule, or null when the frame produced no samples.
function _audBuildBuffer(heapOffset, samples, channels, stride) {
  var heap = Module.HEAPF32;
  var base = heapOffset >> 2;
  var channel;

  // Copy samples directly when the stream and audio context use the same sample rate
  if (_audRatio === 1.0) {
    var direct = _audContext.createBuffer(channels, samples, _audContext.sampleRate);

    // Copy each planar channel from the WASM heap into its corresponding audio buffer channel
    for (channel = 0; channel < channels; channel++) {
      var offset = base + channel * stride;
      direct.getChannelData(channel).set(heap.subarray(offset, offset + samples));
    }
    return direct;
  }

  // Emit one sample for every position of the schedule that still falls inside this frame. The
  // position may start just before the frame, in which case the first sample is interpolated
  // from the tail of the previous frame that is held in _audTail.
  var count = Math.max(0, Math.ceil((samples - 1 - _audPhase) / _audRatio));
  var buffer = count > 0 ? _audContext.createBuffer(channels, count, _audContext.sampleRate) : null;

  // Initialize the previous-frame sample for each channel when resampling starts or channel count changes
  if (!_audTail || _audTail.length !== channels) {
    _audTail = new Float32Array(channels);
  }

  // Resample each channel independently while preserving the phase between consecutive frames
  for (channel = 0; channel < channels; channel++) {
    var source = base + channel * stride;
    var tail = _audTail[channel];

    // Skip sample generation when this frame does not produce any output samples
    if (buffer) {
      var output = buffer.getChannelData(channel);
      var position = _audPhase;

      // Interpolate between adjacent input samples at each output sample position
      for (var index = 0; index < count; index++) {
        var whole = Math.floor(position);
        var fraction = position - whole;
        // A position before the frame reads the last sample of the previous one, and the
        // position never reaches the last sample of this frame, so whole + 1 stays in range
        var first = whole < 0 ? tail : heap[source + whole];
        var second = heap[source + whole + 1];
        output[index] = first + (second - first) * fraction;
        position += _audRatio;
      }
    }
    // Save the last input sample so the next frame can interpolate continuously across the boundary
    _audTail[channel] = heap[source + samples - 1];
  }

  // Move the position of the next output sample into the frame that follows this one
  _audPhase = _audPhase + count * _audRatio - samples;

  return buffer;
}

// Mix the side and back channels of a 7.1 buffer, so that 5.1 remains. The Web Audio API mixes 5.1
// down to the speakers of the TV, but it has no rule for 7.1 and would only play the front left and
// right channels of it, without the center channel that carries the dialogue.
function _audFoldTo51(buffer) {
  var folded = _audContext.createBuffer(6, buffer.length, buffer.sampleRate);
  var channel;
  for (channel = 0; channel < 4; channel++) {
    folded.getChannelData(channel).set(buffer.getChannelData(channel));
  }
  for (channel = 4; channel < 6; channel++) {
    var output = folded.getChannelData(channel);
    var back = buffer.getChannelData(channel);
    var side = buffer.getChannelData(channel + 2);
    for (var index = 0; index < output.length; index++) {
      output[index] = (back[index] + side[index]) * Math.SQRT1_2;
    }
  }
  return folded;
}

// Schedule a decoded audio frame handed over by the WASM module
//   heapOffset - byte offset of the planar 32-bit float samples in the WASM heap
//   samples    - number of samples per channel in the frame
//   channels   - number of channels of the frame (2 for Stereo, 6 for 5.1, 8 for 7.1)
//   sampleRate - sample rate of the frame in Hz (48000)
//   stride     - number of samples between the channels of the frame in the WASM heap
//   sequence   - index of the frame in the stream, used to detect frames that never arrived
function _audReceiveFrame(heapOffset, samples, channels, sampleRate, stride, sequence) {
  // Ignore frames received after the scheduler has stopped or before an audio context is available
  if (!_audRunning || !_audContext || _audRingNode) {
    return;
  }

  // Track this frame in the current statistics interval
  var stats = _audStats;
  stats.received++;

  // Count the frames the WASM module decoded that never reached the scheduler, which happens
  // when the main thread was not serviced for long enough that the slot pool wrapped around
  if (stats.lastSequence >= 0 && sequence > stats.lastSequence + 1) {
    stats.decoderGaps += sequence - stats.lastSequence - 1;
  }

  // Remember the current sequence number for detecting gaps when the next frame arrives
  stats.lastSequence = sequence;

  // The audio context starts suspended when the stream begins without a user gesture, and the
  // TV may suspend it again while it reconfigures its audio output, so resume it and let the
  // next frame be the first one to be scheduled
  if (_audContext.state !== 'running') {
    // Request playback to resume when the context is suspended
    if (_audContext.state === 'suspended') {
      try {
        _audContext.resume();
      } catch (error) {
        console.error('%c[audio.js, _audReceiveFrame]', 'color: red;', 'Failed to resume the audio context: ' + error);
      }
    }

    // Count frames received while playback is unavailable and restart scheduling when audio resumes
    stats.notRunning++;
    _audNextTime = 0.0;
    return;
  }

  // Adopt the format of the stream, and the resampling it may call for, on the first frame
  if (sampleRate !== _audStreamRate) {
    _audAdoptStreamFormat(sampleRate, channels);
  }

  // Read the position of the audio hardware clock, which always moves forward
  var now = _audContext.currentTime;

  // Convert the jitter buffer target published by the WASM module to seconds
  var targetSeconds = (window._mlAudioTargetMs || AUD_DEFAULT_TARGET_MS) / 1000.0;

  // Prime the schedule to the whole jitter buffer when it fell behind the clock, which happens
  // on the first frame and whenever the main thread was stalled for longer than the frames that
  // were left to play. Snapping to the clock itself would leave the schedule with no headroom
  // at all, so the next stall of any length would leave another hole in the output.
  if (_audNextTime < now) {
    // Count an underrun only if playback had already started and the schedule subsequently fell behind
    if (_audNextTime !== 0.0) {
      stats.underruns++;
    }

    // Restore the target buffer headroom and reset interpolation state after the schedule falls behind
    _audNextTime = now + targetSeconds;
    _audPhase = 0.0;
    _audTail = null;
    stats.resyncs++;
  }

  // Drop the frame once the schedule ran away from the clock by twice the jitter buffer, which
  // keeps the audio delay bounded when the host produces audio faster than the TV plays it
  if (_audNextTime > now + 2.0 * targetSeconds) {
    stats.droppedFull++;
    _audLogStatistics(false);
    return;
  }

  var buffer = _audBuildBuffer(heapOffset, samples, channels, stride);

  // Discard frames that produce no output samples after resampling
  if (!buffer) {
    stats.droppedEmpty++;
    _audLogStatistics(false);
    return;
  }

  if (channels === 8 && _audContext.destination.channelCount < 8) {
    buffer = _audFoldTo51(buffer);
  }

  // Play the frame right after the frames that are already scheduled
  var source = _audContext.createBufferSource();
  source.buffer = buffer;
  source.connect(_audContext.destination);
  source.start(_audNextTime);

  // Record how much scheduling headroom remained when this frame was submitted
  _audRecordHeadroom(_audNextTime - now);
  stats.scheduled++;

  // Advance the timeline by this buffer's duration so the next frame follows it without a gap
  _audNextTime += buffer.duration;
  _audLogStatistics(false);
}
