'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FRAMES = 32768;
const tone = (i) => 0.5 * Math.sin(2 * Math.PI * 220 * i / 48000);

// Runs the player against a producer, fetching the sound in bursts like the TV. arrive(ms) returns how many frames of the stream exist by then.
function simulate({ seconds, targetMs, arrive, burst = 2048 }) {
  let Player;
  const context = vm.createContext({ AudioWorkletProcessor: class { constructor() { this.port = {}; } }, registerProcessor: (name, type) => { Player = type; }, SharedArrayBuffer, Atomics, Int32Array, Float32Array, Math });
  const source = fs.readFileSync(path.join(__dirname, '../../wasm/platform/audio.js'), 'utf8');
  vm.runInContext(source + '\n_audRingPlayer();', Object.assign(context, { console }));
  const memory = new SharedArrayBuffer(FRAMES * 8 + 40);
  const samples = new Float32Array(memory, 0, FRAMES * 2);
  const state = new Int32Array(memory, FRAMES * 8, 10);
  state[3] = targetMs * 48;
  state[7] = 0x7fffffff;
  const player = new Player();
  player.port.onmessage({ data: { memory, samples: 0, state: FRAMES * 8, frames: FRAMES } });
  const out = [];
  const delays = [];
  for (let frame = 0; frame < seconds * 48000; frame += 128) {
    const available = Math.floor(arrive(Math.floor(frame / burst) * burst / 48) / 240) * 240;
    while (state[0] < available && state[0] - state[1] + 240 <= FRAMES) {
      for (let i = 0; i < 240; i++) {
        const at = (state[0] + i) % FRAMES;
        samples[at * 2] = samples[at * 2 + 1] = tone(state[0] + i);
      }
      Atomics.add(state, 0, 240);
    }
    const left = new Float32Array(128);
    const right = new Float32Array(128);
    assert.strictEqual(player.process([], [[left, right]]), true);
    assert.deepStrictEqual(left, right);
    out.push(...left);
    delays.push((state[0] - state[1]) / 48);
  }
  let jump = 0;
  for (let i = 1; i < out.length; i++) jump = Math.max(jump, Math.abs(out[i] - out[i - 1]));
  return { state, delays, jump, player };
}
const steepest = 0.5 * 2 * Math.PI * 220 / 48000;

for (const burst of [128, 1024, 2048]) {
  for (const targetMs of [15, 20, 50]) {
    test('steady audio is never interrupted with bursts of ' + burst + ' and a buffer of ' + targetMs + ' ms', () => {
      const { state, jump, delays } = simulate({ seconds: 20, targetMs, burst, arrive: (ms) => ms * 48 });
      assert.strictEqual(state[4], 0);
      assert.ok(jump < steepest * 1.3, 'jump ' + jump);
      assert.ok(delays.slice(4000).every((delay) => delay < targetMs + burst / 48 + 20));
    });
  }
}

test('a stall shorter than the buffer is not heard', () => {
  const { state, jump } = simulate({ seconds: 20, targetMs: 50, arrive: (ms) => (ms > 8000 && ms < 8035 ? 8000 : ms) * 48 });
  assert.strictEqual(state[4], 0);
  assert.ok(jump < steepest * 1.3, 'jump ' + jump);
});

test('a stall longer than the buffer interrupts once, without a click, and adds no lasting delay', () => {
  const { state, jump, delays } = simulate({ seconds: 20, targetMs: 50, arrive: (ms) => (ms > 8000 && ms < 8200 ? 8000 : ms) * 48 });
  assert.strictEqual(state[4], 1);
  assert.ok(jump < 0.06, 'jump ' + jump);
  assert.ok(delays[delays.length - 1] <= 120, 'delay ' + delays[delays.length - 1]);
});

for (const ppm of [300, -300]) {
  test('a host clock that is off by ' + ppm + ' ppm never interrupts or adds delay', () => {
    const { state, jump, delays } = simulate({ seconds: 400, targetMs: 50, arrive: (ms) => ms * 48 * (1 + ppm / 1e6) });
    assert.strictEqual(state[4], 0);
    assert.ok(state[ppm > 0 ? 5 : 6] > 0);
    assert.ok(delays.slice(4000).every((delay) => delay < 50 + 2048 / 48 + 25));
    assert.ok(jump < steepest * 1.3, 'jump ' + jump);
  });
}

test('a backlog of the stream start is gone within seconds, without a click', () => {
  // The audio hangs 180 ms behind at first and then catches up at once
  const { state, jump, delays } = simulate({ seconds: 12, targetMs: 50, arrive: (ms) => (ms < 1500 ? ms : ms + 180) * 48 });
  assert.strictEqual(state[4], 0);
  assert.ok(jump < steepest * 1.3, 'jump ' + jump);
  assert.ok(delays.slice(Math.floor(8 * 375)).every((delay) => delay < 150));
});

test('stopping ends the player', () => {
  const { player } = simulate({ seconds: 1, targetMs: 50, arrive: (ms) => ms * 48 });
  player.port.onmessage({ data: 'stop' });
  assert.strictEqual(player.process([], [[new Float32Array(128), new Float32Array(128)]]), false);
});
