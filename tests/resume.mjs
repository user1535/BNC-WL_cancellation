import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Read-only restart validation. Never signs or submits a user/cancellation transaction.
const root = fileURLToPath(new URL('../', import.meta.url));
const out = path.resolve(process.env.VALIDATION_DIR || path.join(root, 'results/validation'));
const original = JSON.parse(await fs.readFile(path.join(out, 'browser-summary.json')));
assert.equal(original.result, 'passed', 'complete the browser asset validation before restart verification');
const base = process.env.BASE_URL || 'http://127.0.0.1:8680';
assert(['127.0.0.1', 'localhost'].includes(new URL(base).hostname), 'local server required');
const config = await (await fetch(`${base}/api/config`)).json();
const state = await (await fetch(`${base}/api/status`)).json();
assert(state.watcher.running);
assert.equal(state.sessionId, original.sessionId, 'session changed');
assert.equal(state.claims.length, original.finalStatus.claims.length, 'claim history changed');
assert.deepEqual(state.sources, original.finalStatus.sources, 'lock/burn source history changed');
assert.equal(state.chains.b.totalSupply, '0');
assert.equal(state.chains.a.vaultBalance, '0');
assert.equal(state.chains.a.totalLocked, original.finalStatus.chains.a.totalLocked);
assert.equal(state.chains.a.totalUnlocked, original.finalStatus.chains.a.totalUnlocked);
assert(!config.abis.a.some(item => item.type === 'function' && ['balanceOf', 'totalSupply', 'transfer', 'approve'].includes(item.name)), 'native Vault unexpectedly exposes ERC-20');
for (const key of ['a', 'b']) {
  assert.equal(state.chains[key].bridge, original.finalStatus.chains[key].bridge);
  assert.equal(state.chains[key].deploymentTxHash, original.finalStatus.chains[key].deploymentTxHash);
}
const rpc = async (key, method, params) => (await (await fetch(`${base}/rpc/${key}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json());
const preservedReceipts = [];
for (const step of [...original.steps, ...original.cancellations]) {
  const expected = JSON.parse(await fs.readFile(path.join(out, step.receipt)));
  const actual = (await rpc(step.chain, 'eth_getTransactionReceipt', [step.txHash])).result;
  assert.deepEqual(actual, expected, `receipt changed: ${step.txHash}`);
  preservedReceipts.push(step.txHash);
}
assert.equal(preservedReceipts.length, 10, 'eight browser transactions and two automatic cancellations must be preserved');
for (const claim of original.finalStatus.claims) {
  const restored = state.claims.find(item => item.chain === claim.chain && item.claimId === claim.claimId);
  assert.equal(restored.status, claim.status);
  assert.equal(restored.consumed, claim.consumed);
  assert.equal(restored.txHash, claim.txHash);
  assert.equal(restored.cancelTxHash, claim.cancelTxHash);
  assert.equal(restored.executeTxHash, claim.executeTxHash);
}
for (const key of ['a', 'b']) {
  const balance = await rpc(key, 'eth_getBalance', [original.wallet, 'latest']);
  assert.equal(BigInt(balance.result).toString(), original.nativeBalancesAfter[key], 'browser wallet native balance changed after restart');
}
const blockedUnsigned = await rpc('a', 'eth_sendTransaction', [{ from: config.accounts[0], to: config.accounts[1], value: '0x1' }]);
assert(blockedUnsigned.error, 'unsigned user transaction proxy must be denied');
const deniedStop = await fetch(`${base}/api/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'invalid' }) });
assert.equal(deniedStop.status, 403);
const source = process.env.PLAYWRIGHT_MODULE || process.env.BNC_PLAYWRIGHT_MODULE || 'playwright';
const { chromium } = await import(source.startsWith('/') ? pathToFileURL(source).href : source);
const browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE ? {executablePath: process.env.BROWSER_EXECUTABLE} : {}), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1080 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
try {
  await page.goto(base);
  await page.locator('#connect-wallet:enabled').waitFor();
  await page.locator('#connect-wallet').click();
  await page.waitForFunction(() => document.getElementById('wallet-address').textContent.trim().startsWith('0x'));
  assert(!/\bxWL\b/i.test(await page.locator('body').innerText()), 'UI must not offer xWL');
  for (const claim of state.claims) await page.locator(`tr[data-claim-id="${claim.claimId}"][data-status="${claim.status === 2 ? 'cancelled' : 'executed'}"]`).waitFor();
  assert(await page.locator('#submit-claim-button').isDisabled(), 'completed source must not enable duplicate claim');
  await page.evaluate(async () => { await document.fonts.ready; window.scrollTo(0, 0); });
  assert(await page.evaluate(() => document.fonts.check('14px LocalKorean')), 'local Korean font did not load');
  await page.screenshot({ path: path.join(out, 'restored-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(out, 'restored-mobile.png'), fullPage: true });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile horizontal overflow');
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
const report = { result: 'passed', checkedAt: new Date().toISOString(), sessionId: state.sessionId, preservedReceipts,
  sameContracts: true, sameClaimStatuses: true, sameSourceHistory: true, sameNativeBalances: true, nativeVaultHasNoERC20: true, watcherRunning: true, unsignedRPCDenied: true, unauthenticatedStopDenied: true,
  duplicateClaimDisabled: true, koreanFontLoaded: true, mobileOverflow: false, transactionsSubmitted: 0, state };
await fs.writeFile(path.join(out, 'restart-summary.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ result: report.result, preservedReceipts: preservedReceipts.length, transactionsSubmitted: 0 }));
