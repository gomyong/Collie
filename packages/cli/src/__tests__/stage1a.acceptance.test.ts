import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { initRepository } from '../commands/init.js';
import { listRewindTimeline } from '../commands/rewind.js';
import { saveManualCheckpoint } from '../commands/save.js';
import { formatSnapshotTimelineLine } from '../commands/status.js';
import { loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { execGit } from '../git/exec.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import {
  executeRewind,
  identifySuspectUntrackedFiles,
  quarantineUntrackedFiles,
} from '../git/rewind.js';
import { handleHookInvocation } from '../hooks/handler.js';
import { antigravityHookAdapter } from '../hooks/antigravity.js';
import { claudeHookAdapter } from '../hooks/claude.js';
import { runCheckForSnapshot } from '../watcher/runner.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

// Fast deterministic Node check command: fails if any .js/.ts file in src/ contains "BROKEN_SYNTAX"
const FAST_JS_CHECK = `node -e "const fs=require('fs'),p=require('path');for(const f of fs.readdirSync('src')){const t=fs.readFileSync(p.join('src',f),'utf8');if(t.includes('BROKEN_SYNTAX')){console.error('Syntax error in src/'+f);process.exit(1);}}"`;

describe('Stage 1A — Core Usability Gates (B-1, A-1, A-2, A-3)', () => {
  it('B-1: Claude Code & Antigravity global hooks capture pre-prompt snapshots & post-turn checks without collie watch', async () => {
    const env = await createTempGitRepo({
      'src/app.ts': 'export const add = (a: number, b: number) => a + b;\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        // Pre-create both ~/.claude and ~/.gemini/antigravity so auto-detect finds both Tier 1 agents
        fs.mkdirSync(path.join(env.userHome, '.claude'), { recursive: true });
        fs.mkdirSync(path.join(env.userHome, '.gemini', 'antigravity'), { recursive: true });

        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          checkCommandOverride: FAST_JS_CHECK,
          checkLabelOverride: 'fast-check',
        });

        expect(initRes.baselineStatus).toBe('PASS');
        expect(claudeHookAdapter.isInstalled(env.userHome)).toBe(true);
        expect(antigravityHookAdapter.isInstalled(env.userHome)).toBe(true);

        // 1. Claude Code UserPromptSubmit hook
        const claudePromptRes = await handleHookInvocation({
          adapterName: 'claude',
          phaseHint: 'pre_prompt',
          rawStdin: JSON.stringify({
            session_id: 'claude-sess-1',
            cwd: env.repoDir,
            hook_event_name: 'UserPromptSubmit',
            prompt: 'Refactor checkout tax calculation\nKeep rounding deterministic.',
          }),
        });
        expect(claudePromptRes.stdout).toBe('{}');
        expect(claudePromptRes.capturedSnapshotIds).toHaveLength(1);

        // Simulate AI editing the file and finishing turn -> Claude Stop hook
        fs.writeFileSync(
          path.join(env.repoDir, 'src/app.ts'),
          'export const add = (a: number, b: number) => a + b + 0;\n',
        );
        const claudeStopRes = await handleHookInvocation({
          adapterName: 'claude',
          phaseHint: 'post_turn',
          syncVerify: true,
          rawStdin: JSON.stringify({
            session_id: 'claude-sess-1',
            cwd: env.repoDir,
            hook_event_name: 'Stop',
          }),
        });
        expect(claudeStopRes.stdout).toBe('{}');
        expect(claudeStopRes.capturedSnapshotIds).toHaveLength(1);

        // 2. Antigravity PreInvocation fires 3 times during ONE user turn -> must deduplicate to 1 snapshot!
        const agPayload = JSON.stringify({
          conversationId: 'ag-conv-42',
          workspacePaths: [env.repoDir],
          lastUserInput: 'Add coupon validation helper',
          invocationNum: 1,
        });
        const ag1 = await handleHookInvocation({
          adapterName: 'antigravity',
          phaseHint: 'pre_prompt',
          rawStdin: agPayload,
        });
        const ag2 = await handleHookInvocation({
          adapterName: 'antigravity',
          phaseHint: 'pre_prompt',
          rawStdin: JSON.stringify({
            conversationId: 'ag-conv-42',
            workspacePaths: [env.repoDir],
            lastUserInput: 'Add coupon validation helper',
            invocationNum: 2,
          }),
        });
        expect(ag1.stdout).toBe('{}');
        expect(ag2.stdout).toBe('{}');
        expect(ag1.capturedSnapshotIds[0]).toBe(ag2.capturedSnapshotIds[0]);

        // Antigravity Stop hook must emit {"decision":"allow"} and verify post-turn state
        fs.writeFileSync(
          path.join(env.repoDir, 'src/app.ts'),
          'export const add = BROKEN_SYNTAX;\n',
        );
        const agStop = await handleHookInvocation({
          adapterName: 'antigravity',
          phaseHint: 'post_turn',
          syncVerify: true,
          rawStdin: JSON.stringify({
            conversationId: 'ag-conv-42',
            workspacePaths: [env.repoDir],
            lastUserInput: 'Add coupon validation helper',
            terminationReason: 'NO_TOOL_CALL',
            fullyIdle: true,
          }),
        });
        expect(agStop.stdout).toBe('{"decision":"allow"}');

        // 3. Uninitialized directory must be skipped cleanly (<10ms fail-open)
        const uninitDir = path.join(env.baseDir, 'not-initialized');
        fs.mkdirSync(uninitDir, { recursive: true });
        const uninitRes = await handleHookInvocation({
          adapterName: 'claude',
          phaseHint: 'pre_prompt',
          rawStdin: JSON.stringify({ cwd: uninitDir, prompt: 'hello' }),
        });
        expect(uninitRes.stdout).toBe('{}');
        expect(uninitRes.skippedUnregistered).toBe(1);
        expect(uninitRes.capturedSnapshotIds).toHaveLength(0);

        // 4. Malformed stdin JSON must fail-open
        const badRes = await handleHookInvocation({
          adapterName: 'antigravity',
          phaseHint: 'post_turn',
          rawStdin: '{not valid json',
        });
        expect(badRes.stdout).toBe('{"decision":"allow"}');

        // Verify recorded snapshots in DB
        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const db = CollieDb.open(paths);
        try {
          const all = db.listSnapshots(paths.worktreeId, { limit: 20 });
          const promptSnaps = all.filter((s) => s.triggerSource === 'prompt');
          expect(promptSnaps.map((s) => s.intentSummary)).toEqual([
            'Add coupon validation helper',
            'Refactor checkout tax calculation',
          ]);

          const claudeStopSnap = db.getSnapshotById(claudeStopRes.capturedSnapshotIds[0]!)!;
          expect(claudeStopSnap.testStatus).toBe('PASS');

          const agStopSnap = db.getSnapshotById(agStop.capturedSnapshotIds[0]!)!;
          expect(agStopSnap.testStatus).toBe('FAIL');

          // 5. Before/After treeHash mutation guard -> mutating file during check marks STALE, never PASS!
          fs.writeFileSync(
            path.join(env.repoDir, 'src/app.ts'),
            'export const add = (a: number, b: number) => a + b;\n',
          );
          const { snapshot: mutSnap } = await saveManualCheckpoint(env.repoDir, {
            label: 'before mid-check edit',
            runCheck: false,
          });
          const mutatingCheckConfig = {
            ...loadConfig(paths),
            checkCommand: `node -e "require('fs').writeFileSync('src/app.ts', 'export const mutated = 1;\\n')"`,
            checkLabel: 'mutator',
          };
          const staleRes = await runCheckForSnapshot(paths, db, mutatingCheckConfig, mutSnap.id);
          expect(staleRes.mutatedDuringCheck).toBe(true);
          expect(staleRes.testStatus).toBe('STALE');
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('A-1: PASS -> git commit -> break -> single rewind restores cleanly with zero new commits', async () => {
    const env = await createTempGitRepo(
      { 'src/calc.ts': 'export const total = (a: number, b: number) => a + b;\n' },
      { withBareRemote: true },
    );

    try {
      await withIsolatedCollieEnv(env, async () => {
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: FAST_JS_CHECK,
          checkLabelOverride: 'fast-check',
        });

        // Edit file to good v2 -> capture PASS snapshot
        fs.writeFileSync(
          path.join(env.repoDir, 'src/calc.ts'),
          'export const total = (a: number, b: number) => a + b + 10;\n',
        );
        const { snapshot: passSnap, checkResult } = await saveManualCheckpoint(env.repoDir, {
          label: 'Add shipping fee',
          runCheck: true,
        });
        expect(checkResult?.testStatus).toBe('PASS');

        // Commit the exact PASS state (HEAD now moves past passSnap.headCommit!)
        await execGit(['add', 'src/calc.ts'], { cwd: env.repoDir });
        await execGit(['commit', '-m', 'feat: add shipping fee'], { cwd: env.repoDir });
        const commitsBefore = (await execGit(['rev-list', '--count', 'HEAD'], { cwd: env.repoDir })).stdout.trim();

        // AI now breaks src/calc.ts in working tree
        fs.writeFileSync(path.join(env.repoDir, 'src/calc.ts'), 'export const total = BROKEN_SYNTAX;\n');

        // Single rewind to passSnap MUST succeed (target(F) === HEAD(F)), create 0 commits, and pass recheck!
        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);
        try {
          const { result } = await executeRewind(paths, db, config, {
            targetSnapshotId: passSnap.id,
          });
          expect(result.restoredFiles).toEqual(['src/calc.ts']);
          expect(result.skippedCommittedFiles).toEqual([]);
          expect(result.recheckStatus).toBe('PASS');

          const restored = fs.readFileSync(path.join(env.repoDir, 'src/calc.ts'), 'utf8');
          expect(restored).toContain('a + b + 10');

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

  it('A-2: New breaking untracked file -> preserve & recheck fails -> quarantine suspect only -> recheck PASS & personal notes remain', async () => {
    const env = await createTempGitRepo({
      'src/index.ts': 'export const ok = true;\n',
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

        // After baseline PASS, AI edits src/index.ts AND creates broken untracked src/broken-ai.ts
        // Meanwhile user creates unrelated personal notes my-notes.txt
        fs.writeFileSync(path.join(env.repoDir, 'src/index.ts'), 'export const ok = false;\n');
        fs.writeFileSync(path.join(env.repoDir, 'src/broken-ai.ts'), 'export const x = BROKEN_SYNTAX;\n');
        fs.writeFileSync(path.join(env.repoDir, 'my-notes.txt'), 'Remember to call dentist\n');

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);
        try {
          // Step 1: Rewind restores src/index.ts, preserves both untracked files, and auto-recheck detects FAIL
          const { result, rewindId } = await executeRewind(paths, db, config, {
            targetSnapshotId: initRes.initialSnapshotId,
          });
          expect(result.restoredFiles).toEqual(['src/index.ts']);
          expect(result.preservedUntrackedFiles).toEqual(['my-notes.txt', 'src/broken-ai.ts']);
          expect(result.recheckStatus).toBe('FAIL');
          expect(fs.existsSync(path.join(env.repoDir, 'my-notes.txt'))).toBe(true);
          expect(fs.existsSync(path.join(env.repoDir, 'src/broken-ai.ts'))).toBe(true);

          // Step 2: Identify suspect untracked file from error output -> pinpoints ONLY src/broken-ai.ts
          const { suspects, others } = identifySuspectUntrackedFiles(
            result.recheckOutput,
            result.preservedUntrackedFiles,
          );
          expect(suspects).toEqual(['src/broken-ai.ts']);
          expect(others).toEqual(['my-notes.txt']);

          // Step 3: User accepts quarantine of suspect -> recheck PASSES and my-notes.txt stays untouched!
          const qRes = await quarantineUntrackedFiles(paths, db, config, rewindId, suspects);
          expect(qRes.recheckStatus).toBe('PASS');
          expect(fs.existsSync(path.join(env.repoDir, 'src/broken-ai.ts'))).toBe(false);
          expect(fs.existsSync(qRes.quarantinedFiles[0]!.quarantinePath)).toBe(true);
          expect(fs.existsSync(path.join(env.repoDir, 'my-notes.txt'))).toBe(true);
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('A-3: Logic bug passing check (a+b -> a-b) -> pick pre-prompt moment from timeline -> restores a+b', async () => {
    const env = await createTempGitRepo({
      'src/tax.ts': 'export const tax = (a: number, b: number) => a + b;\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: FAST_JS_CHECK,
          checkLabelOverride: 'fast-check',
        });

        // Pre-prompt hook captures state right before AI logic change
        const prePrompt = await handleHookInvocation({
          adapterName: 'claude',
          phaseHint: 'pre_prompt',
          rawStdin: JSON.stringify({
            session_id: 's-logic',
            cwd: env.repoDir,
            hook_event_name: 'UserPromptSubmit',
            prompt: 'Change tax calculation formula',
          }),
        });

        // AI introduces a LOGIC bug (a - b) that STILL passes syntax/type check!
        fs.writeFileSync(
          path.join(env.repoDir, 'src/tax.ts'),
          'export const tax = (a: number, b: number) => a - b;\n',
        );
        const postTurn = await handleHookInvocation({
          adapterName: 'claude',
          phaseHint: 'post_turn',
          syncVerify: true,
          rawStdin: JSON.stringify({
            session_id: 's-logic',
            cwd: env.repoDir,
            hook_event_name: 'Stop',
          }),
        });

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);
        try {
          // Confirm post-turn snapshot ALSO got PASS (showing why "latest PASS" alone fails!)
          const postSnap = db.getSnapshotById(postTurn.capturedSnapshotIds[0]!)!;
          expect(postSnap.testStatus).toBe('PASS');

          // Timeline exposes the pre-prompt checkpoint with human-readable prompt label
          const { promptCheckpoints } = listRewindTimeline(db, paths.worktreeId);
          expect(promptCheckpoints).toHaveLength(1);
          expect(promptCheckpoints[0]!.id).toBe(prePrompt.capturedSnapshotIds[0]);
          expect(formatSnapshotTimelineLine(promptCheckpoints[0]!)).toContain(
            'Before: "Change tax calculation formula"',
          );

          // Selecting the pre-prompt moment restores `a + b`!
          await executeRewind(paths, db, config, {
            targetSnapshotId: promptCheckpoints[0]!.id,
          });
          const restored = fs.readFileSync(path.join(env.repoDir, 'src/tax.ts'), 'utf8');
          expect(restored).toContain('a + b');
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });
});
