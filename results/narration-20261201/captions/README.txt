WL 브리지 — 한국어 하단 자막 작업 파일

결과: ../wl-bridge-korean-captioned.mp4
입력: ../wl-bridge-korean-narration.mp4 (변경하지 않음)

17개 문장을 승인된 한국어 대본대로 표시합니다. 숫자와 고유명은
100 WL, 100 wWL, 50.5 wWL, 50.5 WL, 체인 A/B, Vault, RPC로 표기했습니다.
최종 음성을 로컬에서 분석하고, 승인된 발음 대본의 음향 정렬에 따라
문장 시작을 정했습니다. 끝은 마지막 내용어에 200ms를 더했습니다.
단독 구두점의 정렬 시각은 끝 시각에서 제외했습니다.
글자 수를 나누어 시간을 추정하지 않았습니다.

자막: 1920×1032 화면 아래 중앙, NanumBarunGothic 44px, 최대 두 줄,
흰 굵은 글자와 반투명 어두운 배경. 실제 폰트로 줄 너비를 측정했습니다.
ASS 정밀도는 10ms, 최종 영상 프레임 정밀도는 1/30초입니다.
해상도/재생 속도를 유지하고, 정적인 VFR 구간에도 자막이 바뀌도록
30fps로 출력했습니다. 오디오는 기존 AAC를 그대로 복사했습니다.

재출력 (Python 3, Pillow 13.0.0 및 libass/libx264 지원 FFmpeg 필요):
  python3 render_captioned.py --ffmpeg /path/to/ffmpeg
원본/출력 위치는 --source, --output으로 바꿀 수 있습니다.
자막 내용/시각: cues.json, 스타일: style.json, 렌더링 소스: build_ass.py.
재사용 자막 파일: captions.ass, captions.srt, captions.vtt.
MP4에는 자막이 이미 표시되므로 SRT/VTT를 동시에 켤 필요가 없습니다.

재정렬 도구: align_approved.py. 미리 내려받은 로컬
faster-whisper-base 모델 폴더를 --model로 지정합니다. 이 도구는
모델을 다운로드하지 않으며 네트워크 연결을 차단합니다.
정렬 엔진: faster-whisper 1.2.1, CTranslate2 4.9.1, CPU int8.
approved-alignment.json은 교정 대본의 음향 정렬 기록이고,
asr-transcript.json은 별도의 원시 음성 인식 결과입니다.
원시 ASR의 일부 기술 용어/숫자 인식 오류는 승인 대본으로 교정했습니다.
강제 정렬은 발음 정확성의 독립 검증이 아닙니다.

검토: 파일 재생/디코딩, 오디오 packet hash 일치, 자막 간격/겹침,
폰트/화면 경계 및 대표 프레임을 검사했습니다.
listening_review: not_performed (직접 청취 검토는 하지 않았습니다).
실제 검사 결과는 verification.json에 기록합니다.
폰트의 OFL 라이선스는 fonts/LICENSE.txt에 보존했습니다.
