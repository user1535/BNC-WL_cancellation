import assert from 'node:assert/strict';

// Read-only health and accounting inspection. This script never creates a wallet.
const base = 'http://127.0.0.1:8680';
const config = await (await fetch(`${base}/api/config`)).json();
const response = await fetch(`${base}/api/status`);
assert(response.ok, `status HTTP ${response.status}`);
const state = await response.json();
assert.equal(config.protocol, 'professor-lock-mint-cancel-v2');
assert.deepEqual(['a', 'b'].map(key => config.chains[key].chainId), [31337, 31338]);
assert(state.watcher.running, state.watcher.lastError || 'watcher poll is stale');
assert.equal(state.watcher.mode, 'auto-cancel');
let outstanding = 0n;
for (const source of state.sources) {
  const destination = source.chain === 'a' ? 'b' : 'a';
  if (!state.claims.some(claim => claim.chain === destination && claim.transferId === source.transferId && claim.status === 3)) outstanding += BigInt(source.amount);
}
const accounting = { vault: state.chains.a.vaultBalance, wwl: state.chains.b.totalSupply, outstanding: outstanding.toString(), totalLocked: state.chains.a.totalLocked, totalUnlocked: state.chains.a.totalUnlocked };
const conserved = BigInt(accounting.vault) === BigInt(accounting.wwl) + outstanding && BigInt(accounting.vault) === BigInt(accounting.totalLocked) - BigInt(accounting.totalUnlocked);
assert(conserved, `accounting mismatch: ${JSON.stringify(accounting)}`);
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), sessionId: state.sessionId, protocol: config.protocol, ui: base,
  challengeSeconds: config.challengeSeconds, watcher: { running: true, canceller: config.canceller, cancelled: state.watcher.cancelled, pending: state.watcher.pending },
  accounting: { ...accounting, conserved }, sources: state.sources.length, claims: state.claims.length, transactionsSubmitted: 0 }, null, 2));
