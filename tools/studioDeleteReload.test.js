'use strict';

// Studio's delete of the clip that is playing, in the web shim: the page reloads (to let go of
// the files) only once the move to the Recycle Bin worked, and tells the caller so, which must
// then not ask for the move a second time; a failed move keeps the page, so the caller can say
// why. The reloaded page picks up the note once.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../web/electronApiShim.js'), 'utf8');

function load(answer) {
  const moves = [];
  const reloads = [];
  const stored = new Map();
  const fetch = async (url, opts = {}) => {
    if (url === '/api/studio/trashFolder') {
      moves.push(JSON.parse(opts.body));
      return { ok: answer.status === undefined, status: answer.status || 200, statusText: 'Forbidden', json: async () => answer.body };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const noop = () => {};
  const el = () => ({ dataset: {}, style: {}, addEventListener: noop, append: noop, querySelector: () => null });
  const window = { addEventListener: noop, open: noop };
  const ctx = {
    window, fetch, console: { warn: noop, log: noop, error: noop },
    location: { search: '', pathname: '/studio/index.html', href: '', reload: () => reloads.push(true) }, top: {},
    sessionStorage: {
      getItem: (k) => (stored.has(k) ? stored.get(k) : null),
      setItem: (k, v) => stored.set(k, String(v)),
      removeItem: (k) => stored.delete(k),
    },
    document: { documentElement: el(), addEventListener: noop, createElement: el, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], body: el() },
    crypto: { randomUUID: () => 'test-client' }, navigator: { userAgent: 'node' },
    URLSearchParams, setTimeout, clearTimeout, Date, Promise, Map, Set, Object, JSON, Number, String, Error, Boolean, Array,
    EventSource: function () { return { addEventListener: noop, close: noop }; },
  };
  ctx.self = ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  return { api: window.electronAPI, moves, reloads, stored };
}

// (the shim's objects come from another realm: compare them as plain data)
const plain = (x) => JSON.parse(JSON.stringify(x));

test('a failed move keeps the page and gives the reason back', async () => {
  const refused = load({ body: { success: false, error: 'Nothing to move to the Recycle Bin in that folder.' } });
  const result = await refused.api.deleteFolderWithReload('/footage/car/TeslaCam/SavedClips/E1', '/footage/car');
  assert.deepEqual(plain(result), { success: false, error: 'Nothing to move to the Recycle Bin in that folder.' });
  assert.equal(refused.reloads.length, 0);
  assert.equal(refused.stored.size, 0);
  // an error answer as well
  const denied = load({ status: 403, body: { error: 'Not inside a vehicle share.' } });
  assert.deepEqual(plain(await denied.api.deleteFolderWithReload('/etc', '/footage/car')), { success: false, error: 'Not inside a vehicle share.' });
  assert.equal(denied.reloads.length, 0);
  assert.equal(denied.stored.size, 0);
});

test('a move that worked reloads once, leaves the note and says it is reloading', async () => {
  const { api, moves, reloads, stored } = load({ body: { success: true } });
  const result = await api.deleteFolderWithReload('/footage/car/TeslaCam/SavedClips/E1', '/footage/car');
  assert.equal(result.success, true);
  assert.equal(result.reloading, true);
  assert.deepEqual(moves, [{ path: '/footage/car/TeslaCam/SavedClips/E1' }]);
  assert.equal(reloads.length, 1);
  assert.deepEqual(JSON.parse(stored.get('sm-pending-delete')),
    { success: true, folderPath: '/footage/car/TeslaCam/SavedClips/E1', baseFolderPath: '/footage/car' });
  // the reloaded page reads the note once
  assert.deepEqual(plain(await api.checkPendingDelete()),
    { hasPending: true, success: true, folderPath: '/footage/car/TeslaCam/SavedClips/E1', baseFolderPath: '/footage/car' });
  assert.deepEqual(plain(await api.checkPendingDelete()), { hasPending: false });
});
