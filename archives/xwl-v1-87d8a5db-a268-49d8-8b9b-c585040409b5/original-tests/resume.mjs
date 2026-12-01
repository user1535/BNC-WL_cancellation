import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Read-only restart validation. Never signs or submits a user/cancellation transaction.
const root = fileURLToPath(new URL('../', import.meta.url));
const out = path.join(root, 'results/validation');
const original = JSON.parse(await fs.readFile(path.join(out, 'browser-summary.json')));
const base = 'http://127.0.0.1:8680';
const config = await (await fetch(`${base}/api/config`)).json();
const state = await (await fetch(`${base}/api/status`)).json();
assert(state.watcher.running);
assert.equal(state.sessionId, original.sessionId, 'session changed');
assert.equal(state.claims.length, original.finalStatus.claims.length, 'claim history changed');
assert.equal(state.burns.length, original.finalStatus.burns.length, 'burn history changed');
assert.equal(state.chains.a.totalSupply, '0');
assert.equal(state.chains.b.totalSupply, '0');
assert.equal(state.chains.a.vaultBalance, '0');
for (const key of ['a', 'b']) {
  assert.equal(state.chains[key].bridge, original.finalStatus.chains[key].bridge);
  assert.equal(state.chains[key].deploymentTxHash, original.finalStatus.chains[key].deploymentTxHash);
}
const rpc = async (key, method, params) => (await (await fetch(`${base}/rpc/${key}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json());
const preservedReceipts = [];
for (const step of [...original.steps, { chain: 'b', txHash: original.cancellation.txHash, receipt: original.cancellation.receipt }]) {
  const expected = JSON.parse(await fs.readFile(path.join(out, step.receipt)));
  const actual = (await rpc(step.chain, 'eth_getTransactionReceipt', [step.txHash])).result;
  assert.deepEqual(actual, expected, `receipt changed: ${step.txHash}`);
  preservedReceipts.push(step.txHash);
}
for (const claim of original.finalStatus.claims) {
  const restored = state.claims.find(item => item.chain === claim.chain && item.claimId === claim.claimId);
  assert.equal(restored.status, claim.status);
  assert.equal(restored.consumed, claim.consumed);
}
const blockedUnsigned = await rpc('a', 'eth_sendTransaction', [{ from: config.accounts[0], to: config.accounts[1], value: '0x1' }]);
assert(blockedUnsigned.error, 'unsigned user transaction proxy must be denied');
const deniedStop = await fetch(`${base}/api/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'invalid' }) });
assert.equal(deniedStop.status, 403);
const source = process.env.PLAYWRIGHT_MODULE || 'playwright';
const { chromium } = await import(source.startsWith('/') ? pathToFileURL(source).href : source);
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1080 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
try {
  await page.goto(base);
  await page.locator('#connect-wallet:enabled').waitFor();
  await page.locator('#connect-wallet').click();
  await page.waitForFunction(() => document.getElementById('wallet-address').textContent.trim().startsWith('0x'));
  for (const claim of state.claims) await page.locator(`tr[data-claim-id="${claim.claimId}"][data-status="${claim.status === 2 ? 'cancelled' : 'executed'}"]`).waitFor();
  assert(await page.locator('#submit-claim-button').isDisabled(), 'completed burn must not enable duplicate claim');
  await page.evaluate(async () => { await document.fonts.ready; window.scrollTo(0, 0); });
  assert(await page.evaluate(() => document.fonts.check('14px LocalKorean')), 'local Korean font did not load');
  await page.screenshot({ path: path.join(out, 'restored-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(out, 'restored-mobile.png'), fullPage: true });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile horizontal overflow');
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
const report = { result: 'passed', checkedAt: new Date().toISOString(), sessionId: state.sessionId, preservedReceipts,
  sameContracts: true, sameClaimStatuses: true, sameBurnHistory: true, watcherRunning: true, unsignedRPCDenied: true, unauthenticatedStopDenied: true,
  duplicateClaimDisabled: true, koreanFontLoaded: true, mobileOverflow: false, transactionsSubmitted: 0, state };
await fs.writeFile(path.join(out, 'restart-summary.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ result: report.result, preservedReceipts: preservedReceipts.length, transactionsSubmitted: 0 }));
