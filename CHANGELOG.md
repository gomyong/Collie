# Changelog

All notable changes to **Collie** are documented in this file.
This project follows [Semantic Versioning](https://semver.org/).

## [0.3.0] - 2026-12-29

Stage 2: Git `pre-push` safety hook before pushing to GitHub.

### Added
- **Git `pre-push` safety hook (`collie init`):**
  - Installs a POSIX `pre-push` wrapper at `<git-common-dir>/hooks/pre-push` (automatically shared across all `git worktree`s) with `--no-pre-push` opt-out.
  - Preserves existing user `pre-push` hooks and `core.hooksPath` (e.g. Husky) without overwriting them; updates outdated Collie hooks in-place without duplicates.
  - Scans **every** commit in the push range (including intermediate commits where secrets were later deleted) for `.env`/`.env.*` files (allowing `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.schema`), binary private key files (`id_rsa`, `id_ed25519`, `*.p12`, `*.pfx`), private key blocks, and high-confidence API key prefixes—never printing raw secret values.
  - Blocks force pushes that would overwrite remote history (non-fast-forward), missing remote commit history (`git fetch` guidance), and remote ref deletions.
  - Warns without blocking when the pushed commit tree matches a `FAIL` snapshot.
  - Plain Korean/English guidance with what happened, next steps, skip once (`git push --no-verify`), and disable instructions.
- **README documentation:** Added `pre-push` safety hook guide and explicitly noted that pattern-based secret detection is not perfect.

## [0.2.2] - 2026-12-28

Build-check reliability fix for projects whose build output folder is not yet gitignored.

### Fixed
- **Untracked build artifacts no longer cause repeated `STALE` checks:** Inside build artifact directories (`isBuildArtifactPath`), check user Git tracking via `git ls-files -z` so untracked build outputs (e.g. unignored `dist/` overwritten across repeated `npm run build` runs) stay `PASS`, while Git-tracked files (such as `src/build/a.js`) and any changes outside build artifact folders continue to mark `STALE`.
- **Expanded default `.gitignore` during `init`:** Include `dist/`, `.next/`, and `coverage/` alongside `node_modules/` and `.env` when `collie init` creates a new `.gitignore` in non-Git folders, with updated Korean/English prompts. Existing `.gitignore` files remain untouched.

## [0.2.1] - 2026-12-28

Polish fixes for beginner onboarding, CLI error clarity, and check mutation integrity.

### Added
- **Non-interactive `init` check candidates & `--check-command`:** Print discovered `test`/`build` check candidates along with the `collie init --check-command "<cmd>"` command when running non-interactively, support setting a check command directly via `--check-command`, and update the AI install prompts in `README.md` to ask before configuring candidates.

### Fixed
- **Missing Git guidance during `init`:** Detect when the `git` binary is not installed and print clear Korean/English installation instructions (`git-scm.com`) instead of an unhandled spawn error.
- **Friendly CLI errors without stack traces:** Show plain Korean/English guidance for missing snapshot IDs on `collie rewind --to <id>` and catch unexpected CLI errors at top-level without printing raw stack traces (unless `COLLIE_DEBUG=1`).
- **Stricter `STALE` mutation guard for `build/` and `dist/`:** Inspect `git diff-tree --name-status` so only newly created (`A`) build artifacts are ignored during checks; modifying (`M`) or deleting (`D`) files that already existed in the snapshot now always marks `STALE`.

## [0.2.0] - 2026-12-28

Data-safe `undo` protection (Stage 0) and beginner-friendly UX improvements (Stage 1).

### Fixed
- **Undo data-loss prevention (Stage 0):**
  - Capture a protected `pre_rewind` safety snapshot of the current workspace before `collie undo` mutates any file.
  - Record rewind-modified paths (`restoredFiles`) in both the pre-mutation crash journal and `rewind_history.restored_files_json` (with automatic `ALTER TABLE` migration and legacy `NULL`-row diff fallback for existing `state.db` files).
  - Scope `undo` strictly to files changed or recreated by that rewind; never overwrite untouched files or files edited after rewind (reporting any skipped modified files).
  - Never overwrite an existing same-name workspace file when restoring quarantined files (keeping both files intact and reporting the conflict).

### Added
- **Korean / English plain-language guidance (`i18n/messages.ts`):** Automatically detects Korean vs. English via locale environment variables with Windows-compatible `Intl` fallback, explaining what happened and the next step across CLI outputs and errors while keeping `--json`, MCP, and `pr-brief` outputs unchanged.
- **Interactive main menu:** Running bare `collie` in an interactive TTY opens a simple `status` / `save` / `rewind` menu; non-TTY keeps standard Commander help output.
- **Consent-based non-Git folder initialization:** Refuses initialization inside the user's home directory, asks for explicit consent before running `git init` and optionally creating a `.gitignore` (`node_modules/`, `.env`), and creates nothing without consent.
- **Expanded check suggestions & build-artifact handling:** Suggests `package.json` `test` (excluding npm's `"no test specified"` default) and `build` scripts for user approval when no faster check is found. Prevents build output artifacts (`dist/`, `build/`, `.next/`, etc.) from falsely marking checks `STALE`, and appends clear timeout messages on 60s timeout.
- **Explicit no-check notice:** Clearly notifies users to verify manually in `init`, `status`, and `rewind` when no automatic check is configured.
- **Copy-paste AI install prompts:** Added Korean and English prompts to `README.md` so beginners can ask their AI coding agent to install and set up Collie.

## [0.1.3] - 2026-12-27

### Fixed
- **ANSI-colored `status` error extraction:** Strip ANSI VT control characters via Node's built-in `stripVTControlCharacters` before matching error lines in `extractKeyErrorLine`, preventing colored compiler diagnostics (e.g. `\u001b[31merror\u001b[0m TS2322`) from being skipped or leaking escape codes into output.
- **GitHub `@mention` neutralization in `collie pr-brief`:** Replace `@<name>` with `@&#8203;<name>` (zero-width space after `@`) instead of `&#64;<name>` across both prompt checkpoints and commit subjects.

## [0.1.2] - 2026-12-27

Pre-publish security, reliability, and usability fixes.

### Fixed
- **Hook health checks & in-place repair (all 5 adapters):** Verify that configured hook executables and script paths actually exist on disk so `collie status` warns and recommends `collie init` for broken hooks, and `collie init` updates mismatched Collie hook commands in-place without duplicating entries or disturbing user hooks.
- **Complete `collie undo` recovery for recreated files:** Record rewind-recreated files in the pre-mutation crash journal and `rewind_history.recreated_files_json` (with automatic `ALTER TABLE` migration for existing `state.db` files). On `undo`, move unmodified recreated files safely to quarantine and leave post-rewind user-modified files untouched with a clear warning.
- **MCP `suggestedCommand` shell injection guard:** Keep `suggestedCommand` strictly to `collie rewind --to <id>` and return any failure note in a separate `suggestedNote` field.
- **Global install guidance & `npx` cache warning:** Updated README quickstart to `npm install -g @collie-dev/cli` followed by `collie init`, and added a warning when `init` runs from an `_npx` cache path.
- **`collie pr-brief` privacy defaults & sanitization:** Omit prompt checkpoints by default across both Markdown and `--json` (opt-in via `--prompts`, keeping `--no-prompts` compatible), and neutralize `@mentions`, Markdown links, and Markdown images in both prompts and commit subjects.
- **`collie status` diagnostics:** Display a concise error line (falling back to the last non-empty line) beneath `FAIL` snapshots and any `failureNote` beneath snapshots, without printing `checkOutput` on `PASS` snapshots.
- **Test portability & npm package metadata:** Initialize temporary bare remotes with `-b main` regardless of user `init.defaultBranch`, and include `README.md` and `LICENSE` in the `@collie-dev/cli` package.

### Changed
- **Lazy MCP server loading:** Dynamically `import('./mcp/server.js')` only when executing `collie mcp` so hooks and other CLI commands do not pay MCP SDK startup overhead.
- **Documentation clarity:** Clarified in README that `allowMcpRewind: false` guards rewind via MCP specifically (agents with terminal access can still invoke CLI commands directly).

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
