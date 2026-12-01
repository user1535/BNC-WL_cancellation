import { Contract, HDNodeWallet, JsonRpcProvider, formatEther, getAddress, parseEther } from './vendor/ethers.mjs';
import { createAutoClaim, journalKey, withWalletLock } from './auto-claim.mjs';

const $ = (id) => document.getElementById(id);
const state = { config: null, providers: {}, wallets: {}, address: null, status: null, busy: false, txs: [], seenChecks: new Set(), noticeTimer: null, manualSourceId: null, pendingSourceTxHash: null, sourceSeen: new Map(), sourceScan: 0, autoFlow: null };
const phrase = 'test test test test test test test test test test test junk';
const short = (value, left = 7) => value ? `${String(value).slice(0, left)}…${String(value).slice(-5)}` : '—';
const units = (value) => { try { return Number(formatEther(BigInt(value ?? '0'))).toLocaleString('en-US', { maximumFractionDigits: 6 }); } catch { return '—'; } };
const chainName = (chain) => chain === 'a' ? '체인 A' : '체인 B';
const token = (chain) => chain === 'a' ? 'WL' : 'wWL';
const text = (tag, content, className) => { const node = document.createElement(tag); node.textContent = content; if (className) node.className = className; return node; };

function notice(message, error = false, persistent = false) {
  clearTimeout(state.noticeTimer);
  $('notice').textContent = message;
  $('notice').dataset.error = String(error);
  $('notice').className = `message${error ? ' error' : ''}`;
  if (!persistent) state.noticeTimer = setTimeout(() => $('notice').classList.add('hidden'), error ? 14000 : 7000);
}
function errorText(error) { return error?.shortMessage || error?.reason || error?.info?.error?.message || error?.message || String(error); }
function selectedSource() { return (state.status?.sources ?? []).find((source) => source.transferId === $('source-select').value); }
function matchingClaim(source) {
  if (!source) return undefined;
  const destination = source.chain === 'a' ? 'b' : 'a';
  return (state.status?.claims ?? []).find((claim) => claim.chain === destination
    && claim.transferId?.toLowerCase() === source.transferId?.toLowerCase()
    && claim.recipient?.toLowerCase() === source.recipient?.toLowerCase()
    && String(claim.amount) === String(source.amount));
}
function alreadyClaimed(source) { return Boolean(matchingClaim(source)); }
function relevantSource(source) {
  const address = state.address?.toLowerCase();
  return Boolean(address && (source.sender?.toLowerCase() === address || source.recipient?.toLowerCase() === address));
}
function renderAutoFlow() {
  const flow = state.autoFlow;
  const status = $('auto-flow-status');
  status.dataset.status = flow?.status ?? 'idle';
  status.dataset.stage = flow?.stage ?? 'idle';
  status.dataset.id = flow?.id ?? '';
  const direction = flow?.kind === 'lock' ? 'WL 잠금 → wWL 발행' : 'wWL 소각 → WL 반환';
  const label = !flow ? '잠금 또는 소각 버튼을 누르면 청구 등록과 대기 후 실행까지 브라우저가 이어서 진행합니다.'
    : flow.status === 'error' ? `자동 진행 중단 · ${flow.error}`
    : flow.status === 'done' ? `${direction} 완료 · ${units(flow.amount)} ${flow.kind === 'lock' ? 'wWL' : 'WL'}`
    : flow.status === 'registered' ? '청구 등록 완료 · 대기 후 청구 모니터에서 직접 실행할 수 있습니다.'
    : flow.status === 'cancelled' || flow.status === 'consumed' || flow.status === 'archived' ? flow.explanation
    : flow.status === 'waiting' ? `${direction} · 체인 대기 ${flow.remaining ?? '—'}초 · 대기 후 브라우저가 실행 거래를 서명합니다.`
    : `${direction} · ${flow.stage === 'source' ? '원본 거래 확인' : flow.stage === 'claim' ? '청구 자동 등록' : '실행 거래 확인'} 중…`;
  status.textContent = label;
  const resumable = flow && !['done', 'registered', 'cancelled', 'consumed', 'archived'].includes(flow.status);
  $('auto-flow-resume-button').hidden = !resumable || state.busy;
  $('auto-flow-resume-button').disabled = state.busy;
  $('auto-flow-archive-button').hidden = !resumable || state.busy;
  $('auto-flow-archive-button').disabled = state.busy;
}
function renderGuidance() {
  const seconds = state.config?.challengeSeconds ?? 30;
  const sources = (state.status?.sources ?? []).filter((source) => relevantSource(source) && !alreadyClaimed(source));
  const locks = sources.filter((source) => source.chain === 'a');
  const burns = sources.filter((source) => source.chain === 'b');
  const sum = (items) => units(items.reduce((total, source) => total + BigInt(source.amount), 0n));
  $('unclaimed-summary').textContent = state.address ? `내 미청구 잠금 ${locks.length}건 · ${sum(locks)} WL / 미청구 소각 ${burns.length}건 · ${sum(burns)} wWL` : '지갑을 연결하면 내 미청구 기록을 확인할 수 있습니다.';
  const source = selectedSource();
  const claim = matchingClaim(source);
  const action = source?.chain === 'a' ? 'wWL 발행' : 'WL 반환';
  let message = `잠금 또는 소각 버튼을 누르면 브라우저가 청구를 등록하고 ${seconds}초 후 실행까지 이어서 진행합니다. 이 창을 열어 두세요.`;
  if (state.pendingSourceTxHash) message = '거래가 확인되었습니다. 감시 서버가 새 원본 기록을 관측하면 해당 기록을 선택합니다. 청구는 직접 등록해 주세요.';
  else if (source && !claim) message = `다음 단계: 아래의 ‘${action} 청구’를 등록한 뒤 ${seconds}초 후 청구 모니터에서 ‘${action} 실행’을 누르세요. 실행이 완료되면 수신자 잔액에 반영됩니다.`;
  else if (claim && claimStatus(claim) === 'pending') {
    const remaining = Math.max(0, Number(claim.executeAfter) - Number(state.status?.chains?.[claim.chain]?.timestamp ?? 0));
    message = remaining > 0 ? `${action} 청구가 등록되었습니다. ${remaining}초 후 아래 청구 모니터에서 ‘${action} 실행’을 누르세요.` : `대기 시간이 끝났습니다. 아래 청구 모니터에서 ‘${action} 실행’을 누르면 수신자 잔액에 반영됩니다.`;
  } else if (claim && claimStatus(claim) === 'executed') message = `선택한 기록의 ${action}이 완료되었습니다. 다른 미청구 잠금·소각 기록을 선택해 다음 청구를 진행할 수 있습니다.`;
  else if (claim && claimStatus(claim) === 'cancelled') message = `선택한 기록의 ${action} 청구가 취소되었습니다. 청구 모니터와 감시 판정을 확인해 주세요.`;
  if (state.busy && state.autoFlow && !['done', 'registered', 'cancelled', 'consumed', 'archived', 'error'].includes(state.autoFlow.status)) message = '새로 시작한 거래의 원본 이벤트를 확인해 청구를 자동 등록합니다. 청구 대기 후 실행까지 이 브라우저를 열어 두세요. 과거 미청구 기록은 아래에서 직접 선택할 수 있습니다.';
  $('claim-next-step').textContent = message;
}
function setBusy(busy) {
  state.busy = busy;
  for (const id of ['lock-button', 'burn-button', 'bad-claim-button', 'bad-unlock-button']) $(id).disabled = busy || !state.address;
  for (const input of document.querySelectorAll('form input, form select')) input.disabled = busy;
  $('connect-wallet').disabled = busy || !state.config;
  $('account-select').disabled = busy;
  $('auto-execute').disabled = busy;
  const source = selectedSource();
  const claimed = alreadyClaimed(source);
  $('submit-claim-button').disabled = busy || !state.address || !source || claimed || Boolean(state.pendingSourceTxHash);
  $('submit-claim-button').textContent = claimed ? '청구 등록됨 ✓' : source?.chain === 'a' ? 'wWL 발행 청구 →' : source?.chain === 'b' ? 'WL 반환 청구 →' : '청구 등록 →';
  for (const button of document.querySelectorAll('[data-testid="execute-claim"]')) button.disabled = busy || !state.address || button.dataset.ready !== 'true';
  renderGuidance();
  renderAutoFlow();
}
async function api(path) {
  const response = await fetch(path, { cache: 'no-store' });
  if (!response.ok) throw new Error(`서버 응답 오류 (${response.status})`);
  return response.json();
}
function contract(chain, write = false) { return new Contract(state.config.chains[chain].bridge, state.config.abis[chain], write ? state.wallets[chain] : state.providers[chain]); }
function positiveAmount(id) { const amount = parseEther($(id).value.trim()); if (amount <= 0n) throw new Error('0보다 큰 수량을 입력해 주세요.'); return amount; }
async function validateChains() {
  const current = await api('/api/config');
  if (current.protocol !== state.config.protocol || current.sessionId !== state.config.sessionId || ['a', 'b'].some((chain) => current.chains[chain].bridge.toLowerCase() !== state.config.chains[chain].bridge.toLowerCase())) throw new Error('로컬 세션이 변경되었습니다. 거래를 중단했습니다. 페이지를 새로고침해 주세요.');
  await Promise.all(['a', 'b'].map(async (chain) => {
    const chainId = Number(await state.providers[chain].send('eth_chainId', []));
    if (chainId !== state.config.chains[chain].chainId || ![31337, 31338].includes(chainId)) throw new Error('허용된 로컬 체인 31337/31338만 사용할 수 있습니다.');
  }));
}
async function connect() {
  const accountIndex = $('account-select').value;
  let connected = false;
  try {
    setBusy(true);
    await validateChains();
    const account = HDNodeWallet.fromPhrase(phrase, undefined, `m/44'/60'/0'/0/${accountIndex}`);
    if (state.address !== account.address) { state.manualSourceId = null; state.pendingSourceTxHash = null; state.autoFlow = null; }
    state.address = account.address;
    state.wallets = { a: account.connect(state.providers.a), b: account.connect(state.providers.b) };
    $('wallet-address').textContent = account.address;
    $('connect-wallet').textContent = '지갑 연결됨 ✓';
    $('lock-recipient').value = account.address;
    $('burn-recipient').value = account.address;
    renderSources(state.status?.sources ?? []);
    notice('로컬 데모 지갑을 연결했습니다. 거래는 브라우저에서 서명합니다.');
    await refreshBalances();
    connected = true;
  } catch (error) { notice(errorText(error), true); }
  finally { setBusy(false); }
  if (connected) {
    try { await autoClaim.resume({ automatic: true }); await refresh(); }
    catch (error) { notice(errorText(error), true, true); }
  }
}
async function transact(label, chain, send, options = {}) {
  if (state.busy) return;
  if (!state.address) return notice('먼저 로컬 데모 지갑을 연결해 주세요.', true);
  setBusy(true);
  try {
    await withWalletLock(state.config, state.address, async () => {
    await validateChains();
    notice(`${label}: 브라우저 지갑에서 서명하고 있습니다…`, false, true);
    const fees = await state.providers[chain].getFeeData();
    const overrides = fees.maxFeePerGas != null ? { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas ?? 0n } : { gasPrice: fees.gasPrice };
    const tx = await send(contract(chain, true), overrides);
    notice(`${label}: 거래가 처리될 때까지 기다립니다. ${short(tx.hash)}`, false, true);
    await tx.wait();
    if (options.selectSource) { state.pendingSourceTxHash = tx.hash; state.manualSourceId = null; }
    $('tx-result').dataset.hash = tx.hash;
    $('tx-result').dataset.chain = chain;
    state.txs.unshift({ label: `${label} · ${chainName(chain)}`, chain, txHash: tx.hash, time: new Date().toISOString() });
    notice(options.completion ?? `${label} 완료 · ${short(tx.hash)}`, false, Boolean(options.completion));
    await refresh();
    });
  } catch (error) { notice(errorText(error), true); }
  finally { setBusy(false); }
}
const autoClaim = createAutoClaim({
  getConfig: () => state.config, getAddress: () => state.address, getProviders: () => state.providers, getWallets: () => state.wallets,
  validate: validateChains, onBusy: setBusy, onNotice: notice,
  onUpdate(flow) { state.autoFlow = flow; renderAutoFlow(); renderGuidance(); },
  onSource(source) { state.pendingSourceTxHash = source.txHash; state.manualSourceId = null; refresh(); },
  onReceipt({ label, chain, hash }) {
    $('tx-result').dataset.hash = hash; $('tx-result').dataset.chain = chain;
    if (!state.txs.some((tx) => tx.txHash === hash)) state.txs.unshift({ label: `${label} · ${chainName(chain)}`, chain, txHash: hash, time: new Date().toISOString() });
    renderActivity(state.status?.watcher?.checks ?? []);
    refresh();
  }
});
async function refreshBalances() {
  if (!state.address || !state.config) return;
  const address = state.address;
  const results = await Promise.allSettled([
    state.providers.a.getBalance(address).then((balance) => { if (state.address === address) $('balance-a').textContent = units(balance); }),
    contract('b').balanceOf(address).then((balance) => { if (state.address === address) $('balance-b').textContent = units(balance); })
  ]);
  for (const result of results) if (result.status === 'rejected') console.warn('Balance refresh failed', errorText(result.reason));
}
function claimStatus(claim) {
  const status = Number(claim.status);
  if (status === 2 || String(claim.status).toLowerCase() === 'cancelled') return 'cancelled';
  if (status === 3 || String(claim.status).toLowerCase() === 'executed') return 'executed';
  return 'pending';
}
function renderSources(sources) {
  const selected = $('source-select').value;
  const select = $('source-select');
  const scan = ++state.sourceScan;
  for (const source of sources) if (!state.sourceSeen.has(source.transferId)) state.sourceSeen.set(source.transferId, scan);
  select.replaceChildren();
  if (!sources.length) select.append(new Option('아직 잠금·소각 기록이 없습니다', ''));
  else {
    for (const source of sources) {
      const key = source.transferId;
      const action = source.chain === 'a' ? 'WL 잠금 → wWL 발행' : 'wWL 소각 → WL 반환';
      const claim = matchingClaim(source);
      const status = !claim ? '미청구' : claimStatus(claim) === 'pending' ? '청구 대기' : claimStatus(claim) === 'executed' ? '실행 완료' : '청구 취소';
      const label = `[${status}] ${action} · ${units(source.amount)} ${token(source.chain)} · #${source.nonce ?? source.sourceNonce} · ${short(source.recipient)}`;
      select.append(new Option(label, key));
    }
    const fromTransaction = state.pendingSourceTxHash && sources.find((source) => source.txHash?.toLowerCase() === state.pendingSourceTxHash.toLowerCase());
    const manual = sources.find((source) => source.transferId === state.manualSourceId);
    const unclaimed = sources.filter((source) => relevantSource(source) && !alreadyClaimed(source)).sort((a, b) => (state.sourceSeen.get(b.transferId) - state.sourceSeen.get(a.transferId)) || Number(b.blockNumber ?? 0) - Number(a.blockNumber ?? 0));
    if (fromTransaction) { select.value = fromTransaction.transferId; state.pendingSourceTxHash = null; }
    else if (manual) select.value = manual.transferId;
    else if (unclaimed.length) select.value = unclaimed[0].transferId;
    else if (sources.some((source) => source.transferId === selected)) select.value = selected;
  }
}
function renderClaims(claims) {
  const body = $('claims-body');
  body.replaceChildren();
  if (!claims.length) {
    const row = document.createElement('tr');
    const cell = text('td', '', 'empty-state'); cell.colSpan = 5;
    cell.append(text('span', '⇄'), document.createTextNode('등록된 청구가 없습니다. 잠금 또는 소각 후 청구를 등록해 보세요.'));
    row.append(cell); body.append(row);
  }
  for (const claim of [...claims].reverse()) {
    const status = claimStatus(claim);
    const chainTime = Number(state.status?.chains?.[claim.chain]?.timestamp);
    const seconds = Number.isFinite(chainTime) ? Math.max(0, Math.ceil(Number(claim.executeAfter) - chainTime)) : null;
    const row = document.createElement('tr');
    row.dataset.claimId = claim.claimId;
    row.dataset.chain = claim.chain;
    row.dataset.status = status;
    const action = claim.chain === 'a' ? 'WL 반환' : 'wWL 발행';
    const title = text('td', `${chainName(claim.chain)} · ${action}`);
    title.append(text('span', `${short(claim.claimId, 8)} · 원본 #${claim.sourceNonce ?? '—'}`, 'subtext'));
    row.append(title, text('td', `${units(claim.amount)} ${token(claim.chain)}`), text('td', short(claim.recipient)));
    const statusCell = text('td', '');
    const label = status === 'cancelled' ? '취소됨' : status === 'executed' ? '실행 완료' : seconds === null ? '체인 확인 중' : seconds > 0 ? `${seconds}초 대기` : '실행 가능';
    statusCell.append(text('span', label, `state ${status}`));
    if (claim.cancelTxHash) statusCell.append(text('span', short(claim.cancelTxHash), 'subtext'));
    row.append(statusCell);
    const actionCell = text('td', '');
    if (status === 'pending') {
      const button = text('button', claim.chain === 'a' ? 'WL 반환 실행' : 'wWL 발행 실행', 'button primary execute-button');
      button.dataset.testid = 'execute-claim'; button.dataset.claimId = claim.claimId; button.dataset.chain = claim.chain;
      button.dataset.ready = String(seconds === 0);
      button.disabled = state.busy || !state.address || seconds !== 0;
      button.addEventListener('click', () => transact(`${action} 실행`, claim.chain, (bridge, overrides) => bridge.executeClaim(claim.claimId, overrides)));
      actionCell.append(button);
    } else actionCell.textContent = '—';
    row.append(actionCell); body.append(row);
  }
  $('claim-count').textContent = String(claims.length);
  $('pending-count').textContent = String(claims.filter((claim) => claimStatus(claim) === 'pending').length);
  $('cancel-count').textContent = String(claims.filter((claim) => claimStatus(claim) === 'cancelled').length);
  $('executed-count').textContent = String(claims.filter((claim) => claimStatus(claim) === 'executed').length);
}
function renderActivity(checks) {
  const list = $('activity-list');
  list.replaceChildren();
  const items = [
    ...state.txs.map((item) => ({ ...item, icon: '↗' })),
    ...checks.map((item) => ({ label: `감시 매크로 · ${item.decision ?? '확인'} · ${item.reason ?? ''}`, txHash: item.txHash ?? item.claimId, time: item.time, icon: item.txHash ? '×' : '✓' }))
  ].sort((a, b) => new Date(b.time ?? 0) - new Date(a.time ?? 0)).slice(0, 20);
  if (!items.length) { list.append(text('div', '아직 실행 기록이 없습니다.', 'quiet')); return; }
  for (const item of items) {
    const row = text('div', '', 'activity-item');
    row.append(text('span', item.icon, 'activity-icon'));
    const content = document.createElement('div');
    content.append(text('p', item.label), text('code', item.txHash ?? ''));
    row.append(content);
    const date = new Date(item.time ?? Date.now());
    row.append(text('span', Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('ko-KR', { hour12: false }), 'activity-time'));
    list.append(row);
  }
}
function render() {
  if (!state.status) return;
  const watcher = state.status.watcher ?? {};
  const running = watcher.running === true;
  $('watcher-state').textContent = running ? '자동 감시 중' : '감시 중단';
  $('watcher-indicator').textContent = running ? 'ACTIVE' : 'OFFLINE';
  $('watcher-indicator').className = `status-pill${running ? '' : ' off'}`;
  $('watcher-detail').textContent = watcher.lastError ? `오류: ${watcher.lastError}` : running ? '이상 청구 발견 시 취소 거래 자동 제출' : '중단 중에는 잘못된 청구가 취소되지 않습니다';
  $('vault-balance').textContent = units(state.status.chains?.a?.vaultBalance);
  $('wrapped-supply').textContent = units(state.status.chains?.b?.totalSupply);
  renderSources(state.status.sources ?? []);
  renderClaims(state.status.claims ?? []);
  renderActivity(watcher.checks ?? []);
  setBusy(state.busy);
}
let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try { state.status = await api('/api/status'); render(); await refreshBalances(); }
  catch (error) { $('watcher-state').textContent = '서버 연결 오류'; $('watcher-indicator').textContent = 'OFFLINE'; $('watcher-indicator').className = 'status-pill off'; $('watcher-detail').textContent = errorText(error); }
  finally { refreshing = false; }
}

$('connect-wallet').addEventListener('click', connect);
$('account-select').addEventListener('change', () => { if (state.address) connect(); });
$('source-select').addEventListener('change', () => { state.manualSourceId = $('source-select').value; setBusy(state.busy); });
$('auto-flow-resume-button').addEventListener('click', () => autoClaim.resume().then(refresh).catch((error) => notice(errorText(error), true, true)));
$('auto-flow-archive-button').addEventListener('click', () => autoClaim.archive().then(refresh).catch((error) => notice(errorText(error), true, true)));
window.addEventListener('storage', (event) => {
  if (state.address && state.config && event.key === journalKey(state.config, state.address)) {
    try { autoClaim.read(); } catch (error) { notice(errorText(error), true, true); }
  }
});
function formAction(event, action) {
  event.preventDefault();
  if (state.busy) return;
  try { action(); } catch (error) { notice(errorText(error), true); }
}
$('lock-form').addEventListener('submit', (event) => formAction(event, () => {
  const amount = positiveAmount('lock-amount');
  const recipient = getAddress($('lock-recipient').value.trim());
  autoClaim.start({ kind: 'lock', recipient, amount, autoExecute: $('auto-execute').checked });
}));
$('burn-form').addEventListener('submit', (event) => formAction(event, () => {
  const amount = positiveAmount('burn-amount');
  const recipient = getAddress($('burn-recipient').value.trim());
  autoClaim.start({ kind: 'burn', recipient, amount, autoExecute: $('auto-execute').checked });
}));
$('claim-form').addEventListener('submit', (event) => {
  formAction(event, () => {
    const source = selectedSource();
    if (!source) return notice('먼저 잠금·소각 기록을 선택해 주세요.', true);
    if (alreadyClaimed(source)) return notice('이 원본 기록에 대한 청구가 이미 등록되어 있습니다.', true);
    const destination = source.chain === 'a' ? 'b' : 'a';
    const nonce = BigInt(source.nonce ?? source.sourceNonce);
    const recipient = source.recipient;
    const amount = BigInt(source.amount);
    const label = destination === 'b' ? 'wWL 발행 청구 등록' : 'WL 반환 청구 등록';
    transact(label, destination, (bridge, overrides) => bridge.submitClaim(nonce, recipient, amount, overrides), { completion: `청구 등록 완료. ${state.config.challengeSeconds}초 후 청구 모니터에서 ‘${destination === 'b' ? 'wWL 발행' : 'WL 반환'} 실행’을 눌러 주세요.` });
  });
});
$('bad-claim-button').addEventListener('click', () => {
  const nonce = BigInt(Date.now());
  const recipient = state.address;
  transact('부정 wWL 발행 테스트', 'b', (bridge, overrides) => bridge.submitClaim(nonce, recipient, parseEther('1'), overrides));
});
$('bad-unlock-button').addEventListener('click', () => {
  const nonce = BigInt(Date.now());
  const recipient = state.address;
  transact('부정 WL 반환 테스트', 'a', (bridge, overrides) => bridge.submitClaim(nonce, recipient, parseEther('1'), overrides));
});

async function init() {
  $('connect-wallet').disabled = true;
  try {
    state.config = await api('/api/config');
    if (state.config.protocol !== 'professor-lock-mint-cancel-v2') throw new Error('현재 화면과 서버의 프로토콜이 일치하지 않습니다. 페이지를 새로고침해 주세요.');
    if (!state.config.abis?.a || !state.config.abis?.b) throw new Error('체인별 계약 ABI 설정이 없습니다.');
    for (const chain of ['a', 'b']) {
      const chainId = state.config.chains[chain].chainId;
      if (![31337, 31338].includes(chainId)) throw new Error('로컬 체인 설정이 올바르지 않습니다.');
      state.providers[chain] = new JsonRpcProvider(new URL(`/rpc/${chain}`, window.location.origin).href, chainId, { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 });
      state.providers[chain].pollingInterval = 500;
    }
    await validateChains();
    $('challenge-seconds').textContent = String(state.config.challengeSeconds);
    setBusy(false);
    await refresh();
    setInterval(refresh, 1000);
  } catch (error) { notice(`초기화 실패: ${errorText(error)}`, true, true); }
}
window.testApi = { get state() { return { address: state.address, busy: state.busy, txs: structuredClone(state.txs), status: structuredClone(state.status), autoFlow: structuredClone(state.autoFlow) }; }, refresh };
init();
