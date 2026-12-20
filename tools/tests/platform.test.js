'use strict';

// Runs the shipped audio scheduler and settings storage against stand-ins for the browser.
// Usage: node --test tools/tests/*.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const platform = path.join(__dirname, '../../wasm/platform');
const silent = { log() {}, warn() {}, error() {}, info() {} };

// ---- Audio scheduler ----

function createScheduler(maxChannelCount) {
  const played = [];
  const context = vm.createContext({
    window: { _mlAudioTargetMs: 100 },
    Module: { HEAPF32: new Float32Array(480 * 8) },
    console: silent,
  });
  vm.runInContext(fs.readFileSync(path.join(platform, 'audio.js'), 'utf8'), context);
  context._audContext = {
    state: 'running',
    sampleRate: 48000,
    currentTime: 1,
    destination: { channelCount: 2, maxChannelCount },
    createBuffer(channels, length, sampleRate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { length, sampleRate, numberOfChannels: channels, duration: length / sampleRate, getChannelData: (i) => data[i] };
    },
    createBufferSource: () => ({ connect() {}, start() { played.push(this.buffer); } }),
  };
  context._audRunning = true;
  context._audResetStatistics();
  // Every channel holds its own constant: 0.1 for the first one, 0.2 for the second one and so on
  for (let channel = 0; channel < 8; channel++) {
    context.Module.HEAPF32.fill((channel + 1) / 10, channel * 480, (channel + 1) * 480);
  }
  return { context, played };
}

const firstSamples = (buffer) =>
  Array.from({ length: buffer.numberOfChannels }, (_, i) => Number(buffer.getChannelData(i)[0].toFixed(3)));

test('stereo is played unchanged', () => {
  const { context, played } = createScheduler(2);
  context._audReceiveFrame(0, 240, 2, 48000, 480, 0);
  assert.deepStrictEqual(firstSamples(played[0]), [0.1, 0.2]);
  assert.strictEqual(context._audContext.destination.channelCount, 2);
});

test('7.1 keeps the center channel on a TV with two speakers', () => {
  const { context, played } = createScheduler(2);
  context._audReceiveFrame(0, 240, 8, 48000, 480, 0);
  assert.deepStrictEqual(firstSamples(played[0]), [0.1, 0.2, 0.3, 0.4, 0.849, 0.99]);
});

test('7.1 is played unchanged when the output has eight channels', () => {
  const { context, played } = createScheduler(8);
  context._audReceiveFrame(0, 240, 8, 48000, 480, 0);
  assert.strictEqual(played[0].numberOfChannels, 8);
  assert.strictEqual(context._audContext.destination.channelCount, 8);
});

// ---- Settings storage ----

function createStorage({ data = {}, openFails = false, readFails = false } = {}) {
  const source = fs.readFileSync(path.join(platform, 'index.js'), 'utf8');
  const start = source.indexOf('// Callbacks waiting for the database');
  const end = source.indexOf('// Storing data takes the data as an object');
  assert.ok(start > 0 && end > start);

  const stats = { opened: 0 };
  const database = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const transaction = {};
      transaction.objectStore = () => ({
        get(key) {
          const request = {};
          setImmediate(() => {
            if (readFails) {
              transaction.onerror(new Error('read failed'));
              transaction.onabort(new Error('aborted'));
            } else {
              request.result = data[key];
              request.onsuccess({});
            }
          });
          return request;
        },
        put(value, key) {
          data[key] = value;
          setImmediate(() => transaction.oncomplete({}));
        },
      });
      return transaction;
    },
  };
  const context = vm.createContext({
    console: silent,
    navigator: {},
    self: {
      indexedDB: {
        open() {
          stats.opened++;
          const request = {};
          setImmediate(() => {
            if (openFails) {
              request.onerror(new Error('open failed'));
            } else {
              request.result = database;
              request.onsuccess({});
            }
          });
          return request;
        },
      },
    },
  });
  vm.runInContext("let indexedDB = null; let db = null; const DB_NAME = 'db', DB_VERSION = 1, STORE_NAME = 'store';", context);
  vm.runInContext(source.slice(start, end), context);
  return { context, stats, data };
}

const read = (context, key) => new Promise((resolve) => {
  context.getData(key, (value) => resolve(value[key]));
  setTimeout(() => resolve('no callback'), 50);
});

test('concurrent reads share one database connection', async () => {
  const { context, stats } = createStorage({ data: { bitrate: '"40"', hdrMode: 'false' } });
  const values = await Promise.all([read(context, 'bitrate'), read(context, 'hdrMode'), read(context, 'missing')]);
  assert.deepStrictEqual(values, ['40', false, null]);
  assert.strictEqual(stats.opened, 1);
});

test('a setting is read back after it was stored', async () => {
  const { context } = createStorage();
  await new Promise((resolve) => context.storeData('framePacing', true, resolve));
  assert.strictEqual(await read(context, 'framePacing'), true);
});

for (const [name, options] of [
  ['the database does not open', { openFails: true }],
  ['a read fails', { readFails: true }],
  ['the stored data is damaged', { data: { bitrate: '{', cert: '{', uniqueid: '{', hosts: '{' } }],
]) {
  test('settings fall back to their default and the pairing is left alone when ' + name, async () => {
    const { context } = createStorage(options);
    assert.strictEqual(await read(context, 'bitrate'), null);
    for (const key of ['cert', 'uniqueid', 'hosts']) {
      assert.strictEqual(await read(context, key), 'no callback', key);
    }
  });
}
