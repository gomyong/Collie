import type { SnapshotRecord } from '@collie-dev/shared';
import type { CollieDb } from '../db/sqlite.js';

/**
 * Returns rewind candidates ordered newest-first, emphasizing pre-prompt moments
 * (`triggerSource === 'prompt'`) while also exposing manual / turn_end checkpoints.
 * Never limits choices to "latest PASS" alone (A-3).
 */
export function listRewindTimeline(
  db: CollieDb,
  worktreeId: string,
  limit = 20,
): { promptCheckpoints: SnapshotRecord[]; allCheckpoints: SnapshotRecord[] } {
  const allCheckpoints = db.listSnapshots(worktreeId, {
    limit,
    excludePreRewind: true,
  });
  const promptCheckpoints = allCheckpoints.filter((s) => s.triggerSource === 'prompt');
  return { promptCheckpoints, allCheckpoints };
}

/**
 * Selects the default non-interactive target when `--to` is omitted:
 * 1. If a pre-prompt checkpoint exists whose tree differs from current tree -> pick latest pre-prompt
 * 2. Otherwise pick latest PASS snapshot
 * 3. Otherwise pick latest non-pre_rewind snapshot
 */
export function selectDefaultRewindTarget(
  db: CollieDb,
  worktreeId: string,
  currentTreeHash?: string,
): SnapshotRecord | null {
  const { promptCheckpoints, allCheckpoints } = listRewindTimeline(db, worktreeId, 30);

  if (promptCheckpoints.length > 0) {
    const diffPrompt = currentTreeHash
      ? promptCheckpoints.find((s) => s.treeHash !== currentTreeHash)
      : promptCheckpoints[0];
    if (diffPrompt) return diffPrompt;
  }

  const latestPass = db.getLatestPassSnapshot(worktreeId);
  if (latestPass && (!currentTreeHash || latestPass.treeHash !== currentTreeHash)) {
    return latestPass;
  }

  return allCheckpoints[0] ?? null;
}
