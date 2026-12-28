export type SupportedAgent = 'claude' | 'antigravity' | 'codex' | 'copilot' | 'grok-build';

export type TriggerSource =
  | 'prompt'      // Captured automatically right before an AI prompt (agent lifecycle hook)
  | 'turn_end'    // Captured automatically when AI finishes a turn (Stop hook)
  | 'manual'      // Captured via `collie save`
  | 'fs_watcher'  // Captured via optional `collie watch` fallback
  | 'pre_rewind'; // Safety snapshot captured right before executing a rewind (protected from prune)

export interface NormalizedHookEvent {
  agent: SupportedAgent;
  phase: 'pre_prompt' | 'post_turn';
  workspacePaths: string[];
  prompt: string | null;
  sessionId: string | null;
  dedupeKey: string | null;
}

/**
 * Honest, check-scoped verification statuses.
 * - PENDING: check is currently running for this snapshot
 * - PASS: check exited 0 AND working-tree hash matched before & after check
 * - FAIL: check exited non-zero on this exact tree hash
 * - STALE: working tree mutated during check (result discarded)
 * - UNVERIFIED: no check configured or check not run for this snapshot
 */
export type TestStatus = 'PENDING' | 'PASS' | 'FAIL' | 'STALE' | 'UNVERIFIED';

export interface SnapshotRecord {
  id: number;
  worktreeId: string;
  treeHash: string;
  commitHash: string; // Parentless root commit inside ~/.collie/repos/<repoId>/store.git
  headCommit: string; // '' when HEAD is unborn
  branch: string;
  triggerSource: TriggerSource;
  intentSummary: string | null; // First line of AI prompt or manual checkpoint label
  changedFilesCount: number;
  changedFilesSample: string[]; // Up to 5 representative changed file paths for quick visual scanning
  testStatus: TestStatus;
  checkCommand: string | null;
  checkLabel: string | null;
  checkDurationMs: number | null;
  checkOutput: string | null;
  failureNote: string | null;
  rewoundFromId: number | null;
  createdAt: string;
}

export interface CollieConfig {
  version: 1;
  checkCommand: string | null;
  checkLabel: string | null;
  checkTimeoutMs: number;
  debounceMs: number;
  maxSnapshots: number;
  maxAgeDays: number;
  /** Additional safety patterns excluded from untracked capture */
  excludePatterns: string[];
  /** MCP autonomous rewind is OFF by default so AI cannot overwrite human edits */
  allowMcpRewind: boolean;
}

export interface FailureNoteRecord {
  snapshotId: number;
  note: string;
  createdAt: string;
}

export interface ProtectedCommitFile {
  path: string;
  commitSha: string;
  commitSubject: string;
  commitAuthor: string;
}

export interface RewindPlan {
  targetSnapshot: SnapshotRecord;
  currentHeadCommit: string;
  /** Files safe to restore directly (target(F) === HEAD(F), or same HEAD) */
  filesToRestore: string[];
  filesToRecreate: string[];
  /** Files modified in intermediate commits after target (target(F) !== HEAD(F)) — skipped unless --include-committed */
  protectedCommittedFiles: ProtectedCommitFile[];
  /** Untracked files created after target snapshot — preserved by default, quarantined only if recheck fails & user agrees */
  newerUntrackedFiles: string[];
}

export interface QuarantinedFile {
  originalPath: string;
  quarantinePath: string;
}

export interface RewindResult {
  targetSnapshot: SnapshotRecord;
  preRewindSnapshotId: number;
  restoredFiles: string[];
  recreatedFiles: string[];
  skippedCommittedFiles: ProtectedCommitFile[];
  preservedUntrackedFiles: string[];
  quarantinedFiles: QuarantinedFile[];
  /** Files whose staged (.git/index) blob differs from restored working-tree blob */
  staleStagedFiles: string[];
  recheckStatus: TestStatus | null;
  recheckOutput: string | null;
  failureNote: string | null;
}

export interface RewindJournal {
  startedAt: string;
  preRewindSnapshotId: number;
  targetSnapshotId: number;
  quarantinedFiles: QuarantinedFile[];
  restoredFiles?: string[];
  recreatedFiles?: string[];
}

export type ExactTreeVerificationStatus = 'PASS' | 'FAIL' | 'UNVERIFIED';

export interface TreeVerificationResult {
  treeHash: string | null;
  status: ExactTreeVerificationStatus;
  treeMatched: boolean;
  checkLabel: string | null;
  checkDurationMs: number | null;
  verifiedAt: string | null;
  reason: string;
}

export interface PrCommitSummary {
  sha: string;
  shortSha: string;
  treeHash: string;
  subject: string;
  committedAt: string;
  verification: TreeVerificationResult;
}

export interface PrChangedFileStat {
  path: string;
  additions: number | null;
  deletions: number | null;
}

export interface PrBriefReport {
  branch: string;
  baseRef: string;
  mergeBase: string | null;
  headCommit: string;
  headTreeHash: string;
  commits: PrCommitSummary[];
  verifiedCommitCount: number;
  failedCommitCount: number;
  unverifiedCommitCount: number;
  staged: {
    hasStagedChanges: boolean;
    verification: TreeVerificationResult;
  };
  changedFiles: PrChangedFileStat[];
  promptIntents: string[];
  rewindCount: number;
}
