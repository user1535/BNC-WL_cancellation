import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JsonRpcProvider, HDNodeWallet, ContractFactory, Contract } from '../web/vendor/ethers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtime = path.join(root, 'runtime');
fs.mkdirSync(runtime, { recursive: true });
const artifacts = Object.fromEntries([['a', 'NativeWLVault'], ['b', 'WrappedWL']].map(([key, name]) =>
  [key, JSON.parse(fs.readFileSync(path.join(root, `contracts/out/LockMintBridge.sol/${name}.json`)))]));
const digest = value => createHash('sha256').update(value).digest('hex');
const artifactSha256 = digest(JSON.stringify(['a', 'b'].map(key => artifacts[key].bytecode.object)));
const manifestFile = path.join(runtime, 'session.json');
const tokenFile = path.join(runtime, 'control-token');
const pidFile = path.join(runtime, 'launcher.pid');
const controlToken = randomBytes(32).toString('hex');
const challengeSeconds = Number(process.env.CHALLENGE_SECONDS || 30);
if (!Number.isInteger(challengeSeconds) || challengeSeconds < 5 || challengeSeconds > 3600) throw new Error('CHALLENGE_SECONDS must be 5..3600');
const ports = { a: 8693, b: 8694, ui: 8680 };
const mnemonic = 'test test test test test test test test test test test junk';
const account = i => HDNodeWallet.fromPhrase(mnemonic, undefined, `m/44'/60'/0'/0/${i}`);
const children = [];
const logFiles = [];
const providers = {};
let stopping = false, watcher = null, checkpointTimer = null, checkpointTask = null, canCheckpoint = false;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function validateSnapshot(value, label = 'Anvil snapshot') {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is empty; preserve it and inspect before starting.`);
  let parsed;
  try { parsed = JSON.parse(value); } catch { throw new Error(`${label} is invalid JSON; preserve it and inspect before starting.`); }
  if (!parsed || typeof parsed !== 'object' || !parsed.block || !parsed.accounts || Array.isArray(parsed.accounts)
      || !Array.isArray(parsed.blocks) || !Array.isArray(parsed.transactions) || !Number.isInteger(parsed.best_block_number)) {
    throw new Error(`${label} is not a complete Anvil state snapshot.`);
  }
  return value;
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeAtomic(target, contents) {
  const temporary = `${target}.tmp-${process.pid}`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'w');
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, target);
    syncDirectory(path.dirname(target));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function saveSnapshot(target, decoded) {
  validateSnapshot(decoded);
  if (fs.existsSync(target)) {
    const previous = validateSnapshot(fs.readFileSync(target, 'utf8'), target);
    writeAtomic(target.replace(/\.json$/, '.previous.json'), previous);
  }
  writeAtomic(target, decoded.endsWith('\n') ? decoded : decoded + '\n');
}

async function checkpointSnapshots() {
  if (checkpointTask) return checkpointTask;
  const task = (async () => {
    const prepared = [];
    for (const key of ['a', 'b']) {
      let timeout;
      let snapshot;
      try {
        snapshot = await Promise.race([
          providers[key].send('anvil_dumpState', []),
          new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(`Chain ${key} snapshot timed out`)), 30000); })
        ]);
      } finally { clearTimeout(timeout); }
      if (typeof snapshot !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(snapshot)) throw new Error(`Invalid Anvil ${key} state dump`);
      const encoded = Buffer.from(snapshot.slice(2), 'hex');
      const decoded = (encoded[0] === 0x1f && encoded[1] === 0x8b ? gunzipSync(encoded) : encoded).toString('utf8');
      prepared.push([path.join(runtime, `${key}-state.json`), validateSnapshot(decoded)]);
    }
    // Validate both complete dumps before rotating either chain's last good file.
    for (const [target, decoded] of prepared) saveSnapshot(target, decoded);
  })();
  checkpointTask = task;
  try { await task; } finally { if (checkpointTask === task) checkpointTask = null; }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(15000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(2000)]);
  }
}

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  clearInterval(checkpointTimer);
  // Stop the watcher/UI before the final snapshot, while both nodes still run.
  await stopChild(watcher);
  if (checkpointTask) {
    try { await checkpointTask; } catch (error) { console.error(`Active snapshot failed: ${error.message}`); }
  }
  if (canCheckpoint) {
    try { await checkpointSnapshots(); }
    catch (error) { console.error(`Final snapshot failed; last complete files retained: ${error.message}`); code = 1; }
  }
  for (const child of [...children].reverse()) if (child !== watcher) await stopChild(child);
  for (const provider of Object.values(providers)) provider.destroy();
  for (const fd of logFiles) fs.closeSync(fd);
  if (fs.existsSync(tokenFile) && fs.readFileSync(tokenFile, 'utf8').trim() === controlToken) fs.unlinkSync(tokenFile);
  if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) fs.unlinkSync(pidFile);
  process.exit(code);
}
process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());

function launch(executable, args, logName, ipc = false) {
  const fd = fs.openSync(path.join(runtime, logName), 'a');
  logFiles.push(fd);
  const child = spawn(executable, args, { cwd: root, stdio: ipc ? ['ignore', fd, fd, 'ipc'] : ['ignore', fd, fd],
    env: ipc ? { ...process.env, LOCAL_CONTROL_TOKEN: controlToken } : process.env });
  children.push(child);
  child.on('error', error => { console.error(error); shutdown(1); });
  child.on('exit', (code, signal) => {
    if (!stopping) { console.error(`${logName} exited (${code ?? signal}). See runtime/${logName}`); shutdown(1); }
  });
  if (ipc) child.on('message', message => { if (message?.type === 'stop-service') shutdown(); });
  return child;
}

try {
  for (const port of Object.values(ports)) {
    await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', () => probe.close(resolve));
    });
  }
  const existing = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile)) : null;
  if (existing && existing.protocol !== 'professor-lock-mint-cancel-v2') throw new Error('Saved session belongs to a different protocol; preserve it and use a fresh session.');
  if (existing && existing.artifactSha256 !== artifactSha256) throw new Error('Contract source artifact differs from saved deployment; inspect the session before starting.');
  if (existing && existing.challengeSeconds !== challengeSeconds) throw new Error('Existing deployment has a different challenge period; keep its CHALLENGE_SECONDS. Do not overwrite runtime/.');
  // Preflight BOTH chains before any node can start or alter runtime state.
  for (const key of ['a', 'b']) {
    const state = path.join(runtime, `${key}-state.json`);
    if (existing && !fs.existsSync(state)) throw new Error(`Missing ${key} chain snapshot; refusing to replace an existing session.`);
    if (!existing && fs.existsSync(state)) throw new Error('Chain snapshot without deployment manifest; inspect runtime/ before starting.');
    if (existing) validateSnapshot(fs.readFileSync(state, 'utf8'), state);
  }
  fs.writeFileSync(pidFile, `${process.pid}\n`);
  fs.writeFileSync(tokenFile, `${controlToken}\n`, { mode: 0o600 });
  for (const [key, chainId] of [['a', 31337], ['b', 31338]]) {
    const state = path.join(runtime, `${key}-state.json`);
    launch(process.env.ANVIL_BIN || 'anvil', ['--host', '127.0.0.1', '--port', String(ports[key]), '--chain-id', String(chainId), '--mnemonic', mnemonic,
      '--block-time', '1', ...(existing ? ['--load-state', state] : []), '--quiet'], `${key}-anvil.log`);
    const provider = new JsonRpcProvider(`http://127.0.0.1:${ports[key]}`, chainId, { staticNetwork: true, cacheTimeout: -1 });
    provider.pollingInterval = 300;
    providers[key] = provider;
    let ready = false;
    for (let attempt = 0; attempt < 100 && !stopping; attempt++) {
      try {
        const actual = Number(await provider.send('eth_chainId', []));
        if (actual !== chainId) throw new Error('Wrong chain');
        ready = true; break;
      } catch { await sleep(100); }
    }
    if (!ready) throw new Error(`Chain ${key} did not start; inspect runtime/${key}-anvil.log`);
  }
  canCheckpoint = true;
  let manifest = existing;
  if (!manifest) {
    manifest = { protocol: 'professor-lock-mint-cancel-v2', sessionId: crypto.randomUUID(), createdAt: new Date().toISOString(), challengeSeconds, artifactSha256,
      canceller: account(9).address, accounts: [account(1).address, account(2).address], chains: {} };
    const deployed = {};
    for (const [key, chainId] of [['a', 31337], ['b', 31338]]) {
      const factory = new ContractFactory(artifacts[key].abi, artifacts[key].bytecode.object, account(0).connect(providers[key]));
      const contract = await factory.deploy(manifest.canceller, challengeSeconds);
      const receipt = await contract.deploymentTransaction().wait();
      deployed[key] = contract;
      manifest.chains[key] = { chainId, rpcPort: ports[key], bridge: await contract.getAddress(), deploymentBlock: receipt.blockNumber, deploymentTxHash: receipt.hash, symbol: key === 'a' ? 'WL' : 'wWL', role: key === 'a' ? 'vault' : 'wrapped-token' };
      manifest.chains[key].runtimeCodeSha256 = digest(await providers[key].getCode(manifest.chains[key].bridge));
    }
    for (const key of ['a', 'b']) {
      const peer = key === 'a' ? 'b' : 'a';
      const tx = await deployed[key].bindPeer(manifest.chains[peer].bridge);
      manifest.chains[key].bindingTxHash = (await tx.wait()).hash;
    }
    // Flush the deployed/bound state before committing a resumable manifest.
    await checkpointSnapshots();
    fs.writeFileSync(`${manifestFile}.tmp`, JSON.stringify(manifest, null, 2) + '\n');
    fs.renameSync(`${manifestFile}.tmp`, manifestFile);
    console.log('Deployed and bound a new isolated local session.');
  } else {
    for (const key of ['a', 'b']) {
      const chain = manifest.chains[key];
      const code = await providers[key].getCode(chain.bridge);
      if (code === '0x') throw new Error('Saved contract is missing; refusing to redeploy.');
      if (digest(code) !== chain.runtimeCodeSha256) throw new Error('Saved runtime code fingerprint differs.');
      const contract = new Contract(chain.bridge, artifacts[key].abi, providers[key]);
      if ((await contract.canceller()).toLowerCase() !== manifest.canceller.toLowerCase() ||
          Number(await contract.challengePeriod()) !== manifest.challengeSeconds ||
          (await contract.peerBridge()).toLowerCase() !== manifest.chains[key === 'a' ? 'b' : 'a'].bridge.toLowerCase()) throw new Error('Saved deployment parameters mismatch.');
    }
    console.log(`Resuming session ${manifest.sessionId}; no redeployment.`);
  }
  watcher = launch(process.execPath, [path.join(root, 'scripts/server.mjs')], 'watcher.log', true);
  checkpointTimer = setInterval(() => {
    if (stopping || checkpointTask) return;
    checkpointSnapshots().catch(error => console.error(`Snapshot failed; last complete files retained: ${error.message}`));
  }, 15000);
  console.log(`Local cancellation demo: http://127.0.0.1:${ports.ui}/`);
  console.log(`Challenge ${manifest.challengeSeconds}s; watcher submits cancellation transactions with ${manifest.canceller}`);
  console.log('Ctrl+C saves both local chains and stops the watcher.');
} catch (error) {
  console.error(error.stack || error.message);
  await shutdown(1);
}
