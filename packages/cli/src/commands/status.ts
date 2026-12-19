import type { SnapshotRecord } from '@collie-dev/shared';
import { loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import { writeWorkingTreeSnapshot } from '../git/store.js';
import { listHookAdapters } from '../hooks/registry.js';
import { getUserHomeDir } from '../hooks/types.js';

export interface StatusReport {
  healthLine: string;
  installedAgents: string[];
  hasUncapturedEdits: boolean;
  latestSnapshotId: number | null;
  snapshots: SnapshotRecord[];
}

export function formatCheckBadge(snap: SnapshotRecord): string {
  const label = snap.checkLabel ? ` (${snap.checkLabel})` : '';
  switch (snap.testStatus) {
    case 'PASS':
      return `PASS${label}`;
    case 'FAIL':
      return `FAIL${label}`;
    case 'STALE':
      return 'STALE (edited during check)';
    case 'PENDING':
      return `CHECKING${label}...`;
    case 'UNVERIFIED':
    default:
      return snap.checkCommand ? 'UNVERIFIED' : 'No check';
  }
}

export function formatSnapshotTimelineLine(snap: SnapshotRecord): string {
  const prefix =
    snap.triggerSource === 'prompt'
      ? `Before: "${snap.intentSummary ?? '(prompt)'}"`
      : snap.intentSummary
        ? `[${snap.triggerSource}] ${snap.intentSummary}`
        : `[${snap.triggerSource}]`;

  const filesPart =
    snap.changedFilesCount > 0
      ? `(${snap.changedFilesCount} files: ${snap.changedFilesSample.slice(0, 3).join(', ')}${snap.changedFilesCount > 3 ? ', ...' : ''})`
      : '(no file diff)';

  return `#${snap.id}  ${prefix}  ${filesPart}  [${formatCheckBadge(snap)}]`;
}

export async function getStatusReport(
  cwd: string,
  opts?: { limit?: number; homeDir?: string },
): Promise<StatusReport> {
  const paths = await findInitializedRepoPaths(cwd);
  if (!paths) {
    throw new Error('Collie is not initialized in this repository. Run `collie init` first.');
  }

  const config = loadConfig(paths);
  const homeDir = getUserHomeDir(opts?.homeDir);
  const installedAgents = listHookAdapters()
    .filter((a) => a.isInstalled(homeDir))
    .map((a) => a.displayName);

  const db = CollieDb.open(paths);
  try {
    const snapshots = db.listSnapshots(paths.worktreeId, {
      limit: opts?.limit ?? 15,
      excludePreRewind: true,
    });
    const latest = snapshots[0] ?? null;

    let hasUncapturedEdits = false;
    if (latest) {
      const currentTree = await writeWorkingTreeSnapshot(paths, config);
      hasUncapturedEdits = currentTree !== latest.treeHash;
    }

    const warnings: string[] = [];
    if (installedAgents.length === 0) {
      warnings.push("No agent hooks active — run 'collie init' to enable auto-capture");
    }
    if (!latest) {
      warnings.push('No snapshots captured yet');
    } else if (hasUncapturedEdits) {
      warnings.push(`Uncaptured local edits since #${latest.id}`);
    }

    const hookSummary =
      installedAgents.length > 0
        ? `Hooks: ${installedAgents.map((n) => `${n} ✓`).join(', ')}`
        : 'Hooks: none';

    const healthLine =
      warnings.length > 0 ? `⚠ ${warnings.join(' | ')} (${hookSummary})` : `✓ ${hookSummary} | Working tree synced with #${latest!.id}`;

    return {
      healthLine,
      installedAgents,
      hasUncapturedEdits,
      latestSnapshotId: latest?.id ?? null,
      snapshots,
    };
  } finally {
    db.close();
  }
}
