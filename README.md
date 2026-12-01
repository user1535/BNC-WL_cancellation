# WL Lock → Mint → Burn → Unlock 로컬 실험

이 폴더는 교수님 제안의 감시·취소 방식을 실행하는 독립 로컬 데모다. 2026-11-26 사용자 지시에 따라 체인 A는 네이티브 WL Vault, 체인 B는 ERC-20 wWL로 구성한다.

1. **Lock**: 사용자가 체인 A의 Vault에 WL을 보내 목적지 수신자를 지정한다.
2. **Mint**: 브라우저 지갑이 확정된 Lock 영수증을 확인해 체인 B의 청구를 자동 등록한다. 청구 등록 후 30초가 지나면 취소되지 않은 청구를 자동 실행해 같은 수량의 wWL을 발행받는다.
3. **Burn**: wWL 보유자가 체인 B에서 wWL을 소각하고 체인 A의 수신자를 지정한다.
4. **Unlock**: 브라우저 지갑이 확정된 Burn 영수증을 확인해 체인 A의 청구를 자동 등록한다. 30초 뒤 브라우저가 실행 거래를 보내면 Vault가 지정된 수신자에게 WL을 직접 지급한다.

체인 A에는 ERC-20을 발행하지 않는다. 서버는 원본 Lock/Burn 이벤트를 신뢰하는 RPC로 대조하고, 잘못된 청구에 **취소 TX만 자동 제출하는 매크로**다. 사용자 자산 거래는 브라우저 지갑이 서명한다. 운영자의 사전 승인 서명이나 ZK 증명은 없다.

## 실행과 종료

설치 폴더는 `/home/gangryun/BNC-WL-cancellation`이다. 기존 `/home/gangryun/BNC-WL` 프로젝트는 실행하거나 수정하지 않는다.

```bash
cd /home/gangryun/BNC-WL-cancellation
bash scripts/run.sh
```

[로컬 화면](http://127.0.0.1:8680/)에서 데모 지갑을 연결한다. Node 22+, Bash, flock, Foundry forge·anvil과 Solidity 0.8.24가 필요하다. 이 환경에는 Node 사본이 `.tools/node`에 있으며 실행기가 자동 사용한다. 브라우저 런타임 의존성은 포함된 ethers.js와 한글 글꼴뿐이다.

| 구성 | 주소 / 체인 |
| --- | --- |
| UI · 감시 매크로 | 127.0.0.1:8680 |
| WL Vault | 127.0.0.1:8693 · 31337 |
| wWL | 127.0.0.1:8694 · 31338 |
| 청구 대기 | 기본 30초 |
| 감시 주기 | 앞선 조회가 끝난 뒤 500ms 간격 |
| 원본 확인 | 소스 포함 블록부터 2개 블록 |

모두 로컬 테스트 체인이다. Anvil은 1초마다 블록을 생성한다. `CHALLENGE_SECONDS`는 최초 배포 시 5~3600초로 지정할 수 있으며 재시작 때 같은 값을 사용한다.

전경 실행은 Ctrl+C로 종료한다. 다른 터미널에서도 다음 명령으로 정상 종료할 수 있다.

```bash
.tools/node scripts/stop.mjs
```

이 명령은 로컬 제어 토큰으로 감시 서버와 두 노드를 종료하며 자산 거래를 만들지 않는다. 저장된 세션을 재시작하면 기존 계약·잔액·블록·영수증을 불러온다. 다른 프로토콜이나 계약 소스와 맞지 않는 세션을 자동으로 덮어쓰지 않는다.

## 화면에서 왕복하기

1. 데모 지갑을 연결하고 ‘대기 후 실행까지 자동’이 켜진 상태로 Lock 수량과 wWL 수신자를 입력한다.
2. Lock 버튼을 누르면 브라우저가 서명·전송하고, 실제 영수증의 잠금 이벤트로 청구를 자동 등록한다. 청구 등록 후 30초가 지나면 발행 실행 거래도 자동 전송한다.
3. wWL을 받은 지갑으로 Burn 수량과 WL 수신자를 입력하고 전송한다. 청구 자동 등록과 30초 대기 후 실행을 거쳐 Vault가 WL을 지급한다.

자동화는 이 화면에서 새로 시작한 Lock/Burn만 처리한다. 각 방향은 원본 거래·청구 등록·청구 실행의 사용자 거래 3건이며 모두 연결한 브라우저 데모 지갑이 서명한다. 서버는 사용자 대신 청구·발행·반환 거래를 보내지 않는다. 자동 실행 옵션을 끄면 청구 등록까지만 자동 진행한다.

대기 중에는 탭을 열어 둔다. 탭을 닫으면 브라우저 자동화가 멈추며, 같은 브라우저에서 같은 지갑을 다시 연결하면 저장된 해당 작업을 확인해 이어간다. 서명한 거래의 원문·해시·nonce를 전송 전에 localStorage에 세션·지갑별로 저장하고, 복구 시 동일 거래를 조회하거나 같은 바이트만 재전송한다. Web Locks로 같은 브라우저의 여러 탭에서 지갑 거래를 직렬화한다. 취소·이미 사용된 원본은 실행하지 않는다.

오류가 나면 ‘자동 진행 이어가기’로 확인하거나 ‘기록 보관 · 수동 처리’로 자동 진행을 멈출 수 있다. 기록 보관은 전체 서명·거래 기록을 남기며 이미 보낸 거래를 취소하지 않는다. 이전 미청구 기록과 기존 청구는 지갑 연결만으로 처리하지 않는다. 수동 청구 화면과 청구 모니터를 이용한다.

발행·지급은 청구에 저장된 주소로만 처리한다. 청구 실행자는 수신자와 달라도 된다. 네이티브 WL 잔액은 사용자 거래의 가스비만큼 감소한다. wWL은 일반 ERC-20 전송·승인·대리 전송을 지원한다.

**부정 Mint 청구 테스트**와 **부정 Unlock 청구 테스트**는 각각 원본 Lock/Burn이 없는 청구를 브라우저에서 제출한다. 감시 매크로가 취소 TX를 자동 전송하며 청구 모니터에 취소 상태와 거래 해시가 표시된다. 취소된 청구는 기한 후에도 실행되지 않는다.

공개 Anvil fixture mnemonic `test test test test test test test test test test test junk`를 사용한다. 사용자 A/B는 파생 인덱스 1/2, 초기 배포는 0, 취소 전용 계정은 9다. 개인 키·실자산·외부 배포는 사용하지 않는다. 서버에는 사용자 자산 거래 CLI나 서명하지 않은 거래 전송 API가 없다.

## 저장 상태와 검사

- `runtime/session.json`: 프로토콜, 세션, 계약 주소, 배포·바인딩 거래와 코드 지문.
- `runtime/a-state.json`, `runtime/b-state.json`: 15초마다 RPC 덤프를 완전한 JSON으로 검증하고 임시 파일 fsync·원자적 교체로 저장한다. 이전 완전한 파일은 `a-state.previous.json`, `b-state.previous.json`에 남긴다. 정상 종료 때는 감시 서버를 먼저 멈추고 최종 상태를 저장한다. 시작 전 두 파일의 JSON·구조를 검증하며 손상 파일을 덮어쓰거나 자동 재배포하지 않는다. 강제 종료 때 마지막 체크포인트 이후 거래의 보존을 보장하지는 않는다.
- `runtime/watcher.jsonl`: 검증 판정, 취소 전송·확인 기록. 미확인 취소는 재시작 후 다시 확인한다.
- `runtime/launcher.log`, `runtime/watcher.log`: 실행 로그.
- `results/validation/`: 세션별 실제 검증 근거. 이전 세션의 결과와 새 자동화 실행을 구분한다.

```bash
.tools/node scripts/check.mjs
PATH="$HOME/.foundry/bin:$PATH" forge test --root contracts --offline
```

읽기 전용 회계 검사는 `Vault WL = wWL 총공급 + 아직 목적지 실행이 끝나지 않은 Lock/Burn 수량`과 누적 Lock/Unlock을 대조한다. 체인이 거래 처리 중이면 다음 조회에서 다시 확인한다.

브라우저 검사는 모든 사용자 거래를 화면 버튼으로 서명한다. 완료된 동일 세션 검사는 거래 없이 건너뛰며 실패 기록을 덮어쓰지 않는다. `tests/browser.mjs`와 `tests/resume.mjs`는 이전 세션의 초기 왕복·재시작 검증용이다. 특히 `resume.mjs`는 이전 잔액·세션과 비교하므로 현재 상태 검사에 사용하지 않는다. 현재 회계는 위의 읽기 전용 `scripts/check.mjs`로 검사한다.

```bash
export PLAYWRIGHT_MODULE=/tmp/bnc-cancel-browser/node_modules/playwright/index.mjs
export PLAYWRIGHT_BROWSERS_PATH=/tmp/bnc-cancel-browsers
export LD_LIBRARY_PATH=/tmp/bnc-cancel-browser/libs/usr/lib/x86_64-linux-gnu
.tools/node tests/auto-claim.test.mjs
.tools/node tests/snapshots.test.mjs
.tools/node tests/auto-claim-browser.mjs
.tools/node tests/auto-claim-resume.mjs
```

위 /tmp 경로는 이번 환경의 선택적 검사 도구이며 서비스 실행에는 필요 없다. 2026-11-26 이전 세션의 초기 검증: 계약 검사 23개 통과, 브라우저 사용자 서명 8건, 자동 취소 2건. 3 WL을 잠금→3 wWL 발행→소각→3 WL 해제했고, 담보가 3 WL인 상태에서 부정 Mint·Unlock 청구를 각각 자동 취소했다. 초기 검사 완료 시점의 Vault와 wWL 공급은 0이었고 원래 네이티브 잔액에서 실제 사용자 가스비만 차감됨을 확인했다. 이후 추가 사용자 거래가 있었으므로 이 수치는 현재 잔액을 뜻하지 않는다. 재시작 후 영수증 10개·원본 이벤트·잔액을 보존했고 검사 거래는 0건이었다. 실제 근거는 `results/validation/summary.json`, `browser-summary.json`, `restart-summary.json`과 각 영수증에 있다.

2026-12-01 새 세션의 자동화 검증 완료: 브라우저 자동화 단위 검사 28건과 저장 방식 검사 7건이 통과했다. 계정 B에서 Lock·Burn 버튼을 각각 한 번 눌러 사용자 서명 거래 6건으로 1 WL → 1 wWL → 1 WL을 완료했다. 각 방향의 실제 30초 대기, 청구 대기 중 새로고침 복구, 같은 지갑의 다른 탭 중복 방지를 확인했다. wWL 잔액은 원래 값으로 돌아왔고 두 체인의 네이티브 잔액 차이는 해당 사용자 거래의 실제 가스비와 일치했다. 정상 종료·재시작 후 같은 세션·원본 이벤트·청구·영수증 6개·잔액을 추가 거래 없이 보존했다. 새 근거는 `results/validation/auto-claim-20261201/{summary.json,browser-summary.json,restart-summary.json,unit-tests.txt,snapshot-tests.txt,health.json}`에 있다. 이전 세션 영수증과 이전 xWL 보관 파일, 손상된 원본 런타임의 해시·크기·수정 시각도 그대로임을 확인했다.

## 신뢰 경계

목적지 계약은 원본 체인의 합의·최종성을 독립 인증하지 않는다. 감시 서버와 trusted RPC, 취소가 기한 안에 블록에 포함되는 것을 신뢰한다. 취소 계정은 유효한 청구를 취소해 검열할 수도 있다.

감시 장애·요청 과부하·가스 부족·취소 포함 지연으로 취소를 놓치면 허위 Mint가 무담보 wWL을 발행하거나 허위 Unlock이 Vault 담보를 지급할 수 있다. 이 특성은 계약 검사로도 명시한다. RISC Zero, MPT, 운영자 루트 등록은 사용하지 않는다. 운영용 키 관리·외부 지갑 확장·외부 체인·실자산·DEX는 검증 범위에 포함하지 않는다.

## 이전 세션 보관

2026-12-01 재개 시 이전 세션 `6dd00c29-50e6-4962-93b9-c548a03f5f28`의 A 상태 JSON은 중간에서 잘렸고 B 상태 파일은 0바이트였다. 사용자가 기존 기록 보존과 새 로컬 세션 진행을 명시적으로 선택했다. 손상 원본과 파일 해시·시각은 `archives/damaged-native-v2-6dd00c29-20261201/`에 보존한다. A의 남은 계정 상태에는 Vault 5 WL이 있으나 B의 잔액·거래를 완전 복원했다고 주장하지 않는다. 이전 잔액을 새 세션으로 이전하거나 과거 영수증을 새 실행으로 재사용하지 않았다.

현재 세션은 `2e3358ae-cb56-49bb-87ac-b03dc2e179b8`이다. 새 자동화 검증 근거는 `results/validation/auto-claim-20261201/`에 분리한다.

이전 xWL 실험은 `archives/xwl-v1-87d8a5db-a268-49d8-8b9b-c585040409b5/`에 코드·상태·영수증과 검증 근거를 보관했다. 전환 시 Vault에 3 WL과 대응하는 xWL이 남아 있었으며, 해당 상태를 그대로 보존했다. 새 프로토콜로 자산을 자동 이전하거나 기존 영수증을 새 실행으로 재사용하지 않는다. `archive-info.json`에서 해시·크기·수정 시각을 확인할 수 있다.

라이브러리 출처·라이선스는 `web/vendor/README.md`, 한글 글꼴은 `web/fonts/LICENSE.txt`, Node는 `.tools/NODE-LICENSE.txt`를 따른다.

## 자동 진행 상태

Lock 직후에는 Vault 담보가 증가한다. 새 작업은 화면에서 **잠금 확인 → 청구 등록 → 30초 대기 → 발행 실행 → 완료**를 확인한다. Burn은 **소각 확인 → 청구 등록 → 30초 대기 → 반환 실행 → 완료** 순서다. 발행·반환 실행 거래가 성공한 후 수신자 잔액에 반영된다. 취소된 청구는 자동 실행을 멈춘다.

자동화 적용 전 만든 잠금·청구 기록은 수동 청구 화면에서 처리한다. 2026-11-26의 이전 안내 UI 검사는 당시 미청구 2건·6 WL 상태에서 거래를 차단한 브라우저로 수행했으며 자산 거래는 0건이다. 그 근거는 `results/validation/claim-guidance-20261126/`에 보존한다.
