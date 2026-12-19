# 🐕 Collie — Project Master Plan & Phase 1 MVP Specification

> **"Herding AI agents safely to `main`."**  
> AI 코딩 에디터(Cursor, Claude Code, Windsurf 등)와 GitHub 사이에서 코드 꼬임, 논리적 충돌, 의도 유실을 막아주는 **로컬 우선(Local-First) 코드 블랙박스 & 비파괴 안전 복구 에이전트**

---

## 1. 프로젝트 개요 및 브랜드 아이덴티티

### 1.1 핵심 문제 정의 (Problem Statement)
AI 코딩 도구의 확산으로 코드 생성 속도는 폭발적으로 빨라졌으나, 실제 팀 단위 소프트웨어 개발 현장에서는 다음과 같은 구조적 병목이 발생하고 있습니다.

1. **결함 유입 시점의 불투명성 (Blind Checkpoints):** AI 에디터는 파일 수정마다 체크포인트를 남기지만, **그 시점의 코드가 실제로 정상 작동했는지(빌드·테스트 통과 여부)**는 판별하지 못합니다. 버그 발견 시 사람이 수동으로 체크포인트를 되돌려가며 정상 시점을 찾아야 합니다.
2. **에디터 밖 작업의 복구 사각지대:** 기존 에디터의 `/rewind` 기능은 에디터 도구가 직접 수정한 파일만 추적합니다. AI가 **터미널(Bash) 명령어로 파일을 생성·수정하거나, 백그라운드 서브 에이전트 및 외부 도구가 바꾼 파일**은 복구에서 누락됩니다.
3. **로컬 롤백과 원격 Git 히스토리의 충돌:** 이미 `git push`로 원격 저장소에 올린 뒤 로컬 에디터에서 코드를 되돌리면 트리가 어긋나며, 강제 푸시(`git push --force`)를 시도할 경우 동료들의 브랜치 히스토리까지 연쇄적으로 오염됩니다.
4. **PR 리뷰의 맥락 단절:** 리뷰어와 비개발 직군(PM·기획자)에게 수백 줄의 코드 변경분(Diff)만 전달될 뿐, **"AI에게 어떤 의도로 지시했는지"**와 **"어떤 검증 기준선을 통과했는지"**가 유실됩니다.

### 1.2 솔루션 요약 (What is Collie?)
**Collie**는 새로운 웹 대시보드나 무거운 협업 툴을 강요하지 않고, 개발자가 이미 사용하는 **AI 에디터(MCP)**와 **GitHub(GitHub App)** 사이에 조용히 기생하는 경량 레이어입니다.

* **Safe Fence (안전 울타리):** AI가 코드를 수정할 때마다 백그라운드에서 그림자 스냅샷을 찍고 경량 검증을 돌려, 정상 작동이 확인된 시점에 `[SAFE]` 기준선 도장을 자동으로 찍습니다.
* **Collie Rewind (비파괴 안전 복구):** 코드가 망가졌을 때 직전 `Safe Fence` 시점으로 즉시 복구하되, **실패 원인 1줄 메모**를 남겨 AI가 같은 실수를 반복하지 않게 막고, 이미 푸시된 브랜치에서는 팀 히스토리를 깨뜨리지 않는 정방향 복구 커밋을 생성합니다.
* **Collie Brief (의도-결과 요약 카드):** GitHub PR 생성 시 로컬에 축적된 작업 의도와 검증 통과 이력을 요약하여, 개발자 리뷰어와 비개발자 PM 모두가 30초 만에 이해할 수 있는 카드로 게시합니다.

---

## 2. 시장 배경 및 경쟁 포지셔닝 (2026년 기준)

### 2.1 거시적 데이터 근거
* **속도 향상의 역설:** 806개 GitHub 저장소의 Cursor 도입 효과를 추적한 실증 연구(He et al.)에 따르면, 초기 속도 향상 효과는 2개월 내 소멸하는 반면 **코드 복잡도는 +41%, 정적 분석 경고는 +30% 증가**한 채 고착화됩니다.
* **결함 잔존율:** 6,000개 이상 저장소의 AI 유발 결함 46.4만 건을 분석한 연구(Liu et al.) 결과, **22.7%가 리뷰를 통과해 최신 코드에 그대로 잔존**합니다.

### 2.2 경쟁 환경 및 화이트스페이스(White Space)

| 영역 | 주요 플레이어 (2026년 기준) | 강점 | 한계 및 Collie의 진입 틈새 |
| :--- | :--- | :--- | :--- |
| **차세대 호스팅 / 스택 PR** | Cursor Origin (Graphite 인수), GitHub `gh-stack` | 코드 호스팅 및 PR 스택 자동화 | **벤더 락인(Lock-in):** 현실의 팀은 Cursor, Claude Code, Copilot을 혼용함. 에디터 중립적인 안전 레이어 부재 |
| **AI 코드 리뷰** | CodeRabbit, Greptile, Qodo, Cursor Bugbot | PR Diff 기반 자동 코드 리뷰 댓글 | **수동적 코멘트:** 댓글만 달아줄 뿐, 사고 시 안전한 시점으로 원복하거나 로컬-원격 히스토리 꼬임을 해결하지 못함 |
| **차세대 VCS** | Jujutsu (`jj`, `jj-stack`) | 브랜치/충돌 개념 혁신 | **높은 학습 곡선:** 팀 전체의 Git 워크플로우를 교체하기 어려우며, 조직 승인·의도 요약 기능 부재 |

**Collie의 포지셔닝 원칙:**
1. **저장소(GitHub)나 코드 리뷰 봇과 정면 승부하지 않는다.**
2. **멀티 에디터 중립성(Editor-Agnostic):** 어떤 AI 에디터를 쓰든 로컬 작업 맥락과 안전 기준선을 표준화하여 GitHub과 연결하는 **중립 관제탑** 역할을 선점한다.

---

## 3. 사업 전략 및 GTM (Go-To-Market) 모델

### 3.1 핵심 방향성: "초기 전면 무료 확산 → 전략적 M&A 및 엔터프라이즈 옵션 확보"
* **초기 유료화 배제:** B2B 결제 도입 시 발생하는 구매 품의·보안 심사 마찰을 없애기 위해 **Phase 1~2 구간은 전면 무료(Open-Core)**로 배포하여 개발자 팀 내 바이럴과 활성 저장소 점유율을 극대화합니다.
* **Layer형 확산 문법 (Goldfish / Mem0 모델 차용):**
  1. **Zero-Friction 침투:** `npx @collie-dev/cli init` 한 줄로 개인 PC에 즉시 설치되며, `.git/info/exclude`를 사용해 팀 저장소의 `.gitignore`를 건드리지 않고 혼자 먼저 쓸 수 있습니다.
  2. **트로이 목마 바이럴:** 무료 사용자 1명이 PR을 올리면 본문 하단에 깔끔한 `🐕 Collie Brief` 요약 카드와 안전 기준선 배지가 자동 첨부됩니다. 이를 본 동료 개발자와 PM이 *"우리 팀 전체에 적용하자"*며 자연스럽게 팀 단위 확산이 일어납니다.
  3. **엑싯(M&A) 및 후속 수익화 가치:** 멀티 에디터 환경에서 축적된 **"프롬프트 의도 + 실제 코드 변경 + 안전 복구 그래프"**는 단일 에디터 벤더나 GitHub이 자체적으로 확보하기 어려운 독점 데이터로, 전략적 인수 매력도를 극대화하거나 추후 엔터프라이즈 감사/거버넌스 유료 플랜의 기반이 됩니다.

---

## 4. 핵심 아키텍처: 서버 원가 '0원 수렴' 설계

무료 배포 상태에서 사용자가 급증하더라도 서버 인프라 및 LLM 추론 비용으로 인한 적자를 방지하기 위해, **모든 무거운 연산과 데이터 저장을 개발자 로컬 PC와 기존 Git 프로토콜에 위임**합니다.

```text
[개발자 로컬 PC]                                      [Git 원격 저장소 & Edge]
┌───────────────────────────────────────────┐        ┌──────────────────────────────┐
│ AI Editor (Cursor / Claude Code / etc.)   │        │ GitHub Repository            │
│      │ (MCP Protocol)                     │        │  └─ Commit Trailers / Notes  │
│      ▼                                    │        └──────────────┬───────────────┘
│ @collie-dev/cli & MCP Server              │                       │ (Webhook)
│  ├─ fs.watch (Bash/외부 파일 변경 감지)   │                       ▼
│  ├─ Git Shadow Refs (refs/collie/...)     │        ┌──────────────────────────────┐
│  ├─ SQLite (.collie/state.db)             │        │ Collie GitHub App            │
│  └─ Local Fast Check (tsc, pytest 등)     │        │  └─ Stateless Edge Worker    │
└───────────────────┬───────────────────────┘        │      (PR 요약 카드 렌더링)   │
                    │ (git push 시 메타데이터 첨부)    └──────────────────────────────┘
                    └───────────────────────────────────────────────▲
```

1. **100% 로컬 처리 및 프라이버시 보장:** 소스 코드와 스냅샷, 프롬프트 원문은 절대 외부 서버로 전송되지 않으며 로컬 `.collie/` 디렉터리에만 저장됩니다. (기업 보안 장벽 통과에 유리)
2. **Git Plumbing 기반 메타데이터 전송:** 별도 중앙 DB를 구축하지 않고, `git push` 시 압축된 작업 의도 요약과 기준선 ID만 Git Commit Trailer 또는 `git notes`에 실어 원격으로 전달합니다.
3. **Stateless Edge GitHub App:** 웹훅을 받아 커밋 메타데이터를 파싱해 PR 댓글 카드만 렌더링하는 무상태(Stateless) 구조로, 서버 운영비를 사실상 무료 티어 수준으로 유지합니다.

---

## 5. Phase 1 MVP 상세 개발 명세 (Technical Specification)

### 5.1 권장 기술 스택 및 프로젝트 구조
AI 코딩 에디터(Cursor/Claude Code)로 즉시 스캐폴딩할 수 있도록 TypeScript 기반 모노레포 구조를 권장합니다.

* **언어 / 런타임:** TypeScript, Node.js (v20+)
* **로컬 DB:** `better-sqlite3` (무설치 단일 파일 DB, 동기식 초고속 I/O)
* **MCP SDK:** `@modelcontextprotocol/sdk` (stdio 기반 로컬 MCP 서버 구현)
* **파일 감시:** `chokidar` (크로스 플랫폼 파일 시스템 변경 감지 및 디바운싱)
* **CLI 프레임워크:** `commander` + `@clack/prompts` (깔끔한 터미널 UX)
* **GitHub App (경량):** `probot` 또는 Cloudflare Workers + `@octokit/webhooks`

```text
collie/
├── packages/
│   ├── cli/                    # @collie-dev/cli (CLI + MCP Server 통합 패키지)
│   │   ├── src/
│   │   │   ├── index.ts        # CLI 진입점 (init, status, rewind, mcp)
│   │   │   ├── mcp/
│   │   │   │   └── server.ts   # MCP Tools & Resources 정의
│   │   │   ├── git/
│   │   │   │   ├── shadow.ts   # Git Plumbing 기반 그림자 스냅샷 생성/복원
│   │   │   │   └── hooks.ts    # prepare-commit-msg 훅 설치 및 트레일러 주입
│   │   │   ├── watcher/
│   │   │   │   ├── fs.ts       # chokidar 기반 파일 변경 감지 (Bash 수정 포착)
│   │   │   │   └── runner.ts   # 백그라운드 경량 검증(Safe Fence) 실행기
│   │   │   └── db/
│   │   │       └── sqlite.ts   # .collie/state.db 스키마 및 쿼리
│   │   └── package.json
│   └── github-app/             # Stateless GitHub App (Collie Brief 카드 생성기)
│       ├── src/
│       │   └── webhook.ts      # PR 이벤트 수신 및 Sticky Comment 렌더링
│       └── package.json
├── README.md
└── package.json
```

---

### 5.2 모듈별 상세 구현 로직

#### 모듈 1: 1분 무흔적 온보딩 (`collie init`)
* **동작 순서:**
  1. 현재 디렉터리가 Git 저장소인지 확인 (`git rev-parse --is-inside-work-tree`).
  2. `.collie/` 디렉터리 및 `.collie/state.db` 초기화.
  3. **무흔적 무시 처리:** 저장소의 `.gitignore`를 수정하지 않고 `.git/info/exclude` 파일 끝에 `.collie/`를 추가.
  4. **에디터 MCP 자동 등록:** 프로젝트 루트 또는 홈 디렉터리에서 `.cursor/mcp.json`, `.claude.json` 등을 탐색하여 `collie` MCP 서버 설정(`npx @collie-dev/cli mcp`)을 자동 병합.
  5. **검증 명령어 자동 추론:**
     * `tsconfig.json` 존재 시 → `npx tsc --noEmit`
     * `package.json` 내 `test:fast` 또는 `typecheck` 스크립트 존재 시 → 해당 스크립트 연결
     * `pyproject.toml` / `pytest.ini` 존재 시 → `pytest -q`
     * 추론된 명령어는 `.collie/config.json`에 저장되며 사용자가 언제든 수정 가능.
  6. `.git/hooks/prepare-commit-msg` 훅을 등록하여 커밋 시 최근 `SAFE` 기준선 정보를 트레일러로 자동 첨부.

#### 모듈 2: 그림자 스냅샷 & 안전 울타리 (`Safe Fence`)
* **이중 트리거 감시:**
  * **Trigger 1 (MCP Tool):** AI 에디터가 작업을 시작/완료할 때 `collie_record_intent` 도구를 호출하여 프롬프트 의도 요약(`intent_summary`)을 전달.
  * **Trigger 2 (File System Watcher):** `chokidar`가 프로젝트 파일 변경을 감지(1,500ms 디바운싱, `.git/` 및 `.collie/`, `node_modules/` 제외). AI가 Bash 명령어로 파일을 수정한 경우에도 자동으로 스냅샷 생성.
* **Git Plumbing 기반 그림자 스냅샷 생성 (`git/shadow.ts`):**
  공식 브랜치(`HEAD`)와 스테이징 영역(`index`)을 전혀 건드리지 않고 임시 인덱스 파일을 사용해 트리 객체만 저장합니다.
  ```bash
  # 1. 임시 인덱스 파일 지정 후 전체 작업 트리 추가
  GIT_INDEX_FILE=.collie/tmp_index git add -A
  # 2. 트리 해시 생성
  TREE_HASH=$(GIT_INDEX_FILE=.collie/tmp_index git write-tree)
  # 3. 숨겨진 참조(Shadow Ref)에 스냅샷 등록
  git update-ref refs/collie/snapshots/<SNAP_ID> <TREE_HASH>
  ```
* **백그라운드 초록불 판정 (`watcher/runner.ts`):**
  * 스냅샷 기록 직후, 설정된 검증 명령어(`checkCommand`)를 비동기 자식 프로세스로 실행합니다. (새 파일 변경이 들어오면 이전 실행 프로세스는 `SIGTERM`으로 중단하고 최신 스냅샷 기준으로 재실행)
  * 종료 코드가 `0`이면 DB의 `test_status`를 `'GREEN'`으로 업데이트하여 **`Safe Fence`**로 승격시킵니다.

#### 모듈 3: 로컬 DB 스키마 및 비파괴 안전 복구 (`collie rewind`)
* **SQLite 스키마 (`.collie/state.db`):**
  ```sql
  CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tree_hash TEXT NOT NULL,
    head_commit TEXT NOT NULL,       -- 스냅샷 생성 당시의 기준 HEAD 커밋 해시
    trigger_source TEXT NOT NULL,    -- 'mcp_prompt' | 'fs_watcher'
    intent_summary TEXT,             -- 작업 의도 요약 (최대 200자)
    test_status TEXT DEFAULT 'PENDING', -- 'PENDING' | 'GREEN' | 'BROKEN'
    failure_note TEXT,               -- 롤백 시 기록하는 실패 원인 1줄 메모
    is_pushed INTEGER DEFAULT 0,     -- 원격 저장소 푸시 여부
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  ```
* **스마트 복구 분기 로직 (`collie rewind [--to <id>] [--note "<reason>"]`):**
  * 인자를 주지 않으면 가장 최근의 `test_status = 'GREEN'` 스냅샷을 자동으로 타겟팅합니다.
  * **Case A: 미푸시 로컬 상태 복구 (`head_commit`이 원격에 푸시되지 않았거나 현재 `HEAD`와 동일할 때)**
    1. `git read-tree -u --reset <target.tree_hash>` 명령으로 워킹 디렉터리 파일만 `Safe Fence` 시점으로 즉시 복원합니다.
    2. 사용자가 입력한 `--note` 값을 DB에 저장하고, MCP 리소스(`collie://recent-failures`)에 노출하여 **다음 AI 프롬프트 실행 시 에디터가 이전 실패 원인을 인지**하도록 돕습니다.
  * **Case B: 이미 GitHub에 Push된 커밋 이후 시점으로 복구 시**
    1. `git push --force`를 차단하고, 현재 워킹 트리를 `<target.tree_hash>` 상태로 되돌린 뒤 **`revert: restore Safe Fence #<id> (<intent_summary>)` 형태의 정방향 새 커밋**을 생성합니다.
    2. 동료 개발자의 브랜치 히스토리를 파괴하지 않고 안전하게 원격 PR을 업데이트할 수 있습니다.

#### 모듈 4: PR 의도-결과 요약 카드 (`Collie Brief` GitHub App)
* **데이터 전달 규격 (Commit Trailer):**
  `git commit` 시 `prepare-commit-msg` 훅이 커밋 메시지 하단에 다음 트레일러를 자동 삽입합니다.
  ```text
  Collie-Fence: #14
  Collie-Status: GREEN (4 checks passed, 2 rewound)
  Collie-Intent: Add coupon validation helper & discount API route
  ```
* **GitHub App 렌더링 로직 (`github-app/src/webhook.ts`):**
  * `pull_request.opened` 및 `pull_request.synchronize` 웹훅 수신 시, PR에 포함된 커밋들의 `Collie-*` 트레일러를 파싱합니다.
  * 숨겨진 HTML 주석 마커(`<!-- collie-brief-card -->`)를 이용해 PR 본문 하단 또는 단일 고정 댓글(Sticky Comment)에 요약 카드를 생성·갱신합니다.

---

## 6. 단계별 개발 로드맵 및 리스크 방어

### 6.1 4주 초고속 빌드 로드맵
* **1주차 (Core Engine):** `collie init`, `chokidar` 파일 감시, Git Plumbing 그림자 스냅샷 생성 및 `collie rewind` 로컬 복구 CLI 완성.
* **2주차 (MCP & Verification):** `@modelcontextprotocol/sdk` 연동(Cursor, Claude Code 테스트), 백그라운드 경량 검증(`Safe Fence` 자동 태깅), 실패 메모 컨텍스트 주입 기능 구현.
* **3주차 (GitHub Integration):** `prepare-commit-msg` 훅 트레일러 주입, Stateless GitHub App (`Collie Brief` PR 카드) 배포 및 원격 푸시 후 정방향 복구 커밋 로직 검증.
* **4주차 (Launch & Dogfooding):** 자체 개발 과정에 Collie를 직접 적용(Dogfooding), 데모 GIF 제작 후 GitHub 공개 및 개발자 커뮤니티 배포.

### 6.2 핵심 기술 리스크 방어책
1. **대용량 바이너리/빌드 산출물 스냅샷 비대화 방지:** `.git/info/exclude` 및 표준 `.gitignore` 규칙을 임시 인덱스(`GIT_INDEX_FILE`)가 그대로 존중하므로 `node_modules`나 빌드 캐시는 스냅샷에서 자동 제외됩니다.
2. **에디터 체크포인트와의 차별화 유지:** MCP 도구 호출에만 의존하지 않고 **파일 시스템 감시(`fs_watcher`)를 기본으로 동작**시켜, Claude Code 등의 Bash 실행이나 멀티 세션 수정까지 100% 포착하는 강점을 명확히 유지합니다.

---

## Appendix A. 영문 `README.md` 초안

```markdown
# 🐕 Collie

**Herding AI agents safely to `main`.**

A lightweight, local-first blackbox and non-destructive rewind tool for teams using Cursor, Claude Code, and GitHub.

---

### Why Collie?

AI coding agents write code fast, but existing safety nets break down in real team workflows:

1. **Blind Checkpoints:** Editor checkpoints save every edit, not whether the code *actually worked*. You still waste time manually testing 10 rollbacks to find the last green state.
2. **Missed Bash & Sub-agent Edits:** Built-in `/rewind` commands often miss files modified via terminal commands, scripts, or external tools.
3. **Broken Team History:** Rolling back locally after a `git push` leads to messy force-pushes or broken teammate branches.
4. **Lost Intent on PRs:** Reviewers get 800-line AI diffs with zero context on *what* was prompted or *which* baseline passed tests.

**Collie sits quietly between your AI editor and GitHub.** It records shadow snapshots on every change, marks verified `Safe Fences` in the background, and lets you rewind without breaking team history.

---

### ⚡ 30-Second Quickstart

Run inside any Git repository. Collie configures your local MCP server and adds `.collie/` to `.git/info/exclude` (leaving your repo's `.gitignore` untouched).

```bash
npx @collie-dev/cli init
```

That's it. Keep coding with Cursor, Claude Code, or Windsurf as usual.

---

### 🛠 How It Works

#### 1. Automatic `Safe Fence` Tracking
Whenever your agent edits files (via MCP or Bash), Collie captures a zero-bloat Git shadow snapshot (`refs/collie/...`) and runs your fast check (`tsc`, `pytest`, etc.) in the background.

```bash
$ npx @collie-dev/cli status

  ID     Status     Time      Trigger      Intent
  ──────────────────────────────────────────────────────────────────────
  #16    BROKEN     2m ago    fs_watcher   Refactor checkout tax logic
  #15    BROKEN     6m ago    mcp_prompt   Update Stripe webhook types
  #14    SAFE 🟢    14m ago   mcp_prompt   Add coupon validation helper
  #13    SAFE 🟢    29m ago   mcp_prompt   Scaffold discount API route
```

#### 2. Team-Safe Rewind (`collie rewind`)
When an agent spirals, jump straight back to the last verified `SAFE` state—via CLI or directly inside your AI chat (`"Rewind to Safe Fence #14"`).

* **Unpushed changes:** Restores your working tree immediately while keeping a 1-line failure note so your agent doesn't repeat the same mistake.
* **Already pushed:** Generates a clean, forward-moving revert commit so you never have to `force-push` over a teammate's branch.

#### 3. Auto-Generated `Collie Brief` on GitHub PRs
Install the optional [Collie GitHub App](#) to automatically attach a plain-language summary card to your Pull Requests:

> ### 🐕 Collie Brief · Safe Fence `#14` Verified
> * **Goal:** Add coupon validation helper & discount API route
> * **Verification:** Passed `npm run typecheck` across 4 shadow snapshots (2 broken attempts rewound locally)
> * **Rollback Anchor:** `collie rewind --to 14`

---

### 🔒 Local-First & Private by Design

* **Zero Code Uploads:** All shadow snapshots, SQLite state, and prompt logs stay strictly on your machine inside `.collie/`.
* **Zero Server Bloat:** Uses native Git plumbing and commit trailers—no heavy cloud sync required.
* **Editor Agnostic:** Works seamlessly across Cursor, Claude Code, Windsurf, and plain terminal workflows.

---

### License
MIT
```

---

## Appendix B. 랜딩페이지(`getcollie.dev`) 카피 및 와이어프레임

* **Hero Headline:** Stop breaking Git history when AI agents go off the rails.
* **Hero Sub-headline:** Collie tracks every file change—including Bash edits—tags verified green baselines in the background, and lets you rewind safely without force-pushing.
* **Primary CTA:** `npx @collie-dev/cli init` (One-click copy)
* **Trust Pillars:**
  1. *Catches What Editor Checkpoints Miss* (Bash 및 서브 에이전트 변경분까지 Git 트리 단위 포착)
  2. *Know Exactly Where It Last Worked* (백그라운드 경량 테스트 기반 `Safe Fence` 자동 태깅)
  3. *Zero-Friction Team Handoff* (로컬 시행착오 제거 후 PR 의도 요약 카드 자동 생성)