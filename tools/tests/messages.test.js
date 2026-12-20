'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load(overrides) {
  const errors = [];
  const context = vm.createContext(Object.assign({
    console: { log() {}, warn() {}, error(...args) { errors.push(args); } },
    setTimeout, clearTimeout, Promise,
    t: (text) => text,
    Module: {},
    leaveStreamView() {},
    warningDialog() {},
    $: () => ({ prop: () => false, css() {}, text() {} }),
  }, overrides));
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../wasm/platform/messages.js'), 'utf8'), context);
  return { context, errors };
}

test('a failing stream cleanup never throws into the Wasm module', () => {
  let left = 0;
  // Without a selected host, refreshing the server info after the stream fails
  const { context, errors } = load({ leaveStreamView() { left++; } });
  assert.doesNotThrow(() => context.handleMessage('streamTerminated: -101'));
  assert.strictEqual(left, 1);
  assert.strictEqual(errors.length, 1);
});

test('requests after a failing callback still complete', async () => {
  const { context, errors } = load({ Module: { openUrl(id) { context2.ids.push(id); } } });
  const context2 = { ids: [] };
  context.callbacks[99] = { resolve() { throw new Error('broken'); } };
  assert.doesNotThrow(() => context.handlePromiseMessage(99, 'resolve', ''));
  assert.strictEqual(errors.length, 1);

  const request = context.sendMessage('openUrl', ['http://host/', null, false, 5000]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(context2.ids.length, 1);
  context.handlePromiseMessage(context2.ids[0], 'resolve', 'answer');
  assert.strictEqual(await request, 'answer');
});
