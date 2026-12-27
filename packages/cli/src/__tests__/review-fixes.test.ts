import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { initRepository } from '../commands/init.js';
import { loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { execGit } from '../git/exec.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import { executeRewind, executeUndo, readRewindJournal } from '../git/rewind.js';
import { antigravityHookAdapter } from '../hooks/antigravity.js';
import { claudeHookAdapter } from '../hooks/claude.js';
import { codexHookAdapter } from '../hooks/codex.js';
import { copilotHookAdapter } from '../hooks/copilot.js';
import { grokBuildHookAdapter } from '../hooks/grok-build.js';
import { runShellCheck } from '../watcher/runner.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_ENTRY = path.resolve(THIS_DIR, '../../dist/index.js');

function runCli(
  args: string[],
  cwd: string,
  env: { collieHome: string; userHome: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI_DIST_ENTRY, ...args],
      {
        cwd,
        env: { ...process.env, COLLIE_HOME: env.collieHome, COLLIE_USER_HOME: env.userHome },
      },
      (err, stdout, stderr) => {
        const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

describe('Code Review Regression Suite', () => {
  it('refuses to overwrite malformed global editor config JSON across all 5 hook adapters', async () => {
    const env = await createTempGitRepo({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      const brokenJson = '{ // user JSONC comment or syntax error\n  "theme": "dark",\n';
      const adapters = [
        claudeHookAdapter,
        antigravityHookAdapter,
        codexHookAdapter,
        copilotHookAdapter,
        grokBuildHookAdapter,
      ];

      for (const adapter of adapters) {
        const cfgPath = adapter.getConfigPath(env.userHome);
        fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
        fs.writeFileSync(cfgPath, brokenJson, 'utf8');

        const res = adapter.install(env.userHome, 'collie');
        expect(res.installed).toBe(false);
        expect(res.error).toContain('Refusing to overwrite');
        // Exact original file bytes must be completely preserved!
        expect(fs.readFileSync(cfgPath, 'utf8')).toBe(brokenJson);
      }
    } finally {
      env.cleanup();
    }
  });

  it('crash recovery undo does NOT mark an earlier unrelated rewind history entry as undone', async () => {
    const env = await createTempGitRepo({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 1;\n',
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
          // 1. Perform one normal completed rewind -> recorded in rewind_history (undone=0)
          fs.writeFileSync(path.join(env.repoDir, 'src/a.ts'), 'export const a = 2;\n');
          const { rewindId: firstRewindId } = await executeRewind(paths, db, config, {
            targetSnapshotId: initRes.initialSnapshotId,
          });
          expect(db.getLatestUndoableRewind(paths.worktreeId)?.id).toBe(firstRewindId);

          // 2. Now simulate a mid-rewind crash on a second rewind -> journal exists, NO new history row
          fs.writeFileSync(path.join(env.repoDir, 'src/a.ts'), 'export const a = 3;\n');
          fs.writeFileSync(path.join(env.repoDir, 'src/b.ts'), 'export const b = 3;\n');
          await expect(
            executeRewind(paths, db, config, {
              targetSnapshotId: initRes.initialSnapshotId,
              onAfterFirstFileRestored: () => {
                throw new Error('CRASH_SIM');
              },
            }),
          ).rejects.toThrow('CRASH_SIM');

          // 3. Undo recovers the crashed rewind AND must keep firstRewindId undoable!
          await executeUndo(paths, db);
          expect(readRewindJournal(paths)).toBeNull();
          expect(db.getLatestUndoableRewind(paths.worktreeId)?.id).toBe(firstRewindId);
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('isolates crash-recovery journals per git worktree', async () => {
    const env = await createTempGitRepo({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 1;\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });

        const wtDir = path.join(env.baseDir, 'wt-second');
        await execGit(['worktree', 'add', '-b', 'wt-branch', wtDir], { cwd: env.repoDir });

        const mainPaths = (await findInitializedRepoPaths(env.repoDir))!;
        const wtPaths = (await findInitializedRepoPaths(wtDir))!;
        expect(mainPaths.journalPath).not.toBe(wtPaths.journalPath);

        const config = loadConfig(mainPaths);
        const db = CollieDb.open(mainPaths);
        try {
          // Simulate a crash in main worktree
          fs.writeFileSync(path.join(env.repoDir, 'src/a.ts'), 'export const a = 9;\n');
          fs.writeFileSync(path.join(env.repoDir, 'src/b.ts'), 'export const b = 9;\n');
          await expect(
            executeRewind(mainPaths, db, config, {
              targetSnapshotId: initRes.initialSnapshotId,
              onAfterFirstFileRestored: () => {
                throw new Error('MAIN_CRASH');
              },
            }),
          ).rejects.toThrow('MAIN_CRASH');

          // Linked worktree sees NO crash journal and refuses to undo main's crash!
          expect(readRewindJournal(mainPaths)).not.toBeNull();
          expect(readRewindJournal(wtPaths)).toBeNull();
          await expect(executeUndo(wtPaths, db)).rejects.toThrow('No previous rewind found to undo.');
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('terminates timed-out check process groups cleanly even when SIGTERM is ignored', async () => {
    const env = await createTempGitRepo({ 'a.txt': 'ok\n' });
    try {
      // Child intentionally ignores SIGTERM so SIGKILL fallback MUST fire
      const stubbornCmd = `node -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"`;
      const started = Date.now();
      const res = await runShellCheck(stubbornCmd, env.repoDir, 300);
      const elapsed = Date.now() - started;

      expect(res.timedOut).toBe(true);
      expect(elapsed).toBeLessThan(4_000);
    } finally {
      env.cleanup();
    }
  }, 10_000);

  it('validates CLI numeric & agent flags strictly and surfaces corrupted config.json clearly', async () => {
    const env = await createTempGitRepo({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      await withIsolatedCollieEnv(env, async () => {
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });

        const badTo = await runCli(['rewind', '--to', 'abc'], env.repoDir, env);
        expect(badTo.code).toBe(1);
        expect(badTo.stderr).toContain('Invalid --to');

        const badMax = await runCli(['prune', '--max', 'abc'], env.repoDir, env);
        expect(badMax.code).toBe(1);
        expect(badMax.stderr).toContain('Invalid --max');

        const badLimit = await runCli(['status', '-n', '-5'], env.repoDir, env);
        expect(badLimit.code).toBe(1);
        expect(badLimit.stderr).toContain('Invalid --limit');

        const badAgent = await runCli(['init', '--agents', 'unknown-bot'], env.repoDir, env);
        expect(badAgent.code).toBe(1);
        expect(badAgent.stderr).toContain('Unknown agent(s): unknown-bot');

        // Corrupted config.json throws descriptive error instead of raw SyntaxError
        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        fs.writeFileSync(paths.configPath, '{bad json', 'utf8');
        expect(() => loadConfig(paths)).toThrow('Invalid JSON in');
      });
    } finally {
      env.cleanup();
    }
  });

  it('reads delayed/concurrent hook stdin streams asynchronously without dropping payloads on EAGAIN', async () => {
    const env = await createTempGitRepo({ 'src/a.ts': 'export const a = 1;\n' });
    try {
      await withIsolatedCollieEnv(env, async () => {
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });

        // Spawn 3 concurrent hook processes and write stdin AFTER a brief delay to exercise non-blocking pipes
        const runDelayedHook = (idx: number) =>
          new Promise<string>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              [CLI_DIST_ENTRY, 'hook', 'claude', '--phase', 'pre_prompt'],
              {
                cwd: env.repoDir,
                env: {
                  ...process.env,
                  COLLIE_HOME: env.collieHome,
                  COLLIE_USER_HOME: env.userHome,
                },
                stdio: ['pipe', 'pipe', 'pipe'],
              },
            );
            let out = '';
            child.stdout.on('data', (c: Buffer) => {
              out += c.toString('utf8');
            });
            child.on('error', reject);
            child.on('close', (code) => {
              if (code !== 0) reject(new Error(`hook #${idx} exited ${code}`));
              else resolve(out.trim());
            });
            setTimeout(() => {
              child.stdin.end(
                JSON.stringify({
                  cwd: env.repoDir,
                  hook_event_name: 'UserPromptSubmit',
                  prompt: `delayed concurrent prompt #${idx}`,
                }),
              );
            }, 40 + idx * 20);
          });

        const outputs = await Promise.all([runDelayedHook(0), runDelayedHook(1), runDelayedHook(2)]);
        expect(outputs).toEqual(['{}', '{}', '{}']);

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const db = CollieDb.open(paths);
        try {
          const intents = db
            .listSnapshots(paths.worktreeId, { triggerSources: ['prompt'], limit: 10 })
            .map((s) => s.intentSummary);
          expect(intents).toContain('delayed concurrent prompt #0');
          expect(intents).toContain('delayed concurrent prompt #1');
          expect(intents).toContain('delayed concurrent prompt #2');
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('packs compiled dist/ for @collie-dev/shared and @collie-dev/cli without leaking src, tests, or sourcemaps', () => {
    const repoRoot = path.resolve(THIS_DIR, '../../../..');
    const packFiles = (workspace: string): string[] => {
      const raw = execFileSync(
        'npm',
        ['pack', '-w', workspace, '--dry-run', '--json', '--ignore-scripts'],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      const parsed = JSON.parse(raw) as Array<{ files: Array<{ path: string }> }>;
      return parsed[0]!.files.map((f) => f.path);
    };

    const sharedFiles = packFiles('@collie-dev/shared');
    expect(sharedFiles).toContain('dist/index.js');
    expect(sharedFiles).toContain('dist/index.d.ts');
    expect(sharedFiles.some((f) => f.startsWith('src/') || f.endsWith('.map') || f === 'tsconfig.json')).toBe(
      false,
    );

    const cliFiles = packFiles('@collie-dev/cli');
    expect(cliFiles).toContain('README.md');
    expect(cliFiles).toContain('LICENSE');
    expect(cliFiles).toContain('dist/index.js');
    expect(cliFiles).toContain('dist/cli.js');
    expect(cliFiles).toContain('dist/mcp/server.js');
    expect(cliFiles).toContain('dist/commands/pr-brief.js');
    expect(
      cliFiles.some(
        (f) =>
          f.startsWith('src/') ||
          f.includes('__tests__') ||
          f.endsWith('.map') ||
          f === 'tsconfig.json',
      ),
    ).toBe(false);
  });
});
