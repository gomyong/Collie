# Changelog

All notable changes to **Collie** are documented in this file.
This project follows [Semantic Versioning](https://semver.org/).

## [0.1.1] - 2026-12-27

### Fixed
- **npm packaging (`@collie-dev/shared` & `@collie-dev/cli`):** Added `files: ["dist", "!dist/**/*.map"]`, `prepack`, `publishConfig.access: "public"`, `license`, `engines`, and `repository` metadata so published tarballs include compiled `dist/` outputs and exclude `src/`, tests, `tsconfig.json`, and sourcemaps (`@collie-dev/shared`: 5 files / 2.0 kB; `@collie-dev/cli`: 55 files / 42.8 kB).
- **Test helper build exclusion:** Excluded `src/__tests__/**` in `packages/cli/tsconfig.json` so `dist/__tests__/` is never emitted, and added a packaging regression test to lock tarball contents.

## [0.1.0] - 2026-12-27

Initial beta release covering Phase 1 (core snapshot engine, commit-free safe rewind, and global lifecycle hooks), Phase 2 (stdio MCP server), and Phase 3 (exact tree-hash PR verification briefs).

### Added
- **Zero-footprint external snapshot store:** Standalone bare `store.git` (parentless root commits, no `alternates`), SQLite metadata (`node:sqlite` WAL, zero native C++ addons), and reversible quarantine under `~/.collie/repos/<repo-id>/` (`COLLIE_HOME` overrideable). Only a 36-byte `collie-id` UUID file sits in `<git-common-dir>/collie-id`.
- **Automatic pre-prompt lifecycle hooks (no daemon required):** Idempotent, fail-open global hook adapters in priority order:
  - Tier 1: **Claude Code** (`~/.claude/settings.json`) & **Antigravity** (`~/.gemini/config/hooks.json`, with per-turn `PreInvocation` deduplication)
  - Tier 2: **Codex** (`~/.codex/hooks.json`)
  - Tier 3: **GitHub Copilot** (`~/.copilot/hooks/collie.json`)
  - Tier 4: **Grok Build (formerly Cursor)** (`~/.cursor/hooks.json`)
- **Commit-free, file-level safe rewind (`collie rewind` / `collie undo`):**
  - Prompt-first timeline picker showing the prompt summary, changed file count, and check badge.
  - 3-way file protection (`target(F) === HEAD(F)`) so `PASS → commit → break → rewind` succeeds without wiping pulled teammate commits.
  - Explicit confirmation gate (`--include-committed`) when AI commits broken code directly, plus stale staged-index warnings.
  - Automatic post-rewind recheck with preserve-first reversible quarantine for newly added breaking files.
  - One-command `collie undo`, crash-recovery journal (`rewind-in-progress_<worktreeId>.json`), and `git cat-file --filters` fidelity for CRLF and Git filter files.
- **Outcome-based check inference & race-free runner:** Tests clean vs. broken fixtures during `init` (handles Vite solution-style configs, TS ≤5.5, `composite` monorepos without `.tsbuildinfo` pollution, and testless Python exit code 5 → `UNVERIFIED`), discarding mid-check mutations as `STALE`.
- **Maintenance & fallback commands:** `collie status` (health banner first line), `collie save`, `collie prune` (real disk shrinkage while protecting `pre_rewind` snapshots), and optional `collie watch` fallback watcher.
- **Phase 2 — Stdio MCP server (`collie mcp`, `AC-10`):** Exposes `collie_status`, `collie_record_intent`, `collie_check`, and `collie_rewind` tools plus `collie://recent-failures` and `collie://status` resources. Autonomous rewind is disabled by default (`allowMcpRewind: false` + `confirm: true`), and `recent_failures` are embedded inline in every tool response. Includes `collie mcp --print-config`.
- **Phase 3 — Opt-in PR verification brief (`collie pr-brief`, `AC-5`):** Matches commit and staged Git tree hashes byte-for-byte against completed checks (marking partial staging, extra untracked files, or `STALE` checks as `UNVERIFIED`). Outputs sanitized Markdown without local snapshot IDs, local paths, raw failure notes, or exaggerated `SAFE`/`GREEN` labels. Supports `--base`, `--no-prompts`, `--json`, and safe stdin posting via `--post` (`gh pr comment --body-file -`).
- **Automated acceptance & CI suite:** 7 test files / 26 tests covering `AC-2`, `AC-4`, `AC-5`, `AC-10`, `A-1`~`A-6`, `B-1`~`B-4`, `C-1`~`C-5`, CLI UX, and regression fixes, plus GitHub Actions CI on Node 24.

### Known Limitations / Not Yet Verified
- Real-human usability validation (`D-1`~`D-3`) has not yet been completed.
- External live integrations with `gh` CLI, Claude Code/Codex/Copilot/Cursor binaries, `pytest`, and `git-lfs` were verified via fixtures/mocks because those tools are not installed in the local dev environment.
