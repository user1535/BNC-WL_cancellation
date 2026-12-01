import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Interface } from '../web/vendor/ethers.mjs';

// Lifecycle plus read-only RPC verification. No wallet or asset transaction API.
const root = fileURLToPath(new URL('../', import.meta.url));
const out = path.join(root, 'results/validation/auto-claim-20261201');
const target = path.join(out, 'restart-summary.json');
const base = 'http://127.0.0.1:8680';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function json(route) {
  const response = await fetch(base + route);
  assert(response.ok, `HTTP ${response.status}`);
  return response.json();
}
async function rpc(chain, method, params) {
  assert(['eth_getTransactionReceipt', 'eth_getBalance', 'eth_call'].includes(method));
  const response = await fetch(`${base}/rpc/${chain}`, { method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({jsonrpc:'2.0', id:1, method, params}) });
  const value = await response.json();
  if (value.error) throw Error(value.error.message);
  return value.result;
}
const report = {startedAt: new Date().toISOString(), transactionsSubmitted: 0, deploymentTransactionsSubmitted: 0};
const save = () => fs.writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
const config = await json('/api/config');
if (fs.existsSync(target)) {
  const old = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert(old.result === 'passed' && old.sessionId === config.sessionId, 'Inspect existing evidence before rerunning.');
  console.log(JSON.stringify({result:'skipped-completed', transactionsSubmitted:0, evidence:target}));
  process.exit(0);
}
const validation = JSON.parse(fs.readFileSync(path.join(out, 'browser-summary.json'), 'utf8'));
assert.equal(validation.result, 'passed');
assert.equal(validation.sessionId, config.sessionId);
report.sessionId = config.sessionId;
const manifestPath = path.join(root, 'runtime/session.json');
const manifestBefore = fs.readFileSync(manifestPath, 'utf8');
const before = await json('/api/status');
assert(before.watcher.running);
assert.equal(before.claims.filter(claim => claim.status === 1).length, 0, 'Wait for active claims before maintenance.');
const iface = new Interface(config.abis.b);
async function balances() {
  return {
    a: await rpc('a', 'eth_getBalance', [validation.wallet, 'latest']),
    b: await rpc('b', 'eth_getBalance', [validation.wallet, 'latest']),
    wwl: await rpc('b', 'eth_call', [{to: config.chains.b.bridge, data: iface.encodeFunctionData('balanceOf', [validation.wallet])}, 'latest']),
  };
}
const balancesBefore = await balances();
report.before = {sourceCount: before.sources.length, claimCount: before.claims.length, balances: balancesBefore};
save();
try {
  const stop = spawn(process.execPath, [path.join(root, 'scripts/stop.mjs')], {cwd:root, stdio:['ignore','pipe','pipe']});
  let stopOutput = '';
  stop.stdout.on('data', data => stopOutput += data);
  stop.stderr.on('data', data => stopOutput += data);
  assert.equal(await new Promise((resolve, reject) => {stop.once('error',reject); stop.once('exit',resolve);}), 0, stopOutput);
  report.stopOutput = stopOutput.trim();
  report.snapshots = [];
  for (const name of ['a-state.json','b-state.json','a-state.previous.json','b-state.previous.json']) {
    const file = path.join(root,'runtime',name);
    const content = fs.readFileSync(file,'utf8');
    const state = JSON.parse(content);
    assert(state.accounts && Array.isArray(state.blocks) && Array.isArray(state.transactions));
    report.snapshots.push({name, size:Buffer.byteLength(content), blockNumber:state.best_block_number, validJSON:true});
  }
  save();
  const fd = fs.openSync(path.join(root,'runtime/launcher.log'),'a');
  const launcher = spawn('bash',[path.join(root,'scripts/run.sh')], {cwd:root, detached:true, stdio:['ignore',fd,fd]});
  launcher.unref();
  fs.closeSync(fd);
  let after;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const candidate = await json('/api/status');
      if (candidate.sessionId === report.sessionId && candidate.watcher.running) {after = candidate; break;}
    } catch {}
    await sleep(400);
  }
  assert(after, 'Server did not resume with original session. Inspect launcher log.');
  assert.equal(fs.readFileSync(manifestPath,'utf8'), manifestBefore, 'No new deployment or binding');
  assert.deepEqual(after.sources, before.sources, 'Source events retained');
  assert.deepEqual(after.claims, before.claims, 'Claims, execution status and hashes retained');
  assert.equal(after.chains.a.vaultBalance, before.chains.a.vaultBalance);
  assert.equal(after.chains.b.totalSupply, before.chains.b.totalSupply);
  assert.deepEqual(await balances(), balancesBefore, 'No new user gas or asset movement');
  report.receipts = [];
  for (const step of validation.steps) {
    const expected = JSON.parse(fs.readFileSync(path.join(out,step.receipt),'utf8'));
    assert.deepEqual(await rpc(step.chain,'eth_getTransactionReceipt',[step.txHash]), expected);
    report.receipts.push({chain:step.chain, txHash:step.txHash, exactReceiptPreserved:true});
  }
  report.result = 'passed';
  report.after = {sourceCount:after.sources.length, claimCount:after.claims.length, balances:await balances()};
  report.finishedAt = new Date().toISOString();
  save();
  console.log(JSON.stringify({result:'passed', sessionId:report.sessionId, preservedReceipts:report.receipts.length, transactionsSubmitted:0, evidence:target}));
} catch (error) {
  report.result = 'failed'; report.error = error.message; report.finishedAt = new Date().toISOString(); save(); throw error;
}
