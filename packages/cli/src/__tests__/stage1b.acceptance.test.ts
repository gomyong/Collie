import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { initRepository, resolveDefaultCollieCommand } from '../commands/init.js';
import { saveManualCheckpoint } from '../commands/save.js';
import { getStatusReport } from '../commands/status.js';
import { inferCheckCommand, loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { execGit } from '../git/exec.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import {
  executeRewind,
  executeUndo,
  quarantineUntrackedFiles,
  readRewindJournal,
} from '../git/rewind.js';
import { captureSnapshot, pruneSnapshots } from '../git/store.js';
import { codexHookAdapter } from '../hooks/codex.js';
import { copilotHookAdapter } from '../hooks/copilot.js';
import { grokBuildHookAdapter } from '../hooks/grok-build.js';
import { handleHookInvocation } from '../hooks/handler.js';
import { runCheckForSnapshot } from '../watcher/runner.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(THIS_DIR, '../../../..');
const LOCAL_BIN_DIR = path.join(WORKSPACE_ROOT, 'node_modules', '.bin');
const CLI_DIST_ENTRY = path.join(WORKSPACE_ROOT, 'packages', 'cli', 'dist', 'index.js');

const FAST_JS_CHECK = `node -e "const fs=require('fs'),p=require('path');for(const f of fs.readdirSync('src')){const t=fs.readFileSync(p.join('src',f),'utf8');if(t.includes('BROKEN_SYNTAX')){console.error('Syntax error in src/'+f);process.exit(1);}}"`;

describe('Stage 1B — Agent Adapters, File-Level Protection, Accurate Checks & Survival Gates', () => {
  it('B-1b: Codex -> GitHub Copilot -> Grok Build (Cursor) hook adapters install idempotently and fail-open', async () => {
    const env = await createTempGitRepo({ 'src/a.ts': 'export const a = 1;\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        // Pre-populate existing user hooks to verify non-destructive merge
        fs.mkdirSync(path.join(env.userHome, '.codex'), { recursive: true });
        fs.writeFileSync(
          path.join(env.userHome, '.codex', 'hooks.json'),
          JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo user-codex' }] }] } }),
        );
        fs.mkdirSync(path.join(env.userHome, '.copilot'), { recursive: true });
        fs.mkdirSync(path.join(env.userHome, '.cursor'), { recursive: true });
        fs.writeFileSync(
          path.join(env.userHome, '.cursor', 'hooks.json'),
          JSON.stringify({ version: 1, hooks: { beforeSubmitPrompt: [{ command: 'echo user-cursor' }] } }),
        );

        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          agents: ['codex', 'copilot', 'grok-build'],
          checkCommandOverride: FAST_JS_CHECK,
          checkLabelOverride: 'fast-check',
        });

        expect(codexHookAdapter.isInstalled(env.userHome)).toBe(true);
        expect(copilotHookAdapter.isInstalled(env.userHome)).toBe(true);
        expect(grokBuildHookAdapter.isInstalled(env.userHome)).toBe(true);

        // Codex must include Trust Model notice
        const codexInstall = initRes.hookResults.find((r) => r.agent === 'codex')!;
        expect(codexInstall.notice).toContain('/hooks');

        // Existing user hooks must be preserved
        const codexJson = fs.readFileSync(codexHookAdapter.getConfigPath(env.userHome), 'utf8');
        expect(codexJson).toContain('echo user-codex');
        const cursorJson = fs.readFileSync(grokBuildHookAdapter.getConfigPath(env.userHome), 'utf8');
        expect(cursorJson).toContain('echo user-cursor');

        // Re-running install with the same command must be idempotent
        const secondInstall = grokBuildHookAdapter.install(env.userHome, resolveDefaultCollieCommand());
        expect(secondInstall.alreadyInstalled).toBe(true);

        // Trigger all 3 adapters' pre-prompt hooks
        const codexRes = await handleHookInvocation({
          adapterName: 'codex',
          phaseHint: 'pre_prompt',
          rawStdin: JSON.stringify({ cwd: env.repoDir, hook_event_name: 'UserPromptSubmit', prompt: 'Codex task' }),
        });
        expect(codexRes.stdout).toBe('{}');
        expect(codexRes.capturedSnapshotIds).toHaveLength(1);

        const copilotRes = await handleHookInvocation({
          adapterName: 'copilot',
          phaseHint: 'pre_prompt',
          rawStdin: JSON.stringify({ cwd: env.repoDir, hook_event_name: 'userPromptSubmitted', prompt: 'Copilot task' }),
        });
        expect(copilotRes.stdout).toBe('{}');
        expect(copilotRes.capturedSnapshotIds).toHaveLength(1);

        const grokRes = await handleHookInvocation({
          adapterName: 'grok-build',
          phaseHint: 'pre_prompt',
          rawStdin: JSON.stringify({
            workspace_roots: [env.repoDir],
            hook_event_name: 'beforeSubmitPrompt',
            prompt: 'Grok Build task',
            conversation_id: 'gb-1',
          }),
        });
        expect(grokRes.stdout).toBe('{"continue":true}');
        expect(grokRes.capturedSnapshotIds).toHaveLength(1);

        // Grok Build malformed JSON MUST still fail-open with {"continue":true}!
        const grokBad = await handleHookInvocation({
          adapterName: 'grok-build',
          phaseHint: 'pre_prompt',
          rawStdin: '{{{broken',
        });
        expect(grokBad.stdout).toBe('{"continue":true}');
      });
    } finally {
      env.cleanup();
    }
  });

  it('AC-2: Teammate git pull -> restores my-file.ts while protecting shared.ts & teammate.ts with zero commits', async () => {
    const env = await createTempGitRepo(
      {
        'src/my-file.ts': 'export const mine = 1;\n',
        'src/shared.ts': 'export const shared = "v1";\n',
      },
      { withBareRemote: true },
    );

    try {
      await withIsolatedCollieEnv(env, async () => {
        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: FAST_JS_CHECK,
          checkLabelOverride: 'fast-check',
        });

        // Teammate clones bare remote, modifies shared.ts & adds teammate.ts, and pushes
        const mateDir = path.join(env.baseDir, 'teammate');
        await execGit(['clone', env.bareRemoteDir!, mateDir], { cwd: env.baseDir });
        await execGit(['config', 'user.email', 'mate@example.com'], { cwd: mateDir });
        await execGit(['config', 'user.name', 'Teammate'], { cwd: mateDir });
        fs.writeFileSync(path.join(mateDir, 'src/shared.ts'), 'export const shared = "teammate-v2";\n');
        fs.writeFileSync(path.join(mateDir, 'src/teammate.ts'), 'export const fromMate = true;\n');
        await execGit(['add', '-A'], { cwd: mateDir });
        await execGit(['commit', '-m', 'feat: teammate update'], { cwd: mateDir });
        await execGit(['push', 'origin', 'main'], { cwd: mateDir });

        // Working repo pulls teammate commit, then AI breaks my-file.ts
        await execGit(['pull', 'origin', 'main'], { cwd: env.repoDir });
        fs.writeFileSync(path.join(env.repoDir, 'src/my-file.ts'), 'export const mine = BROKEN_SYNTAX;\n');
        const commitsBefore = (await execGit(['rev-list', '--count', 'HEAD'], { cwd: env.repoDir })).stdout.trim();

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);
        try {
          const { result } = await executeRewind(paths, db, config, {
            targetSnapshotId: initRes.initialSnapshotId,
          });

          // My file restored, teammate files completely protected, zero commits created!
          expect(result.restoredFiles).toEqual(['src/my-file.ts']);
          expect(result.skippedCommittedFiles.map((f) => f.path)).toEqual(['src/shared.ts']);
          expect(result.skippedCommittedFiles[0]!.commitAuthor).toBe('Teammate');
          expect(fs.readFileSync(path.join(env.repoDir, 'src/my-file.ts'), 'utf8')).toContain('mine = 1');
          expect(fs.readFileSync(path.join(env.repoDir, 'src/shared.ts'), 'utf8')).toContain('teammate-v2');
          expect(fs.existsSync(path.join(env.repoDir, 'src/teammate.ts'))).toBe(true);
          expect(result.recheckStatus).toBe('PASS');

          const commitsAfter = (await execGit(['rev-list', '--count', 'HEAD'], { cwd: env.repoDir })).stdout.trim();
          expect(commitsAfter).toBe(commitsBefore);
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('AC-4: Outcome-based check accuracy across Vite, Vite trap script, TS 5.5 style, composite monorepo, and testless Python', async () => {
    const prevPath = process.env.PATH ?? '';
    process.env.PATH = `${LOCAL_BIN_DIR}${path.delimiter}${prevPath}`;

    try {
      // Helper to test clean -> PASS and broken -> FAIL using real `tsc`
      const verifyTsFixture = async (
        files: Record<string, string>,
        brokenFile: string,
        brokenContent: string,
        extraAssert?: (repoDir: string, inferredCmd: string | null) => void,
      ) => {
        const env = await createTempGitRepo(files);
        try {
          await withIsolatedCollieEnv(env, async () => {
            const inferred = inferCheckCommand(env.repoDir);
            expect(inferred.checkCommand).not.toBeNull();
            // Never rely on TS 5.6+ `-b --noEmit`
            expect(inferred.checkCommand).not.toContain('tsc -b');
            extraAssert?.(env.repoDir, inferred.checkCommand);

            // Replace `npx tsc` with direct `tsc` from local PATH for offline sandbox speed
            const localCmd = inferred.checkCommand!.replace(/\bnpx\s+tsc\b/g, 'tsc');
            const initRes = await initRepository({
              cwd: env.repoDir,
              homeDir: env.userHome,
              installHooks: false,
              checkCommandOverride: localCmd,
              checkLabelOverride: 'tsc',
            });
            expect(initRes.baselineStatus).toBe('PASS');

            // Inject real TS syntax/type error -> MUST FAIL
            fs.writeFileSync(path.join(env.repoDir, brokenFile), brokenContent, 'utf8');
            const { checkResult } = await saveManualCheckpoint(env.repoDir, {
              label: 'broken ts',
              runCheck: true,
            });
            expect(checkResult?.testStatus).toBe('FAIL');

            // Verify zero .tsbuildinfo pollution in composite repos
            const allFiles = fs.readdirSync(env.repoDir, { recursive: true }).map(String);
            expect(allFiles.some((f) => f.endsWith('.tsbuildinfo'))).toBe(false);
          });
        } finally {
          env.cleanup();
        }
      };

      // 1. Vite React+TS (files: [] + references)
      await verifyTsFixture(
        {
          'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './tsconfig.app.json' }] }),
          'tsconfig.app.json': JSON.stringify({
            compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true, skipLibCheck: true },
            include: ['src'],
          }),
          'src/App.ts': 'export const num: number = 42;\n',
        },
        'src/App.ts',
        'export const num: number = "not a number";\n',
      );

      // 2. Vite React+TS with trap `"typecheck": "tsc --noEmit"` script
      await verifyTsFixture(
        {
          'package.json': JSON.stringify({ name: 'vite-trap', scripts: { typecheck: 'tsc --noEmit' } }),
          'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './tsconfig.app.json' }] }),
          'tsconfig.app.json': JSON.stringify({
            compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true, skipLibCheck: true },
            include: ['src'],
          }),
          'src/App.ts': 'export const ok: boolean = true;\n',
        },
        'src/App.ts',
        'export const ok: boolean = 12345;\n',
        (_dir, cmd) => {
          expect(cmd).toContain('-p tsconfig.app.json');
        },
      );

      // 3 & 4. Composite monorepo (works on TS <=5.5 & 5.6+, zero .tsbuildinfo)
      await verifyTsFixture(
        {
          'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './packages/a' }] }),
          'packages/a/tsconfig.json': JSON.stringify({
            compilerOptions: { composite: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, skipLibCheck: true },
            include: ['src'],
          }),
          'packages/a/src/index.ts': 'export function greet(name: string): string { return name; }\n',
        },
        'packages/a/src/index.ts',
        'export function greet(name: string): number { return name; }\n',
      );

      // 5. Python project with zero tests -> infers null ("검증 없음") & pytest exit 5 -> UNVERIFIED
      const pyEnv = await createTempGitRepo({
        'pyproject.toml': '[project]\nname = "demo"\nversion = "0.1.0"\n',
        'main.py': 'print("hello")\n',
      });
      try {
        await withIsolatedCollieEnv(pyEnv, async () => {
          const inferred = inferCheckCommand(pyEnv.repoDir);
          expect(inferred.checkCommand).toBeNull();

          const initRes = await initRepository({
            cwd: pyEnv.repoDir,
            homeDir: pyEnv.userHome,
            installHooks: false,
            checkCommandOverride: 'node -e "process.exit(5)" # pytest exit 5 sim',
            checkLabelOverride: 'pytest',
            runBaselineCheck: false,
          });
          const paths = (await findInitializedRepoPaths(pyEnv.repoDir))!;
          const db = CollieDb.open(paths);
          try {
            const res = await runCheckForSnapshot(paths, db, loadConfig(paths), initRes.initialSnapshotId);
            expect(res.testStatus).toBe('UNVERIFIED');
          } finally {
            db.close();
          }
        });
      } finally {
        pyEnv.cleanup();
      }
    } finally {
      process.env.PATH = prevPath;
    }
  }, 30_000);

  it('A-4, A-5, A-6: One-command undo (including quarantined files), AI direct commit explicit restore, and stale staged warning', async () => {
    const env = await createTempGitRepo({
      'src/app.ts': 'export const v = 1;\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: FAST_JS_CHECK,
          checkLabelOverride: 'fast-check',
        });

        // A-6: AI breaks src/app.ts AND stages it (`git add`) + creates breaking untracked file
        fs.writeFileSync(path.join(env.repoDir, 'src/app.ts'), 'export const v = BROKEN_SYNTAX;\n');
        await execGit(['add', 'src/app.ts'], { cwd: env.repoDir });
        fs.writeFileSync(path.join(env.repoDir, 'src/extra.ts'), 'export const bad = BROKEN_SYNTAX;\n');

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);
        try {
          const { result, rewindId } = await executeRewind(paths, db, config, {
            targetSnapshotId: initRes.initialSnapshotId,
          });
          expect(result.staleStagedFiles).toEqual(['src/app.ts']);
          expect(fs.readFileSync(path.join(env.repoDir, 'src/app.ts'), 'utf8')).toContain('v = 1');

          await quarantineUntrackedFiles(paths, db, config, rewindId, ['src/extra.ts']);
          expect(fs.existsSync(path.join(env.repoDir, 'src/extra.ts'))).toBe(false);

          // A-4: `collie undo` restores pre-rewind working tree AND brings back quarantined src/extra.ts!
          const undone = await executeUndo(paths, db);
          expect(undone.restoredQuarantinedFiles).toEqual(['src/extra.ts']);
          expect(fs.existsSync(path.join(env.repoDir, 'src/extra.ts'))).toBe(true);
          expect(fs.readFileSync(path.join(env.repoDir, 'src/app.ts'), 'utf8')).toContain('BROKEN_SYNTAX');

          // A-5: AI directly commits broken src/app.ts
          fs.rmSync(path.join(env.repoDir, 'src/extra.ts'));
          await execGit(['add', 'src/app.ts'], { cwd: env.repoDir });
          await execGit(['commit', '-m', 'ai: broke app directly'], { cwd: env.repoDir });
          const commitsBefore = (await execGit(['rev-list', '--count', 'HEAD'], { cwd: env.repoDir })).stdout.trim();

          // Default rewind skips committed file & reports the AI commit
          const { result: skipRes } = await executeRewind(paths, db, config, {
            targetSnapshotId: initRes.initialSnapshotId,
          });
          expect(skipRes.skippedCommittedFiles.map((f) => f.path)).toEqual(['src/app.ts']);
          expect(skipRes.skippedCommittedFiles[0]!.commitSubject).toBe('ai: broke app directly');

          // Explicit confirmation (`includeCommitted: true`) restores working-tree content only (0 commits!)
          const { result: forceRes } = await executeRewind(paths, db, config, {
            targetSnapshotId: initRes.initialSnapshotId,
            includeCommitted: true,
          });
          expect(forceRes.restoredFiles).toEqual(['src/app.ts']);
          expect(fs.readFileSync(path.join(env.repoDir, 'src/app.ts'), 'utf8')).toContain('v = 1');
          const commitsAfter = (await execGit(['rev-list', '--count', 'HEAD'], { cwd: env.repoDir })).stdout.trim();
          expect(commitsAfter).toBe(commitsBefore);
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('B-2, B-3, B-4: Fresh subprocess hook after restart, zero-setup linked worktree, and status health banner', async () => {
    const env = await createTempGitRepo({ 'src/a.ts': 'export const a = 1;\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });

        // B-4: No hooks installed + uncaptured edit -> healthLine warns on first line!
        fs.writeFileSync(path.join(env.repoDir, 'src/a.ts'), 'export const a = 2;\n');
        const statusBefore = await getStatusReport(env.repoDir, { homeDir: env.userHome });
        expect(statusBefore.healthLine).toContain('No agent hooks active');
        expect(statusBefore.healthLine).toContain('Uncaptured local edits');

        // B-2: Real fresh Node subprocess (`node dist/index.js hook claude --phase pre_prompt`)
        const childRes = await new Promise<{ stdout: string; code: number }>((resolve, reject) => {
          const proc = execFile(
            process.execPath,
            [CLI_DIST_ENTRY, 'hook', 'claude', '--phase', 'pre_prompt'],
            {
              cwd: env.repoDir,
              env: { ...process.env, COLLIE_HOME: env.collieHome, COLLIE_USER_HOME: env.userHome },
            },
            (err, stdout) => {
              if (err && typeof err.code === 'number') {
                resolve({ stdout, code: err.code });
              } else if (err) {
                reject(err);
              } else {
                resolve({ stdout, code: 0 });
              }
            },
          );
          proc.stdin?.end(
            JSON.stringify({ cwd: env.repoDir, hook_event_name: 'UserPromptSubmit', prompt: 'Fresh process prompt' }),
          );
        });
        expect(childRes.code).toBe(0);
        expect(childRes.stdout.trim()).toBe('{}');

        // B-3: Brand-new git worktree works WITHOUT running `collie init` again!
        const wtDir = path.join(env.baseDir, 'wt-feature');
        await execGit(['worktree', 'add', '-b', 'feature', wtDir], { cwd: env.repoDir });
        fs.writeFileSync(path.join(wtDir, 'src/a.ts'), 'export const a = 99;\n');

        const wtHook = await handleHookInvocation({
          adapterName: 'claude',
          phaseHint: 'pre_prompt',
          rawStdin: JSON.stringify({ cwd: wtDir, hook_event_name: 'UserPromptSubmit', prompt: 'Worktree prompt' }),
        });
        expect(wtHook.capturedSnapshotIds).toHaveLength(1);
        expect((await execGit(['status', '--porcelain'], { cwd: wtDir })).stdout.trim()).toBe('M src/a.ts');
      });
    } finally {
      env.cleanup();
    }
  });

  it('C-1, C-2, C-3, C-4, C-5: Clean/move/gc survival, npm pack 0 files, real prune disk shrinkage, CRLF/filter/tracked-ignored/secrets, and crash journal', async () => {
    const env = await createTempGitRepo(
      {
        'package.json': JSON.stringify({ name: 'collie-pack-test', version: '1.0.0' }),
        'src/app.ts': 'export const ok = 1;\n',
        'src/other.ts': 'export const other = 1;\n',
        'win.crlf': 'line1\r\nline2\r\n',
        '.gitattributes': '*.crlf text eol=crlf\n*.filtered filter=rot13demo\n',
        'data.filtered': 'secret-plain-content\n',
        'forced.cfg': 'tracked_ignored=v1\n',
        '.gitignore': 'forced.cfg\n',
      },
      { withBareRemote: true },
    );

    try {
      await withIsolatedCollieEnv(env, async () => {
        // Configure custom clean/smudge filter driver in main repo `.git/config` (emulating LFS/filter)
        await execGit(['config', 'filter.rot13demo.clean', "tr 'A-Za-z' 'N-ZA-Mn-za-m'"], { cwd: env.repoDir });
        await execGit(['config', 'filter.rot13demo.smudge', "tr 'A-Za-z' 'N-ZA-Mn-za-m'"], { cwd: env.repoDir });
        // Force-add forced.cfg so it is genuinely tracked-but-ignored, and re-add filtered file
        fs.writeFileSync(path.join(env.repoDir, 'data.filtered'), 'hello-filtered-world\n', 'utf8');
        await execGit(['add', '-f', 'forced.cfg'], { cwd: env.repoDir });
        await execGit(['add', 'data.filtered'], { cwd: env.repoDir });
        await execGit(['commit', '-m', 'add filtered and tracked-ignored files'], { cwd: env.repoDir });

        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });

        // C-4: Secret untracked files must be excluded; tracked-but-ignored must be captured; CRLF & filter preserved
        fs.writeFileSync(path.join(env.repoDir, '.env.local'), 'SECRET=12345\n');
        fs.writeFileSync(path.join(env.repoDir, 'private.pem'), 'PRIVATE KEY\n');
        fs.writeFileSync(path.join(env.repoDir, 'forced.cfg'), 'tracked_ignored=v2\n');
        fs.writeFileSync(path.join(env.repoDir, 'win.crlf'), 'alpha\r\nbeta\r\n');
        fs.writeFileSync(path.join(env.repoDir, 'data.filtered'), 'restored-smudge-value\n');

        const { snapshot: snapGood } = await saveManualCheckpoint(env.repoDir, {
          label: 'good crlf + filter + tracked-ignored',
          runCheck: false,
        });

        // C-2: `npm pack --dry-run` must contain ZERO Collie files!
        const packOut = await execFileAsync('npm', ['pack', '--dry-run'], {
          cwd: env.repoDir,
          encoding: 'utf8',
        });
        const packCombined = `${packOut.stdout}\n${packOut.stderr}`;
        expect(packCombined).not.toContain('.collie');
        expect(packCombined).not.toContain('store.git');
        expect(packCombined).not.toContain('state.db');
        expect(packCombined).not.toContain('collie-id');

        // C-1: Run `git clean -fdx`, move/rename the repo folder, and run `git gc --prune=now`!
        await execGit(['clean', '-fdx'], { cwd: env.repoDir });
        const movedDir = path.join(env.baseDir, 'repo-moved-elsewhere');
        fs.renameSync(env.repoDir, movedDir);
        await execGit(['gc', '--prune=now'], { cwd: movedDir });

        // Corrupt files in moved repo and rewind to snapGood -> MUST survive and restore CRLF/filter/tracked-ignored!
        fs.writeFileSync(path.join(movedDir, 'forced.cfg'), 'corrupted\n');
        fs.writeFileSync(path.join(movedDir, 'win.crlf'), 'unix-only\n');
        fs.writeFileSync(path.join(movedDir, 'data.filtered'), 'corrupted-filter\n');

        const movedPaths = (await findInitializedRepoPaths(movedDir))!;
        expect(movedPaths).not.toBeNull();
        const config = loadConfig(movedPaths);
        const db = CollieDb.open(movedPaths);
        try {
          // Verify secrets were NEVER captured in snapGood
          const snapFiles = (
            await execGit(['ls-tree', '-r', '--name-only', snapGood.commitHash], {
              cwd: movedDir,
              env: { GIT_DIR: movedPaths.storeGitDir },
            })
          ).stdout;
          expect(snapFiles).not.toContain('.env.local');
          expect(snapFiles).not.toContain('private.pem');
          expect(snapFiles).toContain('forced.cfg');

          await executeRewind(movedPaths, db, config, { targetSnapshotId: snapGood.id });
          expect(fs.readFileSync(path.join(movedDir, 'forced.cfg'), 'utf8')).toBe('tracked_ignored=v2\n');
          expect(fs.readFileSync(path.join(movedDir, 'win.crlf'), 'utf8')).toBe('alpha\r\nbeta\r\n');
          expect(fs.readFileSync(path.join(movedDir, 'data.filtered'), 'utf8')).toBe('restored-smudge-value\n');

          // C-5: Simulate mid-rewind crash -> journal remains -> executeUndo rolls back cleanly!
          fs.writeFileSync(path.join(movedDir, 'src/app.ts'), 'export const ok = 999;\n');
          fs.writeFileSync(path.join(movedDir, 'src/other.ts'), 'export const other = 999;\n');
          await expect(
            executeRewind(movedPaths, db, config, {
              targetSnapshotId: initRes.initialSnapshotId,
              onAfterFirstFileRestored: () => {
                throw new Error('SIMULATED_SIGKILL');
              },
            }),
          ).rejects.toThrow('SIMULATED_SIGKILL');

          expect(readRewindJournal(movedPaths)).not.toBeNull();
          await executeUndo(movedPaths, db);
          expect(readRewindJournal(movedPaths)).toBeNull();
          expect(fs.readFileSync(path.join(movedDir, 'src/app.ts'), 'utf8')).toBe('export const ok = 999;\n');
          expect(fs.readFileSync(path.join(movedDir, 'src/other.ts'), 'utf8')).toBe('export const other = 999;\n');

          // C-3: Capture 6 snapshots with distinct incompressible ~256KB random files -> prune shrinks disk AND keeps pre_rewind!
          for (let i = 0; i < 6; i += 1) {
            fs.writeFileSync(path.join(movedDir, 'blob.bin'), crypto.randomBytes(256 * 1024));
            await captureSnapshot(movedPaths, db, config, {
              triggerSource: 'manual',
              intentSummary: `big blob #${i}`,
              forceNew: true,
            });
          }

          const preRewindBefore = db
            .listAllSnapshotsForPrune(movedPaths.worktreeId)
            .filter((s) => s.triggerSource === 'pre_rewind');
          expect(preRewindBefore.length).toBeGreaterThan(0);

          const pruneRes = await pruneSnapshots(movedPaths, db, config, { maxSnapshots: 1 });
          expect(pruneRes.deletedCount).toBeGreaterThanOrEqual(4);
          expect(pruneRes.bytesAfter).toBeLessThan(pruneRes.bytesBefore);

          // All pre_rewind snapshots must remain protected!
          const preRewindAfter = db
            .listAllSnapshotsForPrune(movedPaths.worktreeId)
            .filter((s) => s.triggerSource === 'pre_rewind');
          expect(preRewindAfter.length).toBe(preRewindBefore.length);

          // Main repo `git log --all` & `git push --mirror` stay 100% clean
          const mainLog = (await execGit(['log', '--all', '--oneline'], { cwd: movedDir })).stdout.trim().split('\n');
          expect(mainLog.length).toBe(2); // initial + add filtered file
          await execGit(['push', '--mirror', 'origin'], { cwd: movedDir });
          const remoteRefs = (
            await execGit(['for-each-ref', '--format=%(refname)'], { cwd: env.bareRemoteDir! })
          ).stdout.trim().split('\n');
          expect(remoteRefs).toContain('refs/heads/main');
          expect(remoteRefs.some((r) => r.toLowerCase().includes('collie'))).toBe(false);
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  }, 30_000);
});
