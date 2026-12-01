import { Contract, HDNodeWallet, JsonRpcProvider, formatEther, getAddress, parseEther } from './vendor/ethers.mjs';

const $ = (id) => document.getElementById(id);
const state = { config: null, providers: {}, wallets: {}, address: null, status: null, busy: false, txs: [], seenChecks: new Set(), noticeTimer: null };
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
function alreadyClaimed(source) {
  if (!source) return false;
  const destination = source.chain === 'a' ? 'b' : 'a';
  return (state.status?.claims ?? []).some((claim) => claim.chain === destination
    && claim.transferId?.toLowerCase() === source.transferId?.toLowerCase()
    && claim.recipient?.toLowerCase() === source.recipient?.toLowerCase()
    && String(claim.amount) === String(source.amount));
}
function setBusy(busy) {
  state.busy = busy;
  for (const id of ['lock-button', 'burn-button', 'bad-claim-button', 'bad-unlock-button']) $(id).disabled = busy || !state.address;
  for (const input of document.querySelectorAll('form input, form select')) input.disabled = busy;
  $('connect-wallet').disabled = busy || !state.config;
  $('account-select').disabled = busy;
  const source = selectedSource();
  const claimed = alreadyClaimed(source);
  $('submit-claim-button').disabled = busy || !state.address || !source || claimed;
  $('submit-claim-button').textContent = claimed ? '청구 등록됨 ✓' : source?.chain === 'a' ? 'wWL 발행 청구 →' : source?.chain === 'b' ? 'WL 반환 청구 →' : '청구 등록 →';
  for (const button of document.querySelectorAll('[data-testid="execute-claim"]')) button.disabled = busy || !state.address || button.dataset.ready !== 'true';
}
async function api(path) {
  const response = await fetch(path, { cache: 'no-store' });
  if (!response.ok) throw new Error(`서버 응답 오류 (${response.status})`);
  return response.json();
}
function contract(chain, write = false) { return new Contract(state.config.chains[chain].bridge, state.config.abis[chain], write ? state.wallets[chain] : state.providers[chain]); }
function positiveAmount(id) { const amount = parseEther($(id).value.trim()); if (amount <= 0n) throw new Error('0보다 큰 수량을 입력해 주세요.'); return amount; }
async function validateChains() {
  await Promise.all(['a', 'b'].map(async (chain) => {
    const chainId = Number(await state.providers[chain].send('eth_chainId', []));
    if (chainId !== state.config.chains[chain].chainId || ![31337, 31338].includes(chainId)) throw new Error('허용된 로컬 체인 31337/31338만 사용할 수 있습니다.');
  }));
}
async function connect() {
  const accountIndex = $('account-select').value;
  try {
    setBusy(true);
    await validateChains();
    const account = HDNodeWallet.fromPhrase(phrase, undefined, `m/44'/60'/0'/0/${accountIndex}`);
    state.address = account.address;
    state.wallets = { a: account.connect(state.providers.a), b: account.connect(state.providers.b) };
    $('wallet-address').textContent = account.address;
    $('connect-wallet').textContent = '지갑 연결됨 ✓';
    $('lock-recipient').value = account.address;
    $('burn-recipient').value = account.address;
    notice('로컬 데모 지갑을 연결했습니다. 거래는 브라우저에서 서명합니다.');
    await refreshBalances();
  } catch (error) { notice(errorText(error), true); }
  finally { setBusy(false); }
}
async function transact(label, chain, send) {
  if (state.busy) return;
  if (!state.address) return notice('먼저 로컬 데모 지갑을 연결해 주세요.', true);
  setBusy(true);
  try {
    await validateChains();
    notice(`${label}: 브라우저 지갑에서 서명하고 있습니다…`, false, true);
    const fees = await state.providers[chain].getFeeData();
    const overrides = fees.maxFeePerGas != null ? { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas ?? 0n } : { gasPrice: fees.gasPrice };
    const tx = await send(contract(chain, true), overrides);
    notice(`${label}: 거래가 처리될 때까지 기다립니다. ${short(tx.hash)}`, false, true);
    await tx.wait();
    $('tx-result').dataset.hash = tx.hash;
    $('tx-result').dataset.chain = chain;
    state.txs.unshift({ label: `${label} · ${chainName(chain)}`, txHash: tx.hash, time: new Date().toISOString() });
    notice(`${label} 완료 · ${short(tx.hash)}`);
    await refresh();
  } catch (error) { notice(errorText(error), true); }
  finally { setBusy(false); }
}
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
  select.replaceChildren();
  if (!sources.length) select.append(new Option('아직 잠금·소각 기록이 없습니다', ''));
  else {
    for (const source of sources) {
      const key = source.transferId;
      const action = source.chain === 'a' ? 'WL 잠금 → wWL 발행' : 'wWL 소각 → WL 반환';
      const label = `${action} · ${units(source.amount)} ${token(source.chain)} · #${source.nonce ?? source.sourceNonce} · ${short(source.recipient)}`;
      select.append(new Option(label, key));
    }
    if ([...select.options].some((option) => option.value === selected)) select.value = selected;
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
$('source-select').addEventListener('change', () => setBusy(state.busy));
function formAction(event, action) {
  event.preventDefault();
  if (state.busy) return;
  try { action(); } catch (error) { notice(errorText(error), true); }
}
$('lock-form').addEventListener('submit', (event) => formAction(event, () => {
  const amount = positiveAmount('lock-amount');
  const recipient = getAddress($('lock-recipient').value.trim());
  transact('네이티브 WL 잠금', 'a', (bridge, overrides) => bridge.lock(recipient, { ...overrides, value: amount }));
}));
$('burn-form').addEventListener('submit', (event) => formAction(event, () => {
  const amount = positiveAmount('burn-amount');
  const recipient = getAddress($('burn-recipient').value.trim());
  transact('wWL 소각', 'b', (bridge, overrides) => bridge.burn(amount, recipient, overrides));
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
    transact(label, destination, (bridge, overrides) => bridge.submitClaim(nonce, recipient, amount, overrides));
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
window.testApi = { get state() { return { address: state.address, busy: state.busy, txs: [...state.txs], status: state.status }; }, refresh };
init();
