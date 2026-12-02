# 모임 키오스크 메모리 누수 (2026-11-30 ~ 12-01)

## 증상

모임 전시에서 키오스크 창(`/whistle/gathering/kiosk/`, Chrome)을 약 32시간 켜 두었더니 탭 하나가 4.3GB까지 커졌다.
방문자가 없어 방치된 시간에도 계속 늘었다.

## 원인

**React 19 개발판이 다시 그릴 때마다 남기는 성능 기록(`performance.measure`)이 Chrome에 무한히 쌓였다.**

- `npm run gathering`은 페이지를 vite **개발 서버**로 띄운다. 그래서 React도 개발판(19.2.6)이었다.
- React 19.2 개발판은 컴포넌트를 다시 그릴 때마다 성능 패널용 기록을 하나씩 남긴다(`performance.measure`).
  - 기록의 `detail`에는 바뀐 props(태그 좌표 등)가 직렬화되어 들어간다.
  - 내용은 한 건에 평균 약 0.7KB다. 브라우저가 실제로 쓰는 메모리는 한 건에 약 2.3KB다(아래 "맞춰 보기").
- Chrome은 이 사용자 타이밍 기록에 상한이 없다. 페이지가 지우지 않으면 계속 남는다.
  - 기록은 브라우저 네이티브 메모리(Blink의 buffer 파티션)에 있다. 그래서 JS 힙과 DevTools 메모리 수치에는 거의 보이지 않는다.
- 키오스크는 태그 위치를 보이려고 0.1초마다 페이지 전체를 다시 그린다(`components/whistle/Kiosk.tsx`의 `setPlayers`).
  - 그때마다 컴포넌트 수십 개의 기록이 쌓였다. 방문자가 없어도 1시간에 0.7~0.9GB씩 늘었다.

## 찾은 과정

| 단계 | 방법 | 결과 |
|---|---|---|
| 재현 | 실제 Chrome(GPU)으로 키오스크만 띄우고, 가상 태그 위치만 흘리며 1시간 동안 1분마다 기록 | 탭 230MB → 1,158MB. 정리 뒤 JS 힙은 약 20MB, DOM 노드는 1,427개로 그대로 → JS 바깥(네이티브) 누수 |
| 할당기 | Chrome memory-infra 덤프(`Tracing.requestMemoryDump`)를 4분 간격으로 비교 | `partition_alloc/buffer`의 3072바이트 칸이 초당 약 40개씩 늘어남(1분에 약 12MB) |
| 배제 | CDP 없이 띄우기, 위치 웹소켓만 받는 빈 페이지, 접근성 끄기, `onclick` 교체·글자 바꾸기·위치 바꾸기만 하는 최소 페이지 | 모두 원인 아님. CDP 없이도 키오스크는 늘고, 최소 페이지들은 늘지 않음 |
| 좁히기 | git worktree 사본에서 다시 그리기 끄기, 화면 부분(`?cut=`)을 하나씩 빼기 | 다시 그리기를 끄면 0. 증가량은 다시 그리는 컴포넌트 수에 비례(패널과 격자를 빼면 0) |
| 확정 | 페이지의 `performance.getEntriesByType("measure")` 확인, 1초마다 `performance.clearMeasures()` | 30초 만에 기록 424개(`KioskTags` 등, `detail`에 좌표 변화). 지우면 초당 41개 → 0.3개 |

### 맞춰 보기: 기록 수와 늘어난 메모리 (개발판 React, 158초)

| 항목 | 늘어난 양 | 기록 한 건당 |
|---|---|---|
| 성능 기록 | 19,157개(초당 121개) | |
| 기록 내용(이름 + `detail`의 JSON 글자 수) | 14.0MB | 약 730자 |
| malloc(448바이트 칸, 초당 약 120~130개) | 9.5MB | 약 490B, 한 건에 하나 |
| `PerformanceMeasure` 객체(Oilpan) | 3.1MB | 약 160B |
| buffer 파티션(대부분 3072바이트 칸, 초당 약 40개) | 31.0MB | 약 1.6KB |
| **합(네이티브)** | **약 44MB** | **약 2.3KB** |

- 개수는 맞는다. 448바이트 칸은 기록 한 건에 하나씩 늘었다.
- 3072바이트 칸은 세 건에 하나꼴로 늘었다. `detail`이 큰 기록이 그만큼 많았다.
- 기록 내용의 글자 수만 더하면 늘어난 메모리의 약 1/3이다. 나머지는 직렬화와 할당의 여분으로 본다.
  - 3072바이트 칸 하나에 든 내용은 대부분 1.2KB 이하였다. 그런데도 칸은 3KB였다.
  - 다만 내부 구조까지 확인하지는 않았다.
- 증가 속도는 1분에 약 17MB, 1시간에 약 1GB다. 1시간 재현 측정의 기울기(1시간 0.9GB)와 맞는다.
- 결정적인 근거는 1초마다 `performance.clearMeasures()`를 하면 증가가 사라진다는 것이다.

처음에는 "JS 이벤트 리스너 수가 계속 는다"를 의심했다. 그런데 그것은 React가 다시 그릴 때마다 `onclick`을 교체해서 생긴 쓰레기였다. 가비지 컬렉션 뒤 432개로 돌아갔다. 원인이 아니었다.

## 고침

개발 서버에서만, 모든 페이지에 성능 기록을 10초마다 지우는 한 줄을 넣는다.

- `vite.config.ts`의 `clearDevMeasures` 플러그인이 넣는다(`apply: "serve"`, `transformIndexHtml`). 넣는 코드는 `setInterval(() => performance.clearMeasures(), 10000)`이다.
- 우리 코드는 `performance.measure`를 쓰지 않는다. 그래서 지워도 잃는 것이 없다.
- 개발판 React, Fast Refresh, Pd 패치 라이브 갱신(HMR `whistle:patch`, `lib/audio/pd-runtime.ts`)은 그대로 둔다.
- 빌드판(`vite build`)에는 들어가지 않는다. 빌드판 React는 애초에 기록을 남기지 않는다.
- 확인한 것:
  - 키오스크가 다 그려진다(DOM 노드 약 1,100개, 격자 위 태그 점 4개).
  - 쌓인 기록 수는 지울 때마다 0으로 돌아간다(5초 326개 → 15초 71개 → 25초 73개).
  - Pd 패치 HMR 이벤트도 그대로 온다.

### 버린 방법: `NODE_ENV=production`으로 개발 서버 띄우기

처음에는 개발 서버를 `NODE_ENV=production`으로 띄워 React만 프로덕션판으로 바꿨다(커밋 d7982e9). 그런데 이렇게 하면 **페이지가 아예 그려지지 않는다.**

- 오류: `ReferenceError: $RefreshSig$ is not defined`
- 원인은 `@vitejs/plugin-react` 6.0.2에 있다.
  - 개발 서버에서는 Fast Refresh 코드를 늘 넣는다(`dist/index.js:75`).
  - 그런데 `NODE_ENV=production`이면 그 코드가 기대는 준비 스크립트를 뺀다(`dist/index.js:98`).
- 그때 "기록 0개, 증가 0"이라고 본 측정은 빈 화면을 잰 것이었다. 지금은 측정할 때 격자 위 태그 점 수와 기록 수를 함께 적는다.

`vite build`로 만든 프로덕션 빌드는 Pd 라이브 패칭이 끊겨서 택하지 않았다.

## 남은 것

- 키오스크는 여전히 0.1초마다 페이지 전체를 다시 그린다. 이제 누수는 아니지만 CPU를 쓴다. 바뀐 태그 표시만 다시 그리게 고칠 수 있다.
- 관람객 휴대폰과 플레이어 PC 페이지도 개발판 React라 같은 누수가 있었다. 이번 변경은 개발 서버의 모든 페이지에 들어가서 함께 고쳐진다.

## 다시 재는 법

- memory-infra 덤프: Chrome을 `--remote-debugging-port`로 띄운다.
  - 브라우저 CDP 세션에서 `Tracing.start`(카테고리 `disabled-by-default-memory-infra`)를 켜고, `Tracing.requestMemoryDump({levelOfDetail:"detailed"})`를 호출한다.
  - 렌더러 프로세스의 `allocators` 크기를 두 시점에서 비교한다.
- 성능 기록 수: 페이지 콘솔에서 `performance.getEntriesByType("measure").length`. 개발판 React에서는 10초마다 0으로 돌아가야 한다. 계속 늘면 지우는 줄이 빠진 것이다.
