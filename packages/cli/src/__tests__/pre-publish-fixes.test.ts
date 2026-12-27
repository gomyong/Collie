import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { initRepository } from '../commands/init.js';
import { formatPrBriefMarkdown, generatePrBrief } from '../commands/pr-brief.js';
import { extractKeyErrorLine, getStatusReport } from '../commands/status.js';
import { loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { execGit } from '../git/exec.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import { executeRewind, executeUndo } from '../git/rewind.js';
import { captureSnapshot } from '../git/store.js';
import { listHookAdapters } from '../hooks/registry.js';
import { mcpRewind } from '../mcp/tools.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_ENTRY = path.resolve(THIS_DIR, '../../dist/index.js');

describe('Pre-Publish Review Fixes (v0.1.1)', () => {
  it('A-1: detects broken hook paths in status and repairs them in-place via init across all 5 adapters without duplicates or touching user hooks', async () => {
    const env = await createTempGitRepo({ 'src/app.ts': 'export const ok = 1;\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        // Seed existing user hooks & unrelated settings for every adapter
        fs.mkdirSync(path.join(env.userHome, '.claude'), { recursive: true });
        fs.writeFileSync(
          path.join(env.userHome, '.claude', 'settings.json'),
          JSON.stringify(
            {
              theme: 'dark',
              hooks: {
                UserPromptSubmit: [
                  { matcher: '', hooks: [{ type: 'command', command: 'echo user-claude' }] },
                ],
              },
            },
            null,
            2,
          ),
        );

        fs.mkdirSync(path.join(env.userHome, '.gemini', 'config'), { recursive: true });
        fs.writeFileSync(
          path.join(env.userHome, '.gemini', 'config', 'hooks.json'),
          JSON.stringify(
            {
              otherPlugin: { enabled: true, Stop: [{ type: 'command', command: 'echo user-ag' }] },
            },
            null,
            2,
          ),
        );

        fs.mkdirSync(path.join(env.userHome, '.codex'), { recursive: true });
        fs.writeFileSync(
          path.join(env.userHome, '.codex', 'hooks.json'),
          JSON.stringify(
            {
              hooks: {
                UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo user-codex' }] }],
              },
            },
            null,
            2,
          ),
        );

        fs.mkdirSync(path.join(env.userHome, '.copilot', 'hooks'), { recursive: true });
        fs.writeFileSync(
          path.join(env.userHome, '.copilot', 'hooks', 'collie.json'),
          JSON.stringify(
            {
              userPromptSubmit: [{ type: 'command', bash: 'echo user-copilot', powershell: 'echo user-copilot' }],
            },
            null,
            2,
          ),
        );

        fs.mkdirSync(path.join(env.userHome, '.cursor'), { recursive: true });
        fs.writeFileSync(
          path.join(env.userHome, '.cursor', 'hooks.json'),
          JSON.stringify(
            {
              version: 1,
              hooks: {
                beforeSubmitPrompt: [{ command: 'echo user-cursor' }],
              },
            },
            null,
            2,
          ),
        );

        const allAgents = ['claude', 'antigravity', 'codex', 'copilot', 'grok-build'] as const;
        const realCliEntry = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../dist/index.js');
        const goodCmd = `"${process.execPath}" "${realCliEntry}"`;
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          agents: [...allAgents],
          collieCommand: goodCmd,
          checkCommandOverride: null,
        });

        const adapters = listHookAdapters();
        const brokenCmd = `"${process.execPath}" "${path.join(env.baseDir, 'does-not-exist', 'index.js')}"`;
        const escapedGood = JSON.stringify(goodCmd).slice(1, -1);
        const escapedBroken = JSON.stringify(brokenCmd).slice(1, -1);

        // Corrupt every adapter's Collie hook path to a nonexistent script file
        for (const adapter of adapters) {
          const cfgPath = adapter.getConfigPath(env.userHome);
          const raw = fs.readFileSync(cfgPath, 'utf8');
          expect(raw).toContain(escapedGood);
          fs.writeFileSync(cfgPath, raw.replaceAll(escapedGood, escapedBroken), 'utf8');
        }

        // 1. status MUST warn about broken hooks and recommend `collie init`, NEVER show `✓`
        const brokenReport = await getStatusReport(env.repoDir, { homeDir: env.userHome });
        expect(brokenReport.installedAgents).toEqual([]);
        expect(brokenReport.healthLine).toContain('collie init');
        for (const adapter of adapters) {
          expect(brokenReport.healthLine).not.toContain(`${adapter.displayName} ✓`);
          expect(brokenReport.healthLine).toContain(adapter.displayName);
          expect(adapter.isInstalled(env.userHome)).toBe(false);
        }

        // 2. Re-running init MUST repair every broken hook in-place (not say alreadyInstalled)
        const repairRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          agents: [...allAgents],
          collieCommand: goodCmd,
          checkCommandOverride: null,
        });
        for (const h of repairRes.hookResults) {
          expect(h.installed).toBe(true);
          expect(h.alreadyInstalled).toBe(false);
        }

        // 3. Verify repaired commands, zero duplicate Collie hooks, and preserved user hooks/settings
        const healthyReport = await getStatusReport(env.repoDir, { homeDir: env.userHome });
        expect(healthyReport.installedAgents).toHaveLength(5);
        for (const adapter of adapters) {
          const cfgPath = adapter.getConfigPath(env.userHome);
          const raw = fs.readFileSync(cfgPath, 'utf8');
          expect(raw).toContain(escapedGood);
          expect(raw).not.toContain('does-not-exist');
          expect(adapter.isInstalled(env.userHome)).toBe(true);
          // Count occurrences of `--phase pre_prompt` and `--phase post_turn` (Copilot stores bash+powershell = 2 each)
          const expectedCount = adapter.agent === 'copilot' ? 2 : 1;
          expect(raw.split('--phase pre_prompt').length - 1).toBe(expectedCount);
          expect(raw.split('--phase post_turn').length - 1).toBe(expectedCount);
        }

        // User hooks and unrelated settings preserved
        expect(fs.readFileSync(path.join(env.userHome, '.claude', 'settings.json'), 'utf8')).toContain('echo user-claude');
        expect(fs.readFileSync(path.join(env.userHome, '.claude', 'settings.json'), 'utf8')).toContain('"theme": "dark"');
        expect(fs.readFileSync(path.join(env.userHome, '.gemini', 'config', 'hooks.json'), 'utf8')).toContain('echo user-ag');
        expect(fs.readFileSync(path.join(env.userHome, '.codex', 'hooks.json'), 'utf8')).toContain('echo user-codex');
        expect(fs.readFileSync(path.join(env.userHome, '.copilot', 'hooks', 'collie.json'), 'utf8')).toContain('echo user-copilot');
        expect(fs.readFileSync(path.join(env.userHome, '.cursor', 'hooks.json'), 'utf8')).toContain('echo user-cursor');

        // 4. Re-running init again with the SAME healthy command IS idempotent
        const thirdRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          agents: [...allAgents],
          collieCommand: goodCmd,
          checkCommandOverride: null,
        });
        for (const h of thirdRes.hookResults) {
          expect(h.alreadyInstalled).toBe(true);
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('A-2: undo moves unmodified rewind-recreated files to quarantine, preserves modified ones, survives crash journals, and migrates old state.db', async () => {
    const env = await createTempGitRepo({
      'src/old.ts': 'export const old = 1;\n',
      'src/keep.ts': 'export const keep = 1;\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);

        try {
          // Case 1: Delete old.ts -> rewind recreates old.ts -> undo moves old.ts to quarantine
          fs.rmSync(path.join(env.repoDir, 'src/old.ts'));
          fs.writeFileSync(path.join(env.repoDir, 'src/keep.ts'), 'export const keep = 2;\n');

          await executeRewind(paths, db, config, { targetSnapshotId: initRes.initialSnapshotId });
          expect(fs.existsSync(path.join(env.repoDir, 'src/old.ts'))).toBe(true);

          const undo1 = await executeUndo(paths, db);
          expect(fs.existsSync(path.join(env.repoDir, 'src/old.ts'))).toBe(false);
          expect(fs.readFileSync(path.join(env.repoDir, 'src/keep.ts'), 'utf8')).toContain('keep = 2');
          expect(undo1.quarantinedRecreatedFiles.map((q) => q.originalPath)).toEqual(['src/old.ts']);
          expect(fs.existsSync(undo1.quarantinedRecreatedFiles[0]!.quarantinePath)).toBe(true);
          expect(undo1.skippedModifiedRecreatedFiles).toEqual([]);

          // Case 2: Delete old.ts -> rewind -> user edits old.ts -> undo leaves old.ts untouched and reports it
          await executeRewind(paths, db, config, { targetSnapshotId: initRes.initialSnapshotId });
          expect(fs.existsSync(path.join(env.repoDir, 'src/old.ts'))).toBe(true);
          fs.writeFileSync(path.join(env.repoDir, 'src/old.ts'), 'export const old = 999; // user edit\n');

          const undo2 = await executeUndo(paths, db);
          expect(fs.existsSync(path.join(env.repoDir, 'src/old.ts'))).toBe(true);
          expect(fs.readFileSync(path.join(env.repoDir, 'src/old.ts'), 'utf8')).toContain('user edit');
          expect(undo2.skippedModifiedRecreatedFiles).toEqual(['src/old.ts']);
          expect(undo2.quarantinedRecreatedFiles).toEqual([]);

          // Case 3: Crash mid-rewind after recreating old.ts -> journal-based undo still quarantines old.ts
          fs.rmSync(path.join(env.repoDir, 'src/old.ts'));
          // Make sure old.ts is restored first (only old.ts differs from initialSnapshot)
          fs.writeFileSync(path.join(env.repoDir, 'src/keep.ts'), 'export const keep = 1;\n');
          await expect(
            executeRewind(paths, db, config, {
              targetSnapshotId: initRes.initialSnapshotId,
              onAfterFirstFileRestored: () => {
                throw new Error('SIMULATED_CRASH');
              },
            }),
          ).rejects.toThrow('SIMULATED_CRASH');
          expect(fs.existsSync(path.join(env.repoDir, 'src/old.ts'))).toBe(true);

          const undo3 = await executeUndo(paths, db);
          expect(fs.existsSync(path.join(env.repoDir, 'src/old.ts'))).toBe(false);
          expect(undo3.quarantinedRecreatedFiles.map((q) => q.originalPath)).toEqual(['src/old.ts']);
        } finally {
          db.close();
        }

        // Case 4: Existing old-schema state.db without `recreated_files_json` opens and migrates cleanly
        const legacyDbPath = path.join(env.baseDir, 'legacy-state.db');
        const rawLegacy = new DatabaseSync(legacyDbPath);
        rawLegacy.exec(`
          CREATE TABLE snapshots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            worktree_id TEXT NOT NULL,
            tree_hash TEXT NOT NULL,
            commit_hash TEXT NOT NULL,
            head_commit TEXT NOT NULL,
            branch TEXT NOT NULL,
            trigger_source TEXT NOT NULL,
            intent_summary TEXT,
            changed_files_count INTEGER DEFAULT 0,
            changed_files_sample TEXT DEFAULT '[]',
            test_status TEXT DEFAULT 'UNVERIFIED',
            check_command TEXT,
            check_label TEXT,
            check_duration_ms INTEGER,
            check_output TEXT,
            failure_note TEXT,
            rewound_from_id INTEGER,
            dedupe_key TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
          CREATE TABLE rewind_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            worktree_id TEXT NOT NULL,
            pre_rewind_snapshot_id INTEGER NOT NULL,
            target_snapshot_id INTEGER NOT NULL,
            quarantined_files_json TEXT DEFAULT '[]',
            failure_note TEXT,
            undone INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
          INSERT INTO rewind_history (worktree_id, pre_rewind_snapshot_id, target_snapshot_id)
          VALUES ('wt1', 2, 1);
        `);
        rawLegacy.close();

        const migratedDb = new CollieDb(legacyDbPath);
        try {
          const hist = migratedDb.getLatestUndoableRewind('wt1');
          expect(hist).not.toBeNull();
          expect(hist!.recreatedFiles).toEqual([]);
        } finally {
          migratedDb.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('A-3: mcpRewind suggestedCommand never interpolates untrusted note text into shell commands', async () => {
    const env = await createTempGitRepo({ 'src/app.ts': 'export const ok = 1;\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });

        const payloads = [
          'broke `touch PWNED_BT` helper',
          'broke $(touch PWNED_SUB) helper',
          `broke "double" and 'single' quotes`,
        ];

        for (const maliciousNote of payloads) {
          const out = await mcpRewind({
            cwd: env.repoDir,
            targetId: initRes.initialSnapshotId,
            note: maliciousNote,
          });
          expect(out.applied).toBe(false);
          if (out.applied) continue;

          expect(out.suggestedCommand).toBe(`collie rewind --to ${initRes.initialSnapshotId}`);
          expect(out.suggestedNote).toBe(maliciousNote);

          // Executing suggestedCommand in bash with a no-op collie stub MUST NOT trigger shell injection
          execFileSync('bash', ['-c', `collie() { :; }; ${out.suggestedCommand}`], {
            cwd: env.baseDir,
          });
          expect(fs.existsSync(path.join(env.baseDir, 'PWNED_BT'))).toBe(false);
          expect(fs.existsSync(path.join(env.baseDir, 'PWNED_SUB'))).toBe(false);
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('A-4: init warns to install globally when invoked from an npx cache path', async () => {
    const env = await createTempGitRepo({ 'src/app.ts': 'export const ok = 1;\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const npxRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          collieCommand: '"/usr/local/bin/node" "/Users/dev/.npm/_npx/deadbeef/node_modules/@collie-dev/cli/dist/index.js"',
          checkCommandOverride: null,
        });
        expect(npxRes.npxWarning).toBeDefined();
        expect(npxRes.npxWarning).toContain('npm install -g @collie-dev/cli');

        const normalRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          collieCommand: '"/usr/local/bin/node" "/usr/local/lib/node_modules/@collie-dev/cli/dist/index.js"',
          checkCommandOverride: null,
        });
        expect(normalRes.npxWarning).toBeUndefined();
      });
    } finally {
      env.cleanup();
    }
  });

  it('B-1: pr-brief omits prompts by default (Markdown & JSON), supports --prompts/--no-prompts, and neutralizes @mentions, links, and images', async () => {
    const env = await createTempGitRepo({ 'src/app.ts': 'export const ok = 1;\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });
        await execGit(['checkout', '-b', 'feat/b1-brief'], { cwd: env.repoDir });

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);
        try {
          await captureSnapshot(paths, db, config, {
            triggerSource: 'prompt',
            intentSummary: 'Ping @alice and @org/team with [link](https://evil.test) and ![img](https://evil.test/a.png)',
            forceNew: true,
          });
        } finally {
          db.close();
        }

        fs.writeFileSync(path.join(env.repoDir, 'src/app.ts'), 'export const ok = 2;\n');
        await execGit(['add', 'src/app.ts'], { cwd: env.repoDir });
        await execGit(
          ['commit', '-m', 'feat: notify @bob see [doc](https://evil.test) ![pic](https://evil.test/b.png)'],
          { cwd: env.repoDir },
        );

        // 1. Default API & CLI omit prompts in BOTH Markdown and JSON
        const defaultReport = await generatePrBrief({ cwd: env.repoDir, base: 'main' });
        expect(defaultReport.promptIntents).toEqual([]);
        const defaultMd = formatPrBriefMarkdown(defaultReport);
        expect(defaultMd).not.toContain('Recorded Prompt Checkpoints');
        expect(defaultMd).not.toContain('Ping');

        // Commit subject @bob, link, and image MUST be neutralized with zero-width space after @
        expect(defaultMd).not.toContain('@bob');
        expect(defaultMd).not.toContain('&#64;bob');
        expect(defaultMd).toContain('@&#8203;bob');
        expect(defaultMd).not.toContain('[doc](https://evil.test)');
        expect(defaultMd).not.toContain('![pic](https://evil.test/b.png)');

        // 2. Opt-in includePrompts includes sanitized prompts
        const withPromptsReport = await generatePrBrief({
          cwd: env.repoDir,
          base: 'main',
          includePrompts: true,
        });
        expect(withPromptsReport.promptIntents).toHaveLength(1);
        const withPromptsMd = formatPrBriefMarkdown(withPromptsReport, { includePrompts: true });
        expect(withPromptsMd).toContain('Recorded Prompt Checkpoints');
        expect(withPromptsMd).not.toContain('@alice');
        expect(withPromptsMd).not.toContain('@org/team');
        expect(withPromptsMd).not.toContain('&#64;');
        expect(withPromptsMd).toContain('@&#8203;alice');
        expect(withPromptsMd).toContain('@&#8203;org/team');
        expect(withPromptsMd).not.toContain('[link](https://evil.test)');
        expect(withPromptsMd).not.toContain('![img](https://evil.test/a.png)');

        // 3. Compiled CLI flags: default (omitted), --prompts (included), --no-prompts (works & omitted), --json
        const cliEnv = {
          ...process.env,
          COLLIE_HOME: env.collieHome,
          COLLIE_USER_HOME: env.userHome,
        };
        const runBrief = (args: string[]) =>
          execFileSync(process.execPath, [CLI_DIST_ENTRY, 'pr-brief', '--base', 'main', ...args], {
            cwd: env.repoDir,
            encoding: 'utf8',
            env: cliEnv,
          });

        const cliDefaultJson = JSON.parse(runBrief(['--json'])) as { promptIntents: string[] };
        expect(cliDefaultJson.promptIntents).toEqual([]);

        const cliPromptsJson = JSON.parse(runBrief(['--prompts', '--json'])) as { promptIntents: string[] };
        expect(cliPromptsJson.promptIntents).toHaveLength(1);

        const cliNoPromptsJson = JSON.parse(runBrief(['--no-prompts', '--json'])) as { promptIntents: string[] };
        expect(cliNoPromptsJson.promptIntents).toEqual([]);

        expect(runBrief([])).not.toContain('Recorded Prompt Checkpoints');
        expect(runBrief(['--prompts'])).toContain('Recorded Prompt Checkpoints');
        expect(runBrief(['--no-prompts'])).not.toContain('Recorded Prompt Checkpoints');
      });
    } finally {
      env.cleanup();
    }
  });

  it('B-2: status prints key error line for FAIL (or last line fallback) and rewind note, but never checkOutput for PASS', async () => {
    const env = await createTempGitRepo({ 'src/app.ts': 'export const ok = 1;\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: 'echo "PASS_NOISE_SHOULD_NOT_APPEAR"',
          checkLabelOverride: 'check',
        });

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);
        try {
          // 1. Add failureNote on the PASS snapshot (as `rewind --note` does)
          db.updateFailureNote(initRes.initialSnapshotId, 'Reverted broken tax rounding');

          // 2. FAIL snapshot with explicit error line
          fs.writeFileSync(path.join(env.repoDir, 'src/app.ts'), 'export const ok = 2;\n');
          const { snapshot: failErr } = await captureSnapshot(paths, db, config, {
            triggerSource: 'turn_end',
            forceNew: true,
          });
          db.updateCheckResult(failErr.id, {
            testStatus: 'FAIL',
            checkCommand: 'tsc',
            checkLabel: 'tsc',
            checkDurationMs: 25,
            checkOutput: 'Running typecheck...\nsrc/app.ts(1,14): error TS1005: Expected semicolon\ndone',
          });

          // 3. FAIL snapshot with no error keyword -> must fall back to last non-empty line
          fs.writeFileSync(path.join(env.repoDir, 'src/app.ts'), 'export const ok = 3;\n');
          const { snapshot: failFallback } = await captureSnapshot(paths, db, config, {
            triggerSource: 'turn_end',
            forceNew: true,
          });
          db.updateCheckResult(failFallback.id, {
            testStatus: 'FAIL',
            checkCommand: 'custom',
            checkLabel: 'custom',
            checkDurationMs: 12,
            checkOutput: 'line one\nline two\nfinal diagnostic line\n\n',
          });
        } finally {
          db.close();
        }

        const out = execFileSync(process.execPath, [CLI_DIST_ENTRY, 'status'], {
          cwd: env.repoDir,
          encoding: 'utf8',
          env: {
            ...process.env,
            COLLIE_HOME: env.collieHome,
            COLLIE_USER_HOME: env.userHome,
          },
        });

        expect(out).toContain('error TS1005: Expected semicolon');
        expect(out).toContain('final diagnostic line');
        expect(out).toContain('Reverted broken tax rounding');
        expect(out).not.toContain('PASS_NOISE_SHOULD_NOT_APPEAR');
      });
    } finally {
      env.cleanup();
    }
  });

  it('B-3: temp git repos and bare remotes default to main regardless of user init.defaultBranch config', async () => {
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';

    let env: Awaited<ReturnType<typeof createTempGitRepo>> | null = null;
    try {
      env = await createTempGitRepo({ 'src/a.ts': 'export const a = 1;\n' }, { withBareRemote: true });
      const bareHead = (
        await execGit(['symbolic-ref', 'HEAD'], { cwd: env.bareRemoteDir! })
      ).stdout.trim();
      expect(bareHead).toBe('refs/heads/main');

      const cloneDir = path.join(env.baseDir, 'cloned');
      await execGit(['clone', env.bareRemoteDir!, cloneDir], { cwd: env.baseDir });
      const cloneBranch = (
        await execGit(['symbolic-ref', '--short', 'HEAD'], { cwd: cloneDir })
      ).stdout.trim();
      expect(cloneBranch).toBe('main');
      expect(fs.existsSync(path.join(cloneDir, 'src/a.ts'))).toBe(true);
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
      env?.cleanup();
    }
  });

  it('B-5: cli lazily imports MCP server only when running collie mcp', () => {
    const cliSrc = fs.readFileSync(path.resolve(THIS_DIR, '../cli.ts'), 'utf8');
    const cliDist = fs.readFileSync(path.resolve(THIS_DIR, '../../dist/cli.js'), 'utf8');

    expect(cliSrc).not.toMatch(/^\s*import\s+.*from\s+['"]\.\/mcp\/server\.js['"]/m);
    expect(cliDist).not.toMatch(/^\s*import\s+.*from\s+['"]\.\/mcp\/server\.js['"]/m);
    expect(cliDist).toMatch(/import\(['"]\.\/mcp\/server\.js['"]\)/);

    // `collie mcp --print-config` still works cleanly without starting the server
    const out = execFileSync(process.execPath, [CLI_DIST_ENTRY, 'mcp', '--print-config'], {
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out) as { mcpServers: { collie: { args: string[] } } };
    expect(parsed.mcpServers.collie.args).toContain('mcp');
  });

  it('strips ANSI VT control characters in extractKeyErrorLine before matching error lines', () => {
    const rawOutput = "\u001b[31merror\u001b[0m TS2322: Type 'string' is not assignable to type 'number'\ndone";
    const line = extractKeyErrorLine(rawOutput);
    expect(line).toBe("error TS2322: Type 'string' is not assignable to type 'number'");
    expect(line).not.toContain('\u001b');
  });
});
