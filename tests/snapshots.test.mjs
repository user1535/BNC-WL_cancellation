import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import test from 'node:test';

// Evaluate only the launcher helpers. Never import/start the launcher, contact
// RPC, or read/write the project's runtime/ directory.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const launcher = fs.readFileSync(path.join(root, 'scripts/start.mjs'), 'utf8');
const helperStart = launcher.indexOf('function validateSnapshot');
const helperEnd = launcher.indexOf('async function stopChild');
assert(helperStart >= 0 && helperEnd > helperStart, 'Snapshot helper boundaries must exist');
const helpers = launcher.slice(helperStart, helperEnd);
const snapshot = number => JSON.stringify({
  block: { number: `0x${number.toString(16)}` }, accounts: {}, best_block_number: number,
  blocks: [], transactions: [], historical_states: null
});
const encoded = (number, compressed = true) => '0x' + (compressed ? gzipSync(snapshot(number)) : Buffer.from(snapshot(number))).toString('hex');

function fixture(t, fileSystem = fs) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'bnc-snapshot-test-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const context = vm.createContext({
    fs: fileSystem, path, gunzipSync, runtime, process, setTimeout, clearTimeout, Buffer,
    providers: {}, checkpointTask: null
  });
  vm.runInContext(helpers + '\nglobalThis.api = { validateSnapshot, saveSnapshot, checkpointSnapshots };', context);
  const a = path.join(runtime, 'a-state.json'), b = path.join(runtime, 'b-state.json');
  const previous = file => file.replace(/\.json$/, '.previous.json');
  return { ...context.api, context, runtime, a, b, previous };
}
const read = file => fs.readFileSync(file, 'utf8').trim();

// All inputs and state are generated test fixtures, never old chain evidence.
test('reject empty, invalid JSON, and incomplete snapshot structures', t => {
  const { validateSnapshot } = fixture(t);
  for (const candidate of ['', '  ', '{', '{}', 'null', '[]',
    JSON.stringify({ ...JSON.parse(snapshot(1)), accounts: [] }),
    JSON.stringify({ ...JSON.parse(snapshot(1)), transactions: null }),
    JSON.stringify({ ...JSON.parse(snapshot(1)), best_block_number: '1' })]) {
    assert.throws(() => validateSnapshot(candidate));
  }
  assert.equal(validateSnapshot(snapshot(1)), snapshot(1));
});

test('atomic replacement retains the previous complete generation', t => {
  const { saveSnapshot, a, previous, runtime } = fixture(t);
  saveSnapshot(a, snapshot(1));
  saveSnapshot(a, snapshot(2));
  saveSnapshot(a, snapshot(3));
  assert.equal(read(a), snapshot(3));
  assert.equal(read(previous(a)), snapshot(2));
  JSON.parse(read(a)); JSON.parse(read(previous(a)));
  assert(!fs.readdirSync(runtime).some(name => name.includes('.tmp-')));
});

test('corrupt new snapshot leaves both active and previous files unchanged', t => {
  const { saveSnapshot, a, previous } = fixture(t);
  saveSnapshot(a, snapshot(1)); saveSnapshot(a, snapshot(2));
  const before = [read(a), read(previous(a))];
  assert.throws(() => saveSnapshot(a, '{'));
  assert.deepEqual([read(a), read(previous(a))], before);
});

test('invalid second-chain dump is rejected before either active file changes', async t => {
  const { saveSnapshot, checkpointSnapshots, context, a, b, previous } = fixture(t);
  for (const file of [a, b]) { saveSnapshot(file, snapshot(1)); saveSnapshot(file, snapshot(2)); }
  const files = [a, b, previous(a), previous(b)], before = files.map(read);
  context.providers.a = { send: async method => { assert.equal(method, 'anvil_dumpState'); return encoded(3); } };
  context.providers.b = { send: async () => '0x7b' };
  await assert.rejects(checkpointSnapshots());
  assert.deepEqual(files.map(read), before);
});

test('concurrent checkpoint requests share one nonoverlapping dump per chain', async t => {
  const { checkpointSnapshots, context, a, b } = fixture(t);
  const calls = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  context.providers.a = { send: async () => { calls.push('a'); await gate; return encoded(4); } };
  context.providers.b = { send: async () => { calls.push('b'); return encoded(4); } };
  const first = checkpointSnapshots(), second = checkpointSnapshots(), third = checkpointSnapshots();
  assert.deepEqual(calls, ['a']);
  release();
  await Promise.all([first, second, third]);
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(read(a), snapshot(4)); assert.equal(read(b), snapshot(4));
});

test('RPC gzip and plain hex JSON both decode into complete state files', async t => {
  const { checkpointSnapshots, context, a, b } = fixture(t);
  context.providers.a = { send: async () => encoded(5, true) };
  context.providers.b = { send: async () => encoded(6, false) };
  await checkpointSnapshots();
  assert.equal(read(a), snapshot(5)); assert.equal(read(b), snapshot(6));
});

test('failed atomic rename preserves the active generation and removes temporary output', t => {
  let rejectTarget = null;
  const fileSystem = { ...fs, renameSync(from, to) {
    if (to === rejectTarget) throw new Error('Simulated interrupted promotion');
    fs.renameSync(from, to);
  } };
  const { saveSnapshot, a, previous, runtime } = fixture(t, fileSystem);
  saveSnapshot(a, snapshot(7));
  rejectTarget = a;
  assert.throws(() => saveSnapshot(a, snapshot(8)), /Simulated interrupted promotion/);
  assert.equal(read(a), snapshot(7)); assert.equal(read(previous(a)), snapshot(7));
  assert(!fs.readdirSync(runtime).some(name => name.includes('.tmp-')));
});
