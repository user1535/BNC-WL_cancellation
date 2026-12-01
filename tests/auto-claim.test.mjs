import assert from 'node:assert/strict';
import test from 'node:test';
import {createAutoClaim, journalKey} from '../web/auto-claim.mjs';
import {AbiCoder, HDNodeWallet, Interface, Transaction, ZeroAddress, ZeroHash, keccak256} from '../web/vendor/ethers.mjs';

// Offline fixture signatures and in-memory provider/contract state only.
const signer = HDNodeWallet.fromPhrase('test test test test test test test test test test test junk', undefined, "m/44'/60'/0'/0/2");
const other = '0x3333333333333333333333333333333333333333';
const addresses = {a: '0x1111111111111111111111111111111111111111', b: '0x2222222222222222222222222222222222222222'};
const sourceABI = 'event EVENT(bytes32 indexed transferId,uint256 indexed nonce,address indexed sender,address recipient,uint256 amount,uint256 destinationChain,address destinationBridge)';
const common = ['function submitClaim(uint256 sourceNonce,address recipient,uint256 amount)', 'function executeClaim(bytes32 claimId)'];
const config = {protocol: 'professor-lock-mint-cancel-v2', sessionId: 'unit-session', challengeSeconds: 30, chains: {a: {chainId: 31337, bridge: addresses.a, deploymentBlock: 1}, b: {chainId: 31338, bridge: addresses.b, deploymentBlock: 1}}, abis: {a: [...common, 'function lock(address recipient) payable', sourceABI.replace('EVENT', 'WLLocked')], b: [...common, 'function burn(uint256 amount,address recipient)', sourceABI.replace('EVENT', 'WWLBurned')]}};
const amount = 10n ** 18n;
const coder = AbiCoder.defaultAbiCoder();
const transferId = (chain, nonce) => keccak256(coder.encode(['uint256', 'address', 'uint256'], [config.chains[chain].chainId, addresses[chain], nonce]));
const claimId = (chain, nonce, recipient = signer.address, value = amount) => keccak256(coder.encode(['bytes32', 'address', 'uint256'], [transferId(chain === 'a' ? 'b' : 'a', nonce), recipient, value]));
const empty = () => ({transferId: ZeroHash, sourceNonce: 0n, recipient: ZeroAddress, amount: 0n, executeAfter: 0n, status: 0n});
function deferred() {let resolve; const promise = new Promise(done => {resolve = done;}); return {promise, resolve};}

function harness(options = {}, shared) {
  const notices = [], updates = [], notifications = [];
  const n = shared ?? {options, storage: new Map(), writes: [], attempts: [], signatures: [], transactions: {a: new Map(), b: new Map()}, receipts: {a: new Map(), b: new Map()}, claims: {a: new Map(), b: new Map()}, logs: {a: [], b: []}, consumed: {a: new Set(), b: new Set()}, nonces: {a: 0, b: 0}, time: {a: 1000, b: 1000}, locked: false, block: 1, waits: 0, waiting: deferred(), resumeWait: deferred()};
  const settings = n.options;
  const ifaces = {a: new Interface(config.abis.a), b: new Interface(config.abis.b)};
  const contracts = Object.fromEntries(['a', 'b'].map(chain => [chain, {
    interface: ifaces[chain], computeTransferId: async nonce => transferId(chain === 'a' ? 'b' : 'a', nonce), computeClaimId: async (nonce, recipient, value) => claimId(chain, nonce, recipient, value),
    claims: async id => n.claims[chain].get(id) ?? empty(), consumed: async id => n.consumed[chain].has(id),
    filters: {ClaimSubmitted: id => ({id})}, queryFilter: async filter => settings.missingExistingLog ? [] : n.logs[chain].filter(log => log.args.claimId === filter.id),
  }]));
  const providers = Object.fromEntries(['a', 'b'].map(chain => [chain, {
    getTransactionCount: async () => n.nonces[chain], getTransactionReceipt: async hash => n.receipts[chain].get(hash) ?? null, getTransaction: async hash => n.transactions[chain].get(hash) ?? null,
    waitForTransaction: async hash => n.receipts[chain].get(hash) ?? null, getBlock: async () => ({timestamp: n.time[chain]}),
    broadcastTransaction: async raw => {
      const tx = Transaction.from(raw), hash = keccak256(raw), parsed = ifaces[chain].parseTransaction({data: tx.data, value: tx.value});
      n.attempts.push({chain, raw, hash, method: parsed.name});
      if (settings.dropNextBroadcast) {settings.dropNextBroadcast = false; throw Error('synthetic RPC unavailable before acknowledgement');}
      if (n.transactions[chain].has(hash)) return {hash};
      assert.equal(tx.nonce, n.nonces[chain]); n.nonces[chain]++;
      const logs = [];
      let status = 1;
      if (['lock', 'burn'].includes(parsed.name)) {
        if (settings.failedReceipt) status = 0;
        const dest = chain === 'a' ? 'b' : 'a';
        const args = {transferId: transferId(chain, 1), nonce: 1n, sender: signer.address, recipient: parsed.args[parsed.name === 'lock' ? 0 : 1], amount: parsed.name === 'lock' ? tx.value : parsed.args[0], destinationChain: BigInt(config.chains[dest].chainId), destinationBridge: addresses[dest], ...(settings.sourceOverrides ?? {})};
        const fragment = ifaces[chain].getEvent(parsed.name === 'lock' ? 'WLLocked' : 'WWLBurned');
        const encoded = ifaces[chain].encodeEventLog(fragment, fragment.inputs.map(input => args[input.name]));
        if (settings.foreignEvent) logs.push({address: other, ...encoded});
        if (!settings.missingEvent) logs.push({address: addresses[chain], ...encoded});
        if (settings.duplicateEvent) logs.push({address: addresses[chain], ...encoded});
      } else if (parsed.name === 'submitClaim') {
        const [nonce, recipient, value] = parsed.args, id = claimId(chain, nonce, recipient, value);
        const claim = {transferId: transferId(chain === 'a' ? 'b' : 'a', nonce), sourceNonce: nonce, recipient, amount: value, executeAfter: BigInt(n.time[chain] + 30), status: 1n};
        n.claims[chain].set(id, claim);
        n.logs[chain].push({transactionHash: hash, args: {claimId: id, ...claim}});
      } else if (parsed.name === 'executeClaim') {
        const claim = n.claims[chain].get(parsed.args[0]);
        assert(claim && claim.status === 1n && n.time[chain] >= Number(claim.executeAfter), 'early/cancelled mock execution');
        claim.status = 3n; n.consumed[chain].add(claim.transferId);
      }
      const receipt = {hash, status, blockNumber: ++n.block, blockHash: '0x' + n.block.toString(16).padStart(64, '0'), logs};
      n.transactions[chain].set(hash, {hash}); n.receipts[chain].set(hash, receipt);
      n.writes.push({chain, raw, hash, method: parsed.name, nonce: tx.nonce});
      if (settings.loseNextResponse) {settings.loseNextResponse = false; throw Error('synthetic response lost after mining');}
      return {hash};
    }
  }]));
  const wallets = Object.fromEntries(['a', 'b'].map(chain => [chain, {address: signer.address,
    populateTransaction: async request => {if (settings.failPopulate) {settings.failPopulate = false; throw Error('synthetic pre-sign estimation failure');} return {...request, chainId: BigInt(config.chains[chain].chainId), gasLimit: 200000n, gasPrice: 1n, type: 0};},
    signTransaction: async request => {n.signatures.push({chain, nonce: request.nonce}); return signer.signTransaction(request);},
  }]));
  const context = {storage: {getItem: key => n.storage.get(key) ?? null, setItem: (key, value) => n.storage.set(key, value)}, getConfig: () => config, getAddress: () => signer.address, getProviders: () => providers, getWallets: () => wallets, getContract: chain => contracts[chain], validate: async () => {}, onBusy: () => {}, onUpdate: value => updates.push(value), onReceipt: value => notifications.push(value), onSource: () => {}, onNotice: (...args) => notices.push(args),
    withWalletLock: async (_config, _address, action) => {if (n.locked) throw Error('synthetic other-tab wallet lock'); n.locked = true; try {return await action();} finally {n.locked = false;}},
    wait: async () => {n.waits++; if (settings.pauseWait) {settings.pauseWait = false; n.waiting.resolve(); await n.resumeWait.promise;} if (settings.cancelOnWait) {for (const chain of ['a', 'b']) for (const claim of n.claims[chain].values()) claim.status = 2n;} else if (settings.consumeOnWait) {for (const chain of ['a', 'b']) for (const claim of n.claims[chain].values()) n.consumed[chain].add(claim.transferId);} else {n.time.a += 30; n.time.b += 30;}}
  };
  const engine = createAutoClaim(context);
  const start = (kind = 'lock', autoExecute = true) => engine.start({kind, recipient: signer.address, amount, autoExecute});
  function existing(chain, status) {
    const id = claimId(chain, 1), claim = {transferId: transferId(chain === 'a' ? 'b' : 'a', 1), sourceNonce: 1n, recipient: signer.address, amount, executeAfter: 1030n, status: BigInt(status)};
    n.claims[chain].set(id, claim); n.logs[chain].push({transactionHash: '0x' + 'ab'.repeat(32), args: {claimId: id, ...claim}});
    if (status === 3) n.consumed[chain].add(claim.transferId);
  }
  return {engine, start, n, notices, updates, notifications, existing};
}

for (const kind of ['lock', 'burn']) test(`${kind}: one action submits and executes after destination timestamp`, async () => {
  const h = harness(); await h.start(kind);
  assert.equal(h.engine.read().status, 'done'); assert.deepEqual(h.n.writes.map(tx => tx.method), [kind, 'submitClaim', 'executeClaim']); assert(h.n.waits > 0); assert.equal(h.notifications.length, 3);
});
test('foreign matching source log is ignored; exactly one local source event is selected', async () => {
  const h = harness({foreignEvent: true}); await h.start(); assert.equal(h.engine.read().status, 'done'); assert.equal(h.n.writes.length, 3);
});
for (const [name, settings] of [
  ['failed source receipt', {failedReceipt: true}], ['missing source event', {missingEvent: true}], ['ambiguous source events', {duplicateEvent: true}],
  ['sender mismatch', {sourceOverrides: {sender: other}}], ['recipient mismatch', {sourceOverrides: {recipient: other}}], ['amount mismatch', {sourceOverrides: {amount: amount + 1n}}],
  ['destination chain mismatch', {sourceOverrides: {destinationChain: 31337n}}], ['destination contract mismatch', {sourceOverrides: {destinationBridge: addresses.a}}], ['zero nonce', {sourceOverrides: {nonce: 0n}}], ['transfer ID mismatch', {sourceOverrides: {transferId: ZeroHash}}],
]) test(`${name} sends no destination claim`, async () => {
  const h = harness(settings); await h.start(); assert.equal(h.engine.read().status, 'error'); assert.deepEqual(h.n.writes.map(tx => tx.method), ['lock']);
});
test('lost response after mining recovers the exact receipt without another transaction', async () => {
  const h = harness({loseNextResponse: true}); await h.start(); assert.equal(h.engine.read().status, 'done'); assert.equal(h.n.writes.length, 3); assert.equal(h.n.attempts.length, 3);
});
test('uncertain broadcast retries identical signed bytes and nonce', async () => {
  const h = harness({dropNextBroadcast: true}); await h.start(); assert.equal(h.engine.read().status, 'error'); const saved = h.engine.read().sourceTx;
  await h.engine.resume(); assert.equal(h.engine.read().status, 'done'); const attempts = h.n.attempts.filter(tx => tx.method === 'lock');
  assert.equal(attempts.length, 2); assert.equal(attempts[0].raw, attempts[1].raw); assert.equal(attempts[0].hash, saved.hash); assert.equal(h.n.signatures.filter(tx => tx.chain === 'a').length, 1); assert.equal(h.n.writes.length, 3);
});
test('an exact existing pending claim is reused, avoiding another submission', async () => {
  const h = harness(); h.existing('b', 1); await h.start(); assert.equal(h.engine.read().status, 'done'); assert.deepEqual(h.n.writes.map(tx => tx.method), ['lock', 'executeClaim']);
});
for (const [status, expected] of [[2, 'cancelled'], [3, 'done']]) test(`existing status ${status} does not submit or execute again`, async () => {
  const h = harness(); h.existing('b', status); await h.start(); assert.equal(h.engine.read().status, expected); assert.deepEqual(h.n.writes.map(tx => tx.method), ['lock']);
});
test('existing claim without exact event stops instead of duplicate submission', async () => {
  const h = harness({missingExistingLog: true}); h.existing('b', 1); await h.start(); assert.equal(h.engine.read().status, 'error'); assert.deepEqual(h.n.writes.map(tx => tx.method), ['lock']);
});
test('consumed source ID does not authorize another claim', async () => {
  const h = harness(); h.n.consumed.b.add(transferId('a', 1)); await h.start(); assert.equal(h.engine.read().status, 'consumed'); assert.deepEqual(h.n.writes.map(tx => tx.method), ['lock']);
});
for (const [option, expected] of [['cancelOnWait', 'cancelled'], ['consumeOnWait', 'consumed']]) test(`${option} stops automatic execution`, async () => {
  const h = harness({[option]: true}); await h.start(); assert.equal(h.engine.read().status, expected); assert.deepEqual(h.n.writes.map(tx => tx.method), ['lock', 'submitClaim']);
});
test('auto execution opt-out registers only', async () => {
  const h = harness(); await h.start('lock', false); assert.equal(h.engine.read().status, 'registered'); assert.deepEqual(h.n.writes.map(tx => tx.method), ['lock', 'submitClaim']);
});
test('second tab cannot transact while first owns shared wallet lock', async () => {
  const first = harness({pauseWait: true}); const pending = first.start(); await first.n.waiting.promise;
  const second = harness({}, first.n); await second.engine.resume({automatic: true}); assert.equal(first.n.writes.length, 2); assert(second.notices.some(args => String(args[0]).includes('other-tab')));
  first.n.resumeWait.resolve(); await pending; assert.equal(first.engine.read().status, 'done'); assert.equal(first.n.writes.length, 3);
});
test('reload resumes a pending journal without repeating source or claim', async () => {
  const first = harness({pauseWait: true}); void first.start(); await first.n.waiting.promise; assert.equal(first.engine.read().status, 'waiting');
  first.n.locked = false; // Closing a page releases its lock and destroys its wait task.
  const restored = harness({}, first.n); await restored.engine.resume({automatic: true}); assert.equal(restored.engine.read().status, 'done'); assert.deepEqual(first.n.writes.map(tx => tx.method), ['lock', 'submitClaim', 'executeClaim']);
});
test('completed journal automatic resume sends no transactions', async () => {
  const h = harness(); await h.start(); await h.engine.resume({automatic: true}); assert.equal(h.n.writes.length, 3);
});
test('session and address journal namespaces differ', () => {
  assert.notEqual(journalKey(config, signer.address), journalKey(config, other)); assert.notEqual(journalKey(config, signer.address), journalKey({...config, sessionId: 'other-session'}, signer.address));
});
test('pre-sign failure is archived before replacing it with a valid new action', async () => {
  const h = harness({failPopulate: true}); await h.start('burn'); assert.equal(h.engine.read().status, 'error'); assert(!h.engine.read().sourceTx); assert.equal(h.n.writes.length, 0);
  await h.engine.archive(); assert.equal(h.engine.read().status, 'archived'); await h.start('lock'); assert.equal(h.engine.read().status, 'done'); assert.equal(h.n.writes.length, 3); assert.equal(h.n.storage.size, 2, 'archived evidence retained');
});
