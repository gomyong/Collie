import { spawn } from 'node:child_process';
import type {
  PrBriefReport,
  PrChangedFileStat,
  PrCommitSummary,
  TreeVerificationResult,
} from '@collie-dev/shared';
import { CollieDb } from '../db/sqlite.js';
import { execGit } from '../git/exec.js';
import { findInitializedRepoPaths, type RepoPaths } from '../git/paths.js';
import { getHeadAndBranch } from '../git/store.js';

export interface GeneratePrBriefOptions {
  cwd?: string;
  base?: string;
  includePrompts?: boolean;
}

export interface FormatPrBriefOptions {
  includePrompts?: boolean;
}

export interface GhExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type GhExecutor = (
  args: string[],
  input: string,
  cwd: string,
) => Promise<GhExecResult>;

export interface PostPrBriefOptions {
  cwd: string;
  pr?: string;
  execGh?: GhExecutor;
}

function sanitizeMarkdownInline(text: string): string {
  return text
    .replace(/\r?\n+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/`/g, "'")
    .replace(
      /(^|[^\w])@([a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\/[a-zA-Z0-9_-]+)?)/g,
      '$1@&#8203;$2',
    )
    .replace(/(!?)\[/g, (_match, bang: string) => (bang ? '\\!\\[' : '\\['))
    .replace(/\]/g, '\\]')
    .trim();
}

/**
 * AC-5: Strictly checks whether a completed verification (`PASS` or `FAIL`) exists
 * for this exact Git tree hash. Partial staging, extra untracked files, or `STALE`
 * checks never produce a false `PASS`.
 */
export function verifyExactTreeHash(
  db: CollieDb,
  worktreeId: string,
  treeHash: string,
  context: 'commit' | 'staged',
): TreeVerificationResult {
  const matched = db.findLatestCheckedSnapshotByTreeHash(treeHash);
  if (matched && (matched.testStatus === 'PASS' || matched.testStatus === 'FAIL')) {
    const label = matched.checkLabel ?? 'check';
    return {
      treeHash,
      status: matched.testStatus,
      treeMatched: true,
      checkLabel: label,
      checkDurationMs: matched.checkDurationMs,
      verifiedAt: matched.createdAt,
      reason:
        matched.testStatus === 'PASS'
          ? `Exact Git tree matched passing ${label} check`
          : `Exact Git tree matched failing ${label} check`,
    };
  }

  const hasOtherPass = db.hasAnyPassingSnapshot(worktreeId);
  return {
    treeHash,
    status: 'UNVERIFIED',
    treeMatched: false,
    checkLabel: null,
    checkDurationMs: null,
    verifiedAt: null,
    reason: hasOtherPass
      ? context === 'staged'
        ? 'Staged tree hash differs from verified working tree (partial staging or unverified edits)'
        : 'Commit tree hash differs from verified snapshots (partial staging, extra untracked files, or unverified commit)'
      : 'No completed verification matches this exact Git tree',
  };
}

export async function verifyStagedTree(
  paths: RepoPaths,
  db: CollieDb,
  headTreeHash: string,
): Promise<{ hasStagedChanges: boolean; verification: TreeVerificationResult }> {
  const writeTreeRes = await execGit(['write-tree'], {
    cwd: paths.repoRoot,
    allowFailure: true,
  });

  if (writeTreeRes.exitCode !== 0) {
    return {
      hasStagedChanges: true,
      verification: {
        treeHash: null,
        status: 'UNVERIFIED',
        treeMatched: false,
        checkLabel: null,
        checkDurationMs: null,
        verifiedAt: null,
        reason: 'Index contains unmerged entries or cannot produce a Git tree',
      },
    };
  }

  const stagedTreeHash = writeTreeRes.stdout.trim();
  const hasStagedChanges = stagedTreeHash !== headTreeHash;
  return {
    hasStagedChanges,
    verification: verifyExactTreeHash(db, paths.worktreeId, stagedTreeHash, 'staged'),
  };
}

async function refExists(repoRoot: string, ref: string): Promise<boolean> {
  const res = await execGit(['rev-parse', '--verify', `${ref}^{commit}`], {
    cwd: repoRoot,
    allowFailure: true,
  });
  return res.exitCode === 0;
}

export async function resolveBaseRef(
  repoRoot: string,
  currentBranch: string,
  explicitBase?: string,
): Promise<{ baseRef: string; isSingleRootFallback: boolean }> {
  if (explicitBase && explicitBase.trim().length > 0) {
    const trimmed = explicitBase.trim();
    if (!(await refExists(repoRoot, trimmed))) {
      throw new Error(`Base ref "${trimmed}" was not found in this repository.`);
    }
    return { baseRef: trimmed, isSingleRootFallback: false };
  }

  const candidates: string[] = [];
  const originHead = await execGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
    cwd: repoRoot,
    allowFailure: true,
  });
  if (originHead.exitCode === 0 && originHead.stdout.trim()) {
    candidates.push(originHead.stdout.trim());
  }
  candidates.push('origin/main', 'main', 'origin/master', 'master');

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (candidate === currentBranch) continue;
    if (await refExists(repoRoot, candidate)) {
      return { baseRef: candidate, isSingleRootFallback: false };
    }
  }

  if (await refExists(repoRoot, 'HEAD~1')) {
    return { baseRef: 'HEAD~1', isSingleRootFallback: false };
  }

  return { baseRef: 'HEAD', isSingleRootFallback: true };
}

function parseNumstatZ(output: string): PrChangedFileStat[] {
  const entries = output.split('\0').filter((part) => part.length > 0);
  const files: PrChangedFileStat[] = [];
  for (const entry of entries) {
    const tab1 = entry.indexOf('\t');
    if (tab1 === -1) continue;
    const tab2 = entry.indexOf('\t', tab1 + 1);
    if (tab2 === -1) continue;

    const addStr = entry.slice(0, tab1);
    const delStr = entry.slice(tab1 + 1, tab2);
    const filePath = entry.slice(tab2 + 1);
    if (!filePath) continue;

    files.push({
      path: filePath,
      additions: addStr === '-' ? null : Number(addStr),
      deletions: delStr === '-' ? null : Number(delStr),
    });
  }
  return files;
}

export async function generatePrBrief(
  options: GeneratePrBriefOptions = {},
): Promise<PrBriefReport> {
  const cwd = options.cwd ?? process.cwd();
  const paths = await findInitializedRepoPaths(cwd);
  if (!paths) {
    throw new Error('Collie is not initialized in this repository. Run `collie init` first.');
  }

  const { headCommit, branch } = await getHeadAndBranch(paths.repoRoot);
  if (!headCommit) {
    throw new Error('Cannot generate PR brief: repository has no commits yet.');
  }

  const headTreeHash = (
    await execGit(['rev-parse', 'HEAD^{tree}'], { cwd: paths.repoRoot })
  ).stdout.trim();

  const { baseRef, isSingleRootFallback } = await resolveBaseRef(
    paths.repoRoot,
    branch,
    options.base,
  );

  let mergeBase: string | null = null;
  if (!isSingleRootFallback) {
    const mbRes = await execGit(['merge-base', baseRef, 'HEAD'], {
      cwd: paths.repoRoot,
      allowFailure: true,
    });
    mergeBase = mbRes.exitCode === 0 ? mbRes.stdout.trim() : null;
  }

  const logArgs = isSingleRootFallback
    ? ['log', '-n', '1', '--format=%H%x1f%h%x1f%T%x1f%s%x1f%cI', 'HEAD']
    : ['log', '--reverse', '--format=%H%x1f%h%x1f%T%x1f%s%x1f%cI', `${baseRef}..HEAD`];
  const logRes = await execGit(logArgs, { cwd: paths.repoRoot });

  const diffArgs = isSingleRootFallback
    ? ['diff-tree', '--root', '--no-commit-id', '--numstat', '--no-renames', '-r', '-z', 'HEAD']
    : mergeBase
      ? ['diff', '--numstat', '--no-renames', '-z', mergeBase, 'HEAD']
      : ['diff', '--numstat', '--no-renames', '-z', baseRef, 'HEAD'];
  const diffRes = await execGit(diffArgs, { cwd: paths.repoRoot, allowFailure: true });
  const changedFiles = diffRes.exitCode === 0 ? parseNumstatZ(diffRes.stdout) : [];

  const db = CollieDb.open(paths);
  try {
    const commits: PrCommitSummary[] = [];
    for (const line of logRes.stdout.split('\n')) {
      if (!line.trim()) continue;
      const [sha, shortSha, treeHash, subject, committedAt] = line.split('\x1f');
      if (!sha || !shortSha || !treeHash) continue;
      commits.push({
        sha,
        shortSha,
        treeHash,
        subject: subject ?? '',
        committedAt: committedAt ?? '',
        verification: verifyExactTreeHash(db, paths.worktreeId, treeHash, 'commit'),
      });
    }

    const staged = await verifyStagedTree(paths, db, headTreeHash);

    const relevantHeads = [
      ...(mergeBase ? [mergeBase] : []),
      ...commits.map((c) => c.sha),
      headCommit,
    ];
    const promptIntents =
      options.includePrompts === true
        ? db.listBranchPromptIntents(paths.worktreeId, branch, relevantHeads, 15)
        : [];
    const rewindCount = db.countRewindsForCommits(paths.worktreeId, branch, relevantHeads);

    const verifiedCommitCount = commits.filter((c) => c.verification.status === 'PASS').length;
    const failedCommitCount = commits.filter((c) => c.verification.status === 'FAIL').length;
    const unverifiedCommitCount = commits.length - verifiedCommitCount - failedCommitCount;

    return {
      branch,
      baseRef,
      mergeBase,
      headCommit,
      headTreeHash,
      commits,
      verifiedCommitCount,
      failedCommitCount,
      unverifiedCommitCount,
      staged,
      changedFiles,
      promptIntents,
      rewindCount,
    };
  } finally {
    db.close();
  }
}

function formatVerificationBadge(v: TreeVerificationResult): string {
  if (v.status === 'PASS') return `PASS (${sanitizeMarkdownInline(v.checkLabel ?? 'check')})`;
  if (v.status === 'FAIL') return `FAIL (${sanitizeMarkdownInline(v.checkLabel ?? 'check')})`;
  return 'UNVERIFIED';
}

export function formatPrBriefMarkdown(
  report: PrBriefReport,
  options: FormatPrBriefOptions = {},
): string {
  const includePrompts = options.includePrompts === true;
  const lines: string[] = [];

  lines.push('<!-- collie-pr-brief -->');
  lines.push('## Collie Verification Brief');
  lines.push('');

  const totalAdds = report.changedFiles.reduce((acc, f) => acc + (f.additions ?? 0), 0);
  const totalDels = report.changedFiles.reduce((acc, f) => acc + (f.deletions ?? 0), 0);

  lines.push(
    `- **Branch:** \`${sanitizeMarkdownInline(report.branch)}\` -> \`${sanitizeMarkdownInline(report.baseRef)}\``,
  );
  lines.push(
    report.commits.length === 0
      ? `- **Commit verification:** 0 commits ahead of \`${sanitizeMarkdownInline(report.baseRef)}\``
      : `- **Commit verification:** ${report.verifiedCommitCount}/${report.commits.length} verified PASS` +
          (report.failedCommitCount > 0 ? `, ${report.failedCommitCount} FAIL` : '') +
          (report.unverifiedCommitCount > 0 ? `, ${report.unverifiedCommitCount} UNVERIFIED` : ''),
  );
  lines.push(
    `- **Changed files:** ${report.changedFiles.length} file(s) (+${totalAdds} / -${totalDels})`,
  );

  if (report.staged.hasStagedChanges) {
    const stagedBadge = formatVerificationBadge(report.staged.verification);
    lines.push(
      `- **Staged index (uncommitted):** ${stagedBadge} — ${sanitizeMarkdownInline(report.staged.verification.reason)}`,
    );
  }

  if (report.rewindCount > 0) {
    lines.push(`- **Local recoveries:** ${report.rewindCount} Collie rewind(s) during branch work`);
  }

  lines.push('');

  if (report.commits.length > 0) {
    lines.push('### Commits');
    lines.push('');
    lines.push('| Commit | Subject | Verification |');
    lines.push('| --- | --- | --- |');
    for (const commit of report.commits) {
      const badge = formatVerificationBadge(commit.verification);
      lines.push(
        `| \`${commit.shortSha}\` | ${sanitizeMarkdownInline(commit.subject)} | ${badge} |`,
      );
    }
    lines.push('');
  } else {
    lines.push(`_No commits ahead of \`${sanitizeMarkdownInline(report.baseRef)}\`._`);
    lines.push('');
  }

  if (includePrompts && report.promptIntents.length > 0) {
    lines.push('### Recorded Prompt Checkpoints');
    lines.push('');
    for (const intent of report.promptIntents) {
      lines.push(`- ${sanitizeMarkdownInline(intent)}`);
    }
    lines.push('');
  }

  lines.push(
    '_Verification badges reflect exact Git tree-hash matches against local Collie checks. Commits with partial staging or unverified changes are marked UNVERIFIED._',
  );

  return `${lines.join('\n')}\n`;
}

const defaultGhExecutor: GhExecutor = (args, input, cwd) =>
  new Promise((resolve, reject) => {
    const child = spawn('gh', args, {
      cwd,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
    child.stdin.end(input, 'utf8');
  });

export async function postPrBriefWithGh(
  markdown: string,
  options: PostPrBriefOptions,
): Promise<{ stdout: string }> {
  const args = ['pr', 'comment'];
  if (options.pr !== undefined) {
    const prNum = options.pr.trim();
    if (!/^[1-9]\d*$/.test(prNum)) {
      throw new Error(`Invalid --pr value "${options.pr}". Expected a positive PR number.`);
    }
    args.push(prNum);
  }
  args.push('--body-file', '-');

  const execGh = options.execGh ?? defaultGhExecutor;
  let result: GhExecResult;
  try {
    result = await execGh(args, markdown, options.cwd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new Error(
        'GitHub CLI (`gh`) is not installed. Install it from https://cli.github.com/ or copy the output of `collie pr-brief` manually.',
      );
    }
    throw err;
  }

  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
    throw new Error(`Failed to post PR comment via \`gh pr comment\`: ${detail}`);
  }

  return { stdout: result.stdout.trim() };
}
