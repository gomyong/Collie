import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CollieConfig,
  ProtectedCommitFile,
  QuarantinedFile,
  RewindJournal,
  RewindPlan,
  RewindResult,
  SnapshotRecord,
  TestStatus,
} from '@collie-dev/shared';
import { matchesExcludePattern } from '../config/config.js';
import type { CollieDb } from '../db/sqlite.js';
import { runShellCheck } from '../watcher/runner.js';
import { execGit, execGitBuffer } from './exec.js';
import type { RepoPaths } from './paths.js';
import { captureSnapshot, getHeadAndBranch, makeStoreGitEnv } from './store.js';

interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  filePath: string;
}

function parseLsTreeOutput(raw: string): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  for (const record of raw.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).split(' ');
    const filePath = record.slice(tabIdx + 1);
    const mode = meta[0];
    const type = meta[1];
    const oid = meta[2];
    if (mode && type && oid && filePath) {
      entries.set(filePath, { mode, type, oid, filePath });
    }
  }
  return entries;
}

async function listStoreTree(paths: RepoPaths, commitOrTree: string): Promise<Map<string, TreeEntry>> {
  const res = await execGit(['ls-tree', '-r', '-z', commitOrTree], {
    cwd: paths.repoRoot,
    env: makeStoreGitEnv(paths),
  });
  return parseLsTreeOutput(res.stdout);
}

async function listMainHeadTree(paths: RepoPaths, headCommit: string): Promise<Map<string, TreeEntry>> {
  if (!headCommit) return new Map();
  const res = await execGit(['ls-tree', '-r', '-z', headCommit], {
    cwd: paths.repoRoot,
    allowFailure: true,
  });
  if (res.exitCode !== 0) return new Map();
  return parseLsTreeOutput(res.stdout);
}

async function listMainIndexTree(paths: RepoPaths): Promise<Map<string, { mode: string; oid: string }>> {
  const res = await execGit(['ls-files', '--stage', '-z'], {
    cwd: paths.repoRoot,
    allowFailure: true,
  });
  const map = new Map<string, { mode: string; oid: string }>();
  if (res.exitCode !== 0) return map;
  for (const record of res.stdout.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).split(' ');
    const filePath = record.slice(tabIdx + 1);
    if (meta[0] && meta[1] && filePath) {
      map.set(filePath, { mode: meta[0], oid: meta[1] });
    }
  }
  return map;
}

async function getLastCommitForFile(
  repoRoot: string,
  filePath: string,
): Promise<{ sha: string; author: string; subject: string }> {
  const res = await execGit(['log', '-1', '--format=%H%x00%an%x00%s', 'HEAD', '--', filePath], {
    cwd: repoRoot,
    allowFailure: true,
  });
  const [sha = 'HEAD', author = 'unknown', subject = ''] = res.stdout.trim().split('\0');
  return { sha, author, subject };
}

/**
 * Computes a file-level 3-way rewind plan:
 * - If `target.headCommit === currentHead` OR `target(F).oid === HEAD(F).oid`:
 *     Safe to restore F directly (handles `PASS -> commit -> break -> rewind` in 1 step!)
 * - If `target(F).oid !== HEAD(F).oid`:
 *     Protected by default (protects pulled teammate commits & warns on AI-committed broken code)
 * - Newer untracked files (not in target, not in HEAD):
 *     Preserved by default; quarantined only if recheck fails & user agrees.
 */
export async function planRewind(
  paths: RepoPaths,
  db: CollieDb,
  config: CollieConfig,
  targetSnapshotId: number,
): Promise<RewindPlan> {
  const targetSnapshot = db.getSnapshotById(targetSnapshotId);
  if (!targetSnapshot) {
    throw new Error(`Snapshot #${targetSnapshotId} not found.`);
  }

  const { headCommit: currentHeadCommit } = await getHeadAndBranch(paths.repoRoot);
  const [targetEntries, headEntries] = await Promise.all([
    listStoreTree(paths, targetSnapshot.commitHash),
    listMainHeadTree(paths, currentHeadCommit),
  ]);

  const sameHead = targetSnapshot.headCommit === currentHeadCommit;

  const filesToRestore: string[] = [];
  const filesToRecreate: string[] = [];
  const protectedCommittedFiles: ProtectedCommitFile[] = [];

  // Check every file present in target snapshot
  for (const [relPath, targetEntry] of targetEntries.entries()) {
    const absPath = path.join(paths.repoRoot, relPath);
    const existsNow = (() => {
      try {
        fs.lstatSync(absPath);
        return true;
      } catch {
        return false;
      }
    })();

    const headEntry = headEntries.get(relPath);
    const matchesHead = sameHead || (headEntry !== undefined && headEntry.oid === targetEntry.oid);

    if (!matchesHead) {
      // File was changed (or deleted) in a commit between target and HEAD
      const info = await getLastCommitForFile(paths.repoRoot, relPath);
      protectedCommittedFiles.push({
        path: relPath,
        commitSha: info.sha,
        commitAuthor: info.author,
        commitSubject: info.subject,
      });
      continue;
    }

    if (!existsNow) {
      filesToRecreate.push(relPath);
      continue;
    }

    // Check if current working tree differs from target blob
    const currentBlob = await hashWorkingFile(paths, relPath);
    if (currentBlob !== targetEntry.oid) {
      filesToRestore.push(relPath);
    }
  }

  // Find untracked non-ignored files created after target snapshot
  const untrackedRes = await execGit(['ls-files', '--others', '--exclude-standard', '-z'], {
    cwd: paths.repoRoot,
  });
  const newerUntrackedFiles = untrackedRes.stdout
    .split('\0')
    .filter(Boolean)
    .filter((rel) => !targetEntries.has(rel) && !headEntries.has(rel))
    .filter((rel) => !matchesExcludePattern(rel, config.excludePatterns));

  return {
    targetSnapshot,
    currentHeadCommit,
    filesToRestore: filesToRestore.sort(),
    filesToRecreate: filesToRecreate.sort(),
    protectedCommittedFiles: protectedCommittedFiles.sort((a, b) => a.path.localeCompare(b.path)),
    newerUntrackedFiles: newerUntrackedFiles.sort(),
  };
}

async function hashWorkingFile(paths: RepoPaths, relPath: string): Promise<string | null> {
  const absPath = path.join(paths.repoRoot, relPath);
  try {
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(absPath);
      // Git stores symlink target path as blob content
      const buf = Buffer.from(target, 'utf8');
      const header = Buffer.from(`blob ${buf.length}\0`, 'utf8');
      return crypto.createHash('sha1').update(header).update(buf).digest('hex');
    }
    const res = await execGit(['hash-object', '--', relPath], {
      cwd: paths.repoRoot,
      allowFailure: true,
    });
    return res.exitCode === 0 ? res.stdout.trim() : null;
  } catch {
    return null;
  }
}

function moveFileSafe(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV') throw err;
    fs.copyFileSync(src, dest);
    fs.rmSync(src, { force: true });
  }
}

/**
 * Restores a single file from `store.git` into the working tree using `git cat-file --filters`
 * so `.gitattributes` (CRLF, clean/smudge filters, LFS) and executable/symlink modes are preserved.
 */
async function restoreFileFromStore(
  paths: RepoPaths,
  commitHash: string,
  entry: TreeEntry,
): Promise<void> {
  const absPath = path.join(paths.repoRoot, entry.filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });

  if (entry.mode === '120000') {
    const rawTarget = await execGitBuffer(['cat-file', 'blob', `${commitHash}:${entry.filePath}`], {
      cwd: paths.repoRoot,
      env: makeStoreGitEnv(paths),
    });
    fs.rmSync(absPath, { force: true });
    fs.symlinkSync(rawTarget.toString('utf8'), absPath);
    return;
  }

  // `git cat-file --filters <commit>:<path>` applies smudge/CRLF filters using work-tree .gitattributes
  // We also pass `-c` / main repo config so custom filter drivers defined in `.git/config` are respected.
  const filteredBuf = await readBlobWithMainFilters(paths, commitHash, entry.filePath);

  // Atomic temp-file write + rename inside target directory with cleanup on failure
  const tmpFile = `${absPath}.collie_tmp_${process.pid}`;
  try {
    fs.writeFileSync(tmpFile, filteredBuf);
    if (entry.mode === '100755') {
      fs.chmodSync(tmpFile, 0o755);
    }
    fs.renameSync(tmpFile, absPath);
  } catch (err) {
    fs.rmSync(tmpFile, { force: true });
    throw err;
  }
}

/**
 * Applies main repo's `.git/config` filter definitions (CRLF, custom clean/smudge filters, LFS)
 * while reading blob content from `store.git`.
 */
async function readBlobWithMainFilters(
  paths: RepoPaths,
  commitHash: string,
  filePath: string,
): Promise<Buffer> {
  // Check if main repo config exists so custom filter.<name>.smudge drivers are loaded
  const mainConfig = path.join(paths.gitCommonDir, 'config');
  const args = fs.existsSync(mainConfig)
    ? ['-c', `include.path=${mainConfig}`, 'cat-file', '--filters', `${commitHash}:${filePath}`]
    : ['cat-file', '--filters', `${commitHash}:${filePath}`];

  return execGitBuffer(args, {
    cwd: paths.repoRoot,
    env: makeStoreGitEnv(paths),
  });
}

export function readRewindJournal(paths: RepoPaths): RewindJournal | null {
  if (!fs.existsSync(paths.journalPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(paths.journalPath, 'utf8')) as RewindJournal;
  } catch (err) {
    throw new Error(
      `Corrupted rewind journal at ${paths.journalPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function writeRewindJournal(paths: RepoPaths, journal: RewindJournal): void {
  fs.writeFileSync(paths.journalPath, `${JSON.stringify(journal, null, 2)}\n`, 'utf8');
}

export function clearRewindJournal(paths: RepoPaths): void {
  fs.rmSync(paths.journalPath, { force: true });
}

export interface ExecuteRewindOptions {
  targetSnapshotId: number;
  failureNote?: string | null;
  includeCommitted?: boolean;
  noRecheck?: boolean;
  /** Internal test hook for simulating a crash mid-rewind (C-5) */
  onAfterFirstFileRestored?: () => void;
}

/**
 * Executes a commit-free, crash-safe working-tree restore:
 * 1. Captures `pre_rewind` safety snapshot & writes crash-recovery journal
 * 2. Restores files using `git cat-file --filters` (never touches HEAD or .git/index)
 * 3. Detects stale staged changes in `.git/index` (A-6)
 * 4. Runs automatic recheck unless `--no-recheck` (A-2)
 */
export async function executeRewind(
  paths: RepoPaths,
  db: CollieDb,
  config: CollieConfig,
  options: ExecuteRewindOptions,
): Promise<{ result: RewindResult; rewindId: number }> {
  const plan = await planRewind(paths, db, config, options.targetSnapshotId);
  const latestBefore = db.getLatestSnapshot(paths.worktreeId, { excludePreRewind: true });

  // 1. Always capture `pre_rewind` safety snapshot FIRST (protected from prune!)
  const { snapshot: preRewind } = await captureSnapshot(paths, db, config, {
    triggerSource: 'pre_rewind',
    intentSummary: `Pre-rewind backup before restoring #${plan.targetSnapshot.id}`,
    forceNew: true,
  });

  const targetEntries = await listStoreTree(paths, plan.targetSnapshot.commitHash);
  const filesToWrite = [
    ...plan.filesToRestore,
    ...plan.filesToRecreate,
    ...(options.includeCommitted ? plan.protectedCommittedFiles.map((f) => f.path) : []),
  ];

  const plannedRecreatedFiles = filesToWrite.filter((relPath) => {
    try {
      fs.lstatSync(path.join(paths.repoRoot, relPath));
      return false;
    } catch {
      return true;
    }
  });

  // 2. Write crash-recovery journal BEFORE mutating any working-tree files
  const journal: RewindJournal = {
    startedAt: new Date().toISOString(),
    preRewindSnapshotId: preRewind.id,
    targetSnapshotId: plan.targetSnapshot.id,
    quarantinedFiles: [],
    recreatedFiles: plannedRecreatedFiles,
  };
  writeRewindJournal(paths, journal);

  const restoredFiles: string[] = [];
  const recreatedFiles: string[] = [];
  const recreateSet = new Set(plannedRecreatedFiles);

  for (let i = 0; i < filesToWrite.length; i += 1) {
    const relPath = filesToWrite[i]!;
    const entry = targetEntries.get(relPath);
    if (!entry) continue;
    await restoreFileFromStore(paths, plan.targetSnapshot.commitHash, entry);
    if (recreateSet.has(relPath)) {
      recreatedFiles.push(relPath);
    } else {
      restoredFiles.push(relPath);
    }
    if (i === 0 && options.onAfterFirstFileRestored) {
      options.onAfterFirstFileRestored();
    }
  }

  // 3. Check for stale staged changes in `.git/index` (A-6)
  const stagedEntries = await listMainIndexTree(paths);
  const headEntries = await listMainHeadTree(paths, plan.currentHeadCommit);
  const staleStagedFiles: string[] = [];

  for (const relPath of [...restoredFiles, ...recreatedFiles]) {
    const staged = stagedEntries.get(relPath);
    const targetEntry = targetEntries.get(relPath);
    const headEntry = headEntries.get(relPath);
    if (!staged || !targetEntry) continue;
    // Warn if the staged version differs from the restored working-tree file AND differs from HEAD
    // (meaning the user/AI staged broken edits that would be committed on next `git commit`)
    if (staged.oid !== targetEntry.oid && (!headEntry || staged.oid !== headEntry.oid)) {
      staleStagedFiles.push(relPath);
    }
  }

  // 4. Automatic recheck (A-2)
  let recheckStatus: TestStatus | null = null;
  let recheckOutput: string | null = null;
  if (!options.noRecheck && config.checkCommand) {
    const res = await runShellCheck(config.checkCommand, paths.repoRoot, config.checkTimeoutMs);
    if (res.timedOut) {
      recheckStatus = 'FAIL';
    } else if (res.exitCode === 0) {
      recheckStatus = 'PASS';
    } else if (res.exitCode === 5 && /\bpytest\b/.test(config.checkCommand)) {
      recheckStatus = 'UNVERIFIED';
    } else {
      recheckStatus = 'FAIL';
    }
    recheckOutput = res.output || null;
  }

  // Save failure note if provided
  const failureNote = options.failureNote?.trim() || null;
  if (failureNote) {
    db.updateFailureNote(plan.targetSnapshot.id, failureNote, latestBefore?.id);
  }

  const rewindId = db.recordRewind({
    worktreeId: paths.worktreeId,
    preRewindSnapshotId: preRewind.id,
    targetSnapshotId: plan.targetSnapshot.id,
    quarantinedFiles: [],
    recreatedFiles,
    failureNote,
  });

  // Clear crash journal after successful completion
  clearRewindJournal(paths);

  const skippedCommittedFiles = options.includeCommitted ? [] : plan.protectedCommittedFiles;

  return {
    rewindId,
    result: {
      targetSnapshot: plan.targetSnapshot,
      preRewindSnapshotId: preRewind.id,
      restoredFiles,
      recreatedFiles,
      skippedCommittedFiles,
      preservedUntrackedFiles: plan.newerUntrackedFiles,
      quarantinedFiles: [],
      staleStagedFiles,
      recheckStatus,
      recheckOutput,
      failureNote,
    },
  };
}

/**
 * Identifies which newer untracked files are likely causing the check failure
 * (prioritizing files explicitly mentioned in compiler/test output).
 */
export function identifySuspectUntrackedFiles(
  recheckOutput: string | null,
  newerUntrackedFiles: string[],
): { suspects: string[]; others: string[] } {
  if (!recheckOutput || newerUntrackedFiles.length === 0) {
    return { suspects: [], others: [...newerUntrackedFiles] };
  }

  const normalizedOut = recheckOutput.replace(/\\/g, '/');
  const suspects: string[] = [];
  const others: string[] = [];

  for (const file of newerUntrackedFiles) {
    const normFile = file.replace(/\\/g, '/');
    const base = path.posix.basename(normFile);
    if (normalizedOut.includes(normFile) || normalizedOut.includes(base)) {
      suspects.push(file);
    } else {
      others.push(file);
    }
  }

  return { suspects, others };
}

/**
 * Reversibly moves approved breaking untracked files into `~/.collie/repos/<id>/quarantine/<rewindId>/`
 * and re-runs the configured check command (A-2).
 */
export async function quarantineUntrackedFiles(
  paths: RepoPaths,
  db: CollieDb,
  config: CollieConfig,
  rewindId: number,
  filesToQuarantine: string[],
): Promise<{
  quarantinedFiles: QuarantinedFile[];
  recheckStatus: TestStatus | null;
  recheckOutput: string | null;
}> {
  const quarantineDir = path.join(paths.quarantineRoot, `rewind_${rewindId}_${Date.now()}`);
  fs.mkdirSync(quarantineDir, { recursive: true });

  const moved: QuarantinedFile[] = [];
  for (const relPath of filesToQuarantine) {
    const src = path.join(paths.repoRoot, relPath);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(quarantineDir, relPath);
    moveFileSafe(src, dest);
    moved.push({ originalPath: relPath, quarantinePath: dest });
  }

  db.updateRewindQuarantinedFiles(rewindId, moved);

  let recheckStatus: TestStatus | null = null;
  let recheckOutput: string | null = null;
  if (config.checkCommand) {
    const res = await runShellCheck(config.checkCommand, paths.repoRoot, config.checkTimeoutMs);
    if (res.timedOut) {
      recheckStatus = 'FAIL';
    } else if (res.exitCode === 0) {
      recheckStatus = 'PASS';
    } else if (res.exitCode === 5 && /\bpytest\b/.test(config.checkCommand)) {
      recheckStatus = 'UNVERIFIED';
    } else {
      recheckStatus = 'FAIL';
    }
    recheckOutput = res.output || null;
  }

  return { quarantinedFiles: moved, recheckStatus, recheckOutput };
}

/**
 * One-command undo of the latest rewind (A-4):
 * restores all files from the `pre_rewind` snapshot AND restores any quarantined files back to their original paths.
 */
export async function executeUndo(
  paths: RepoPaths,
  db: CollieDb,
): Promise<{
  preRewindSnapshot: SnapshotRecord;
  restoredFiles: string[];
  restoredQuarantinedFiles: string[];
  quarantinedRecreatedFiles: QuarantinedFile[];
  skippedModifiedRecreatedFiles: string[];
}> {
  // If a crash journal exists, roll back using that journal's pre_rewind snapshot!
  const journal = readRewindJournal(paths);
  const history = db.getLatestUndoableRewind(paths.worktreeId);

  const preRewindId = journal?.preRewindSnapshotId ?? history?.preRewindSnapshotId;
  if (!preRewindId) {
    throw new Error('No previous rewind found to undo.');
  }

  const preSnap = db.getSnapshotById(preRewindId);
  if (!preSnap) {
    throw new Error(`Pre-rewind snapshot #${preRewindId} not found.`);
  }

  const entries = await listStoreTree(paths, preSnap.commitHash);
  const restoredFiles: string[] = [];

  for (const entry of entries.values()) {
    const currentHash = await hashWorkingFile(paths, entry.filePath);
    if (currentHash !== entry.oid) {
      await restoreFileFromStore(paths, preSnap.commitHash, entry);
      restoredFiles.push(entry.filePath);
    }
  }

  // Safely quarantine files that were recreated by rewind and remained unmodified since rewind;
  // leave any user-modified files untouched and report them clearly (A-2).
  const recreatedPaths = journal?.recreatedFiles ?? history?.recreatedFiles ?? [];
  const targetSnapshotId = journal?.targetSnapshotId ?? history?.targetSnapshotId;
  const targetSnap = targetSnapshotId ? db.getSnapshotById(targetSnapshotId) : null;
  const targetEntries = targetSnap ? await listStoreTree(paths, targetSnap.commitHash) : new Map();

  const quarantinedRecreatedFiles: QuarantinedFile[] = [];
  const skippedModifiedRecreatedFiles: string[] = [];
  let undoQuarantineDir: string | null = null;

  for (const relPath of recreatedPaths) {
    const absPath = path.join(paths.repoRoot, relPath);
    try {
      fs.lstatSync(absPath);
    } catch {
      // Not present in working tree (e.g. crash occurred before recreating it or user deleted it)
      continue;
    }

    const currentHash = await hashWorkingFile(paths, relPath);
    const expectedEntry = targetEntries.get(relPath);
    if (expectedEntry && currentHash === expectedEntry.oid) {
      undoQuarantineDir ??= path.join(paths.quarantineRoot, `undo_${Date.now()}`);
      const dest = path.join(undoQuarantineDir, relPath);
      moveFileSafe(absPath, dest);
      quarantinedRecreatedFiles.push({ originalPath: relPath, quarantinePath: dest });
    } else {
      skippedModifiedRecreatedFiles.push(relPath);
    }
  }

  const quarantined = journal?.quarantinedFiles ?? history?.quarantinedFiles ?? [];
  const restoredQuarantinedFiles: string[] = [];
  for (const item of quarantined) {
    if (!fs.existsSync(item.quarantinePath)) continue;
    const dest = path.join(paths.repoRoot, item.originalPath);
    moveFileSafe(item.quarantinePath, dest);
    restoredQuarantinedFiles.push(item.originalPath);
  }

  if (journal) {
    clearRewindJournal(paths);
  } else if (history) {
    db.markRewindUndone(history.id);
  }

  return {
    preRewindSnapshot: preSnap,
    restoredFiles: restoredFiles.sort(),
    restoredQuarantinedFiles: restoredQuarantinedFiles.sort(),
    quarantinedRecreatedFiles: quarantinedRecreatedFiles.sort((a, b) =>
      a.originalPath.localeCompare(b.originalPath),
    ),
    skippedModifiedRecreatedFiles: skippedModifiedRecreatedFiles.sort(),
  };
}
