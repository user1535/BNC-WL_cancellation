# WL Lock → Mint → Burn → Unlock 로컬 실험

이 폴더는 교수님 제안의 감시·취소 방식을 실행하는 독립 로컬 데모다. 2026-11-26 사용자 지시에 따라 체인 A는 네이티브 WL Vault, 체인 B는 ERC-20 wWL로 구성한다.

1. **Lock**: 사용자가 체인 A의 Vault에 WL을 보내 목적지 수신자를 지정한다.
2. **Mint**: 사용자가 체인 B에 청구를 등록한다. 30초 동안 감시한 뒤 취소되지 않았다면 사용자가 실행해 같은 수량의 wWL을 발행받는다.
3. **Burn**: wWL 보유자가 체인 B에서 wWL을 소각하고 체인 A의 수신자를 지정한다.
4. **Unlock**: 사용자가 체인 A에 청구를 등록한다. 30초 뒤 실행하면 Vault가 지정된 수신자에게 WL을 직접 지급한다.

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

1. 데모 계정 A로 지갑을 연결하고 Lock에 수량 3 WL과 wWL을 받을 주소를 입력한다.
2. 생성된 Lock 기록을 선택해 체인 B의 Mint 청구를 등록한다.
3. 30초가 지나면 청구 실행을 누른다. 수신자는 3 wWL을 받는다.
4. 그 wWL 보유자 지갑으로 Burn을 실행한다. 수량 3 wWL과 WL을 받을 주소를 지정한다.
5. 생성된 Burn 기록을 선택해 체인 A의 Unlock 청구를 등록한다.
6. 30초 뒤 실행하면 Vault가 수신자에게 3 WL을 직접 지급한다.

발행·지급은 청구에 저장된 주소로만 처리한다. 청구 실행자는 수신자와 달라도 된다. 네이티브 WL 잔액은 사용자 거래의 가스비만큼 감소한다. wWL은 일반 ERC-20 전송·승인·대리 전송을 지원한다.

**부정 Mint 청구 테스트**와 **부정 Unlock 청구 테스트**는 각각 원본 Lock/Burn이 없는 청구를 브라우저에서 제출한다. 감시 매크로가 취소 TX를 자동 전송하며 청구 모니터에 취소 상태와 거래 해시가 표시된다. 취소된 청구는 기한 후에도 실행되지 않는다.

공개 Anvil fixture mnemonic `test test test test test test test test test test test junk`를 사용한다. 사용자 A/B는 파생 인덱스 1/2, 초기 배포는 0, 취소 전용 계정은 9다. 개인 키·실자산·외부 배포는 사용하지 않는다. 서버에는 사용자 자산 거래 CLI나 서명하지 않은 거래 전송 API가 없다.

## 저장 상태와 검사

- `runtime/session.json`: 프로토콜, 세션, 계약 주소, 배포·바인딩 거래와 코드 지문.
- `runtime/a-state.json`, `runtime/b-state.json`: 2초마다 저장하는 현재 체인 상태와 거래·블록·영수증.
- `runtime/watcher.jsonl`: 검증 판정, 취소 전송·확인 기록. 미확인 취소는 재시작 후 다시 확인한다.
- `runtime/launcher.log`, `runtime/watcher.log`: 실행 로그.
- `results/validation/`: 이 Lock/Mint/Burn/Unlock 세션의 실제 검증 근거.

```bash
.tools/node scripts/check.mjs
PATH="$HOME/.foundry/bin:$PATH" forge test --root contracts --offline
```

읽기 전용 회계 검사는 `Vault WL = wWL 총공급 + 아직 목적지 실행이 끝나지 않은 Lock/Burn 수량`과 누적 Lock/Unlock을 대조한다. 체인이 거래 처리 중이면 다음 조회에서 다시 확인한다.

브라우저 검사는 모든 사용자 거래를 화면 버튼으로 서명한다. 같은 결과 폴더의 같은 세션이 완료됐다면 거래 0건으로 건너뛰며, 실패한 기록은 덮어쓰지 않는다.

```bash
export PLAYWRIGHT_MODULE=/tmp/bnc-cancel-browser/node_modules/playwright/index.mjs
export PLAYWRIGHT_BROWSERS_PATH=/tmp/bnc-cancel-browsers
export LD_LIBRARY_PATH=/tmp/bnc-cancel-browser/libs/usr/lib/x86_64-linux-gnu
.tools/node tests/browser.mjs
.tools/node tests/resume.mjs
```

위 /tmp 경로는 이번 환경의 선택적 검사 도구이며 서비스 실행에는 필요 없다. 2026-11-26 실제 검증 완료: 계약 검사 23개 통과, 브라우저 사용자 서명 8건, 자동 취소 2건. 3 WL을 잠금→3 wWL 발행→소각→3 WL 해제했고, 담보가 3 WL인 상태에서 부정 Mint·Unlock 청구를 각각 자동 취소했다. 최종 Vault와 wWL 공급은 0이며 원래 네이티브 잔액에서 실제 사용자 가스비만 차감됨을 확인했다. 재시작 후 영수증 10개·원본 이벤트·잔액을 보존했고 검사 거래는 0건이었다. 실제 근거는 `results/validation/summary.json`, `browser-summary.json`, `restart-summary.json`과 각 영수증에 있다.

## 신뢰 경계

목적지 계약은 원본 체인의 합의·최종성을 독립 인증하지 않는다. 감시 서버와 trusted RPC, 취소가 기한 안에 블록에 포함되는 것을 신뢰한다. 취소 계정은 유효한 청구를 취소해 검열할 수도 있다.

감시 장애·요청 과부하·가스 부족·취소 포함 지연으로 취소를 놓치면 허위 Mint가 무담보 wWL을 발행하거나 허위 Unlock이 Vault 담보를 지급할 수 있다. 이 특성은 계약 검사로도 명시한다. RISC Zero, MPT, 운영자 루트 등록은 사용하지 않는다. 운영용 키 관리·외부 지갑 확장·외부 체인·실자산·DEX는 검증 범위에 포함하지 않는다.

## 이전 세션 보관

이전 xWL 실험은 `archives/xwl-v1-87d8a5db-a268-49d8-8b9b-c585040409b5/`에 코드·상태·영수증과 검증 근거를 보관했다. 전환 시 Vault에 3 WL과 대응하는 xWL이 남아 있었으며, 해당 상태를 그대로 보존했다. 새 프로토콜로 자산을 자동 이전하거나 기존 영수증을 새 실행으로 재사용하지 않는다. `archive-info.json`에서 해시·크기·수정 시각을 확인할 수 있다.

라이브러리 출처·라이선스는 `web/vendor/README.md`, 한글 글꼴은 `web/fonts/LICENSE.txt`, Node는 `.tools/NODE-LICENSE.txt`를 따른다.

## 잠금 뒤 wWL 잔액이 늘지 않는 경우

Lock 다음에는 해당 잠금의 발행 청구를 등록하고, 청구 등록 후 30초가 지나면 청구 모니터에서 발행 실행을 눌러야 한다. 잠금 두 건은 각각 청구·실행한다. 화면은 연결 지갑의 미청구 기록과 합계를 표시하고, 새 거래의 원본 기록을 선택한다. 수동으로 선택한 기록은 유지한다. 2026-11-26 추가 UI 검사는 관측된 미청구 2건·6 WL 상태에서 거래를 차단한 브라우저로 수행했으며 자산 거래는 0건이다. 근거는 `results/validation/claim-guidance-20261126/`에 있다.
