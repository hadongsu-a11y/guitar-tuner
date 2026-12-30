# Guitar Tuner — 기타 튜너 PWA

라이브: https://hadongsu-a11y.github.io/guitar-tuner/
저장소: https://github.com/hadongsu-a11y/guitar-tuner

아이폰 Safari 홈 화면에 추가해 독립 앱처럼 쓰는 **오프라인 정밀 기타 튜너**입니다.
순수 HTML/CSS/JS 한 벌로 동작하며 외부 라이브러리·CDN·폰트를 전혀 쓰지 않습니다.

## 기능

- **실시간 마이크 피치 감지** — McLeod Pitch Method(NSDF) + 포물선 보간. 저음 E2·Drop D에서도 정확합니다.
  - `AnalyserNode` 4096 샘플(고샘플레이트 8192), 25 Hz 분석
  - 적응형 RMS 노이즈 게이트 + clarity(NSDF 최대값) 임계값
  - 최근 5샘플 중앙값 → 로그 주파수 EMA → 바늘 감쇠(damping)로 떨림 억제
  - 소리가 끊기면 약 0.4초 유지 후 부드럽게 페이드
- **가로 LED 세그먼트 바** — 중앙 0¢ 다이아몬드 기준 좌(♭)·우(♯) 대칭 13칸씩, 오차만큼 중앙에서 밖으로 점등(끝 1~2칸 강조 발광)
- **스트로브 리본** — 정음에서 정지, 낮으면 왼쪽, 높으면 오른쪽으로 흐름
- **상태 색** — 정음 `±3¢` 에메랄드 `#10b981`(중앙 다이아몬드 발광 + 진입 시 미세 진동), 낮음 앰버 `#f59e0b`, 높음 코랄레드 `#ef4444`
- **음정 표시** — 상단 초대형 음이름(♯/♭, 옥타브) + 상태 배지(정음 / 낮음 ♭ / 높음 ♯), 하단에 현재 주파수·오차(¢)·목표 주파수 고정폭 한 줄
- **튜닝 프리셋** — Standard(E2 A2 D3 G3 B3 E4), E♭ Half Down, Drop D, Open G, DADGAD, Chromatic
- **Auto / Manual** — 기본은 가장 가까운 줄 자동 매칭. 줄 버튼을 탭하면 그 줄에 고정, 다시 탭하면 자동 복귀
- **줄별 체크** — ±3¢를 0.32초 유지하면 해당 줄에 ✓·에메랄드 표시
- **기준음(Reference Tone)** — Web Audio로 따뜻한 플럭 사운드 재생(귀로 맞추기). 현재 대상 줄(또는 Chromatic에서 감지된 음) 기준
- **A4 캘리브레이션** — `−` / `440 Hz` / `+` (430–450 Hz, 값 탭 시 440 복귀), `localStorage` 저장
- **PWA** — 홈 화면 추가(standalone), `sw.js` 캐시 퍼스트 오프라인, 아이콘 3종, 안전 영역(`viewport-fit=cover`) 대응

## 파일

| 파일 | 설명 |
|---|---|
| `index.html` | 화면 마크업 |
| `styles.css` | 다크 페달 스타일 |
| `app.js` | 피치 감지 엔진, 오디오, 캔버스 미터, UI 로직 |
| `manifest.json` | PWA 매니페스트 |
| `sw.js` | 오프라인 서비스 워커 |
| `icon-192.png`, `icon-512.png`, `apple-touch-icon.png` | 앱 아이콘(LED 바 모티프) |

## 아이폰 홈 화면 추가

1. Safari에서 https://hadongsu-a11y.github.io/guitar-tuner/ 열기
2. 하단 **공유** 버튼 → **홈 화면에 추가**
3. 홈 화면의 **Tuner** 아이콘으로 실행 → **튜닝 시작**을 누르고 마이크를 **허용**

- 한 번 방문하면 서비스 워커가 파일을 캐시해 비행기 모드에서도 열립니다.
- 마이크 권한을 거부했다면: 아이폰 `설정 > Safari > 마이크`에서 허용하거나, Safari 주소창 메뉴에서 마이크를 허용한 뒤 다시 누르세요.

## 로컬 확인

```bash
cd projects/guitar-tuner
python3 -m http.server 8000
# http://localhost:8000 — 마이크는 https 또는 localhost에서만 열립니다.
```
