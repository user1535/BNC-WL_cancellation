import { Contract, Interface, Transaction, getAddress, keccak256 } from './vendor/ethers.mjs';

const terminal = new Set(['done', 'registered', 'cancelled', 'consumed', 'archived']);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const message = (error) => error?.shortMessage || error?.reason || error?.message || String(error);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const journalKey = (config, address) => `wl-auto:${config.protocol}:${config.sessionId}:${address.toLowerCase()}`;

// All browser writes share this lock, including the manual controls. Fail closed
// if the browser cannot coordinate the fixture-wallet nonce across tabs.
export async function withWalletLock(config, address, action) {
  if (!navigator.locks?.request) throw new Error('이 브라우저는 탭 간 거래 잠금을 지원하지 않습니다. 로컬 Chromium에서 열어 주세요.');
  return navigator.locks.request(journalKey(config, address), { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error('다른 탭에서 이 지갑의 거래를 진행 중입니다. 해당 탭이 완료된 뒤 이어가세요.');
    return action();
  });
}

export function createAutoClaim(context) {
  let running = false;
  const storage = context.storage ?? localStorage;
  const config = () => context.getConfig();
  const currentAddress = () => context.getAddress();
  const provider = (chain) => context.getProviders()[chain];
  const bridge = (chain) => context.getContract?.(chain) ?? new Contract(config().chains[chain].bridge, config().abis[chain], provider(chain));
  const key = () => journalKey(config(), currentAddress());
  const load = () => { const raw = storage.getItem(key()); return raw ? JSON.parse(raw) : null; };
  function save(flow) {
    flow.updatedAt = new Date().toISOString();
    storage.setItem(key(), JSON.stringify(flow));
    context.onUpdate(structuredClone(flow));
  }
  function assertFlow(flow) {
    if (flow.version !== 1 || flow.protocol !== config().protocol || flow.sessionId !== config().sessionId || !same(flow.address, currentAddress())) throw new Error('현재 세션·지갑과 자동 진행 기록이 일치하지 않습니다.');
    if (!['lock', 'burn'].includes(flow.kind) || flow.sourceChain !== (flow.kind === 'lock' ? 'a' : 'b') || flow.destinationChain !== (flow.sourceChain === 'a' ? 'b' : 'a')) throw new Error('자동 진행 기록의 경로가 올바르지 않습니다.');
    if (BigInt(flow.amount) <= 0n) throw new Error('자동 진행 수량이 올바르지 않습니다.');
    getAddress(flow.recipient);
    for (const chain of ['a', 'b']) if (!same(flow.bridges[chain], config().chains[chain].bridge)) throw new Error('자동 진행 기록의 계약 주소가 변경되었습니다.');
  }
  async function receiptNotice(flow, slot, receipt, label) {
    const transaction = flow[slot];
    if (transaction.notified) return;
    context.onReceipt({ chain: transaction.chain, hash: receipt.hash || transaction.hash, label });
    transaction.notified = true;
    save(flow);
  }
  // Save the exact signed bytes and deterministic hash BEFORE the RPC call.
  // Recovery can repeat these bytes, never create a second nonce for this step.
  async function signedTransaction(flow, slot, chain, request, label) {
    await context.validate();
    assertFlow(flow);
    const wallet = context.getWallets()[chain];
    if (!same(wallet.address, flow.address)) throw new Error('거래 도중 지갑이 변경되었습니다.');
    if (!flow[slot]) {
      flow.status = `${slot}-signing`;
      save(flow);
      const nonce = await provider(chain).getTransactionCount(flow.address, 'pending');
      const populated = await wallet.populateTransaction({ ...request, nonce });
      if (Number(populated.chainId) !== config().chains[chain].chainId) throw new Error('서명할 거래의 로컬 체인이 올바르지 않습니다.');
      const raw = await wallet.signTransaction(populated);
      flow[slot] = { chain, nonce, raw, hash: keccak256(raw), notified: false, attempted: false };
      flow.status = `${slot}-signed`;
      save(flow);
    }
    const transaction = flow[slot];
    const decoded = Transaction.from(transaction.raw);
    if (transaction.chain !== chain || !same(keccak256(transaction.raw), transaction.hash) || !same(decoded.from, flow.address)
      || !same(decoded.to, request.to) || !same(decoded.data, request.data) || decoded.value !== BigInt(request.value ?? 0)
      || Number(decoded.chainId) !== config().chains[chain].chainId || decoded.nonce !== transaction.nonce) throw new Error('저장된 서명 거래가 이 작업과 일치하지 않습니다.');
    let receipt = await provider(chain).getTransactionReceipt(transaction.hash);
    if (!receipt) {
      let known = await provider(chain).getTransaction(transaction.hash);
      if (!known) {
        const [latest, pending] = await Promise.all([
          provider(chain).getTransactionCount(flow.address, 'latest'), provider(chain).getTransactionCount(flow.address, 'pending')
        ]);
        if (latest > transaction.nonce || pending > transaction.nonce) throw new Error('저장된 거래의 nonce가 다른 거래에 사용되었습니다. 중복 전송을 막기 위해 중단했습니다.');
        transaction.attempted = true;
        flow.status = `${slot}-broadcast`;
        save(flow);
        try { await provider(chain).broadcastTransaction(transaction.raw); }
        catch (error) {
          receipt = await provider(chain).getTransactionReceipt(transaction.hash);
          known = await provider(chain).getTransaction(transaction.hash);
          if (!receipt && !known) throw new Error(`전송 응답을 확인할 수 없습니다. 저장한 동일 거래만 이어서 확인합니다: ${message(error)}`);
        }
      }
      if (!receipt) receipt = await provider(chain).waitForTransaction(transaction.hash, 1, 120000);
    }
    if (!receipt) throw new Error('거래 포함을 아직 확인하지 못했습니다. 저장된 거래를 이어서 확인해 주세요.');
    if (Number(receipt.status) !== 1) throw new Error(`${label} 거래가 되돌려졌습니다. 후속 거래를 보내지 않았습니다.`);
    transaction.blockNumber = receipt.blockNumber;
    transaction.blockHash = receipt.blockHash;
    flow.status = `${slot}-confirmed`;
    save(flow);
    await receiptNotice(flow, slot, receipt, label);
    return receipt;
  }
  function sourceRequest(flow) {
    const iface = new Interface(config().abis[flow.sourceChain]);
    return { to: config().chains[flow.sourceChain].bridge, value: flow.kind === 'lock' ? BigInt(flow.amount) : 0n,
      data: flow.kind === 'lock' ? iface.encodeFunctionData('lock', [flow.recipient]) : iface.encodeFunctionData('burn', [BigInt(flow.amount), flow.recipient]) };
  }
  async function confirmSource(flow) {
    const receipt = await signedTransaction(flow, 'sourceTx', flow.sourceChain, sourceRequest(flow), flow.kind === 'lock' ? 'WL 잠금' : 'wWL 소각');
    const iface = new Interface(config().abis[flow.sourceChain]);
    const eventName = flow.kind === 'lock' ? 'WLLocked' : 'WWLBurned';
    const events = receipt.logs.filter((log) => same(log.address, flow.bridges[flow.sourceChain])).map((log) => {
      try { return iface.parseLog(log); } catch { return null; }
    }).filter((event) => event?.name === eventName);
    if (events.length !== 1) throw new Error('확인된 원본 거래에 정확한 잠금·소각 이벤트가 없습니다. 청구를 보내지 않았습니다.');
    const args = events[0].args;
    if (!same(args.sender, flow.address) || !same(args.recipient, flow.recipient) || args.amount !== BigInt(flow.amount)
      || Number(args.destinationChain) !== config().chains[flow.destinationChain].chainId || !same(args.destinationBridge, flow.bridges[flow.destinationChain]) || args.nonce <= 0n) throw new Error('원본 이벤트가 서명한 수량·수신자·목적지와 일치하지 않습니다.');
    const transferId = await bridge(flow.destinationChain).computeTransferId(args.nonce);
    if (!same(args.transferId, transferId)) throw new Error('목적지 계약의 원본 식별자가 일치하지 않습니다.');
    flow.sourceEvent = { chain: flow.sourceChain, kind: flow.kind, nonce: args.nonce.toString(), transferId: args.transferId,
      recipient: args.recipient, amount: args.amount.toString(), txHash: flow.sourceTx.hash, blockNumber: receipt.blockNumber };
    flow.stage = 'claim';
    save(flow);
    context.onSource(flow.sourceEvent);
  }
  function assertClaim(flow, claim) {
    if (!same(claim.transferId, flow.sourceEvent.transferId) || claim.sourceNonce !== BigInt(flow.sourceEvent.nonce)
      || !same(claim.recipient, flow.recipient) || claim.amount !== BigInt(flow.amount)) throw new Error('목적지 청구의 원본·수량·수신자가 일치하지 않습니다.');
  }
  async function observeExistingClaim(flow) {
    const destination = bridge(flow.destinationChain);
    const logs = await destination.queryFilter(destination.filters.ClaimSubmitted(flow.claimId), config().chains[flow.destinationChain].deploymentBlock ?? 0, 'latest');
    const found = logs.find((log) => same(log.args.transferId, flow.sourceEvent.transferId) && log.args.sourceNonce === BigInt(flow.sourceEvent.nonce)
      && same(log.args.recipient, flow.recipient) && log.args.amount === BigInt(flow.amount));
    if (!found) throw new Error('기존 청구의 정확한 ClaimSubmitted 이벤트를 확인하지 못했습니다. 중복 전송하지 않았습니다.');
    flow.existingClaimTxHash = found.transactionHash;
    save(flow);
  }
  async function confirmClaim(flow) {
    const chain = flow.destinationChain;
    const destination = bridge(chain);
    flow.claimId = await destination.computeClaimId(BigInt(flow.sourceEvent.nonce), flow.recipient, BigInt(flow.amount));
    let claim = await destination.claims(flow.claimId);
    const consumed = await destination.consumed(flow.sourceEvent.transferId);
    if (Number(claim.status) === 0) {
      if (consumed) return finish(flow, 'consumed', '이 원본 기록은 이미 사용되었습니다. 추가 청구를 보내지 않았습니다.');
      const request = { to: flow.bridges[chain], value: 0n,
        data: destination.interface.encodeFunctionData('submitClaim', [BigInt(flow.sourceEvent.nonce), flow.recipient, BigInt(flow.amount)]) };
      await signedTransaction(flow, 'claimTx', chain, request, chain === 'b' ? 'wWL 발행 청구' : 'WL 반환 청구');
      claim = await destination.claims(flow.claimId);
    }
    assertClaim(flow, claim);
    // Also recovers success when the wallet/RPC response to submission was lost.
    await observeExistingClaim(flow);
    if (Number(claim.status) === 2) return finish(flow, 'cancelled', '청구가 감시자에 의해 취소되었습니다. 실행 거래를 보내지 않았습니다.');
    if (Number(claim.status) === 3) return finish(flow, 'done', '이 청구는 이미 실행되었습니다. 중복 실행하지 않았습니다.');
    if (Number(claim.status) !== 1) throw new Error('확인된 청구가 대기 상태가 아닙니다.');
    if (consumed) return finish(flow, 'consumed', '이 원본 기록은 이미 사용되었습니다. 실행하지 않았습니다.');
    flow.executeAfter = Number(claim.executeAfter);
    if (!flow.autoExecute) return finish(flow, 'registered', '청구 등록 완료. 대기 시간이 지나면 청구 모니터에서 직접 실행하세요.');
    flow.stage = 'wait'; flow.status = 'waiting'; save(flow);
  }
  function finish(flow, status, explanation) {
    flow.status = status;
    flow.stage = 'done';
    flow.explanation = explanation;
    flow.remaining = 0;
    save(flow);
    context.onNotice(explanation, status === 'cancelled' || status === 'consumed', true);
  }
  async function waitAndExecute(flow) {
    const chain = flow.destinationChain;
    const destination = bridge(chain);
    while (true) {
      const [claim, consumed, latest] = await Promise.all([destination.claims(flow.claimId), destination.consumed(flow.sourceEvent.transferId), provider(chain).getBlock('latest')]);
      assertClaim(flow, claim);
      if (Number(claim.status) === 2) return finish(flow, 'cancelled', '청구가 취소되었습니다. 자동 실행을 중단했습니다.');
      if (Number(claim.status) === 3) return finish(flow, 'done', '이 청구는 이미 실행되었습니다. 수신자 잔액에 반영되었습니다.');
      if (consumed) return finish(flow, 'consumed', '원본 기록이 이미 사용되어 자동 실행을 중단했습니다.');
      if (Number(claim.status) !== 1) throw new Error('대기 중인 청구를 더 이상 확인할 수 없습니다.');
      flow.remaining = Math.max(0, Number(claim.executeAfter) - latest.timestamp);
      flow.status = 'waiting'; save(flow);
      if (!flow.remaining) break;
      await (context.wait ?? sleep)(800);
    }
    await context.validate();
    flow.stage = 'execute'; save(flow);
    const request = { to: flow.bridges[chain], value: 0n, data: destination.interface.encodeFunctionData('executeClaim', [flow.claimId]) };
    await signedTransaction(flow, 'executeTx', chain, request, chain === 'b' ? 'wWL 발행 실행' : 'WL 반환 실행');
    const result = await destination.claims(flow.claimId);
    assertClaim(flow, result);
    if (Number(result.status) !== 3) throw new Error('실행 거래 이후 청구 완료 상태를 확인하지 못했습니다.');
    finish(flow, 'done', chain === 'b' ? 'wWL 발행 완료. 수신자 잔액에 반영되었습니다.' : '네이티브 WL 반환 완료. 수신자 지갑으로 지급되었습니다.');
  }
  async function continueFlow(flow) {
    assertFlow(flow);
    await context.validate();
    flow.error = null;
    save(flow);
    if (flow.stage === 'source') await confirmSource(flow);
    if (flow.stage === 'claim') await confirmClaim(flow);
    if (flow.stage === 'wait' || flow.stage === 'execute') await waitAndExecute(flow);
  }
  async function run(action) {
    if (running) return;
    running = true;
    context.onBusy(true);
    try { return await (context.withWalletLock ?? withWalletLock)(config(), currentAddress(), action); }
    catch (error) { context.onNotice(message(error), true, true); }
    finally { running = false; context.onBusy(false); }
  }
  async function guardedContinue(flow) {
    try { await continueFlow(flow); }
    catch (error) { flow.status = 'error'; flow.error = message(error); save(flow); context.onNotice(`자동 진행이 멈췄습니다. ${flow.error}`, true, true); }
  }
  return {
    read() { if (!currentAddress()) return null; const flow = load(); if (flow) { assertFlow(flow); context.onUpdate(structuredClone(flow)); } return flow; },
    async start({ kind, recipient, amount, autoExecute }) {
      if (!currentAddress()) return context.onNotice('먼저 로컬 데모 지갑을 연결해 주세요.', true);
      return run(async () => {
        const existing = load();
        if (existing && !terminal.has(existing.status)) throw new Error('이 지갑에 이어갈 자동 진행 기록이 있습니다. 먼저 ‘자동 진행 이어가기’를 눌러 주세요.');
        const sourceChain = kind === 'lock' ? 'a' : 'b';
        const flow = { version: 1, id: crypto.randomUUID(), protocol: config().protocol, sessionId: config().sessionId, address: currentAddress(),
          kind, sourceChain, destinationChain: sourceChain === 'a' ? 'b' : 'a', bridges: { a: config().chains.a.bridge, b: config().chains.b.bridge },
          recipient: getAddress(recipient), amount: BigInt(amount).toString(), autoExecute: Boolean(autoExecute), stage: 'source', status: 'started', createdAt: new Date().toISOString() };
        save(flow);
        await guardedContinue(flow);
      });
    },
    async resume({ automatic = false } = {}) {
      if (!currentAddress()) return;
      const existing = load();
      if (!existing) return;
      assertFlow(existing);
      context.onUpdate(structuredClone(existing));
      if (terminal.has(existing.status) || (automatic && existing.status === 'error')) return;
      return run(async () => {
        const fresh = load();
        if (fresh && !terminal.has(fresh.status)) await guardedContinue(fresh);
      });
    },
    async archive() {
      if (running) throw new Error('진행 중인 거래 확인이 끝난 뒤 기록을 보관할 수 있습니다.');
      return run(async () => {
        const flow = load();
        if (!flow || terminal.has(flow.status)) return;
        assertFlow(flow);
        storage.setItem(`${key()}:archive:${flow.id}`, JSON.stringify({ ...flow, archivedAt: new Date().toISOString() }));
        finish(flow, 'archived', '자동 진행을 중지하고 서명·거래 기록을 보관했습니다. 이미 보낸 거래는 취소되지 않습니다. 미완료 청구는 아래에서 수동으로 처리할 수 있습니다.');
      });
    }
  };
}
