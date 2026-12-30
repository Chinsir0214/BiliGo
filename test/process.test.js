const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { killProcessTree } = require('../src/infra/process');

for (const status of [{ exitCode: 0 }, { signalCode: 'SIGKILL' }]) {
  test('resolves immediately after close with ' + Object.keys(status)[0], async t => {
    const child = Object.assign(new EventEmitter(), status, { kill: t.mock.fn() });
    child.emit('close');
    const stopped = killProcessTree(child, { forceAfterMs: 100 });
    assert.equal(await Promise.race([stopped, Promise.resolve('pending')]), undefined);
    assert.equal(child.listenerCount('close'), 0);
    assert.equal(child.kill.mock.callCount(), 0);
  });
}

test('taskkill error clears its unrefed deadline', { skip: process.platform !== 'win32' }, async t => {
  const child = Object.assign(new EventEmitter(), { pid: 1234, kill: t.mock.fn() });
  const helper = Object.assign(new EventEmitter(), { kill: t.mock.fn() });
  const timers = t.mock.method(globalThis, 'setTimeout');
  const stopped = killProcessTree(child, { spawnProcess: () => helper, forceAfterMs: 5 });
  const deadline = timers.mock.calls.at(-1).result;
  assert.equal(deadline.hasRef(), false);
  helper.emit('error', new Error('taskkill unavailable'));
  child.emit('close');
  await stopped;
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(helper.kill.mock.callCount(), 0);
  assert.deepEqual(child.kill.mock.calls[0].arguments, ['SIGTERM']);
});

for (const state of ['running', 'exited', 'closed']) {
  test('Windows taskkill deadline after the target closes with helper ' + state,
    { skip: process.platform !== 'win32' }, async t => {
      const child = Object.assign(new EventEmitter(), { pid: 1234, kill: t.mock.fn() });
      const helper = Object.assign(new EventEmitter(), { kill: t.mock.fn() });
      const spawnProcess = t.mock.fn(() => helper);
      const stopped = killProcessTree(child, { spawnProcess, forceAfterMs: 5 });
      assert.equal(spawnProcess.mock.calls[0].arguments[2].stdio, 'ignore');
      child.emit('close', 0);
      if (state === 'closed') helper.emit('close', 0);
      if (state === 'exited') helper.exitCode = 0;
      await stopped;
      await new Promise(resolve => setTimeout(resolve, 15));
      assert.equal(child.kill.mock.callCount(), 0);
      assert.deepEqual(helper.kill.mock.calls.map(call => call.arguments), state === 'running' ? [['SIGKILL']] : []);
    });
}
