'use strict';

// Simulates the decoder thread with the previous and the current frame pacing.
// FramePacer is a port of wasm/frame_pacer.hpp, so this checks the algorithm and not the C++ build.
// Usage: node --test tools/tests/*.test.js

const test = require('node:test');
const assert = require('node:assert');

const FRAME = 1 / 60;
const MARGIN = 0.0005;

class FramePacer {
  constructor() {
    this.baseline = 0;
    this.windowStart = 0;
    this.clear();
  }
  clear() {
    this.min = 0;
    this.sum = 0;
    this.count = 0;
  }
  submitTime(now, arrival, pts, pending) {
    const lateness = arrival - pts;
    if (this.count === 0 || lateness < this.min) this.min = lateness;
    this.sum += lateness;
    this.count++;
    if (now > this.windowStart + 1) {
      this.baseline = Math.min(this.sum / this.count, this.min + FRAME / 2);
      this.windowStart = now;
      this.clear();
    }
    const delay = pts + this.baseline - now - MARGIN;
    if (delay <= 0 || pending >= 2) return now;
    return now + Math.min(delay, FRAME);
  }
}

// The pacing of version 1.20.0
class PreviousPacer {
  constructor() {
    this.diff = 0;
    this.lastSec = 0;
  }
  submitTime(now, arrival, pts) {
    const submit = Math.max(now, pts + this.diff - MARGIN);
    if (submit > this.lastSec + 1) {
      this.lastSec += 1;
      this.diff = submit - pts;
    }
    return submit;
  }
}

// Returns the delay between the arrival and the submission of every frame, in milliseconds
function simulate(pacer, arrivals) {
  let free = 0;
  return arrivals.map((arrival, i) => {
    const now = Math.max(arrival, free);
    let pending = 0;
    while (i + pending + 1 < arrivals.length && arrivals[i + pending + 1] <= now) pending++;
    free = pacer.submitTime(now, arrival, i * FRAME, pending);
    return (free - arrival) * 1000;
  });
}

// A steady stream whose delivery stops for a while, after which the held frames arrive at once
function withStall(seconds, stallAt, stallLength) {
  return Array.from({ length: seconds * 60 }, (_, i) => {
    const t = i * FRAME;
    return t >= stallAt && t < stallAt + stallLength ? stallAt + stallLength : t;
  });
}

// Deterministic jitter of up to 10 ms, which is less than the distance between the frames
const jittered = () => Array.from({ length: 1200 }, (_, i) => i * FRAME + ((i * 7919) % 100) / 10000);

const average = (values) => values.reduce((a, b) => a + b, 0) / values.length;

test('the previous pacing can keep the delay of one stall', () => {
  let worst = 0;
  let sticky = 0;
  let phases = 0;
  for (let at = 4; at < 5; at += 0.02) {
    const tail = average(simulate(new PreviousPacer(), withStall(20, at, 0.15)).slice(-60));
    worst = Math.max(worst, tail);
    phases++;
    if (tail > 5) sticky++;
  }
  console.log('previous pacing, 150 ms stall: ' + sticky + ' of ' + phases +
    ' stall times leave a delay over 5 ms after 14 s, worst ' + worst.toFixed(1) + ' ms');
  assert.ok(worst > 50);
});

test('one stall leaves no standing delay', () => {
  for (let at = 4; at < 5; at += 0.02) {
    const delays = simulate(new FramePacer(), withStall(20, at, 0.15));
    const settled = delays.slice(Math.ceil((at + 2.5) * 60));
    assert.ok(Math.max(...settled) < 1, 'standing delay after a stall at ' + at.toFixed(2));
  }
});

test('the delay never exceeds one frame without a backlog', () => {
  const delays = simulate(new FramePacer(), jittered());
  assert.ok(Math.max(...delays) <= FRAME * 1000 + 0.01);
  assert.ok(average(delays) < 5, 'average ' + average(delays));
});

test('jitter is still evened out', () => {
  const arrivals = jittered();
  const delays = simulate(new FramePacer(), arrivals);
  const deviation = (times) => {
    const gaps = times.slice(121).map((t, i) => t - times[120 + i]);
    const mean = average(gaps);
    return Math.sqrt(average(gaps.map((gap) => (gap - mean) ** 2))) * 1000;
  };
  const before = deviation(arrivals);
  const after = deviation(arrivals.map((arrival, i) => arrival + delays[i] / 1000));
  console.log('deviation of the frame interval: ' + before.toFixed(2) + ' ms arriving, ' + after.toFixed(2) + ' ms submitted');
  assert.ok(after < before * 0.75);
});

test('sources that are not exactly 60 FPS build up no delay', () => {
  for (const fps of [30, 59.94, 60.05]) {
    const arrivals = Array.from({ length: Math.round(fps * 60) }, (_, i) => i / fps);
    const tail = simulate(new FramePacer(), arrivals).slice(-120);
    assert.ok(Math.max(...tail) < 2, fps + ' FPS: ' + Math.max(...tail));
  }
});
