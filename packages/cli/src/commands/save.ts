import type { SnapshotRecord } from '@collie-dev/shared';
import { loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import { captureSnapshot } from '../git/store.js';
import { runCheckForSnapshot, type CheckRunResult } from '../watcher/runner.js';

export async function saveManualCheckpoint(
  cwd: string,
  opts?: { label?: string; runCheck?: boolean },
): Promise<{ snapshot: SnapshotRecord; checkResult: CheckRunResult | null }> {
  const paths = await findInitializedRepoPaths(cwd);
  if (!paths) {
    throw new Error('Collie is not initialized in this repository. Run `collie init` first.');
  }

  const config = loadConfig(paths);
  const db = CollieDb.open(paths);
  try {
    const { snapshot } = await captureSnapshot(paths, db, config, {
      triggerSource: 'manual',
      intentSummary: opts?.label ?? null,
      forceNew: true,
    });

    let checkResult: CheckRunResult | null = null;
    if (opts?.runCheck !== false && config.checkCommand) {
      checkResult = await runCheckForSnapshot(paths, db, config, snapshot.id);
    }

    const updated = db.getSnapshotById(snapshot.id) ?? snapshot;
    return { snapshot: updated, checkResult };
  } finally {
    db.close();
  }
}
