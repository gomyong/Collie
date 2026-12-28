import fs from 'node:fs';
import path from 'node:path';
import type { CollieConfig, SnapshotRecord, TriggerSource } from '@collie-dev/shared';
import { matchesExcludePattern } from '../config/config.js';
import type { CollieDb } from '../db/sqlite.js';
import { execGit } from './exec.js';
import { createTempIndexPath, type RepoPaths } from './paths.js';

const BATCH_SIZE = 200;

export function makeStoreGitEnv(
  paths: RepoPaths,
  tmpIndexPath?: string,
): Record<string, string | undefined> {
  return {
    GIT_DIR: paths.storeGitDir,
    GIT_WORK_TREE: paths.repoRoot,
    ...(tmpIndexPath ? { GIT_INDEX_FILE: tmpIndexPath } : {}),
    GIT_AUTHOR_NAME: 'Collie',
    GIT_AUTHOR_EMAIL: 'collie@local',
    GIT_COMMITTER_NAME: 'Collie',
    GIT_COMMITTER_EMAIL: 'collie@local',
  };
}

/**
 * Ensures the standalone bare snapshot repository exists under `~/.collie/repos/<id>/store.git`.
 * Intentionally does NOT use `objects/info/alternates` so snapshots survive folder moves
 * and `git gc --prune=now` in the main repository.
 */
export async function ensureStoreInitialized(paths: RepoPaths): Promise<void> {
  fs.mkdirSync(paths.repoDataDir, { recursive: true });
  const headFile = path.join(paths.storeGitDir, 'HEAD');
  if (fs.existsSync(headFile)) return;

  fs.mkdirSync(paths.storeGitDir, { recursive: true });
  await execGit(['init', '--bare', paths.storeGitDir], { cwd: paths.repoDataDir });
}

export async function getHeadAndBranch(repoRoot: string): Promise<{
  headCommit: string;
  branch: string;
}> {
  const headRes = await execGit(['rev-parse', '--verify', 'HEAD'], {
    cwd: repoRoot,
    allowFailure: true,
  });
  const headCommit = headRes.exitCode === 0 ? headRes.stdout.trim() : '';

  const branchRes = await execGit(['symbolic-ref', '--short', 'HEAD'], {
    cwd: repoRoot,
    allowFailure: true,
  });
  const branch =
    branchRes.exitCode === 0
      ? branchRes.stdout.trim()
      : headCommit
        ? `detached@${headCommit.slice(0, 7)}`
        : 'unborn';

  return { headCommit, branch };
}

/**
 * Builds a Git tree object inside `store.git` representing the current working tree:
 * - Preserves all tracked files (including tracked-but-ignored files!) by seeding from main index
 * - Captures non-ignored untracked workspace files (excluding secret `excludePatterns`)
 * - Never touches the main repo's `.git/index`, `HEAD`, or `refs/`
 */
export async function writeWorkingTreeSnapshot(
  paths: RepoPaths,
  config: CollieConfig,
): Promise<string> {
  await ensureStoreInitialized(paths);

  const tmpIndex = createTempIndexPath(paths);
  const storeEnv = makeStoreGitEnv(paths, tmpIndex);

  try {
    // 1. Capture all tracked files from main repo (including tracked-but-ignored!)
    //    We read tracked paths from `git ls-files -z` on main repo and add existing ones
    //    directly into `store.git` (avoiding object lookup dependency on main `.git/objects`).
    const trackedRes = await execGit(['ls-files', '-z'], { cwd: paths.repoRoot });
    const trackedFiles = trackedRes.stdout.split('\0').filter(Boolean);

    const existingTracked: string[] = [];
    for (const rel of trackedFiles) {
      const abs = path.join(paths.repoRoot, rel);
      // Use lstatSync so broken/valid symlinks are preserved
      try {
        fs.lstatSync(abs);
        existingTracked.push(rel);
      } catch {
        // Deleted in working tree -> omitted from snapshot tree
      }
    }

    // 2. Capture non-ignored untracked files via main repo's ignore rules, minus secret patterns
    const untrackedRes = await execGit(
      ['ls-files', '--others', '--exclude-standard', '-z'],
      { cwd: paths.repoRoot },
    );
    const untrackedFiles = untrackedRes.stdout
      .split('\0')
      .filter(Boolean)
      .filter((rel) => !matchesExcludePattern(rel, config.excludePatterns))
      .filter((rel) => {
        try {
          fs.lstatSync(path.join(paths.repoRoot, rel));
          return true;
        } catch {
          return false;
        }
      });

    const allFiles = [...new Set([...existingTracked, ...untrackedFiles])];

    // Add files in batches using `-f` so tracked-but-ignored files are NOT rejected by .gitignore.
    // Include main repo config so custom `filter.<name>.clean` & `core.autocrlf` rules match `cat-file --filters`.
    const mainConfig = path.join(paths.gitCommonDir, 'config');
    const configPrefix = fs.existsSync(mainConfig) ? ['-c', `include.path=${mainConfig}`] : [];
    for (let i = 0; i < allFiles.length; i += BATCH_SIZE) {
      const batch = allFiles.slice(i, i + BATCH_SIZE);
      await execGit([...configPrefix, 'add', '-f', '--', ...batch], {
        cwd: paths.repoRoot,
        env: storeEnv,
      });
    }

    const treeRes = await execGit(['write-tree'], {
      cwd: paths.repoRoot,
      env: storeEnv,
    });
    return treeRes.stdout.trim();
  } finally {
    try {
      fs.rmSync(tmpIndex, { force: true });
      fs.rmSync(`${tmpIndex}.lock`, { force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

export interface DiffEntry {
  status: string;
  path: string;
}

export async function computeDiffEntries(
  paths: RepoPaths,
  fromTreeHash: string | null,
  toTreeHash: string,
): Promise<DiffEntry[]> {
  const storeEnv = makeStoreGitEnv(paths);
  if (!fromTreeHash) {
    const res = await execGit(['ls-tree', '-r', '--name-only', '-z', toTreeHash], {
      cwd: paths.repoRoot,
      env: storeEnv,
    });
    return res.stdout
      .split('\0')
      .filter(Boolean)
      .map((filePath) => ({ status: 'A', path: filePath }));
  }
  if (fromTreeHash === toTreeHash) {
    return [];
  }
  const res = await execGit(
    ['diff-tree', '-r', '--name-status', '--no-renames', '-z', fromTreeHash, toTreeHash],
    { cwd: paths.repoRoot, env: storeEnv },
  );
  const tokens = res.stdout.split('\0');
  const entries: DiffEntry[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i];
    const filePath = tokens[i + 1];
    if (status && filePath) {
      entries.push({ status, path: filePath });
    }
  }
  return entries;
}

export async function computeDiffPaths(
  paths: RepoPaths,
  fromTreeHash: string | null,
  toTreeHash: string,
): Promise<string[]> {
  const storeEnv = makeStoreGitEnv(paths);
  if (!fromTreeHash) {
    const res = await execGit(['ls-tree', '-r', '--name-only', '-z', toTreeHash], {
      cwd: paths.repoRoot,
      env: storeEnv,
    });
    return res.stdout.split('\0').filter(Boolean);
  }
  if (fromTreeHash === toTreeHash) {
    return [];
  }
  const res = await execGit(
    ['diff-tree', '-r', '--name-only', '--no-renames', '-z', fromTreeHash, toTreeHash],
    { cwd: paths.repoRoot, env: storeEnv },
  );
  return res.stdout.split('\0').filter(Boolean);
}

export interface CaptureSnapshotOptions {
  triggerSource: TriggerSource;
  intentSummary?: string | null;
  dedupeKey?: string | null;
  forceNew?: boolean;
}

export interface CaptureSnapshotResult {
  snapshot: SnapshotRecord;
  deduplicated: boolean;
}

function normalizeIntent(raw?: string | null): string | null {
  if (!raw) return null;
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;
  return firstLine.replace(/\s+/g, ' ').slice(0, 200);
}

export async function captureSnapshot(
  paths: RepoPaths,
  db: CollieDb,
  config: CollieConfig,
  options: CaptureSnapshotOptions,
): Promise<CaptureSnapshotResult> {
  await ensureStoreInitialized(paths);

  if (options.dedupeKey) {
    const existing = db.findByDedupeKey(paths.worktreeId, options.dedupeKey);
    if (existing) {
      return { snapshot: existing, deduplicated: true };
    }
  }

  const [{ headCommit, branch }, treeHash] = await Promise.all([
    getHeadAndBranch(paths.repoRoot),
    writeWorkingTreeSnapshot(paths, config),
  ]);

  const latest = db.getLatestSnapshot(paths.worktreeId, { excludePreRewind: true });
  const intentSummary = normalizeIntent(options.intentSummary);

  // Always create a new timeline anchor for 'prompt' and 'pre_rewind' (or if HEAD changed).
  // Deduplicate identical consecutive 'turn_end' / 'fs_watcher' snapshots on the same HEAD.
  const canReuseLatest =
    !options.forceNew &&
    options.triggerSource !== 'prompt' &&
    options.triggerSource !== 'pre_rewind' &&
    latest !== null &&
    latest.treeHash === treeHash &&
    latest.headCommit === headCommit;

  if (canReuseLatest && latest) {
    return { snapshot: latest, deduplicated: true };
  }

  const changedFiles = await computeDiffPaths(paths, latest?.treeHash ?? null, treeHash);

  // Create a PARENTLESS root commit so `prune` + `git gc --prune=now` genuinely reclaims disk space!
  const storeEnv = makeStoreGitEnv(paths);
  const commitMsg = [
    `collie: ${options.triggerSource}`,
    `worktree: ${paths.worktreeId}`,
    `head: ${headCommit || 'unborn'}`,
    intentSummary ? `intent: ${intentSummary}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const commitRes = await execGit(['commit-tree', treeHash, '-m', commitMsg], {
    cwd: paths.repoRoot,
    env: storeEnv,
  });
  const commitHash = commitRes.stdout.trim();

  // Inherit an existing PASS/FAIL check result only when BOTH exact treeHash and checkCommand match
  const inherited = config.checkCommand
    ? db.findVerifiedByTreeHash(paths.worktreeId, treeHash, config.checkCommand)
    : null;

  const snapshot = db.insertSnapshot({
    worktreeId: paths.worktreeId,
    treeHash,
    commitHash,
    headCommit,
    branch,
    triggerSource: options.triggerSource,
    intentSummary,
    changedFilesCount: changedFiles.length,
    changedFilesSample: changedFiles.slice(0, 5),
    testStatus: inherited?.testStatus ?? 'UNVERIFIED',
    checkCommand: inherited?.checkCommand ?? null,
    checkLabel: inherited?.checkLabel ?? null,
    checkDurationMs: inherited?.checkDurationMs ?? null,
    checkOutput: inherited?.checkOutput ?? null,
    dedupeKey: options.dedupeKey ?? null,
  });

  try {
    await execGit(
      ['update-ref', `refs/collie/${paths.worktreeId}/snapshots/${snapshot.id}`, commitHash],
      { cwd: paths.repoRoot, env: storeEnv },
    );
  } catch (err) {
    db.deleteSnapshotsByIds([snapshot.id]);
    throw err;
  }

  return { snapshot, deduplicated: false };
}

export interface PruneResult {
  deletedCount: number;
  keptCount: number;
  bytesBefore: number;
  bytesAfter: number;
}

function getDirSizeBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        total += fs.statSync(full).size;
      }
    }
  }
  return total;
}

/**
 * Prunes old snapshots according to maxSnapshots / maxAgeDays while protecting:
 * - ALL `pre_rewind` snapshots (never deleted by prune!)
 * - Latest PASS snapshot per branch
 * - Latest snapshot overall
 * Runs `git gc --prune=now` in `store.git` to genuinely reclaim disk space.
 */
export async function pruneSnapshots(
  paths: RepoPaths,
  db: CollieDb,
  config: CollieConfig,
  opts?: { maxSnapshots?: number; maxAgeDays?: number },
): Promise<PruneResult> {
  await ensureStoreInitialized(paths);
  const bytesBefore = getDirSizeBytes(paths.storeGitDir);

  const maxSnapshots = opts?.maxSnapshots ?? config.maxSnapshots;
  const maxAgeDays = opts?.maxAgeDays ?? config.maxAgeDays;
  const cutoffMs = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;

  const all = db.listAllSnapshotsForPrune(paths.worktreeId); // newest first
  const protectedIds = new Set<number>();

  // Protect latest PASS per branch
  const latestPassByBranch = new Set<string>();
  for (const snap of all) {
    if (snap.triggerSource === 'pre_rewind') {
      protectedIds.add(snap.id);
    }
    if (snap.testStatus === 'PASS' && !latestPassByBranch.has(snap.branch)) {
      latestPassByBranch.add(snap.branch);
      protectedIds.add(snap.id);
    }
  }
  if (all[0]) protectedIds.add(all[0].id);

  const toDelete: SnapshotRecord[] = [];
  let nonProtectedKept = 0;

  for (const snap of all) {
    if (protectedIds.has(snap.id)) continue;
    const createdMs = Date.parse(snap.createdAt.replace(' ', 'T') + 'Z');
    const expired = !Number.isNaN(createdMs) && createdMs < cutoffMs;
    if (expired || nonProtectedKept >= maxSnapshots) {
      toDelete.push(snap);
    } else {
      nonProtectedKept += 1;
    }
  }

  const storeEnv = makeStoreGitEnv(paths);
  for (const snap of toDelete) {
    await execGit(['update-ref', '-d', `refs/collie/${paths.worktreeId}/snapshots/${snap.id}`], {
      cwd: paths.repoRoot,
      env: storeEnv,
      allowFailure: true,
    });
  }

  db.deleteSnapshotsByIds(toDelete.map((s) => s.id));

  // Reclaim disk space from unreachable parentless root commits & blobs
  await execGit(['reflog', 'expire', '--expire=now', '--all'], {
    cwd: paths.repoRoot,
    env: storeEnv,
    allowFailure: true,
  });
  await execGit(['gc', '--prune=now', '--quiet'], {
    cwd: paths.repoRoot,
    env: storeEnv,
    allowFailure: true,
  });

  const bytesAfter = getDirSizeBytes(paths.storeGitDir);
  return {
    deletedCount: toDelete.length,
    keptCount: all.length - toDelete.length,
    bytesBefore,
    bytesAfter,
  };
}
