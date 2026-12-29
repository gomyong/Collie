# 🐕 Collie

**Pre-prompt snapshots, honest verification, and commit-free safe rewind for AI-assisted coding.**

Collie captures your workspace automatically right before each AI prompt (via native lifecycle hooks for **Claude Code, Antigravity, Codex, Copilot, and Grok Build (formerly Cursor)**), verifies snapshots accurately when the AI finishes its turn, and lets you jump back to the exact moment before things went wrong—without touching team history, `.gitignore`, or `npm pack`.

---

### Why Collie?

1. **You remember *what you asked*, not a hash:** Built-in checkpoints save anonymous edits, not the prompt boundary or whether the build passed.
2. **Bash & sub-agent edits get missed:** Editor `/rewind` often misses files created or modified by terminal scripts and external tools.
3. **Naive rollbacks either block you or break things:** Blocking on any `HEAD` change breaks normal `commit → edit → rewind` flows; blind resets wipe pulled teammate files or leave broken newly-created files behind.

**Collie lives outside your working tree (`~/.collie/repos/<id>/`).** It survives `git clean -fdx`, folder moves, and `git gc --prune=now`, adds zero files to `npm pack`, and never creates automatic Git commits.

---

### ⚡ Quickstart

Requires **Node.js 22.5+** (uses built-in `node:sqlite`, zero native C++ build overhead).

```bash
npm install -g @collie-dev/cli
collie init
```

#### Let Your AI Agent Set It Up (Copy & Paste)

New to the terminal? Paste this prompt into **Claude Code, Antigravity, Codex, Copilot, or Grok Build (Cursor)**:

> **Korean:**
> `이 프로젝트에 Collie를 설치하고 초기 설정해줘. Node.js 22.5 이상인지 먼저 확인하고, npm install -g @collie-dev/cli 로 전역 설치한 뒤 이 프로젝트 폴더에서 collie init 을 실행해줘. Git 저장소가 아니면 내 확인을 받고 git init 도 진행하고, 검사 후보가 나오면 나에게 물어보고 설정해줘. 마지막에 collie status 로 정상 연결됐는지 보여줘.`
>
> **English:**
> `Please install and set up Collie for this project. First check that Node.js is 22.5+, install globally with npm install -g @collie-dev/cli, and run collie init inside this project folder. If this folder is not a Git repository yet, ask me before running git init. If check candidates are suggested, ask me which one to configure with collie init --check-command. Finish by running collie status to confirm hooks are active.`

Tip: Run bare `collie` in an interactive terminal to open a simple menu (`status` / `save` / `rewind`).

**What `init` does for newcomers**

* **Plain-language guidance in Korean or English**, with the next step to take. The language follows your system locale; set `COLLIE_LANG=ko` or `COLLIE_LANG=en` to force it.
* **No Git repository yet?** In an interactive terminal, `init` asks before running `git init` and, separately, before creating a `.gitignore` (`node_modules/`, `.env`, `.env.*`, `dist/`, `.next/`, `coverage/`). Without your consent it creates nothing. If Git is not installed, it shows how to install it.
* **Automatic check:** `init` looks for `typecheck`, `check`, or `test:fast` scripts, TypeScript configs, or pytest. If there is only `test` or `build`, it asks you which to use. Where it cannot ask (e.g. run by an AI agent), it lists them; enable one with:

  ```bash
  collie init --check-command "npm run build"
  ```

  With no check configured, Collie says so, and you verify your app yourself.

This enables Collie for the current repository (and every linked `git worktree` automatically) and installs non-blocking global lifecycle hooks in priority order:

1. **Claude Code** (`~/.claude/settings.json`) & **Antigravity** (`~/.gemini/config/hooks.json`)
2. **Codex** (`~/.codex/hooks.json`)
3. **GitHub Copilot** (`~/.copilot/hooks/collie.json`)
4. **Grok Build (formerly Cursor)** (`~/.cursor/hooks.json`)

No background daemon required.

---

### 🛠 Core Workflow

#### 1. Pick by Prompt — Not by Guessing Hashes
```bash
$ collie rewind

? Which moment do you want to return to?
❯ [2m ago]  Before: "Refactor checkout tax logic"   (4 files)  FAIL (tsc)
  [9m ago]  Before: "Add coupon validation helper"  (2 files)  PASS (tsc)
  [24m ago] Before: "Update Stripe webhook types"   (3 files)  PASS (tsc)
```

| Command | What it does |
| --- | --- |
| `collie status` | Show hook health and recent snapshots |
| `collie save "label"` | Save the current state by hand |
| `collie rewind` | Pick a moment and restore files |
| `collie rewind --to 3 --dry-run` | Preview what restoring `#3` would change |
| `collie rewind --to 3` | Restore `#3` |
| `collie undo` | Cancel the last rewind |
| `collie prune` | Delete old snapshots to free disk space |

**Asking your AI agent to rewind?** Have it run `collie status` first, preview with `--to <number> --dry-run`, and rewind only after you confirm. **Always give it the number:** without `--to`, a non-interactive shell rewinds to a default snapshot immediately, without asking. Then tell the agent the files changed, so it reads them again.

#### 2. Panic-Proof, Commit-Free Recovery
* **Works after `git commit`:** Uses file-level 3-way protection (`target(F) === HEAD(F)`), so `PASS → commit → break → rewind` works in one command while files touched by pulled teammate commits stay untouched.
* **Rescues broken new files without losing personal notes:** Preserves newer untracked files first, automatically re-runs your check, and only offers **reversible quarantine** if the recheck still fails.
* **Warns on stale staged changes:** Alerts you if `.git/index` still holds broken staged code.
* **1-command undo that keeps your newer work:** `collie undo` reverts only what that rewind changed. Files you edited afterwards are left as they are and listed, a quarantined file never overwrites one with the same name, and the current state is backed up before anything is touched.

#### 3. Git `pre-push` Safety Hook (Installed by `collie init`)
Collie installs a `pre-push` hook under `<git-common-dir>/hooks/pre-push` (automatically shared across all `git worktree`s) without overwriting existing `pre-push` hooks or `core.hooksPath` (e.g. Husky):

* **Blocks secrets across *every* commit being pushed:** Scans all commits in the push range (including secrets added in an intermediate commit and deleted in a later one) for `.env` files (excluding `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.schema`), private key files/blocks, and common API key prefixes. Secret values are never printed.
* **Blocks destructive history pushes:** Blocks force pushes that would overwrite remote history (non-fast-forward) and remote branch/ref deletions.
* **Warns on `FAIL` checks (does not block):** If the pushed commit tree matches a `FAIL` snapshot, prints a Korean/English warning and still allows the push.
* **Skip or disable:** Skip once with `git push --no-verify`. Disable permanently by deleting `<git-common-dir>/hooks/pre-push` (and pass `collie init --no-pre-push` to avoid reinstalling).
* **Honest limitation:** Pattern-based secret detection is **not perfect**—it can miss secrets and may occasionally produce false positives. Always treat exposed keys as compromised and rotate them immediately.

#### 4. Optional MCP Server (`collie mcp`)
Give AI coding agents direct read/checkpoint access without risking unintended rollbacks:

```bash
collie mcp --print-config
```

* Exposes `collie_status`, `collie_record_intent`, `collie_check`, and `collie_rewind` over stdio JSON-RPC (plus `collie://recent-failures` and `collie://status` resources).
* **Safe by default:** `collie_rewind` runs as dry-run preview only (`allowMcpRewind: false` by default) and suggests the exact CLI command for you to run—AI agents cannot overwrite your edits via MCP without explicit opt-in (`allowMcpRewind: true` + `confirm: true`). *(Note: agents with direct terminal access can still invoke CLI commands like `collie rewind`.)*
* **Inline failure memory:** Every tool response includes recent rewind failure notes (`recent_failures`) directly so agents do not repeat already-reverted mistakes.

#### 5. Opt-in PR Verification Brief (`collie pr-brief`)
Share an honest, cryptographically matched verification summary without a GitHub App or admin permissions:

```bash
collie pr-brief           # Preview Markdown locally on stdout (prompts omitted by default)
collie pr-brief --prompts # Opt in to include recorded prompt checkpoints
collie pr-brief --post    # Post comment via your own `gh` CLI
```

* **Exact tree-hash matching (`AC-5`):** Marks a commit or staged tree `PASS (<check>)` **only** when its Git tree hash equals a completed `PASS` snapshot byte-for-byte. Partial staging or extra untracked files are honestly reported as `UNVERIFIED`.
* **Teammate-safe & private:** Never leaks local snapshot IDs, local paths, raw rewind failure notes, or exaggerated `"SAFE"` labels.

---

### 🔒 Private & Zero-Footprint by Design

* **No Collie data in your working tree:** All snapshots (`store.git`), SQLite metadata (`state.db`), and quarantine files live under `~/.collie/repos/<repo-id>/` (overrideable via `COLLIE_HOME`). Only a 36-byte UUID file sits in `<git-common-dir>/collie-id`. (The one exception is the `.gitignore` you can approve when `init` starts a new Git repository.)
* **Survives everything:** `git clean -fdx`, renaming/moving the folder, `git gc --prune=now`, and `npm pack` never break or leak Collie data.
* **Honest boundaries:** Captures tracked files (including tracked-but-ignored files) and non-ignored workspace files; excludes `.env*` and private key patterns. Restores CRLF and Git filter files via `git cat-file --filters`.
* **Reclaims real disk space:** Snapshots are stored as parentless root commits so `collie prune` genuinely reduces disk usage while protecting `pre_rewind` snapshots.

---

### 🗺 Roadmap

* **Phase 1A (Done):** Editor hook capture (`B-1`) + core usability recovery (`A-1`, `A-2`, `A-3`) with TDD integration tests.
* **Phase 1B (Done):** File-level `git pull` protection (`AC-2`), outcome-based check inference (`AC-4`), `collie undo`, staged-index warnings, crash recovery, and survival gates (`C-1`~`C-5`).
* **Phase 1C (Pending):** Real-user usability validation (`D-1`~`D-3`).
* **Phase 2 (Done):** Stdio MCP server (`collie mcp`, `allowMcpRewind: false` default, inline `recent_failures`, `AC-10`).
* **Phase 3 (Done):** Opt-in PR summary CLI (`collie pr-brief` with `AC-5` exact tree-hash verification and `gh` CLI posting).
* **v0.3.0 (Latest):** Git `pre-push` safety hook installed by `collie init` — blocks `.env`/secrets across all pushed commits (without printing raw values), force pushes, and remote deletions; warns on `FAIL` checks; preserves existing hooks/`core.hooksPath`; works in worktrees — see [CHANGELOG.md](./CHANGELOG.md).
* **Next:** Real-user usability validation (`D-1`~`D-3`) and optional GitHub App.

---

### License

MIT
