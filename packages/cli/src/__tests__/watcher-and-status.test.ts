import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { initRepository } from '../commands/init.js';
import { formatCheckBadge, formatSnapshotTimelineLine, getStatusReport } from '../commands/status.js';
import { loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import { handleHookInvocation } from '../hooks/handler.js';
import { startFallbackWatcher } from '../watcher/fs.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

const FAST_JS_CHECK = `node -e "const fs=require('fs'),p=require('path');for(const f of fs.readdirSync('src')){const t=fs.readFileSync(p.join('src',f),'utf8');if(t.includes('BROKEN_SYNTAX')){console.error('Syntax error in src/'+f);process.exit(1);}}"`;

function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 50,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

describe('Status Badge Honesty & Fallback Watcher (collie watch)', () => {
  it('inherits PASS/FAIL on identical treeHash and shows pre-prompt instead of misleading No check', async () => {
    const env = await createTempGitRepo({
      'src/app.ts': 'export const ok = 1;\n',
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

        // 1. Pre-prompt snapshot on unchanged tree MUST inherit PASS (fast-check)
        const promptSameTree = await handleHookInvocation({
          adapterName: 'antigravity',
          phaseHint: 'pre_prompt',
          rawStdin: JSON.stringify({
            conversationId: 'conv-1',
            workspacePaths: [env.repoDir],
            lastUserInput: 'Explain src/app.ts',
          }),
        });
        expect(promptSameTree.capturedSnapshotIds).toHaveLength(1);

        // 2. Manual unverified edit + new pre-prompt -> must show [pre-prompt], NOT [No check]!
        fs.writeFileSync(path.join(env.repoDir, 'src/app.ts'), 'export const ok = 2;\n');
        const promptNewTree = await handleHookInvocation({
          adapterName: 'antigravity',
          phaseHint: 'pre_prompt',
          rawStdin: JSON.stringify({
            conversationId: 'conv-2',
            workspacePaths: [env.repoDir],
            lastUserInput: 'Refactor ok constant',
          }),
        });
        expect(promptNewTree.capturedSnapshotIds).toHaveLength(1);

        const report = await getStatusReport(env.repoDir, { homeDir: env.userHome });
        expect(report.hasConfiguredCheck).toBe(true);

        const sameSnap = report.snapshots.find((s) => s.id === promptSameTree.capturedSnapshotIds[0])!;
        const newSnap = report.snapshots.find((s) => s.id === promptNewTree.capturedSnapshotIds[0])!;

        expect(sameSnap.testStatus).toBe('PASS');
        expect(formatCheckBadge(sameSnap, report.hasConfiguredCheck)).toBe('PASS (fast-check)');

        expect(newSnap.testStatus).toBe('UNVERIFIED');
        expect(formatCheckBadge(newSnap, report.hasConfiguredCheck)).toBe('pre-prompt');
        expect(formatSnapshotTimelineLine(newSnap, report.hasConfiguredCheck)).toContain('[pre-prompt]');
        expect(formatSnapshotTimelineLine(newSnap, report.hasConfiguredCheck)).not.toContain('[No check]');

        // When no check is configured at all, it should honestly display [No check]
        expect(formatCheckBadge(newSnap, false)).toBe('No check');
      });
    } finally {
      env.cleanup();
    }
  });

  it('startFallbackWatcher enforces single-leader PID lock, recovers stale lock, and verifies debounced edits', async () => {
    const env = await createTempGitRepo({
      'src/app.ts': 'export const ok = 1;\n',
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

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = { ...loadConfig(paths), debounceMs: 150 };
        const lockPath = path.join(paths.repoDataDir, `watcher_${paths.worktreeId}.lock`);

        // 1. Live PID lock held by another process (parent PID) MUST block starting a second watcher
        fs.writeFileSync(lockPath, `${process.ppid}\n`, 'utf8');
        expect(() => startFallbackWatcher(paths, config)).toThrow('Another collie watch process');

        // 2. Stale dead-PID lock MUST be recovered cleanly
        fs.writeFileSync(lockPath, '999999\n', 'utf8');
        const events: string[] = [];
        const handle = startFallbackWatcher(paths, config, (msg) => events.push(msg));
        expect(fs.existsSync(lockPath)).toBe(true);

        try {
          // Give chokidar a brief moment to attach listeners, then trigger a broken edit
          await new Promise((r) => setTimeout(r, 200));
          fs.writeFileSync(path.join(env.repoDir, 'src/app.ts'), 'export const ok = BROKEN_SYNTAX;\n');

          await waitFor(() => events.some((e) => e.includes('Check #') && e.includes('FAIL')));

          // Fix the file and verify watcher captures & marks PASS
          fs.writeFileSync(path.join(env.repoDir, 'src/app.ts'), 'export const ok = 42;\n');
          await waitFor(() => events.some((e) => e.includes('Check #') && e.includes('PASS')));

          const db = CollieDb.open(paths);
          try {
            const watcherSnaps = db.listSnapshots(paths.worktreeId, {
              triggerSources: ['fs_watcher'],
              limit: 10,
            });
            expect(watcherSnaps.some((s) => s.testStatus === 'FAIL')).toBe(true);
            expect(watcherSnaps.some((s) => s.testStatus === 'PASS')).toBe(true);
          } finally {
            db.close();
          }
        } finally {
          await handle.close();
        }

        // Lock file must be removed on clean shutdown
        expect(fs.existsSync(lockPath)).toBe(false);
      });
    } finally {
      env.cleanup();
    }
  }, 15_000);
});
