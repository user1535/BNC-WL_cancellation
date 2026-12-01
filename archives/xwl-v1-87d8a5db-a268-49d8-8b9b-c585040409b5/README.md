# WL 감시·취소 브리지 로컬 실험

교수님이 제안한 감시·취소 방식을 실행해 보는 독립 프로토타입이다. 설치 위치는 `/home/gangryun/BNC-WL-cancellation`이며 기존 `/home/gangryun/BNC-WL` 프로젝트와 계약·포트·상태 파일을 공유하지 않는다. 공개 테스트 라이브러리 사본만 포함하며 기존 프로젝트를 실행할 필요가 없다.

사용자가 목적지에 청구를 등록하고 30초를 기다린 뒤 직접 실행한다. 서버는 원본 체인의 소각 이벤트를 관측해 잘못된 청구에 대한 **취소 트랜잭션을 자동 제출하는 매크로**로 동작한다. 청구에 운영자의 사전 승인 서명이나 영지식 증명을 첨부하지 않는다.

## 실행

필요 도구는 Bash, `flock`, Node.js 22 이상, Foundry의 `forge`·`anvil`, 설치된 Solidity 컴파일러 0.8.24다. 계약 빌드는 `--offline`을 사용하므로 컴파일러를 미리 준비해야 한다. 프런트엔드 패키지 설치나 빌드 과정은 없다.

```bash
cd /home/gangryun/BNC-WL-cancellation
bash scripts/run.sh
```

이 환경에는 Node 실행 파일 사본을 `.tools/node`에 포함했다. 실행기는 이 경로를 먼저 찾는다. 다른 설치를 사용하려면 지정한다.

```bash
NODE_BIN=/absolute/path/to/node bash scripts/run.sh
```

브라우저에서 [http://127.0.0.1:8680/](http://127.0.0.1:8680/)을 연다. 실행기는 두 Anvil 체인을 시작하고, 첫 실행에는 계약 배포와 상호 주소 연결을 완료한 뒤 감시 서버를 시작한다. 모두 루프백 주소에만 바인딩된다.

| 용도 | 주소 / 체인 ID |
| --- | --- |
| 브라우저 UI·감시 서버 | `127.0.0.1:8680` |
| 체인 A · WL Vault / xWL | `127.0.0.1:8693` · `31337` |
| 체인 B · wWL | `127.0.0.1:8694` · `31338` |
| 청구 대기 시간 | 기본 30초 |
| 감시 주기 | 500ms, 앞선 조회가 끝나면 다음 조회 |
| 원본 소각 확인 | 신뢰하는 RPC에서 소각 포함 블록을 포함해 2개 블록 |

Anvil은 1초마다 블록을 생성한다. `CHALLENGE_SECONDS`는 첫 배포 때 5~3600초 범위에서 설정할 수 있으며 저장된 세션을 재시작할 때 같은 값을 사용해야 한다. 기존 세션의 대기 시간을 덮어쓰지 않는다.

## 지갑과 계정

UI의 **로컬 데모 지갑 연결**을 누르면 공개 Anvil fixture 계정을 브라우저 안에서 생성한다. 데모 계정 A/B는 각각 파생 인덱스 1/2다. 각 자산 작업 버튼을 누르면 브라우저가 해당 거래를 서명해 제출한다. 외부 지갑 확장이나 개인 키 입력은 필요 없다.

초기 배포와 상호 연결은 fixture 인덱스 0, 자동 취소는 fixture 인덱스 9를 사용한다. 실행 중 서버가 서명하는 것은 취소 거래뿐이다. 서버는 사용자 예치·소각·청구·실행·상환 거래를 대신 서명하지 않으며 사용자 거래 CLI도 제공하지 않는다. 브라우저 RPC 프록시는 서명된 원시 거래의 전달과 공개 조회만 허용한다.

공개 테스트 mnemonic은 `test test test test test test test test test test test junk`다. 이 계정들은 누구나 알 수 있는 로컬 fixture이며 실자산용 지갑으로 사용할 수 없다.

## 정상 왕복 해 보기

1. **데모 계정 A**로 지갑을 연결한다.
2. **WL ↔ xWL**에서 3 WL을 예치한다. 체인 A의 Vault에 3 WL이 들어가고 내 xWL 잔액이 3이 된다.
3. **브리지 소각**에서 `체인 A · xWL → 체인 B · wWL`, 수량 `1`, 수신자는 연결된 지갑 주소로 두고 소각한다. 내 xWL은 2가 된다.
4. **목적지에 청구 등록**에서 방금 생성된 소각 기록을 골라 청구를 등록한다. 서버의 사전 승인은 필요 없다.
5. 청구 모니터에서 30초가 지나 **청구 실행**이 활성화되면 직접 누른다. 내 wWL이 1이 된다. 서버는 일치하는 원본 소각을 확인하고 해당 청구를 취소하지 않는다.
6. 이동 경로를 `체인 B · wWL → 체인 A · xWL`로 바꿔 1 wWL을 소각한다. 새 소각 기록으로 목적지 청구를 등록하고 30초 뒤 직접 실행한다. 내 xWL은 다시 3, wWL은 0이 된다.
7. 3 xWL을 상환한다. Vault에서 3 WL을 돌려받으며 xWL·wWL 총공급량과 Vault 담보가 모두 0이 된다. 네이티브 잔액에서는 사용자가 낸 가스비가 차감된다.

목적지 수신자를 다른 데모 계정으로 지정할 수도 있다. 청구 실행자는 누구여도 되지만 발행은 청구에 저장된 수신자에게만 이뤄진다. 체인 A의 로컬 상환은 브리지 소각 이벤트를 만들지 않으므로 반대편 발행의 근거가 되지 않는다.

## 자동 취소 확인

지갑을 연결한 상태에서 **부정 청구 테스트**를 누른다. 브라우저가 존재하지 않는 원본 소각 번호로 1 wWL 청구를 체인 B에 제출한다. 감시 서버는 신뢰하는 체인 A RPC에서 대응하는 소각이 없음을 확인하고 인덱스 9 계정으로 취소 거래를 자동 제출한다.

청구 모니터가 **취소됨**으로 바뀌고 실행 기록에 감시 매크로의 판정과 취소 거래 해시가 나타나야 한다. 취소된 청구는 대기 시간이 지나도 실행할 수 없고 wWL을 발행하지 않는다. 사용자가 취소 버튼을 누르거나 별도 취소 명령을 실행할 필요는 없다.

## 상태 보존과 재시작

`Ctrl+C`로 종료한 뒤 같은 `bash scripts/run.sh` 명령으로 재시작한다. 정상 재시작은 기존 세션과 계약 주소를 불러오며 재배포하지 않는다. 포트 충돌과 중복 실행 잠금이 있으면 시작을 중단한다.

- `runtime/session.json`: 세션 ID, 계약 주소, 배포·상호 연결 거래, 대기 시간.
- `runtime/a-state.json`, `runtime/b-state.json`: 2초마다 저장하는 Anvil 상태. 블록·거래 영수증·계약과 잔액을 보존한다. 임의의 과거 블록에 대한 계정 상태 조회는 이 데모의 재시작 보장 범위에 포함하지 않는다.
- `runtime/watcher.jsonl`: 취소 제출·확인과 검증 판정의 영속 기록. 재시작 시 전송 후 확인되지 않은 취소 거래를 다시 추적한다.
- `runtime/*-anvil.log`, `runtime/watcher.log`: 실행 로그.

상태 파일과 manifest가 서로 맞지 않거나 저장된 계약을 찾을 수 없으면 자동으로 새 배포로 대체하지 않는다. `runtime/`를 삭제하거나 기존 세션 위에 다른 결과를 덮어쓰지 말고 먼저 상태를 확인한다.

읽기 전용 상태는 `/api/config`와 `/api/status`에서 확인할 수 있다. 담보·공급량·미완료 소각을 대조하려면 `.tools/node scripts/check.mjs`를 실행한다. 별도 터미널에서 `.tools/node scripts/stop.mjs`로 정상 종료할 수도 있다. 이 명령은 로컬 제어 토큰으로 서비스만 종료하며 자산 거래를 만들지 않는다.

```bash
curl http://127.0.0.1:8680/api/status
```

## 검증

계약 시험 18건이 통과했으며 원본 출력은 `contracts/test-results.json`에 있다. 여기에는 정상 왕복, 취소 권한·기한, 중복 실행 방지, 로컬 상환의 브리지 이벤트 부재, 수신자·수량 변형, 지급 실패와 재진입을 포함한다. **감시가 없으면 조작된 청구도 실행되는 설계상 한계**도 계약 시험으로 확인한다.

```bash
PATH="$PWD/.tools:$HOME/.foundry/bin:$PATH" forge test --root contracts --offline
```

2026-11-26 실제 브라우저 검사에서 사용자 서명 거래 9건과 매크로 자동 취소 거래 1건이 통과했다. 양방향에서 실제 30초 대기를 기다렸고, 조기 실행 거부·취소 후 실행 거부·최종 담보와 두 토큰 공급량 0을 확인했다. 원본 결과는 `results/validation/browser-summary.json`과 같은 폴더의 영수증에 있다. 재시작 검사도 통과했다. 기존 영수증 10개·계약 주소·청구 상태·소각 기록을 그대로 유지했고, 중복 청구 버튼 비활성화·서명하지 않은 거래의 프록시 거부·한글 글꼴·모바일 화면을 확인했다. 재시작 검사는 거래 0건이며 원본은 `results/validation/restart-summary.json`에 있다.

`tests/browser.mjs`는 공급량과 담보가 0인 새 세션에서 실행한다. 브라우저 UI를 눌러 3 WL 예치, 1 xWL 양방향 왕복, 전체 상환, 부정 청구를 진행하고 실제 대기 시간을 기다린다. Node 측에서 자산 거래를 만들지 않는다. 원본 거래 영수증, 자동 취소 영수증, 데스크톱·모바일 화면과 요약을 지정한 결과 폴더에 저장한다. 자산 거래를 제출하는 검사이므로 같은 결과 폴더에 완료 기록이 있으면 거래 0건으로 건너뛴다. 실패한 중간 기록은 덮어쓰지 않으며 먼저 상태를 확인해야 한다.

Playwright 1.56.1과 Chromium은 선택적인 브라우저 검사 도구다. Node와 Playwright가 설치된 환경에서는 다음과 같이 실행한다.

```bash
PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs \
BASE_URL=http://127.0.0.1:8680 \
VALIDATION_DIR="$PWD/results/validation" \
node tests/browser.mjs
```

이번 작업 환경에 준비한 임시 도구를 사용할 때는 다음 경로를 쓴다. `/tmp` 경로는 시스템 재시작 등에 의해 사라질 수 있으며 서비스 실행에는 필요 없다.

```bash
export PLAYWRIGHT_MODULE=/tmp/bnc-cancel-browser/node_modules/playwright/index.mjs
export PLAYWRIGHT_BROWSERS_PATH=/tmp/bnc-cancel-browsers
export LD_LIBRARY_PATH=/tmp/bnc-cancel-browser/libs/usr/lib/x86_64-linux-gnu
node tests/browser.mjs
```

직접 설치한 브라우저는 `BROWSER_EXECUTABLE=/absolute/path/to/chrome`으로 지정할 수 있다. Linux 환경에서는 해당 Chromium에 필요한 시스템 라이브러리도 준비해야 한다.

## 신뢰 가정과 한계

감시 서버는 trusted RPC가 보고하는 블록·영수증·이벤트를 비교하고 원본 체인의 합의나 최종성을 독립적으로 인증하지 않는다. 2개 블록 확인은 짧은 로컬 확인 지연이며 합의 증명이 아니다. 취소 계정과 RPC, 그리고 기한 안에 취소가 블록에 포함되는 것을 신뢰한다.

취소 계정은 유효한 청구도 기한 안에 취소할 수 있다. 한 번 취소된 동일 청구는 다시 등록하거나 실행할 수 없어 검열로 사용될 수 있다. 감시 서버 중단, RPC 장애, 취소 계정의 가스 부족, 요청 폭주, 취소 거래 포함 지연으로 기한을 놓치면 부정 청구도 실행되어 담보 없는 토큰이 발행될 수 있다. 이 실험은 그 위험을 제거한 브리지가 아니라 감시·취소 방식의 동작과 한계를 관찰하는 구현이다.

범위는 로컬 체인 31337/31338과 테스트 자산뿐이다. 외부 네트워크 배포, 실자산, 운영용 키 관리, DEX·유동성 풀 연동을 제공하거나 검증하지 않는다. RISC Zero, MPT 증명, BLS·TEE·Groth16, 운영자 루트 등록은 사용하지 않는다.

## 주요 파일

- `contracts/src/OptimisticBridge.sol`: Vault, ERC-20, 브리지 소각, 대기·취소·실행.
- `scripts/run.sh`, `scripts/start.mjs`: 로컬 체인 시작, 최초 배포, 상태 복원과 종료.
- `scripts/server.mjs`: 이벤트 감시, trusted RPC 검사, 자동 취소, UI·RPC 프록시.
- `web/`: 별도 빌드 없이 제공하는 브라우저 데모 지갑과 화면.
- `tests/browser.mjs`: 브라우저 지갑 통합 검사와 실제 실행 증거 저장.
- `web/vendor/README.md`: ethers.js 버전, 출처와 라이선스.

한글 글꼴은 `web/fonts/NanumBarunGothic.ttf`에 포함하며 배포 라이선스는 `web/fonts/LICENSE.txt`에 있다.

최종 검증 요약은 [results/validation/summary.json](results/validation/summary.json)에 있다. 현재 새 서버는 독립 실행 중이며 `runtime/launcher.log`에서 실행기 출력을 확인할 수 있다.
