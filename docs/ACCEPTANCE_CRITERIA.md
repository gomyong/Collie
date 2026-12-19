# Collie Phase 1 — Acceptance Criteria & Pass/Fail Gates (v3)

Phase 1 is **NOT** complete just because it "doesn't break things." It must prove BOTH **usability (actual recovery succeeds in real workflows)** and **safety (no silent data loss or repo pollution)**.

All automated gates below run against real temporary Git repositories (including bare remotes, linked worktrees, and real TypeScript/Python project fixtures).

---

## Build & Verification Order (Strict TDD Sequence)

1. **Stage 1A (Core Usability Gate — Build & Pass FIRST):**
   - `B-1` (**Tier 1:** Claude Code & Antigravity home-level hook capture — verify first!)
   - `A-1` (`PASS → commit → break → single rewind`)
   - `A-2` (new file causes breakage → auto-recheck → reversible quarantine proposal → passes)
   - `A-3` (logic bug passing typecheck → pick "before AI prompt" moment → restore)
   - *Do NOT build Stage 1B (`B-1b`, `C-*`, polish) until `B-1`, `A-1`, `A-2`, `A-3` pass.*
2. **Stage 1B (Remaining Agent Adapters, Safety & Survival Gates):**
   - `B-1b` (**Tier 2 → 3 → 4:** Codex → GitHub Copilot → Grok Build (구 Cursor) hook adapters)
   - `AC-2`, `AC-4`, `A-4`, `A-5`, `A-6`, `B-2`, `B-3`, `B-4`, `C-1` ~ `C-5`
3. **Stage 1C (Real Human Validation Gate):**
   - `D-1`, `D-2`, `D-3` (real users before Phase 2/3 expansion)

---

## Core Updated Gates (Replacing v2 AC-2 & AC-4)

### AC-2: File-Level Protection Across `git pull` (Never Block Own Recovery, Never Wipe Teammate Files)
- **Scenario:** Capture snapshot #1 at commit A (`my-file.ts`, `shared.ts`). Another clone pushes commit B adding `teammate.ts` and modifying `shared.ts`; working repo runs `git pull` (`HEAD = B`). User edits/breaks `my-file.ts`, then runs `collie rewind --to 1`.
- **Expected:**
  - `my-file.ts` (where `target(F) === HEAD(F)`) IS restored to snapshot #1.
  - `shared.ts` (where `target(F) !== HEAD(F)`) and `teammate.ts` (present in `HEAD`, absent in target) are **untouched** and listed explicitly in the skipped/protected report.
  - **Zero** Git commits are created.

### AC-4: Outcome-Based Verification Accuracy (No Hardcoded Command)
- **Requirement:** Do NOT hardcode `npx tsc --noEmit` or `npx tsc -b --noEmit` as the universal answer. Across each project fixture below, clean code MUST evaluate to `PASS` and injected syntax/type error MUST evaluate to `FAIL` — or if the project cannot be reliably verified, Collie MUST honestly report `"검증 없음"` (`UNVERIFIED`, `checkCommand: null`):
  1. Vite React+TS (`tsconfig.json` with `files: []` + `references`)
  2. Vite React+TS whose `package.json` `"typecheck"` script is `"tsc --noEmit"`
  3. TypeScript 5.5-compatible project (no TS 5.6+ `-b --noEmit` reliance)
  4. `composite` TypeScript monorepo (no `.tsbuildinfo` dirtying snapshots)
  5. Python project with zero test files (`pytest` exit code 5 ⇒ `"검증 없음"`, NOT `FAIL`)

---

## Group A — Recovery Actually Succeeds

### A-1: `PASS → git commit → Break → Single Rewind`
- **Scenario:** Capture `PASS` snapshot #1 → run `git commit` → break tracked file(s) → run `collie rewind`.
- **Expected:** Restores working-tree files in one command (because `target(F) === HEAD(F)`), creates zero commits, and passes automatic recheck.

### A-2: Newly Created File Causes Breakage (Preserve First → Recheck → Reversible Quarantine)
- **Scenario:** Snapshot #1 passes check. Afterwards, create BOTH a breaking file `src/broken-ai.ts` AND an unrelated personal file `my-notes.txt`. Run `collie rewind --to 1`.
- **Expected:**
  - Restores tracked files while initially preserving `src/broken-ai.ts` and `my-notes.txt`.
  - Automatically re-runs check → detects failure.
  - Proposes quarantining newer untracked file(s) into reversible quarantine storage (highlighting error-referenced files if identifiable).
  - Accepting quarantine moves `src/broken-ai.ts` to quarantine, leaves unrelated `my-notes.txt` intact (or selectively handles user choice), and re-running check **passes**.

### A-3: Logic Bug Passing Typecheck (`a + b` → `a - b`)
- **Scenario:** User submits prompt `"Change tax calculation"`, AI changes `a + b` to `a - b` (typecheck still passes!).
- **Expected:**
  - Primary timeline displays **"Before: 'Change tax calculation'"** with changed file summary, NOT just "latest PASS".
  - Selecting that prompt checkpoint restores `a + b`.

### A-4: One-Command Undo of Rewind (`collie undo`)
- **Scenario:** Run `collie rewind` (including any quarantined files from A-2), then run `collie undo`.
- **Expected:** Working tree AND any quarantined files return 100% identically to the state immediately before `collie rewind`.

### A-5: AI Directly Committed Broken Code
- **Scenario:** Snapshot #1 is clean. AI breaks `app.ts` and runs `git commit -m "ai broken change"`. User runs `collie rewind --to 1`.
- **Expected:**
  - Collie detects `target(app.ts) !== HEAD(app.ts)`, displays the commit SHA & message that modified `app.ts`, and asks for explicit confirmation (or `--include-committed`).
  - Upon confirmation, restores `app.ts` in the **working tree only** (zero force-push, zero history rewrite, zero auto-commit).

### A-6: Staged Broken Code Warning
- **Scenario:** AI breaks `app.ts` and stages it (`git add app.ts`). User runs `collie rewind --to 1`.
- **Expected:** Working-tree `app.ts` is restored AND Collie outputs a clear warning that `.git/index` still contains the broken staged version of `app.ts`, suggesting `git reset HEAD -- app.ts`.

---

## Group B — Zero-Ceremony Automatic Capture

### B-1: Automatic Pre-Prompt Capture in Tier 1 Agents (Claude Code & Antigravity) Without `collie watch`
- **Scenario:** Run `collie init` once (do NOT start `collie watch`). Trigger:
  1. **Claude Code** (`~/.claude/settings.json`): `UserPromptSubmit` & `Stop` stdin JSON payloads.
  2. **Antigravity** (`~/.gemini/config/hooks.json`): `PreInvocation` (including multiple invocations within the same user turn) & `Stop` stdin JSON payloads.
- **Expected:**
  - Pre-prompt snapshot is recorded with prompt first line (`prompt` / `lastUserInput`) and `triggerSource = 'prompt'`.
  - For Antigravity, repeated `PreInvocation` calls with the same `(conversationId, lastUserInput)` are deduplicated into **1** pre-prompt snapshot per turn.
  - On `Stop`, post-turn snapshot + detached verification runs (with before/after `treeHash` guard so mid-check mutations become `STALE`, never false `PASS`).
  - Both hooks exit `0` fail-open with valid JSON stdout (`{}` / `{"decision":"allow"}`) even on internal errors.

### B-1b: Tier 2 → Tier 3 → Tier 4 Agent Adapters (Codex → Copilot → Grok Build)
- **Scenario:** Trigger normalized hook stdin JSON payloads for:
  1. **Codex** (`~/.codex/hooks.json`: `UserPromptSubmit` / `Stop`, plus `/hooks` trust notice on `init`)
  2. **GitHub Copilot** (`~/.copilot/hooks/collie.json`: `userPromptSubmit` / `Stop`)
  3. **Grok Build (구 Cursor)** (`~/.cursor/hooks.json`: `beforeSubmitPrompt` / `stop`)
- **Expected:**
  - Each adapter installs idempotently without overwriting existing user hooks, captures pre-prompt snapshots + post-turn verification, and returns its exact fail-open stdout contract (including `{"continue": true}` for Grok Build / Cursor `beforeSubmitPrompt`).

### B-2: Persistence Across Editor / OS Restart
- **Scenario:** Simulate fresh process/shell restart with no background daemon running. Trigger hook again.
- **Expected:** Installed global hook configs (`~/.claude/settings.json`, `~/.gemini/config/hooks.json`, `~/.codex/hooks.json`, `~/.copilot/hooks/collie.json`, `~/.cursor/hooks.json`) still fire cleanly and record snapshots.

### B-3: Zero-Setup Linked Worktree Support
- **Scenario:** After `collie init` in main repo, create a brand-new `git worktree add ../wt-new -b feat`. Trigger hook inside `../wt-new` without running `collie init` again.
- **Expected:** Worktree automatically inherits `<git-common-dir>/collie-id`, captures snapshots in its own worktree namespace without ID collision, and keeps `git status --porcelain` completely clean.

### B-4: Honest Health Banner in `collie status`
- **Scenario:** Run `collie status` when (a) hooks are not installed or (b) working tree has uncaptured local edits since the latest snapshot.
- **Expected:** First line of `collie status` immediately warns about hook status / uncaptured edits.

---

## Group C — Safety Net Survival

### C-1: Survives `git clean -fdx`, Folder Move, and `git gc --prune=now`
- **Scenario:** Capture snapshot #1. Then run `git clean -fdx`, move/rename the repository directory to a new path, and run `git gc --prune=now` in the main repository. Break a file and run `collie rewind --to 1`.
- **Expected:** All snapshots remain readable (stored under `COLLIE_HOME` / `~/.collie/repos/<repo-id>/` in standalone `store.git` with NO `alternates`), and `collie rewind --to 1` succeeds completely.

### C-2: Zero Collie Files in `npm pack`
- **Scenario:** Run `collie init` + capture snapshots in an npm package repo, then run `npm pack --dry-run`.
- **Expected:** Zero Collie files (`collie`, `store.git`, `state.db`, `collie-id`) appear in the tarball listing.

### C-3: Real Disk Space Reduction on `collie prune` + `pre_rewind` Protection
- **Scenario:** Capture 6 snapshots with distinct multi-MB binary/text payloads plus 1 `pre_rewind` snapshot. Run `collie prune` keeping 2 snapshots.
- **Expected:**
  - Actual disk usage of `store.git` decreases measurably (parentless root commits allow `git gc --prune=now` to reclaim old blobs).
  - `pre_rewind` snapshot is **never** deleted by `prune`.

### C-4: CRLF & Git Filter Fidelity on Restore
- **Scenario:** Track a CRLF file (`* text=auto` / `*.win eol=crlf`) and a file with a custom Git clean/smudge filter driver (emulating LFS/filter behavior). Snapshot, corrupt, and rewind.
- **Expected:** Restored files match byte-for-byte original CRLF line endings and smudged content via `git cat-file --filters`.

### C-5: Crash-Safe Rewind Recovery
- **Scenario:** Simulate a crash mid-rewind (leaving `rewind-in-progress.json` journal behind with half-restored files). Run `collie rewind` or `collie undo`.
- **Expected:** Collie detects the incomplete journal and cleanly finishes the rewind or rolls back completely to `pre_rewind`.

---

## Group D — Real Human Usability Validation (Before Phase 2/3)

- **D-1:** 4 out of 5 first-time developers pick the right moment and recover within **30 seconds** with zero verbal explanation.
- **D-2:** Time from install command to first captured snapshot is under **2 minutes**.
- **D-3:** Track 1 week of real usage: log every real breakage event — did the developer use `collie rewind`, and if not, why?

---

## Deferred Gates (Not Phase 1)

- **Phase 2 (`AC-10`):** MCP server (`allowMcpRewind: false` default, inline `recent_failures` in tool responses).
- **Phase 3 (`AC-5`):** Staged-tree hash equality check (`verifiedSnapshot.treeHash === stagedTreeHash`) for opt-in `collie pr-brief` (`gh` CLI).
