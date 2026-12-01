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
  scope: 'native WL lock on 31337 -> wWL mint on 31338 -> wWL burn -> native WL unlock; browser fixture wallet; automatic cancellation watcher',
  wallClockChallengeWait: true, steps: [], checks: [], cancellations: [], browserErrors: [], dialogs: [],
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
  report.steps.push({name, chain, txHash, from: receipt.from, blockNumber: Number(BigInt(receipt.blockNumber)), gasUsed: BigInt(receipt.gasUsed).toString(), effectiveGasPrice: BigInt(receipt.effectiveGasPrice).toString(), gasFee: (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString(), receipt: `${name}-receipt.json`});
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
async function balances(expectedB, expectedVault, label) {
  const s = await until(label, value => BigInt(value.chains.b.totalSupply) === expectedB && BigInt(value.chains.a.vaultBalance) === expectedVault);
  report.checks.push({name: label, passed: true, totalSupplyB: s.chains.b.totalSupply, vaultBalance: s.chains.a.vaultBalance});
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

async function sourceMatches(source, kind, amount) {
  assert.equal(source.kind, kind);
  assert.equal(BigInt(source.amount), amount);
  assert.equal(source.recipient.toLowerCase(), wallet.toLowerCase());
  assert.equal(source.sender.toLowerCase(), wallet.toLowerCase());
  const destination = source.chain === 'a' ? 'b' : 'a';
  assert.equal(Number(source.destinationChain), Number(config.chains[destination].chainId));
  assert.equal(source.destinationBridge.toLowerCase(), config.chains[destination].bridge.toLowerCase());
  const transferId = await page.evaluate(async ({source, config}) => {
    const {AbiCoder, keccak256} = await import('/vendor/ethers.mjs');
    return keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'address', 'uint256'], [config.chains[source.chain].chainId, config.chains[source.chain].bridge, source.nonce]));
  }, {source, config});
  assert.equal(source.transferId.toLowerCase(), transferId.toLowerCase(), 'source ID must bind source chain, contract and nonce');
  const receipt = await rpc(source.chain, 'eth_getTransactionReceipt', [source.txHash]);
  const events = await parsedEvents(source.chain, receipt);
  const event = events.find(item => item.name === (kind === 'lock' ? 'WLLocked' : 'WWLBurned'));
  assert(event, `source ${kind} event missing from actual receipt`);
  assert.equal(event.args.transferId.toLowerCase(), source.transferId.toLowerCase());
  assert.equal(BigInt(event.args.amount), amount);
  assert.equal(event.args.recipient.toLowerCase(), wallet.toLowerCase());
  report.checks.push({name: `${kind}-source-event-bound`, passed: true, source});
  await save();
}
async function parsedEvents(chain, receipt) {
  return page.evaluate(async ({abi, bridge, receipt}) => {
    const {Interface} = await import('/vendor/ethers.mjs');
    const iface = new Interface(abi);
    return receipt.logs.filter(log => log.address.toLowerCase() === bridge.toLowerCase()).flatMap(log => {
      try {
        const event = iface.parseLog(log);
        if (!event) return [];
        return [{name: event.name, args: Object.fromEntries(event.fragment.inputs.map((input, index) => [input.name, String(event.args[index])]))}];
      } catch {return [];}
    });
  }, {abi: config.abis[chain], bridge: config.chains[chain].bridge, receipt});
}
async function invalidClaim(name, selector, chain) {
  const prior = await status();
  const known = new Set(prior.claims.map(c => `${c.chain}:${c.claimId}`));
  const submitted = await clickTx(name, selector, chain, s => s.claims.some(c => !known.has(`${c.chain}:${c.claimId}`)));
  const invalid = submitted.claims.find(c => !known.has(`${c.chain}:${c.claimId}`));
  assert.equal(invalid.chain, chain);
  const cancelled = await until(`${name} automatic cancellation`, s => s.claims.some(c => c.chain === chain && c.claimId === invalid.claimId && c.status === 2 && c.cancelTxHash) && s.watcher.checks.some(c => c.chain === chain && c.claimId === invalid.claimId && c.decision === 'cancelled'));
  const claim = cancelled.claims.find(c => c.chain === chain && c.claimId === invalid.claimId);
  const receipt = await rpc(chain, 'eth_getTransactionReceipt', [claim.cancelTxHash]);
  assert.equal(BigInt(receipt.status), 1n, 'watcher cancellation reverted');
  assert.equal(receipt.from.toLowerCase(), config.canceller.toLowerCase(), 'cancellation must use configured watcher account');
  const receiptFile = `watcher-cancel-${chain}-receipt.json`;
  await fs.writeFile(path.join(out, receiptFile), JSON.stringify(receipt, null, 2) + '\n');
  report.cancellations.push({chain, claimId: claim.claimId, transferId: claim.transferId, txHash: claim.cancelTxHash, from: receipt.from, receipt: receiptFile});
  assert(cancelled.watcher.checks.some(c => c.chain === chain && c.claimId === claim.claimId && c.decision === 'cancelled' && c.txHash === claim.cancelTxHash), 'watcher audit entry missing');
  await assertExecutionReverts(chain, claim.claimId, `${name}-cancelled-cannot-execute`);
  await page.locator(`tr[data-claim-id="${claim.claimId}"][data-status="cancelled"]`).waitFor();
  await save();
}

try {
  const response = await fetch(new URL('/api/config', base));
  assert(response.ok, `config HTTP ${response.status}`);
  config = await response.json();
  report.protocol = config.protocol;
  assert.equal(config.protocol, 'professor-lock-mint-cancel-v2');
  assert.equal(Number(config.chains.a.chainId), 31337);
  assert.equal(Number(config.chains.b.chainId), 31338);
  const vaultMethods = new Set(config.abis.a.filter(item => item.type === 'function').map(item => item.name));
  for (const method of ['totalSupply', 'balanceOf', 'transfer', 'transferFrom', 'approve', 'allowance']) assert(!vaultMethods.has(method), `native Vault must not expose ERC-20 ${method}`);
  assert(vaultMethods.has('lock') && !vaultMethods.has('deposit') && !vaultMethods.has('redeem'), 'native Vault must use direct lock/unlock');
  report.challengeSeconds = Number(config.challengeSeconds);
  assert(report.challengeSeconds > 0, 'positive challenge period required');
  const initial = await status();
  report.sessionId = initial.sessionId;
  report.initialStatus = initial;
  assert(initial.watcher.running, 'automatic watcher must be running');
  assert.equal(initial.watcher.mode, 'auto-cancel');
  assert.equal(BigInt(initial.chains.b.totalSupply), 0n, 'use fresh validation state');
  assert.equal(BigInt(initial.chains.a.vaultBalance), 0n, 'use fresh validation state');
  assert.equal(initial.sources.length, 0, 'use fresh source-event history');
  assert.equal(initial.claims.length, 0, 'use fresh claim history');
  await page.goto(base);
  await page.locator('#connect-wallet').waitFor();
  await fill('#account-select', '1');
  await page.locator('#connect-wallet').click();
  await page.waitForFunction(() => /^0x[0-9a-fA-F]{40}$/.test(document.getElementById('wallet-address')?.textContent.trim() || ''));
  wallet = (await page.locator('#wallet-address').innerText()).trim();
  report.wallet = wallet;
  assert(!/\bxWL\b/i.test(await page.locator('body').innerText()), 'UI must not offer xWL');
  report.nativeBalancesBefore = {a: BigInt(await rpc('a', 'eth_getBalance', [wallet, 'latest'])).toString(), b: BigInt(await rpc('b', 'eth_getBalance', [wallet, 'latest'])).toString()};
  await page.screenshot({path: path.join(out, 'browser-initial.png'), fullPage: true});
  const unit = 10n ** 18n;
  await fill('#lock-amount', '3');
  await fill('#lock-recipient', wallet);
  const afterLock = await clickTx('lock-3-wl', '#lock-button', 'a', s => s.sources.some(source => source.chain === 'a' && source.kind === 'lock'));
  const lock = afterLock.sources.find(source => source.chain === 'a' && source.kind === 'lock');
  await sourceMatches(lock, 'lock', 3n * unit);
  await balances(0n, 3n * unit, 'lock-collateral-without-local-token');
  await fill('#source-select', lock.transferId);
  const mintSubmitted = await clickTx('submit-mint-claim', '#submit-claim-button', 'b', s => s.claims.some(c => c.chain === 'b' && c.transferId === lock.transferId));
  const mintClaim = mintSubmitted.claims.find(c => c.chain === 'b' && c.transferId === lock.transferId);
  assert.equal(BigInt(mintClaim.amount), 3n * unit);
  assert.equal(mintClaim.recipient.toLowerCase(), wallet.toLowerCase());
  assert.equal(mintClaim.sourceNonce, lock.nonce);
  await executeAfterDelay(mintClaim, 'execute-mint-claim');
  const mintReceipt = await rpc('b', 'eth_getTransactionReceipt', [report.steps.find(step => step.name === 'execute-mint-claim').txHash]);
  const mintEvent = (await parsedEvents('b', mintReceipt)).find(event => event.name === 'WWLMinted');
  assert(mintEvent, 'wrapped WL mint event missing');
  assert.equal(mintEvent.args.claimId, mintClaim.claimId);
  assert.equal(mintEvent.args.recipient.toLowerCase(), wallet.toLowerCase());
  assert.equal(BigInt(mintEvent.args.amount), 3n * unit);
  await assertExecutionReverts('b', mintClaim.claimId, 'mint-replay-rejected');
  await balances(3n * unit, 3n * unit, 'mint-wwl-one-to-one-with-locked-wl');

  await invalidClaim('submit-invalid-mint', '#bad-claim-button', 'b');
  await balances(3n * unit, 3n * unit, 'invalid-mint-does-not-increase-wwl');
  await invalidClaim('submit-invalid-unlock', '#bad-unlock-button', 'a');
  await balances(3n * unit, 3n * unit, 'invalid-unlock-does-not-release-funded-vault');

  await fill('#burn-amount', '3');
  await fill('#burn-recipient', wallet);
  const afterBurn = await clickTx('burn-3-wwl', '#burn-button', 'b', s => s.sources.some(source => source.chain === 'b' && source.kind === 'burn'));
  const burn = afterBurn.sources.find(source => source.chain === 'b' && source.kind === 'burn');
  await sourceMatches(burn, 'burn', 3n * unit);
  await balances(0n, 3n * unit, 'burn-preserves-vault-before-unlock');
  await fill('#source-select', burn.transferId);
  const unlockSubmitted = await clickTx('submit-unlock-claim', '#submit-claim-button', 'a', s => s.claims.some(c => c.chain === 'a' && c.transferId === burn.transferId));
  const unlockClaim = unlockSubmitted.claims.find(c => c.chain === 'a' && c.transferId === burn.transferId);
  assert.equal(BigInt(unlockClaim.amount), 3n * unit);
  assert.equal(unlockClaim.recipient.toLowerCase(), wallet.toLowerCase());
  assert.equal(unlockClaim.sourceNonce, burn.nonce);
  await executeAfterDelay(unlockClaim, 'execute-unlock-claim');
  await assertExecutionReverts('a', unlockClaim.claimId, 'unlock-replay-rejected');
  const unlockReceipt = await rpc('a', 'eth_getTransactionReceipt', [report.steps.find(step => step.name === 'execute-unlock-claim').txHash]);
  const unlockEvent = (await parsedEvents('a', unlockReceipt)).find(event => event.name === 'WLUnlocked');
  assert(unlockEvent, 'native WL unlock event missing');
  assert.equal(unlockEvent.args.claimId, unlockClaim.claimId);
  assert.equal(unlockEvent.args.recipient.toLowerCase(), wallet.toLowerCase());
  assert.equal(BigInt(unlockEvent.args.amount), 3n * unit);
  await balances(0n, 0n, 'roundtrip-vault-and-wwl-supply-zero');

  const completed = await balances(0n, 0n, 'invalid-claims-do-not-mint-or-unlock');
  assert.equal(completed.sources.length, 2);
  assert.equal(completed.claims.length, 4);
  assert.equal(completed.claims.filter(claim => claim.status === 3).length, 2);
  assert.equal(completed.claims.filter(claim => claim.status === 2).length, 2);
  assert.equal(BigInt(completed.chains.a.totalLocked), 3n * unit);
  assert.equal(BigInt(completed.chains.a.totalUnlocked), 3n * unit);
  for (const claim of [mintClaim, unlockClaim]) assert(completed.watcher.checks.some(check => check.claimId === claim.claimId && check.chain === claim.chain && check.decision === 'valid'), 'valid source watcher audit entry missing');
  report.nativeBalancesAfter = {a: BigInt(await rpc('a', 'eth_getBalance', [wallet, 'latest'])).toString(), b: BigInt(await rpc('b', 'eth_getBalance', [wallet, 'latest'])).toString()};
  report.userGasFees = {};
  for (const chain of ['a', 'b']) {
    const gas = report.steps.filter(step => step.chain === chain).reduce((sum, step) => sum + BigInt(step.gasFee), 0n);
    assert.equal(BigInt(report.nativeBalancesAfter[chain]), BigInt(report.nativeBalancesBefore[chain]) - gas, `chain ${chain} native balance must equal initial minus actual user gas after roundtrip`);
    report.userGasFees[chain] = gas.toString();
  }
  report.checks.push({name: 'native-wl-returned-exactly-minus-user-gas', passed: true, before: report.nativeBalancesBefore, after: report.nativeBalancesAfter, gas: report.userGasFees});
  assert.equal(report.browserErrors.length, 0, `browser errors: ${report.browserErrors.join('; ')}`);
  await page.evaluate(async () => { await document.fonts.ready; window.scrollTo(0, 0); });
  await page.screenshot({path: path.join(out, 'browser-complete.png'), fullPage: true});
  await page.setViewportSize({width: 390, height: 844});
  await page.screenshot({path: path.join(out, 'browser-mobile.png'), fullPage: true});
  assert(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)), 'mobile horizontal overflow');
  report.finalStatus = await status();
  report.browserSignedTransactions = report.steps.length;
  report.automaticCancellationTransactions = report.cancellations.length;
  assert.equal(report.browserSignedTransactions, 8);
  assert.equal(report.automaticCancellationTransactions, 2);
  report.result = 'passed';
  report.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({result: report.result, browserSignedTransactions: report.browserSignedTransactions, automaticCancellationTransactions: report.automaticCancellationTransactions, validationDirectory: out}));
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
