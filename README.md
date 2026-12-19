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
npx @collie-dev/cli init
```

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

#### 2. Panic-Proof, Commit-Free Recovery
* **Works after `git commit`:** Uses file-level 3-way protection (`target(F) === HEAD(F)`), so `PASS → commit → break → rewind` works in one command while files touched by pulled teammate commits stay untouched.
* **Rescues broken new files without losing personal notes:** Preserves newer untracked files first, automatically re-runs your check, and only offers **reversible quarantine** if the recheck still fails.
* **Warns on stale staged changes:** Alerts you if `.git/index` still holds broken staged code.
* **1-command undo:** Always captures a `pre_rewind` snapshot first—run `collie undo` to restore files and quarantined items back to pre-rewind state.

---

### 🔒 Private & Zero-Footprint by Design

* **Zero working-tree files:** All snapshots (`store.git`), SQLite metadata (`state.db`), and quarantine files live under `~/.collie/repos/<repo-id>/` (overrideable via `COLLIE_HOME`). Only a 36-byte UUID file sits in `<git-common-dir>/collie-id`.
* **Survives everything:** `git clean -fdx`, renaming/moving the folder, `git gc --prune=now`, and `npm pack` never break or leak Collie data.
* **Honest boundaries:** Captures tracked files (including tracked-but-ignored files) and non-ignored workspace files; excludes `.env*` and private key patterns. Restores CRLF and Git filter files via `git cat-file --filters`.
* **Reclaims real disk space:** Snapshots are stored as parentless root commits so `collie prune` genuinely reduces disk usage while protecting `pre_rewind` snapshots.

---

### 🗺 Roadmap

* **Phase 1A (Now):** Editor hook capture (`B-1`) + core usability recovery (`A-1`, `A-2`, `A-3`) with TDD integration tests.
* **Phase 1B:** File-level `git pull` protection (`AC-2`), outcome-based check inference (`AC-4`), `collie undo`, staged-index warnings, crash recovery, and survival gates (`C-1`~`C-5`).
* **Phase 1C:** Real-user usability validation (`D-1`~`D-3`).
* **Phase 2+:** MCP server (read/checkpoint-only by default, inline failure notes) & opt-in PR summary CLI (`collie pr-brief` via `gh`).

---

### License

MIT
