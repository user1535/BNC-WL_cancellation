import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

// Asset transactions are created only by clicking the browser wallet UI.
// Node reads the public status endpoint and writes validation artifacts.
const root = fileURLToPath(new URL('../', import.meta.url));
const base = process.env.BASE_URL || 'http://127.0.0.1:8680';
const out = path.resolve(process.env.VALIDATION_DIR || path.join(root, 'results/validation'));
assert(['127.0.0.1', 'localhost'].includes(new URL(base).hostname), 'local server required');
await fs.mkdir(out, {recursive: true});
try {
  const previous = JSON.parse(await fs.readFile(path.join(out, 'browser-summary.json'), 'utf8'));
  const current = await (await fetch(new URL('/api/status', base))).json();
  if (previous.result === 'passed' && previous.sessionId === current.sessionId) {
    console.log(JSON.stringify({ result: 'skipped-completed', sessionId: current.sessionId, transactionsSubmitted: 0, evidence: out }));
    process.exit(0);
  }
  throw new Error('Existing validation output requires inspection. Preserve it and choose a new VALIDATION_DIR before another asset test.');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const playwrightModule = process.env.PLAYWRIGHT_MODULE || process.env.BNC_PLAYWRIGHT_MODULE || 'playwright';
const {chromium} = await import(playwrightModule.startsWith('/') ? pathToFileURL(playwrightModule).href : playwrightModule);
const report = {
  startedAt: new Date().toISOString(), baseUrl: base,
  scope: 'local chains 31337/31338; browser fixture wallet; automatic cancellation watcher',
  wallClockChallengeWait: true, steps: [], checks: [], browserErrors: [], dialogs: [],
};
const save = () => fs.writeFile(path.join(out, 'browser-summary.json'), JSON.stringify(report, null, 2) + '\n');
await save();
const browser = await chromium.launch({
  headless: true,
  ...(process.env.BROWSER_EXECUTABLE ? {executablePath: process.env.BROWSER_EXECUTABLE} : {}),
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const context = await browser.newContext({viewport: {width: 1440, height: 1080}});
const page = await context.newPage();
page.on('pageerror', error => report.browserErrors.push(error.message));
page.on('dialog', async dialog => {
  report.dialogs.push({type: dialog.type(), message: dialog.message()});
  await dialog.accept();
});
let config;
let wallet;

async function status() {
  const response = await fetch(new URL('/api/status', base));
  assert(response.ok, `status HTTP ${response.status}`);
  return response.json();
}
async function until(label, predicate, timeout = 45000) {
  const started = Date.now();
  let latest;
  while (Date.now() - started < timeout) {
    latest = await status();
    if (await predicate(latest)) return latest;
    await page.waitForTimeout(400);
  }
  throw Error(`${label}: timed out; last status ${JSON.stringify(latest)}`);
}
async function fill(selector, value) {
  const element = page.locator(selector);
  if (await element.evaluate(node => node.tagName === 'SELECT')) await element.selectOption(String(value));
  else await element.fill(String(value));
}
async function clickTx(name, selector, chain, expected) {
  console.log(`browser: ${name}`);
  const result = page.locator('#tx-result');
  const previous = await result.getAttribute('data-hash');
  await page.locator(selector).click();
  await page.waitForFunction(oldHash => {
    const result = document.getElementById('tx-result');
    const notice = document.getElementById('notice');
    return (result?.dataset.hash && result.dataset.hash !== oldHash) || notice?.dataset.error === 'true';
  }, previous, {timeout: 45000});
  const error = page.locator('#notice[data-error="true"]');
  if (await error.count()) throw Error(`${name}: ${await error.innerText()}`);
  const txHash = await result.getAttribute('data-hash');
  assert.match(txHash || '', /^0x[0-9a-fA-F]{64}$/, `${name} receipt hash`);
  const receipt = await rpc(chain, 'eth_getTransactionReceipt', [txHash]);
  assert(receipt, `${name} missing chain receipt`);
  assert.equal(BigInt(receipt.status), 1n, `${name} transaction reverted`);
  assert.equal(receipt.from.toLowerCase(), wallet.toLowerCase(), `${name} was not signed by browser user`);
  await fs.writeFile(path.join(out, `${name}-receipt.json`), JSON.stringify(receipt, null, 2) + '\n');
  report.steps.push({name, chain, txHash, from: receipt.from, blockNumber: Number(BigInt(receipt.blockNumber)), receipt: `${name}-receipt.json`});
  await save();
  return expected ? until(name, expected) : status();
}
async function rpc(chain, method, params) {
  assert(['eth_getTransactionReceipt', 'eth_call', 'eth_getBalance'].includes(method), 'validation RPC is read-only');
  const rpcUrl = config.chains[chain].rpc || `/rpc/${chain}`;
  return page.evaluate(async ({rpcUrl, method, params}) => {
    const response = await fetch(rpcUrl, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})});
    const value = await response.json();
    if (value.error) throw Error(value.error.message);
    return value.result;
  }, {rpcUrl, method, params});
}
async function assertExecutionReverts(chain, claimId, label) {
  const result = await page.evaluate(async ({chain, claimId, wallet}) => {
    const config = await (await fetch('/api/config')).json();
    const {Interface} = await import('/vendor/ethers.mjs');
    const iface = new Interface(['function executeClaim(bytes32)']);
    const response = await fetch(config.chains[chain].rpc || `/rpc/${chain}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 2, method: 'eth_call', params: [{from: wallet, to: config.chains[chain].bridge, data: iface.encodeFunctionData('executeClaim', [claimId])}, 'latest']})});
    return response.json();
  }, {chain, claimId, wallet});
  assert(result.error, `${label}: executeClaim unexpectedly succeeded`);
  report.checks.push({name: label, passed: true, rpcError: result.error.message});
  await save();
}
async function balances(expectedA, expectedB, expectedVault, label) {
  const s = await until(label, value => BigInt(value.chains.a.totalSupply) === expectedA && BigInt(value.chains.b.totalSupply) === expectedB && BigInt(value.chains.a.vaultBalance) === expectedVault);
  report.checks.push({name: label, passed: true, totalSupplyA: s.chains.a.totalSupply, totalSupplyB: s.chains.b.totalSupply, vaultBalance: s.chains.a.vaultBalance});
  await save();
  return s;
}
async function executeAfterDelay(claim, label) {
  await assertExecutionReverts(claim.chain, claim.claimId, `${label}-early-execution-rejected`);
  const startedAt = Date.now();
  await until(`${label} challenge period`, value => {
    const fresh = value.claims.find(candidate => candidate.chain === claim.chain && candidate.claimId === claim.claimId);
    assert.equal(fresh?.status, 1, `${label} valid claim was cancelled`);
    return value.chains[claim.chain].timestamp >= fresh.executeAfter;
  }, 60000);
  report.checks.push({name: `${label}-challenge-wait`, passed: true, waitedMilliseconds: Date.now() - startedAt, executeAfter: claim.executeAfter});
  await page.waitForFunction(({id, chain}) => [...document.querySelectorAll('[data-testid="execute-claim"]')].some(button => button.dataset.claimId === id && (!button.dataset.chain || button.dataset.chain === chain) && !button.disabled), {id: claim.claimId, chain: claim.chain});
  return clickTx(label, `[data-testid="execute-claim"][data-claim-id="${claim.claimId}"]`, claim.chain, s => s.claims.some(c => c.chain === claim.chain && c.claimId === claim.claimId && c.status === 3 && c.consumed));
}

try {
  const response = await fetch(new URL('/api/config', base));
  assert(response.ok, `config HTTP ${response.status}`);
  config = await response.json();
  assert.equal(Number(config.chains.a.chainId), 31337);
  assert.equal(Number(config.chains.b.chainId), 31338);
  report.challengeSeconds = Number(config.challengeSeconds);
  assert(report.challengeSeconds > 0, 'positive challenge period required');
  const initial = await status();
  report.sessionId = initial.sessionId;
  report.initialStatus = initial;
  assert(initial.watcher.running, 'automatic watcher must be running');
  assert.equal(initial.watcher.mode, 'auto-cancel');
  assert.equal(BigInt(initial.chains.a.totalSupply), 0n, 'use fresh validation state');
  assert.equal(BigInt(initial.chains.b.totalSupply), 0n, 'use fresh validation state');
  assert.equal(BigInt(initial.chains.a.vaultBalance), 0n, 'use fresh validation state');
  await page.goto(base);
  await page.locator('#connect-wallet').waitFor();
  await fill('#account-select', '1');
  await page.locator('#connect-wallet').click();
  await page.waitForFunction(() => /^0x[0-9a-fA-F]{40}$/.test(document.getElementById('wallet-address')?.textContent.trim() || ''));
  wallet = (await page.locator('#wallet-address').innerText()).trim();
  report.wallet = wallet;
  await page.screenshot({path: path.join(out, 'browser-initial.png'), fullPage: true});
  const unit = 10n ** 18n;
  await fill('#deposit-amount', '3');
  await clickTx('deposit-3-wl', '#deposit-button', 'a');
  await balances(3n * unit, 0n, 3n * unit, 'deposit-one-to-one');

  await fill('#source-chain', 'a');
  await fill('#burn-amount', '1');
  await fill('#burn-recipient', wallet);
  const afterBurn = await clickTx('burn-1-xwl', '#burn-button', 'a', s => s.burns.some(b => b.chain === 'a'));
  const forwardBurn = afterBurn.burns.filter(b => b.chain === 'a').at(-1);
  await balances(2n * unit, 0n, 3n * unit, 'forward-burn-locks-collateral');
  await fill('#burn-select', forwardBurn.transferId);
  const forwardSubmitted = await clickTx('submit-forward-claim', '#submit-claim-button', 'b', s => s.claims.some(c => c.chain === 'b' && c.transferId === forwardBurn.transferId));
  const forwardClaim = forwardSubmitted.claims.find(c => c.chain === 'b' && c.transferId === forwardBurn.transferId);
  assert.equal(BigInt(forwardClaim.amount), unit);
  await executeAfterDelay(forwardClaim, 'execute-forward-claim');
  await balances(2n * unit, unit, 3n * unit, 'forward-claim-mints-on-b');

  await fill('#source-chain', 'b');
  await fill('#burn-amount', '1');
  await fill('#burn-recipient', wallet);
  const afterReturnBurn = await clickTx('burn-1-wwl', '#burn-button', 'b', s => s.burns.some(b => b.chain === 'b'));
  const returnBurn = afterReturnBurn.burns.filter(b => b.chain === 'b').at(-1);
  await fill('#burn-select', returnBurn.transferId);
  const returnSubmitted = await clickTx('submit-return-claim', '#submit-claim-button', 'a', s => s.claims.some(c => c.chain === 'a' && c.transferId === returnBurn.transferId));
  const returnClaim = returnSubmitted.claims.find(c => c.chain === 'a' && c.transferId === returnBurn.transferId);
  await executeAfterDelay(returnClaim, 'execute-return-claim');
  await balances(3n * unit, 0n, 3n * unit, 'return-restores-xwl');
  await fill('#redeem-amount', '3');
  await clickTx('redeem-3-xwl', '#redeem-button', 'a');
  await balances(0n, 0n, 0n, 'roundtrip-collateral-and-supplies-zero');

  const prior = await status();
  const knownClaims = new Set(prior.claims.map(c => `${c.chain}:${c.claimId}`));
  const malicious = await clickTx('submit-invalid-claim', '#bad-claim-button', 'b', s => s.claims.some(c => !knownClaims.has(`${c.chain}:${c.claimId}`)));
  const invalidClaim = malicious.claims.find(c => !knownClaims.has(`${c.chain}:${c.claimId}`));
  assert.equal(invalidClaim.chain, 'b', 'invalid test targets chain B');
  const cancelled = await until('watcher automatic cancellation', s => s.claims.some(c => c.chain === invalidClaim.chain && c.claimId === invalidClaim.claimId && c.status === 2 && c.cancelTxHash));
  const cancelledClaim = cancelled.claims.find(c => c.chain === invalidClaim.chain && c.claimId === invalidClaim.claimId);
  const cancellationReceipt = await rpc('b', 'eth_getTransactionReceipt', [cancelledClaim.cancelTxHash]);
  assert.equal(BigInt(cancellationReceipt.status), 1n, 'watcher cancellation reverted');
  assert.equal(cancellationReceipt.from.toLowerCase(), config.canceller.toLowerCase(), 'cancellation must use configured watcher account');
  await fs.writeFile(path.join(out, 'watcher-cancel-receipt.json'), JSON.stringify(cancellationReceipt, null, 2) + '\n');
  report.cancellation = {claimId: cancelledClaim.claimId, transferId: cancelledClaim.transferId, txHash: cancelledClaim.cancelTxHash, from: cancellationReceipt.from, receipt: 'watcher-cancel-receipt.json'};
  assert(cancelled.watcher.checks.some(c => c.claimId === cancelledClaim.claimId && c.decision === 'cancelled' && c.txHash === cancelledClaim.cancelTxHash), 'watcher audit entry missing');
  for (const claim of [forwardClaim, returnClaim]) {
    assert(cancelled.watcher.checks.some(c => c.claimId === claim.claimId && c.chain === claim.chain && c.decision === 'valid'), 'valid source burn watcher audit entry missing');
  }
  await assertExecutionReverts('b', cancelledClaim.claimId, 'cancelled-claim-cannot-execute');
  await balances(0n, 0n, 0n, 'invalid-claim-does-not-mint');
  assert.equal(report.browserErrors.length, 0, `browser errors: ${report.browserErrors.join('; ')}`);
  await page.locator(`tr[data-claim-id="${cancelledClaim.claimId}"][data-status="cancelled"]`).waitFor();
  await page.evaluate(async () => { await document.fonts.ready; window.scrollTo(0, 0); });
  await page.screenshot({path: path.join(out, 'browser-complete.png'), fullPage: true});
  await page.setViewportSize({width: 390, height: 844});
  await page.screenshot({path: path.join(out, 'browser-mobile.png'), fullPage: true});
  assert(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)), 'mobile horizontal overflow');
  report.finalStatus = await status();
  report.browserSignedTransactions = report.steps.length;
  report.automaticCancellationTransactions = 1;
  report.result = 'passed';
  report.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({result: report.result, browserSignedTransactions: report.browserSignedTransactions, automaticCancellationTransactions: 1, validationDirectory: out}));
} catch (error) {
  report.result = 'failed';
  report.error = {message: error.message, stack: error.stack};
  report.finishedAt = new Date().toISOString();
  try {report.finalStatus = await status();} catch {}
  await save();
  try {await page.screenshot({path: path.join(out, 'browser-failure.png'), fullPage: true});} catch {}
  throw error;
} finally {
  await browser.close();
}
