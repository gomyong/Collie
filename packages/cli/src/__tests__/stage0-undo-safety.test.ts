import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { initRepository } from '../commands/init.js';
import { loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import {
  executeRewind,
  executeUndo,
  quarantineUntrackedFiles,
  readRewindJournal,
} from '../git/rewind.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

describe('Stage 0 — Undo Data-Loss Prevention', () => {
  it('saves pre-undo snapshot and preserves post-rewind edits to untouched files (b.txt) while undoing rewound files (a.txt)', async () => {
    const env = await createTempGitRepo({
      'a.txt': 'a-v1\n',
      'b.txt': 'b-v1\n',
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
          // Edit a.txt -> rewind to #1 -> write brand new work in b.txt -> undo
          fs.writeFileSync(path.join(env.repoDir, 'a.txt'), 'a-v2\n');
          await executeRewind(paths, db, config, { targetSnapshotId: initRes.initialSnapshotId });
          expect(fs.readFileSync(path.join(env.repoDir, 'a.txt'), 'utf8')).toBe('a-v1\n');

          fs.writeFileSync(path.join(env.repoDir, 'b.txt'), 'b-new-work-after-rewind\n');

          const undone = await executeUndo(paths, db, config);

          // 1. Pre-undo safety snapshot MUST be captured before undo mutates anything
          expect(undone.preUndoSnapshotId).toBeGreaterThan(0);
          const preUndoSnap = db.getSnapshotById(undone.preUndoSnapshotId);
          expect(preUndoSnap).not.toBeNull();
          expect(preUndoSnap!.triggerSource).toBe('pre_rewind');

          // 2. Only a.txt is restored back to pre-rewind state; b.txt's new content MUST survive!
          expect(fs.readFileSync(path.join(env.repoDir, 'a.txt'), 'utf8')).toBe('a-v2\n');
          expect(fs.readFileSync(path.join(env.repoDir, 'b.txt'), 'utf8')).toBe(
            'b-new-work-after-rewind\n',
          );
          expect(undone.restoredFiles).toEqual(['a.txt']);
          expect(undone.skippedModifiedRestoredFiles).toEqual([]);
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('does not overwrite a rewound file modified after rewind and reports it clearly', async () => {
    const env = await createTempGitRepo({
      'a.txt': 'a-v1\n',
      'b.txt': 'b-v1\n',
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
          fs.writeFileSync(path.join(env.repoDir, 'a.txt'), 'a-v2\n');
          await executeRewind(paths, db, config, { targetSnapshotId: initRes.initialSnapshotId });

          // User edits a.txt AFTER rewind -> undo MUST NOT clobber this new edit
          fs.writeFileSync(path.join(env.repoDir, 'a.txt'), 'a-v3-user-edit-after-rewind\n');

          const undone = await executeUndo(paths, db, config);
          expect(fs.readFileSync(path.join(env.repoDir, 'a.txt'), 'utf8')).toBe(
            'a-v3-user-edit-after-rewind\n',
          );
          expect(undone.restoredFiles).toEqual([]);
          expect(undone.skippedModifiedRestoredFiles).toEqual(['a.txt']);
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('does not overwrite an existing workspace file when unquarantining a file with the same name', async () => {
    const env = await createTempGitRepo({
      'src/app.ts': 'export const ok = 1;\n',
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
          // Create new untracked file, rewind, quarantine it
          fs.writeFileSync(path.join(env.repoDir, 'src/new.ts'), 'export const quarantined = 1;\n');
          const { rewindId } = await executeRewind(paths, db, config, {
            targetSnapshotId: initRes.initialSnapshotId,
          });
          const qRes = await quarantineUntrackedFiles(paths, db, config, rewindId, ['src/new.ts']);
          expect(qRes.quarantinedFiles).toHaveLength(1);
          expect(fs.existsSync(path.join(env.repoDir, 'src/new.ts'))).toBe(false);

          // User later creates a brand new file with the SAME name src/new.ts
          fs.writeFileSync(path.join(env.repoDir, 'src/new.ts'), 'export const freshUserFile = 2;\n');

          const undone = await executeUndo(paths, db, config);

          // Existing workspace file MUST NOT be overwritten, AND quarantined copy MUST remain intact!
          expect(fs.readFileSync(path.join(env.repoDir, 'src/new.ts'), 'utf8')).toBe(
            'export const freshUserFile = 2;\n',
          );
          expect(undone.restoredQuarantinedFiles).toEqual([]);
          expect(undone.skippedQuarantinedFiles).toHaveLength(1);
          expect(undone.skippedQuarantinedFiles[0]!.originalPath).toBe('src/new.ts');
          expect(fs.existsSync(undone.skippedQuarantinedFiles[0]!.quarantinePath)).toBe(true);
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('handles interrupted rewind journals and legacy state.db without restored_files_json safely', async () => {
    const env = await createTempGitRepo({
      'a.txt': 'a-v1\n',
      'b.txt': 'b-v1\n',
      'c.txt': 'c-v1\n',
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
          // 1. Interrupted rewind: modifies a.txt and c.txt, crashes after 1st file (a.txt)
          fs.writeFileSync(path.join(env.repoDir, 'a.txt'), 'a-v2\n');
          fs.writeFileSync(path.join(env.repoDir, 'c.txt'), 'c-v2\n');
          await expect(
            executeRewind(paths, db, config, {
              targetSnapshotId: initRes.initialSnapshotId,
              onAfterFirstFileRestored: () => {
                throw new Error('CRASH_MID_REWIND');
              },
            }),
          ).rejects.toThrow('CRASH_MID_REWIND');

          const journal = readRewindJournal(paths);
          expect(journal).not.toBeNull();
          expect(journal!.restoredFiles).toEqual(['a.txt', 'c.txt']);

          // User edits untouched b.txt after crash before running undo
          fs.writeFileSync(path.join(env.repoDir, 'b.txt'), 'b-edited-after-crash\n');

          const undoneCrash = await executeUndo(paths, db, config);
          expect(fs.readFileSync(path.join(env.repoDir, 'a.txt'), 'utf8')).toBe('a-v2\n');
          expect(fs.readFileSync(path.join(env.repoDir, 'c.txt'), 'utf8')).toBe('c-v2\n');
          expect(fs.readFileSync(path.join(env.repoDir, 'b.txt'), 'utf8')).toBe(
            'b-edited-after-crash\n',
          );
          // c.txt was never overwritten before crash, so it MUST NOT be falsely flagged as skippedModified
          expect(undoneCrash.skippedModifiedRestoredFiles).toEqual([]);
        } finally {
          db.close();
        }

        // 2. Legacy state.db without `restored_files_json` column migrates and still protects b.txt
        const envLegacy = await createTempGitRepo({
          'a.txt': 'a-v1\n',
          'b.txt': 'b-v1\n',
        });
        try {
          await withIsolatedCollieEnv(envLegacy, async () => {
            const initL = await initRepository({
              cwd: envLegacy.repoDir,
              homeDir: envLegacy.userHome,
              installHooks: false,
              checkCommandOverride: null,
            });
            const lPaths = (await findInitializedRepoPaths(envLegacy.repoDir))!;
            const lConfig = loadConfig(lPaths);

            // Perform a real rewind first so store.git has valid snapshots
            fs.writeFileSync(path.join(envLegacy.repoDir, 'a.txt'), 'a-v2\n');
            const db1 = CollieDb.open(lPaths);
            let rewindPreId = 0;
            try {
              const { result } = await executeRewind(lPaths, db1, lConfig, {
                targetSnapshotId: initL.initialSnapshotId,
              });
              rewindPreId = result.preRewindSnapshotId;
            } finally {
              db1.close();
            }

            // Rewrite rewind_history back to v0.1.3 schema (NO restored_files_json column!)
            const raw = new DatabaseSync(lPaths.dbPath);
            raw.exec(`
              DROP TABLE rewind_history;
              CREATE TABLE rewind_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                worktree_id TEXT NOT NULL,
                pre_rewind_snapshot_id INTEGER NOT NULL,
                target_snapshot_id INTEGER NOT NULL,
                quarantined_files_json TEXT DEFAULT '[]',
                recreated_files_json TEXT DEFAULT '[]',
                failure_note TEXT,
                undone INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
              );
              INSERT INTO rewind_history (worktree_id, pre_rewind_snapshot_id, target_snapshot_id)
              VALUES ('${lPaths.worktreeId}', ${rewindPreId}, ${initL.initialSnapshotId});
            `);
            raw.close();

            // Edit b.txt after rewind, then open with migrated CollieDb and executeUndo
            fs.writeFileSync(path.join(envLegacy.repoDir, 'b.txt'), 'b-legacy-safe\n');
            const db2 = CollieDb.open(lPaths);
            try {
              const undoneLegacy = await executeUndo(lPaths, db2, lConfig);
              expect(fs.readFileSync(path.join(envLegacy.repoDir, 'a.txt'), 'utf8')).toBe('a-v2\n');
              expect(fs.readFileSync(path.join(envLegacy.repoDir, 'b.txt'), 'utf8')).toBe(
                'b-legacy-safe\n',
              );
              expect(undoneLegacy.restoredFiles).toEqual(['a.txt']);
            } finally {
              db2.close();
            }
          });
        } finally {
          envLegacy.cleanup();
        }
      });
    } finally {
      env.cleanup();
    }
  });
});
