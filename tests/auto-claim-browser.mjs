import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {Interface, AbiCoder, keccak256} from '../web/vendor/ethers.mjs';

// Two browser form clicks create all six asset transactions. Node only reads RPC
// state and saves evidence. Fixture 2 is separate from the user's fixture 1 flow.
const root = fileURLToPath(new URL('../', import.meta.url));
const base = process.env.BASE_URL || 'http://127.0.0.1:8680';
const out = path.resolve(process.env.VALIDATION_DIR || path.join(root, 'results/validation/auto-claim-20261201'));
assert(['127.0.0.1', 'localhost'].includes(new URL(base).hostname), 'local server required');
const config = await json('/api/config');
assert.equal(config.protocol, 'professor-lock-mint-cancel-v2');
assert.equal(config.chains.a.chainId, 31337);
assert.equal(config.chains.b.chainId, 31338);
await fs.mkdir(out, {recursive: true});
try {
  const old = JSON.parse(await fs.readFile(path.join(out, 'browser-summary.json'), 'utf8'));
  if (old.result === 'passed' && old.sessionId === config.sessionId) {
    console.log(JSON.stringify({result: 'skipped-completed', sessionId: config.sessionId, transactionsSubmitted: 0, evidence: out}));
    process.exit(0);
  }
  throw Error('Preserve existing evidence and inspect it before another asset test. Choose a new VALIDATION_DIR deliberately.');
} catch (error) {if (error.code !== 'ENOENT') throw error;}
const report = {startedAt: new Date().toISOString(), protocol: config.protocol, sessionId: config.sessionId, accountIndex: 2, wallet: config.accounts[1], steps: [], checks: [], browserErrors: [], naturalChallengeWait: true};
const save = () => fs.writeFile(path.join(out, 'browser-summary.json'), JSON.stringify(report, null, 2) + '\n');
await save();
const source = process.env.PLAYWRIGHT_MODULE || process.env.BNC_PLAYWRIGHT_MODULE || 'playwright';
const {chromium} = await import(source.startsWith('/') ? pathToFileURL(source).href : source);
const browser = await chromium.launch({headless: true, ...(process.env.BROWSER_EXECUTABLE ? {executablePath: process.env.BROWSER_EXECUTABLE} : {}), args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1440, height: 1080}});
const page = await context.newPage();
const submitted = new Map();
const capturedFailures = [];
page.on('pageerror', error => report.browserErrors.push(error.message));
context.on('response', async response => {
  const request = response.request();
  const chain = new URL(request.url()).pathname.match(/^\/rpc\/([ab])$/)?.[1];
  if (!chain || request.method() !== 'POST') return;
  try {
    const payload = request.postDataJSON();
    const messages = Array.isArray(payload) ? payload : [payload];
    const writes = messages.filter(message => message.method === 'eth_sendRawTransaction');
    if (!writes.length) return;
    const body = await response.json();
    const responses = Array.isArray(body) ? body : [body];
    for (const write of writes) {
      const value = responses.find(item => item.id === write.id);
      if (value?.error) capturedFailures.push({chain, error: value.error});
      else if (value?.result) submitted.set(`${chain}:${value.result.toLowerCase()}`, {chain, txHash: value.result});
    }
  } catch (error) {capturedFailures.push({chain, error: error.message});}
});

async function json(url) {
  const response = await fetch(new URL(url, base));
  assert(response.ok, `${url} HTTP ${response.status}`);
  return response.json();
}
async function readRPC(chain, method, params) {
  assert(['eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_call', 'eth_getBalance', 'eth_getBlockByNumber'].includes(method), 'test Node RPC must remain read-only');
  const response = await fetch(new URL(`/rpc/${chain}`, base), {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})});
  const value = await response.json();
  if (value.error) throw Error(value.error.message);
  return value.result;
}
async function until(label, predicate, timeout = 90000) {
  const started = Date.now();
  let state;
  while (Date.now() - started < timeout) {
    state = await json('/api/status');
    if (await predicate(state)) return state;
    if (await page.locator('#notice').getAttribute('data-error') === 'true') throw Error(`${label}: ${await page.locator('#notice').innerText()}`);
    await page.waitForTimeout(400);
  }
  throw Error(`${label} timeout: ${JSON.stringify(state)}`);
}
async function connect(target = page) {
  await target.locator('#connect-wallet:enabled').waitFor();
  await target.locator('#account-select').selectOption('2');
  await target.locator('#connect-wallet').click();
  await target.waitForFunction(address => document.getElementById('wallet-address')?.textContent.trim().toLowerCase() === address.toLowerCase(), report.wallet);
}
async function wwlBalance() {
  const iface = new Interface(config.abis.b);
  return BigInt(await readRPC('b', 'eth_call', [{to: config.chains.b.bridge, data: iface.encodeFunctionData('balanceOf', [report.wallet])}, 'latest']));
}
async function nativeBalances() {
  return Object.fromEntries(await Promise.all(['a', 'b'].map(async chain => [chain, BigInt(await readRPC(chain, 'eth_getBalance', [report.wallet, 'latest'])).toString()])));
}
function accountAView(state) {
  const user = config.accounts[0].toLowerCase();
  return {sources: state.sources.filter(item => item.sender.toLowerCase() === user || item.recipient.toLowerCase() === user), claims: state.claims.filter(item => item.recipient.toLowerCase() === user)};
}
function matching(state, event) {
  return state.claims.filter(claim => claim.chain === (event.chain === 'a' ? 'b' : 'a') && claim.transferId.toLowerCase() === event.transferId.toLowerCase() && claim.recipient.toLowerCase() === report.wallet.toLowerCase() && BigInt(claim.amount) === amount);
}
async function receiptStep(name, chain, txHash, expectedMethod, expectedArgs) {
  const receipt = await readRPC(chain, 'eth_getTransactionReceipt', [txHash]);
  const tx = await readRPC(chain, 'eth_getTransactionByHash', [txHash]);
  assert(receipt && tx, `${name} receipt/transaction missing`);
  assert.equal(BigInt(receipt.status), 1n, `${name} reverted`);
  assert.equal(tx.from.toLowerCase(), report.wallet.toLowerCase(), `${name} must be fixture 2 signed`);
  assert.equal(tx.to.toLowerCase(), config.chains[chain].bridge.toLowerCase());
  const parsed = new Interface(config.abis[chain]).parseTransaction({data: tx.input, value: tx.value});
  assert.equal(parsed.name, expectedMethod);
  for (let index = 0; index < expectedArgs.length; index++) assert.equal(String(parsed.args[index]).toLowerCase(), String(expectedArgs[index]).toLowerCase(), `${name} argument ${index}`);
  const filename = `${name}-receipt.json`;
  await fs.writeFile(path.join(out, filename), JSON.stringify(receipt, null, 2) + '\n');
  report.steps.push({name, chain, txHash, method: parsed.name, from: tx.from, blockNumber: Number(BigInt(receipt.blockNumber)), gasFee: (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString(), receipt: filename});
  await save();
  return {receipt, tx};
}
async function runFlow(kind, initial, reloadPending) {
  const chain = kind === 'lock' ? 'a' : 'b';
  const destination = chain === 'a' ? 'b' : 'a';
  const started = Date.now();
  const oldSourceIds = new Set(initial.sources.map(event => event.transferId));
  console.log(`browser auto: ${kind} fixture 2`);
  await page.locator(`#${kind}-amount`).fill('1');
  await page.locator(`#${kind}-recipient`).fill(report.wallet);
  await page.locator(`#${kind}-button`).click();
  const observed = await until(`${kind} source`, state => state.sources.some(event => !oldSourceIds.has(event.transferId) && event.chain === chain && event.kind === kind && event.sender.toLowerCase() === report.wallet.toLowerCase()));
  const event = observed.sources.find(event => !oldSourceIds.has(event.transferId) && event.chain === chain && event.kind === kind && event.sender.toLowerCase() === report.wallet.toLowerCase());
  assert.equal(event.recipient.toLowerCase(), report.wallet.toLowerCase());
  assert.equal(BigInt(event.amount), amount);
  assert.equal(event.transferId.toLowerCase(), keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'address', 'uint256'], [config.chains[chain].chainId, config.chains[chain].bridge, event.nonce])).toLowerCase());
  assert.equal(event.destinationBridge.toLowerCase(), config.chains[destination].bridge.toLowerCase());
  assert.equal(Number(event.destinationChain), config.chains[destination].chainId);
  const sourceReceipt = await receiptStep(`${kind}-source`, chain, event.txHash, kind, kind === 'lock' ? [report.wallet] : [amount, report.wallet]);
  if (kind === 'lock') assert.equal(BigInt(sourceReceipt.tx.value), amount);
  const claimed = await until(`${kind} automatic claim`, state => matching(state, event).length > 0);
  const claim = matching(claimed, event)[0];
  assert.equal(matching(claimed, event).length, 1, 'automatic claim must not duplicate');
  assert.equal(claim.sourceNonce, event.nonce);
  await receiptStep(`${kind}-claim`, destination, claim.txHash, 'submitClaim', [event.nonce, report.wallet, amount]);
  if (reloadPending) {
    assert.equal(claim.status, 1, 'reload recovery should start while claim pending');
    const other = await context.newPage();
    other.on('pageerror', error => report.browserErrors.push(error.message));
    await other.goto(base);
    await connect(other);
    await other.waitForFunction(() => window.testApi?.state.busy === false, null, {timeout: 10000});
    assert.equal(matching(await json('/api/status'), event).length, 1, 'second tab must not submit another claim');
    report.secondTabDuringPending = {claimId: claim.claimId, notice: await other.locator('#notice').innerText(), matchingClaims: 1};
    await other.close();
    await page.reload();
    await connect();
    report.reloadedWhileClaimPending = {claimId: claim.claimId, chain: destination};
    await save();
  }
  const completed = await until(`${kind} automatic execute`, state => matching(state, event).some(value => value.status === 3 && value.executeTxHash), Math.max(90000, (config.challengeSeconds + 30) * 1000));
  const executed = matching(completed, event)[0];
  assert.equal(matching(completed, event).length, 1, 'reload must not add another claim');
  assert.equal(executed.claimId, claim.claimId);
  assert(executed.consumed);
  assert(!executed.cancelTxHash, 'valid automatic flow must not be cancelled');
  const execution = await receiptStep(`${kind}-execute`, destination, executed.executeTxHash, 'executeClaim', [claim.claimId]);
  const executionBlock = await readRPC(destination, 'eth_getBlockByNumber', [execution.receipt.blockNumber, false]);
  assert(Number(BigInt(executionBlock.timestamp)) >= claim.executeAfter, 'execution occurred before the destination chain deadline');
  assert(Date.now() - started >= (config.challengeSeconds - 1) * 1000, 'challenge period must pass in real wall time');
  await page.waitForFunction(() => window.testApi?.state.busy === false);
  report.checks.push({name: `${kind}-single-click-auto-claim-and-execute`, passed: true, transferId: event.transferId, claimId: claim.claimId, sourceTxHash: event.txHash, claimTxHash: claim.txHash, executeTxHash: executed.executeTxHash, durationMilliseconds: Date.now() - started, sourceRecipient: event.recipient, amount: event.amount});
  await save();
  return completed;
}
const amount = 10n ** 18n;
try {
  report.initialStatus = await json('/api/status');
  assert(report.initialStatus.watcher.running, 'watcher must be running');
  report.accountABefore = accountAView(report.initialStatus);
  await page.goto(base);
  await page.locator('#auto-execute').waitFor();
  assert(await page.locator('#auto-execute').isChecked(), 'automatic execution should be enabled by default');
  await connect();
  report.nativeBalancesBefore = await nativeBalances();
  report.wwlBalanceBefore = (await wwlBalance()).toString();
  const minted = await runFlow('lock', report.initialStatus, process.env.AUTO_TEST_RELOAD !== '0');
  assert.equal(await wwlBalance(), BigInt(report.wwlBalanceBefore) + amount, 'fixture 2 must receive automatically minted wWL');
  await page.screenshot({path: path.join(out, 'auto-mint-complete.png'), fullPage: true});
  await runFlow('burn', minted, false);
  assert.equal(await wwlBalance(), BigInt(report.wwlBalanceBefore), 'fixture 2 wWL balance must return to its initial value');
  report.nativeBalancesAfter = await nativeBalances();
  report.gasFees = {};
  for (const chain of ['a', 'b']) {
    const gas = report.steps.filter(step => step.chain === chain).reduce((sum, step) => sum + BigInt(step.gasFee), 0n);
    assert.equal(BigInt(report.nativeBalancesAfter[chain]), BigInt(report.nativeBalancesBefore[chain]) - gas, `fixture 2 ${chain} native balance must return minus actual user gas`);
    report.gasFees[chain] = gas.toString();
  }
  for (let attempt = 0; attempt < 20 && submitted.size < 6; attempt++) await page.waitForTimeout(100);
  assert.deepEqual(capturedFailures, [], 'browser RPC submission failed');
  assert.deepEqual([...submitted.keys()].sort(), report.steps.map(step => `${step.chain}:${step.txHash.toLowerCase()}`).sort(), 'only the six intended fixture 2 transactions may be submitted by these browser tabs');
  report.browserSubmissions = [...submitted.values()];
  report.finalStatus = await json('/api/status');
  report.accountAAfter = accountAView(report.finalStatus);
  report.accountAObservedChange = JSON.stringify(report.accountABefore) !== JSON.stringify(report.accountAAfter);
  report.accountAObservation = 'Account A may act independently. Every captured transaction is one of the six fixture 2 transactions targeting its two new source IDs.';
  report.globalObservedDeltas = {vaultBalance: (BigInt(report.finalStatus.chains.a.vaultBalance) - BigInt(report.initialStatus.chains.a.vaultBalance)).toString(), wwlSupply: (BigInt(report.finalStatus.chains.b.totalSupply) - BigInt(report.initialStatus.chains.b.totalSupply)).toString()};
  report.finalAutoFlow = await page.evaluate(() => window.testApi.state.autoFlow);
  assert.deepEqual(report.browserErrors, []);
  assert.equal(report.steps.length, 6);
  await page.evaluate(async () => {await document.fonts.ready; window.scrollTo(0, 0);});
  await page.screenshot({path: path.join(out, 'auto-roundtrip-complete.png'), fullPage: true});
  await page.setViewportSize({width: 390, height: 844});
  await page.screenshot({path: path.join(out, 'auto-roundtrip-mobile.png'), fullPage: true});
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile overflow');
  report.result = 'passed';
  report.browserSignedTransactions = 6;
  report.manualActionClicks = 2;
  report.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({result: report.result, browserSignedTransactions: 6, manualActionClicks: 2, fixture: 2, evidence: out}));
} catch (error) {
  report.result = 'failed';
  report.error = {message: error.message, stack: error.stack};
  report.finishedAt = new Date().toISOString();
  try {report.finalStatus = await json('/api/status');} catch {}
  try {report.autoFlowAtFailure = await page.evaluate(() => window.testApi?.state.autoFlow);} catch {}
  await save();
  try {await page.screenshot({path: path.join(out, 'auto-failure.png'), fullPage: true});} catch {}
  throw error;
} finally {await browser.close();}
