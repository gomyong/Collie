import type {
  FailureNoteRecord,
  RewindPlan,
  RewindResult,
  SnapshotRecord,
  TestStatus,
} from '@collie-dev/shared';
import { selectDefaultRewindTarget } from '../commands/rewind.js';
import { formatCheckBadge, getStatusReport } from '../commands/status.js';
import { loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { findInitializedRepoPaths, type RepoPaths } from '../git/paths.js';
import { executeRewind, planRewind } from '../git/rewind.js';
import { captureSnapshot, writeWorkingTreeSnapshot } from '../git/store.js';
import { runCheckForSnapshot } from '../watcher/runner.js';

async function requireInitializedPaths(cwd?: string): Promise<RepoPaths> {
  const targetCwd = cwd && cwd.trim().length > 0 ? cwd : process.cwd();
  const paths = await findInitializedRepoPaths(targetCwd);
  if (!paths) {
    throw new Error(
      `Collie is not initialized in "${targetCwd}". Run \`collie init\` inside the repository first.`,
    );
  }
  return paths;
}

function summarizeSnapshot(snap: SnapshotRecord, hasConfiguredCheck: boolean) {
  return {
    id: snap.id,
    triggerSource: snap.triggerSource,
    intentSummary: snap.intentSummary,
    branch: snap.branch,
    status: snap.testStatus,
    badge: formatCheckBadge(snap, hasConfiguredCheck),
    changedFilesCount: snap.changedFilesCount,
    changedFilesSample: snap.changedFilesSample,
    createdAt: snap.createdAt,
  };
}

export interface McpStatusOutput {
  repoRoot: string;
  worktreeId: string;
  healthLine: string;
  hasConfiguredCheck: boolean;
  hasUncapturedEdits: boolean;
  allowMcpRewind: boolean;
  snapshots: Array<ReturnType<typeof summarizeSnapshot>>;
  recent_failures: FailureNoteRecord[];
}

export async function mcpStatus(args?: {
  cwd?: string;
  limit?: number;
}): Promise<McpStatusOutput> {
  const paths = await requireInitializedPaths(args?.cwd);
  const config = loadConfig(paths);
  const limit = Math.min(Math.max(args?.limit ?? 10, 1), 50);

  const report = await getStatusReport(paths.repoRoot, { limit, locale: 'en' });
  const db = CollieDb.open(paths);
  try {
    const recent_failures = db.getRecentFailures(paths.worktreeId, 5);
    return {
      repoRoot: paths.repoRoot,
      worktreeId: paths.worktreeId,
      healthLine: report.healthLine,
      hasConfiguredCheck: report.hasConfiguredCheck,
      hasUncapturedEdits: report.hasUncapturedEdits,
      allowMcpRewind: config.allowMcpRewind === true,
      snapshots: report.snapshots.map((s) => summarizeSnapshot(s, report.hasConfiguredCheck)),
      recent_failures,
    };
  } finally {
    db.close();
  }
}

export interface McpRecordIntentOutput {
  snapshot: ReturnType<typeof summarizeSnapshot>;
  checkStatus: TestStatus | null;
  checkOutput: string | null;
  recent_failures: FailureNoteRecord[];
}

export async function mcpRecordIntent(args: {
  intent: string;
  cwd?: string;
  runCheck?: boolean;
}): Promise<McpRecordIntentOutput> {
  const intent = args.intent.trim();
  if (!intent) {
    throw new Error('Intent must be a non-empty string.');
  }

  const paths = await requireInitializedPaths(args.cwd);
  const config = loadConfig(paths);
  const db = CollieDb.open(paths);
  try {
    const { snapshot } = await captureSnapshot(paths, db, config, {
      triggerSource: 'prompt',
      intentSummary: intent,
      forceNew: true,
    });

    let checkStatus: TestStatus | null = null;
    let checkOutput: string | null = null;
    if (args.runCheck && config.checkCommand) {
      const checkRes = await runCheckForSnapshot(paths, db, config, snapshot.id);
      checkStatus = checkRes.testStatus;
      checkOutput = checkRes.output || null;
    }

    const updated = db.getSnapshotById(snapshot.id) ?? snapshot;
    const recent_failures = db.getRecentFailures(paths.worktreeId, 5);
    return {
      snapshot: summarizeSnapshot(updated, Boolean(config.checkCommand)),
      checkStatus,
      checkOutput,
      recent_failures,
    };
  } finally {
    db.close();
  }
}

export interface McpCheckOutput {
  snapshot: ReturnType<typeof summarizeSnapshot>;
  testStatus: TestStatus;
  durationMs: number;
  mutatedDuringCheck: boolean;
  output: string;
  recent_failures: FailureNoteRecord[];
}

export async function mcpCheck(args?: {
  cwd?: string;
  intent?: string;
}): Promise<McpCheckOutput> {
  const paths = await requireInitializedPaths(args?.cwd);
  const config = loadConfig(paths);
  const db = CollieDb.open(paths);
  try {
    const { snapshot } = await captureSnapshot(paths, db, config, {
      triggerSource: 'manual',
      intentSummary: args?.intent?.trim() || null,
      forceNew: true,
    });
    const checkRes = await runCheckForSnapshot(paths, db, config, snapshot.id);
    const updated = db.getSnapshotById(snapshot.id) ?? snapshot;
    const recent_failures = db.getRecentFailures(paths.worktreeId, 5);
    return {
      snapshot: summarizeSnapshot(updated, Boolean(config.checkCommand)),
      testStatus: checkRes.testStatus,
      durationMs: checkRes.durationMs,
      mutatedDuringCheck: checkRes.mutatedDuringCheck,
      output: checkRes.output,
      recent_failures,
    };
  } finally {
    db.close();
  }
}

export type McpRewindOutput =
  | {
      applied: false;
      blockedByPolicy: boolean;
      reason: string;
      suggestedCommand: string;
      suggestedNote: string | null;
      plan: {
        targetSnapshotId: number;
        targetIntent: string | null;
        filesToRestore: string[];
        filesToRecreate: string[];
        protectedCommittedFiles: RewindPlan['protectedCommittedFiles'];
        newerUntrackedFiles: string[];
      };
      recent_failures: FailureNoteRecord[];
    }
  | {
      applied: true;
      result: RewindResult;
      recent_failures: FailureNoteRecord[];
    };

export async function mcpRewind(args?: {
  cwd?: string;
  targetId?: number;
  note?: string;
  confirm?: boolean;
}): Promise<McpRewindOutput> {
  const paths = await requireInitializedPaths(args?.cwd);
  const config = loadConfig(paths);
  const db = CollieDb.open(paths);
  try {
    let targetId = args?.targetId ?? null;
    if (targetId === null) {
      const currentTree = await writeWorkingTreeSnapshot(paths, config);
      const fallback = selectDefaultRewindTarget(db, paths.worktreeId, currentTree);
      if (!fallback) {
        throw new Error('No snapshots available to rewind.');
      }
      targetId = fallback.id;
    }

    const plan = await planRewind(paths, db, config, targetId);
    const suggestedCommand = `collie rewind --to ${plan.targetSnapshot.id}`;
    const suggestedNote = args?.note?.trim() || null;

    // AC-10 safety guardrail: autonomous MCP rewind is OFF by default!
    const allowMcpRewind = config.allowMcpRewind === true;
    if (!allowMcpRewind || args?.confirm !== true) {
      const blockedByPolicy = !allowMcpRewind;
      const reason = blockedByPolicy
        ? 'Autonomous MCP rewind is disabled by default (`allowMcpRewind: false`) so AI agents cannot overwrite human edits via MCP. Ask the user to run the suggested CLI command (or enable `allowMcpRewind: true` in config.json).'
        : 'Dry-run preview only. Pass `confirm: true` after explicit user confirmation to execute the rewind.';

      return {
        applied: false,
        blockedByPolicy,
        reason,
        suggestedCommand,
        suggestedNote,
        plan: {
          targetSnapshotId: plan.targetSnapshot.id,
          targetIntent: plan.targetSnapshot.intentSummary,
          filesToRestore: plan.filesToRestore,
          filesToRecreate: plan.filesToRecreate,
          protectedCommittedFiles: plan.protectedCommittedFiles,
          newerUntrackedFiles: plan.newerUntrackedFiles,
        },
        recent_failures: db.getRecentFailures(paths.worktreeId, 5),
      };
    }

    const { result } = await executeRewind(paths, db, config, {
      targetSnapshotId: plan.targetSnapshot.id,
      failureNote: args?.note ?? null,
    });
    return {
      applied: true,
      result,
      recent_failures: db.getRecentFailures(paths.worktreeId, 5),
    };
  } finally {
    db.close();
  }
}

export async function mcpReadRecentFailures(cwd?: string): Promise<{
  repoRoot: string;
  recent_failures: FailureNoteRecord[];
}> {
  const paths = await requireInitializedPaths(cwd);
  const db = CollieDb.open(paths);
  try {
    return {
      repoRoot: paths.repoRoot,
      recent_failures: db.getRecentFailures(paths.worktreeId, 10),
    };
  } finally {
    db.close();
  }
}
