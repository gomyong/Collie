import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execGit } from './exec.js';

export interface RepoPaths {
  repoRoot: string;
  gitDir: string;
  gitCommonDir: string;
  collieIdFile: string;
  repoId: string;
  worktreeId: string;
  collieHome: string;
  repoDataDir: string;
  storeGitDir: string;
  dbPath: string;
  configPath: string;
  quarantineRoot: string;
  journalPath: string;
}

export function getCollieHome(): string {
  const override = process.env.COLLIE_HOME;
  if (override && override.trim().length > 0) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.collie');
}

function sanitizeWorktreeId(gitDir: string, gitCommonDir: string): string {
  const normDir = path.resolve(gitDir);
  const normCommon = path.resolve(gitCommonDir);
  if (normDir === normCommon) {
    return 'main';
  }
  const base = path.basename(normDir).replace(/[^a-zA-Z0-9._-]/g, '_');
  const shortHash = crypto.createHash('sha1').update(normDir).digest('hex').slice(0, 8);
  return `wt_${base}_${shortHash}`;
}

async function resolveGitDirs(cwd: string): Promise<{
  repoRoot: string;
  gitDir: string;
  gitCommonDir: string;
} | null> {
  const res = await execGit(
    [
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
    ],
    { cwd, allowFailure: true },
  );
  if (res.exitCode !== 0) return null;
  const lines = res.stdout.trim().split(/\r?\n/);
  if (lines.length < 3 || !lines[0] || !lines[1] || !lines[2]) return null;
  return {
    repoRoot: path.resolve(lines[0]),
    gitDir: path.resolve(lines[1]),
    gitCommonDir: path.resolve(lines[2]),
  };
}

/**
 * Resolves Collie paths for an ALREADY initialized repository.
 * Returns null if `cwd` is not inside a Git repo or Collie has not been initialized there.
 */
export async function findInitializedRepoPaths(cwd: string): Promise<RepoPaths | null> {
  const dirs = await resolveGitDirs(cwd);
  if (!dirs) return null;

  const collieIdFile = path.join(dirs.gitCommonDir, 'collie-id');
  if (!fs.existsSync(collieIdFile)) {
    return null;
  }

  const repoId = fs.readFileSync(collieIdFile, 'utf8').trim();
  if (!repoId) return null;

  return buildRepoPaths(dirs, collieIdFile, repoId);
}

/**
 * Resolves or creates `<git-common-dir>/collie-id` and `~/.collie/repos/<repo-id>/`.
 * Throws if `cwd` is not inside a Git repository.
 */
export async function ensureRepoPaths(cwd: string): Promise<RepoPaths> {
  const dirs = await resolveGitDirs(cwd);
  if (!dirs) {
    throw new Error(`Not inside a Git repository: ${cwd}`);
  }

  const collieIdFile = path.join(dirs.gitCommonDir, 'collie-id');
  let repoId: string;
  if (fs.existsSync(collieIdFile)) {
    repoId = fs.readFileSync(collieIdFile, 'utf8').trim();
  } else {
    repoId = crypto.randomUUID();
    fs.writeFileSync(collieIdFile, `${repoId}\n`, 'utf8');
  }

  if (!repoId) {
    repoId = crypto.randomUUID();
    fs.writeFileSync(collieIdFile, `${repoId}\n`, 'utf8');
  }

  const paths = buildRepoPaths(dirs, collieIdFile, repoId);
  fs.mkdirSync(paths.repoDataDir, { recursive: true });
  return paths;
}

function buildRepoPaths(
  dirs: { repoRoot: string; gitDir: string; gitCommonDir: string },
  collieIdFile: string,
  repoId: string,
): RepoPaths {
  const collieHome = getCollieHome();
  const repoDataDir = path.join(collieHome, 'repos', repoId);
  const worktreeId = sanitizeWorktreeId(dirs.gitDir, dirs.gitCommonDir);
  return {
    repoRoot: dirs.repoRoot,
    gitDir: dirs.gitDir,
    gitCommonDir: dirs.gitCommonDir,
    collieIdFile,
    repoId,
    worktreeId,
    collieHome,
    repoDataDir,
    storeGitDir: path.join(repoDataDir, 'store.git'),
    dbPath: path.join(repoDataDir, 'state.db'),
    configPath: path.join(repoDataDir, 'config.json'),
    quarantineRoot: path.join(repoDataDir, 'quarantine'),
    journalPath: path.join(repoDataDir, `rewind-in-progress_${worktreeId}.json`),
  };
}

export function createTempIndexPath(paths: RepoPaths): string {
  const rand = crypto.randomBytes(4).toString('hex');
  return path.join(paths.repoDataDir, `tmp_index_${paths.worktreeId}_${process.pid}_${rand}`);
}
