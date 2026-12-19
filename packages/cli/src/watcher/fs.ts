import fs from 'node:fs';
import path from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';
import type { CollieConfig } from '@collie-dev/shared';
import { CollieDb } from '../db/sqlite.js';
import type { RepoPaths } from '../git/paths.js';
import { captureSnapshot } from '../git/store.js';
import { runCheckForSnapshot } from './runner.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface WatcherHandle {
  close: () => Promise<void>;
}

function acquireWatcherLock(lockPath: string): void {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, `${process.pid}\n`, { encoding: 'utf8', flag: 'wx' });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const existingPid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
      if (!Number.isNaN(existingPid) && isPidAlive(existingPid) && existingPid !== process.pid) {
        throw new Error(
          `Another collie watch process (PID ${existingPid}) is already running for this worktree.`,
        );
      }
      // Stale lock from dead process -> remove and retry atomically
      fs.rmSync(lockPath, { force: true });
    }
  }
  throw new Error(`Failed to acquire watcher lock at ${lockPath}`);
}

/**
 * Optional fallback file-system watcher (for terminal-only workflows without agent hooks).
 * Uses an atomic per-worktree PID leader lock inside `~/.collie/repos/<id>/` so multiple sessions never collide.
 */
export function startFallbackWatcher(
  paths: RepoPaths,
  config: CollieConfig,
  onEvent?: (msg: string) => void,
): WatcherHandle {
  const lockPath = path.join(paths.repoDataDir, `watcher_${paths.worktreeId}.lock`);
  acquireWatcherLock(lockPath);

  let debounceTimer: NodeJS.Timeout | null = null;
  let running = false;
  let pendingAgain = false;

  const triggerCapture = async () => {
    if (running) {
      pendingAgain = true;
      return;
    }
    running = true;
    try {
      const db = CollieDb.open(paths);
      try {
        const { snapshot, deduplicated } = await captureSnapshot(paths, db, config, {
          triggerSource: 'fs_watcher',
        });
        if (!deduplicated) {
          onEvent?.(`Captured snapshot #${snapshot.id} (${snapshot.changedFilesCount} files)`);
          if (config.checkCommand) {
            const check = await runCheckForSnapshot(paths, db, config, snapshot.id);
            onEvent?.(`Check #${snapshot.id}: ${check.testStatus}`);
          }
        }
      } finally {
        db.close();
      }
    } catch (err) {
      onEvent?.(`Watcher error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      running = false;
      if (pendingAgain) {
        pendingAgain = false;
        scheduleCapture();
      }
    }
  };

  const scheduleCapture = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void triggerCapture();
    }, config.debounceMs);
  };

  const watcher: FSWatcher = chokidar.watch(paths.repoRoot, {
    ignored: [
      /(^|[/\\])\.(git|collie)([/\\]|$)/,
      /(^|[/\\])node_modules([/\\]|$)/,
      /(^|[/\\])dist([/\\]|$)/,
    ],
    ignoreInitial: true,
    persistent: true,
  });

  watcher.on('add', scheduleCapture);
  watcher.on('change', scheduleCapture);
  watcher.on('unlink', scheduleCapture);

  return {
    close: async () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      await watcher.close();
      fs.rmSync(lockPath, { force: true });
    },
  };
}
