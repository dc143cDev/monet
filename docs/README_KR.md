<p align="center">
  <img src="../assets/monet_icon.png" alt="Monet" width="120">
</p>

<h1 align="center">Monet</h1>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.0.1--beta-blue" alt="Version">
  <img src="https://img.shields.io/badge/Claude_Code-전용-orange" alt="Claude Code 전용">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="License">
</p>

<p align="center">
  <strong><a href="../README.md">English</a></strong> | <strong><a href="README_JP.md">日本語</a></strong>
</p>

> Monet: The Claude Code Interface.
> 노드 그래프 기반의 프로젝트 파일 뷰어. 클로드 코드의 모든 활동을 실시간으로 추적합니다.
> 설치 후 설정 없이, Neural Map 윈도우를 여는 것만으로 동작합니다.

<video src="https://github.com/user-attachments/assets/de0eac8e-f581-440c-99fe-5ee00145aaa9" autoplay loop muted playsinline width="100%"></video>

Monet은 워크스페이스 내의 **모든 Claude Code 세션**을 감지합니다.
VSCode Extension이든, 터미널 CLI이든, 데스크톱 앱이든 — 당신의 프로젝트 파일을 만지는 Claude라면 전부 잡아냅니다.

---

## Download

> **Marketplace**: [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=studiodc14cc.monet)
>
> **요구사항**: VSCode 1.85+ / Cursor / Claude Code가 설치된 환경
>
> **설치 후**: `Cmd+Shift+P` → `Monet: Show Neural Map` → 끝.

설정 파일을 만질 필요 없습니다. Monet이 `~/.claude/settings.json`에 HTTP Hook을 자동으로 등록하고, 프로젝트 파일을 스캔하고, 그래프를 그립니다.

---

## 왜 만들었는가

에이전트 주도 개발이 표준으로 격상하고 있습니다.

저는 약 6개월 전부터 직접 코딩을 하고 있지 않습니다.
알아요 — 아직은 아닌 거. 직접 코드를 봐야 하는 상황이 여전히 적지 않습니다.
하지만 방향은 분명합니다. 우리는 점점 더 많은 것을 에이전트에게 위임하게 될 겁니다.

그런데 문제가 있습니다.

Claude 대화 세션은 수십 줄의 텍스트를 연속으로 뱉어냅니다.
실제로 어떤 파일을 읽었고, 무엇을 수정했는지 한눈에 파악하기 어렵습니다.
세션이 두 개만 되어도 머릿속이 혼잡해집니다.
세 개가 동시에 돌면? 솔직히 기도하는 겁니다.

Monet은 이 문제를 해결하기 위해 만들어졌습니다.

코드 자체보다는 **프로젝트의 전체 구조**를.
Claude의 활동을 직접 스크롤하기보단 **한눈에 들어오는 오버레이 애니메이션**으로.

이제 병목은 우리 인간입니다.
Monet은 에이전트 개발 환경에서의 시각적 인지 부하를 줄이는 가장 세련된 방식을 제안합니다.

모두가 동의하지 않을 수 있습니다. 하지만 우리는 노력할 겁니다.

---

## 인터페이스

### Neural Map

<!-- TODO: 전체 맵 스크린샷 -->

프로젝트의 모든 파일이 [d3-force](https://d3js.org/d3-force) 기반의 물리 시뮬레이션 위에 배치됩니다.
[Obsidian](https://obsidian.md)의 그래프 뷰에서 영감을 받았지만, 정적 구조 시각화를 넘어 실시간 AI 활동 오버레이를 결합한 것이 Monet의 핵심입니다.

디렉토리는 클러스터 경계로, import 관계는 연결선으로 표현됩니다.

- **노드** = 파일. 크기는 파일 사이즈에 비례. 색상은 파일 타입별로 구분.
- **클러스터** = 디렉토리. 줌 레벨에 따라 라벨이 자연스럽게 나타나고 사라집니다.
- **연결선** = import/require 관계. 활성 노드의 1-hop 이웃은 세션 색상으로 틴팅됩니다.

### 실시간 활동 오버레이

<!-- TODO: 활동 오버레이 GIF -->

Claude가 파일을 읽으면 해당 노드가 빛나고, 수정하면 파동이 퍼집니다.
파일 간 이동은 파티클이 흘러가는 트레일로 표현됩니다.

각 세션은 고유한 색상을 가지며, 여러 세션이 동시에 동작할 때 누가 어디서 작업 중인지 직관적으로 구분됩니다.

### 세션 카드

<!-- TODO: 세션 카드 스크린샷 -->

화면 하단에 떠 있는 카드가 현재 활성 세션을 보여줍니다.

- **상태 아이콘**: 읽기, 수정, 검색, 터미널, thinking 등 현재 동작을 실시간 표시
- **모델 + 토큰/비용**: 세션이 사용한 모델명, 누적 토큰 수, 예상 비용
- **서브에이전트**: Explore, Plan 등 Claude가 생성한 하위 에이전트 표시
- **클릭**: 해당 세션의 활동 영역을 Neural Map 위에 하이라이트
- **호버**: 일시적 하이라이트 (마우스를 떼면 해제)

### 세션 리플레이

<!-- TODO: 리플레이 GIF -->

종료된 세션의 전체 활동을 10초 타임라인으로 압축 재생합니다.
세션 카드에서 재생 버튼을 누르면, Claude가 어떤 순서로 파일을 탐색하고 수정했는지 시간순으로 확인할 수 있습니다.

### Lasso 선택

`Cmd+드래그`로 여러 노드를 한 번에 선택합니다.
우클릭 메뉴에서 경로 복사, 컨텍스트로 복사, 일괄 열기가 가능합니다.

---

## 아키텍처

```
Claude Code (CLI / Extension / Desktop)
        │
        │ PostToolUse / SessionStart / SessionEnd
        ▼
┌─ Extension Host (Node.js) ──────────────┐
│                                          │
│  Hook Server ◄── HTTP POST (localhost)   │
│       │                                  │
│  JSONL Watcher ◄── ~/.claude/projects/   │
│       │                                  │
│  Graph Builder ◄── workspace files       │
│                                          │
└──────────── postMessage ─────────────────┘
                    │
                    ▼
┌─ WebView (React + PixiJS) ──────────────┐
│                                          │
│  Zustand Store ← 상태 관리               │
│       │                                  │
│  d3-force (WebWorker) ← 물리 시뮬레이션  │
│       │                                  │
│  PixiJS v8 Renderer ← 60fps 렌더링      │
│                                          │
└──────────────────────────────────────────┘
```

### 모든 Claude 세션을 감지하는 방법

Monet은 두 가지 경로로 Claude 활동을 포착합니다.

**1. HTTP Hook Server**

Extension이 시작되면 `~/.claude/settings.json`에 HTTP Hook을 자동 등록합니다.
이후 해당 PC에서 시작되는 **모든 Claude Code 세션** — 터미널 CLI, VSCode Extension, 데스크톱 앱 — 이 도구를 사용할 때마다 Monet에 이벤트를 보냅니다.

프로젝트 경로 필터링을 통해, 현재 워크스페이스와 관련 없는 세션의 이벤트는 무시합니다.
다른 프로젝트에서 시작된 세션이라도, 이 프로젝트의 파일을 건드리면 감지합니다.

**2. JSONL Watcher (Fallback)**

Claude Code는 `~/.claude/projects/` 하위에 세션별 JSONL 파일을 기록합니다.
Hook이 누락되거나 Extension보다 먼저 시작된 세션의 경우, JSONL 파일 변경을 감지하여 메타데이터(모델명, 첫 프롬프트, 서브에이전트, 토큰 사용량)를 보강합니다.

---

## 기능 상세

| 기능 | 설명 |
|------|------|
| **실시간 활동 추적** | Read, Edit, Write, Bash, Glob, Grep — 모든 도구 사용이 노드 위에 시각화 |
| **다중 세션 지원** | 동시 실행 중인 여러 Claude 세션을 색상으로 구분 |
| **서브에이전트 추적** | Explore, Plan 등 하위 에이전트의 활동도 부모 세션 하위에 표시 |
| **세션 리플레이** | JSONL 기반 10초 압축 재생 |
| **토큰/비용 추정** | 세션별 누적 토큰, 모델별 가격 기반 USD 비용 표시 |
| **편집 충돌 감지** | 두 세션이 같은 파일을 동시 수정 시 경고 링 표시 |
| **권한 대기 알림** | Claude가 도구 승인을 기다리고 있을 때 시각적 알림 |
| **파일 툴팁** | 노드 호버 시 파일 프리뷰, 활동 이력, 편집 영역 하이라이트 |
| **Lasso 선택** | Cmd+드래그로 다중 선택 → 경로 복사 / 일괄 열기 |
| **LOD 시스템** | 줌 레벨에 따라 5단계로 디테일 자동 조절 |
| **Git 상태 표시** | Modified, Staged, Untracked 파일에 라벨 표시 |

---

## 알려진 이슈와 앞으로의 방향

### Hooks 기반 구조에 대하여

Monet은 Claude Code의 Hook 시스템(`PostToolUse`, `SessionStart`, `SessionEnd`)에 의존합니다.
이는 Anthropic이 공식 제공하는 API이지만, 향후 업데이트에서 동작 방식이 변경될 가능성이 있습니다.

현재 확인된 사항:
- Hook은 세션 시작 시 캐싱됩니다. Monet Extension을 재시작하면 이미 실행 중인 세션은 Hook URL이 갱신되지 않습니다. (JSONL Watcher가 이를 보완합니다.)
- Hook 응답 timeout은 1초로 설정되어 있어, Monet이 Claude의 작업 속도에 영향을 주지 않습니다.
- 기존 세션 성능에 대한 영향은 없습니다. Hook은 non-blocking observer 패턴으로 동작합니다.

Anthropic의 Hook API 변경 시 빠르게 대응할 예정입니다.

### 지원 범위

Monet은 **Claude Code만을 지원**합니다.
Gemini CLI, OpenAI Codex 등 다른 AI 엔진에 대한 지원 계획은 현재 없습니다.

이는 의도적인 선택입니다. Claude Code의 Hook + JSONL 구조에 깊이 통합된 설계이기 때문에, 추상화 레이어를 추가하면 핵심 경험이 희석됩니다.

만약 다른 AI 엔진에서도 유사한 사용자 경험을 유지하면서 적용할 수 있는 방안을 고안하셨다면, 이슈로 공유해주세요. 진지하게 검토하겠습니다.

### 로드맵

- **리플레이 개선**: 현재 10초 고정 재생 → 타임라인 에디터 형태로 개선 예정. 구간 선택, 속도 조절, 이벤트 필터링.
- **대규모 프로젝트 최적화**: 수천 개 파일 규모의 프로젝트에서 성능 저하가 존재합니다. WebWorker 시뮬레이션, 데이터 레벨 LOD(클러스터 축소), 점진적 그래프 로딩 등의 최적화를 진행 중입니다.
- **Web 대시보드 (Phase 2)**: 멀티 프로젝트 뷰, 세션 히스토리 브라우저.

---

## 개발

```bash
git clone https://github.com/dc143cdev/monet.git
cd monet
npm install
npm run link        # Cursor extensions에 symlink 생성 (최초 1회)
npm run dev         # 빌드 + 성공 메시지
# Cmd+Shift+P → "Developer: Reload Window"

npm run watch       # 파일 감시 모드 (WebView 변경 시 자동 리로드)
```

> **참고**: Extension Development Host (F5)로는 동작하지 않습니다.
> Neural Map은 실제 Claude Code 세션이 있는 Cursor 윈도우에서 실행해야 합니다.
> 빈 샌드박스에서는 데이터가 없습니다. 그래서 symlink 방식을 사용합니다.

---

## 라이선스

MIT License. 자유롭게 사용하세요.

## 기여

이슈와 PR을 환영합니다.

버그 리포트는 [GitHub Issues](https://github.com/dc143cdev/monet/issues)에,
아이디어와 제안은 [Discussions](https://github.com/dc143cdev/monet/discussions)에 남겨주세요.

---

<p align="center">
  <sub>Built by <a href="https://github.com/dc143cDev">dc143c</a> — with a lot of Claude.</sub>
</p>
