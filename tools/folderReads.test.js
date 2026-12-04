'use strict';

// The Viewer reads a footage folder one read at a time (createExclusiveRunner in
// src/shared/asyncLifecycle.mjs, used by traverseDirectoryElectron in script.js).
// A read swaps in a new global folder structure and its scans fill it in across
// awaits, so two reads at once wrote into each other's: after a delete that
// reloads the page, the startup auto-load and the re-read for the delete read
// the folder a few ms apart, and the day could come back without its RecentClips.
// A read waits for the one before it only so long: a listing that never answers
// must not keep another folder from loading.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '../src/shared/asyncLifecycle.mjs')).href);

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

// a read in the Viewer's way: a new global structure, then two scans that write
// into whatever the global is by the time each one's listing comes back
function viewer() {
  const v = { structure: null, calls: [] };
  v.read = (key) => async ({ waited } = {}) => {
    v.calls.push({ key, waited });
    const mine = v.structure = { key, scans: [] };
    await tick();
    v.structure.scans.push(`${key}:recent`);
    await tick();
    v.structure.scans.push(`${key}:saved`);
    return mine;
  };
  return v;
}

test('two reads at once write into each other\'s structure (the bug)', async () => {
  const v = viewer();
  const [a, b] = await Promise.all([v.read('a')(), v.read('b')()]);
  assert.deepEqual(a.scans, []);
  assert.deepEqual(b.scans, ['a:recent', 'b:recent', 'a:saved', 'b:saved']);
});

test('a read of another folder waits for the one under way', async () => {
  const { createExclusiveRunner } = await load();
  const reads = createExclusiveRunner();
  const v = viewer();
  const first = reads.run('a', v.read('a'));
  const second = reads.run('b', v.read('b'));
  assert.equal(reads.busy, true);
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a.scans, ['a:recent', 'a:saved']);
  assert.deepEqual(b.scans, ['b:recent', 'b:saved']);
  assert.deepEqual(v.calls, [{ key: 'a', waited: false }, { key: 'b', waited: true }]);
  assert.equal(v.structure, b);
  assert.equal(reads.busy, false);
});

test('a read of the folder being read shares it', async () => {
  const { createExclusiveRunner } = await load();
  const reads = createExclusiveRunner();
  const v = viewer();
  assert.equal(reads.asked('a'), false);
  const first = reads.run('a', v.read('a'));
  await tick(); // under way
  const second = reads.run('a', v.read('a'));
  assert.equal(second, first);
  assert.equal(reads.asked('a'), true);
  assert.equal(reads.asked('b'), false);
  const a = await second;
  assert.deepEqual(a.scans, ['a:recent', 'a:saved']);
  assert.equal(v.calls.length, 1);
  assert.equal(reads.busy, false);
  // (once it is done a new read is a new read)
  await reads.run('a', v.read('a'));
  assert.equal(v.calls.length, 2);
});

test('fresh shares a read still waiting for its turn, not one under way', async () => {
  const { createExclusiveRunner } = await load();
  const reads = createExclusiveRunner();
  const v = viewer();
  const a = reads.run('a', v.read('a'));
  await tick(); // a under way
  const again = reads.run('a', v.read('a'), { fresh: true });
  assert.notEqual(again, a);
  const b = reads.run('b', v.read('b'));
  const waitingB = reads.run('b', v.read('b'), { fresh: true }); // b has not begun
  assert.equal(waitingB, b);
  const results = await Promise.all([a, again, b]);
  assert.deepEqual(results.map(r => r.scans), [
    ['a:recent', 'a:saved'], ['a:recent', 'a:saved'], ['b:recent', 'b:saved']
  ]);
  assert.deepEqual(v.calls.map(c => c.key), ['a', 'a', 'b']);
});

test('the read asked for last is the one that ends up loaded', async () => {
  const { createExclusiveRunner } = await load();
  const reads = createExclusiveRunner();
  const v = viewer();
  reads.run('a', v.read('a'));
  reads.run('b', v.read('b'));
  const last = await reads.run('a', v.read('a')); // b waits between: not shared with the first
  assert.deepEqual(v.calls.map(c => c.key), ['a', 'b', 'a']);
  assert.equal(v.structure, last);
});

test('a read that never finishes holds up the next one for maxWait at most', async () => {
  const { createExclusiveRunner } = await load();
  const reads = createExclusiveRunner({ maxWait: 20 });
  const v = viewer();
  reads.run('a', () => new Promise(() => {})); // a listing that never answers
  const asked = Date.now();
  const b = await reads.run('b', v.read('b'));
  assert.ok(Date.now() - asked >= 15);
  assert.deepEqual(b.scans, ['b:recent', 'b:saved']);
  assert.deepEqual(v.calls, [{ key: 'b', waited: true }]);
  assert.equal(reads.busy, false);
  // (the stuck read is not shared any more: its folder is read again)
  await reads.run('a', v.read('a'));
  assert.deepEqual(v.calls.map(c => c.key), ['b', 'a']);
  // one that finishes in time lets the next one start then (and leaves no
  // timer behind to keep the page, or node, waiting)
  const quick = createExclusiveRunner({ maxWait: 60000 });
  const before = Date.now();
  await Promise.all([quick.run('a', v.read('a')), quick.run('b', v.read('b'))]);
  assert.ok(Date.now() - before < 5000);
});

test('a read that fails does not hold up the ones after it', async () => {
  const { createExclusiveRunner } = await load();
  const reads = createExclusiveRunner();
  const v = viewer();
  const failed = reads.run('a', async () => { await tick(); throw new Error('gone'); });
  const threw = reads.run('b', () => { throw new Error('bad path'); });
  const next = reads.run('c', v.read('c'));
  await assert.rejects(failed, /gone/);
  await assert.rejects(threw, /bad path/);
  assert.deepEqual((await next).scans, ['c:recent', 'c:saved']);
  assert.equal(reads.busy, false);
});
