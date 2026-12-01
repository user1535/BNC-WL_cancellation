import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { JsonRpcProvider, Contract, HDNodeWallet, id } from '../web/vendor/ethers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtime = path.join(root, 'runtime');
const manifest = JSON.parse(fs.readFileSync(path.join(runtime, 'session.json')));
if (manifest.protocol !== 'professor-lock-mint-cancel-v2') throw new Error('Wrong protocol session.');
const artifacts = Object.fromEntries([['a', 'NativeWLVault'], ['b', 'WrappedWL']].map(([key, name]) =>
  [key, JSON.parse(fs.readFileSync(path.join(root, `contracts/out/LockMintBridge.sol/${name}.json`)))]));
const controlToken = process.env.LOCAL_CONTROL_TOKEN;
const mnemonic = 'test test test test test test test test test test test junk';
const providers = {}, contracts = {}, cancellers = {};
for (const key of ['a', 'b']) {
  const chain = manifest.chains[key];
  providers[key] = new JsonRpcProvider(`http://127.0.0.1:${chain.rpcPort}`, chain.chainId, { staticNetwork: true, cacheTimeout: -1 });
  providers[key].pollingInterval = 300;
  contracts[key] = new Contract(chain.bridge, artifacts[key].abi, providers[key]);
  cancellers[key] = HDNodeWallet.fromPhrase(mnemonic, undefined, "m/44'/60'/0'/0/9").connect(providers[key]);
  if (cancellers[key].address.toLowerCase() !== manifest.canceller.toLowerCase()) throw new Error('Unexpected canceller.');
}
const journalFile = path.join(runtime, 'watcher.jsonl');
const checks = [];
if (fs.existsSync(journalFile)) {
  for (const line of fs.readFileSync(journalFile, 'utf8').split('\n').filter(Boolean)) {
    try { checks.push(JSON.parse(line)); } catch { console.error('Ignoring incomplete final watcher log line.'); }
  }
}
let stopping = false, busy = false, lastState = null, lastError = null, lastPoll = null;
const inFlight = new Map();
const observations = new Map();
for (const record of checks) {
  const key = `${record.chain}:${record.claimId}`;
  if (record.decision === 'cancel-sent') inFlight.set(key, record);
  if (record.decision === 'cancelled' || (record.decision === 'error' && record.txHash)) inFlight.delete(key);
}
function audit(entry) {
  const record = { time: new Date().toISOString(), ...entry };
  checks.push(record);
  const fd = fs.openSync(journalFile, 'a');
  try { fs.writeSync(fd, JSON.stringify(record) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  console.log(JSON.stringify(record));
}
function note(claim, decision, reason, txHash = null) {
  const key = `${claim.chain}:${claim.claimId}`;
  const fingerprint = `${decision}:${reason}:${txHash}`;
  if (observations.get(key) === fingerprint) return;
  observations.set(key, fingerprint);
  audit({ chain: claim.chain, claimId: claim.claimId, decision, reason, txHash });
}

async function collect() {
  const chains = {}, sources = [], claims = [];
  for (const key of ['a', 'b']) {
    const config = manifest.chains[key], provider = providers[key], contract = contracts[key];
    const chainId = Number(await provider.send('eth_chainId', []));
    if (chainId !== config.chainId) throw new Error(`RPC ${key} chain mismatch`);
    const latest = await provider.getBlock('latest');
    const from = config.deploymentBlock;
    const sourceFilter = key === 'a' ? contract.filters.WLLocked() : contract.filters.WWLBurned();
    const [sourceLogs, claimLogs, cancelLogs, executeLogs, supply, balance, totalLocked, totalUnlocked] = await Promise.all([
      contract.queryFilter(sourceFilter, from, latest.number),
      contract.queryFilter(contract.filters.ClaimSubmitted(), from, latest.number),
      contract.queryFilter(contract.filters.ClaimCancelled(), from, latest.number),
      contract.queryFilter(contract.filters.ClaimExecuted(), from, latest.number),
      key === 'b' ? contract.totalSupply() : 0n, provider.getBalance(config.bridge),
      key === 'a' ? contract.totalLocked() : 0n, key === 'a' ? contract.totalUnlocked() : 0n
    ]);
    chains[key] = { ...config, blockNumber: latest.number, timestamp: latest.timestamp,
      ...(key === 'a' ? { vaultBalance: balance.toString(), totalLocked: totalLocked.toString(), totalUnlocked: totalUnlocked.toString() } : { totalSupply: supply.toString() }) };
    for (const log of sourceLogs) {
      const args = log.args;
      sources.push({ chain: key, kind: key === 'a' ? 'lock' : 'burn', transferId: args.transferId, nonce: args.nonce.toString(), sender: args.sender, recipient: args.recipient,
        amount: args.amount.toString(), destinationChain: Number(args.destinationChain), destinationBridge: args.destinationBridge,
        txHash: log.transactionHash, blockNumber: log.blockNumber, blockHash: log.blockHash });
    }
    for (const log of claimLogs) {
      const args = log.args;
      const current = await contract.claims(args.claimId);
      const cancelled = cancelLogs.find(item => item.args.claimId === args.claimId);
      const executed = executeLogs.find(item => item.args.claimId === args.claimId);
      claims.push({ chain: key, action: key === 'a' ? 'unlock' : 'mint', claimId: args.claimId, transferId: current.transferId, sourceNonce: current.sourceNonce.toString(), recipient: current.recipient,
        amount: current.amount.toString(), executeAfter: Number(current.executeAfter), status: Number(current.status), consumed: await contract.consumed(current.transferId),
        txHash: log.transactionHash, cancelTxHash: cancelled?.transactionHash || null, executeTxHash: executed?.transactionHash || null });
    }
  }
  return { sessionId: manifest.sessionId, chains, sources, claims };
}

async function checkClaim(claim) {
  const source = claim.chain === 'a' ? 'b' : 'a';
  // Read the source AFTER observing the destination claim. Reusing collect()'s
  // earlier source snapshot could mistake a concurrently mined valid event for a missing one.
  const provider = providers[source];
  const latest = await provider.getBlock('latest');
  const kind = source === 'a' ? 'lock' : 'burn';
  const filter = source === 'a' ? contracts[source].filters.WLLocked(claim.transferId) : contracts[source].filters.WWLBurned(claim.transferId);
  const logs = await contracts[source].queryFilter(filter, manifest.chains[source].deploymentBlock, latest.number);
  if (!logs.length) return { valid: false, reason: `source-${kind}-not-found` };
  const event = logs.at(-1), burn = event.args;
  const [receipt, block] = await Promise.all([provider.getTransactionReceipt(event.transactionHash), provider.getBlock(event.blockNumber)]);
  if (!receipt || receipt.status !== 1 || block?.hash !== event.blockHash || receipt.blockHash !== event.blockHash) return { valid: false, reason: 'source-burn-not-canonical-in-trusted-rpc' };
  if (burn.nonce.toString() !== claim.sourceNonce) return { valid: false, reason: 'source-nonce-mismatch' };
  if (burn.amount.toString() !== claim.amount) return { valid: false, reason: 'amount-mismatch' };
  if (burn.recipient.toLowerCase() !== claim.recipient.toLowerCase()) return { valid: false, reason: 'recipient-mismatch' };
  if (Number(burn.destinationChain) !== manifest.chains[claim.chain].chainId || burn.destinationBridge.toLowerCase() !== manifest.chains[claim.chain].bridge.toLowerCase()) return { valid: false, reason: 'destination-mismatch' };
  // A short local confirmation delay, not a source-consensus proof.
  if (latest.number - event.blockNumber + 1 < 2) return { valid: null, reason: 'waiting-for-two-source-blocks' };
  return { valid: true, reason: `source-${kind}-matches` };
}

async function poll() {
  if (busy || stopping) return;
  busy = true;
  try {
    const state = await collect();
    // Reconcile submitted cancellations even if the claim already changed to cancelled.
    // A slow receipt must not hold up cancellation of other claims.
    for (const [key, submitted] of inFlight) {
      const receipt = await providers[submitted.chain].getTransactionReceipt(submitted.txHash);
      if (!receipt) continue;
      inFlight.delete(key);
      const claim = { chain: submitted.chain, claimId: submitted.claimId };
      note(claim, receipt.status === 1 ? 'cancelled' : 'error', receipt.status === 1 ? submitted.reason : 'cancellation-reverted', submitted.txHash);
    }
    for (const claim of state.claims.filter(item => item.status === 1)) {
      if (stopping) break;
      const key = `${claim.chain}:${claim.claimId}`;
      if (inFlight.has(key)) continue;
      const result = await checkClaim(claim);
      if (result.valid !== false) { note(claim, result.valid ? 'valid' : 'waiting', result.reason); continue; }
      const current = await contracts[claim.chain].claims(claim.claimId);
      if (Number(current.status) !== 1) continue;
      const pending = await providers[claim.chain].getBlock('pending');
      const chainTime = Math.max(state.chains[claim.chain].timestamp, pending?.timestamp || 0);
      if (chainTime >= claim.executeAfter) { note(claim, 'missed', `deadline-passed:${result.reason}`); continue; }
      try {
        const canceller = cancellers[claim.chain];
        const contract = contracts[claim.chain].connect(canceller);
        const nonce = await providers[claim.chain].send('eth_getTransactionCount', [canceller.address, 'pending']);
        const tx = await contract.cancelClaim(claim.claimId, id(result.reason), { gasLimit: 160000, nonce: Number(nonce) });
        const submitted = { chain: claim.chain, claimId: claim.claimId, decision: 'cancel-sent', reason: result.reason, txHash: tx.hash };
        inFlight.set(key, submitted);
        audit(submitted);
      } catch (error) { note(claim, 'error', error.shortMessage || error.message); }
    }
    lastState = state;
    lastError = null;
    lastPoll = new Date().toISOString();
  } catch (error) {
    lastError = error.shortMessage || error.message;
    console.error(`Watcher RPC error: ${lastError}`);
  } finally { busy = false; }
}

function status() {
  return { ...lastState, watcher: { mode: 'auto-cancel', running: !stopping && lastError === null && lastPoll !== null && Date.now() - Date.parse(lastPoll) < 10000, lastPoll, lastError,
    cancelled: (lastState?.claims || []).filter(item => item.status === 2).length,
    pending: (lastState?.claims || []).filter(item => item.status === 1).length, checks: checks.slice(-150) } };
}
const allowedRPC = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBalance', 'eth_getCode', 'eth_getTransactionCount', 'eth_getTransactionReceipt',
  'eth_getTransactionByHash', 'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_getLogs', 'eth_call', 'eth_estimateGas', 'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_feeHistory', 'eth_sendRawTransaction', 'net_version']);
async function readBody(req) {
  let text = '';
  for await (const chunk of req) { text += chunk; if (text.length > 256000) throw new Error('Body too large'); }
  return JSON.parse(text);
}
const config = { ...manifest, abis: { a: artifacts.a.abi, b: artifacts.b.abi } };
const contentTypes = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8' };
const server = http.createServer(async (req, res) => {
  const json = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };
  try {
    if (req.headers.host !== '127.0.0.1:8680' && req.headers.host !== 'localhost:8680') return json(403, { error: 'Local host required' });
    if (req.headers.origin && !['http://127.0.0.1:8680', 'http://localhost:8680'].includes(req.headers.origin)) return json(403, { error: 'Same origin required' });
    const url = new URL(req.url, 'http://127.0.0.1:8680');
    if (req.method === 'GET' && url.pathname === '/api/config') return json(200, config);
    if (req.method === 'GET' && url.pathname === '/api/status') return json(lastState ? 200 : 503, status());
    if (req.method === 'POST' && url.pathname === '/api/stop') {
      const body = await readBody(req);
      if (!controlToken || body.token !== controlToken || !process.send) return json(403, { error: 'Invalid local service control token' });
      json(200, { status: 'stopping' });
      process.send({ type: 'stop-service' });
      return;
    }
    if (req.method === 'POST' && /^\/rpc\/[ab]$/.test(url.pathname)) {
      const body = await readBody(req), messages = Array.isArray(body) ? body : [body];
      if (!messages.length || messages.length > 40 || messages.some(item => !allowedRPC.has(item.method))) return json(400, { error: 'Only browser signed transactions and public RPC reads are allowed' });
      const key = url.pathname.at(-1);
      const upstream = await fetch(`http://127.0.0.1:${manifest.chains[key].rpcPort}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
      res.writeHead(upstream.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(await upstream.text());
    }
    if (req.method !== 'GET') return json(405, { error: 'Method not allowed' });
    const local = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).slice(1);
    const file = path.resolve(root, 'web', local);
    if (!file.startsWith(path.join(root, 'web') + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return json(404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; img-src 'self' data:; frame-ancestors 'none'" });
    fs.createReadStream(file).pipe(res);
  } catch (error) { json(400, { error: error.shortMessage || error.message }); }
});
// Reserve the server port before observing or sending transactions. A second
// direct server launch must not perform cancellation work before failing to bind.
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(8680, '127.0.0.1', resolve); });
console.log('Watcher/UI listening on http://127.0.0.1:8680');
await poll();
const interval = setInterval(poll, 500);
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(interval);
  server.close();
  // Finish any cancellation already submitted before stopping local chains.
  const until = Date.now() + 10000;
  while (busy && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
  for (const provider of Object.values(providers)) provider.destroy();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
