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
let stopping = false;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  // Stop the watcher first so there is no cancellation work while nodes exit.
  for (const child of [...children].reverse()) {
    if (child.exitCode !== null) continue;
    child.kill('SIGTERM');
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(15000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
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
  fs.writeFileSync(pidFile, `${process.pid}\n`);
  fs.writeFileSync(tokenFile, `${controlToken}\n`, { mode: 0o600 });
  const providers = {};
  for (const [key, chainId] of [['a', 31337], ['b', 31338]]) {
    const state = path.join(runtime, `${key}-state.json`);
    if (existing && !fs.existsSync(state)) throw new Error(`Missing ${key} chain snapshot; refusing to replace an existing session.`);
    if (!existing && fs.existsSync(state)) throw new Error('Chain snapshot without deployment manifest; inspect runtime/ before starting.');
    launch(process.env.ANVIL_BIN || 'anvil', ['--host', '127.0.0.1', '--port', String(ports[key]), '--chain-id', String(chainId), '--mnemonic', mnemonic,
      '--block-time', '1', '--state', state, '--state-interval', '2', '--quiet'], `${key}-anvil.log`);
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
    for (const key of ['a', 'b']) {
      const snapshot = await providers[key].send('anvil_dumpState', []);
      // RPC dumps are gzip-compressed hex; Anvil's --state file uses decoded JSON.
      if (typeof snapshot !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(snapshot)) throw new Error('Invalid Anvil state dump');
      const encoded = Buffer.from(snapshot.slice(2), 'hex');
      const decoded = (encoded[0] === 0x1f && encoded[1] === 0x8b ? gunzipSync(encoded) : encoded).toString('utf8');
      JSON.parse(decoded); // Reject a corrupt dump before replacing resumable state.
      const target = path.join(runtime, `${key}-state.json`);
      fs.writeFileSync(`${target}.tmp`, decoded + '\n');
      fs.renameSync(`${target}.tmp`, target);
    }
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
  launch(process.execPath, [path.join(root, 'scripts/server.mjs')], 'watcher.log', true);
  console.log(`Local cancellation demo: http://127.0.0.1:${ports.ui}/`);
  console.log(`Challenge ${manifest.challengeSeconds}s; watcher submits cancellation transactions with ${manifest.canceller}`);
  console.log('Ctrl+C saves both local chains and stops the watcher.');
} catch (error) {
  console.error(error.stack || error.message);
  await shutdown(1);
}
