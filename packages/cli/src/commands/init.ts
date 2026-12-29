import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CollieConfig, SupportedAgent } from '@collie-dev/shared';
import {
  createDefaultConfig,
  inferCheckCommand,
  loadConfig,
  saveConfig,
  type SuggestedCheck,
} from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { execGit, isGitInstalled } from '../git/exec.js';
import { ensureRepoPaths, type RepoPaths } from '../git/paths.js';
import { installPrePushHook, type PrePushInstallResult } from '../git/pre-push.js';
import { captureSnapshot, ensureStoreInitialized } from '../git/store.js';
import { getHookAdapter, listHookAdapters } from '../hooks/registry.js';
import { getUserHomeDir, type HookInstallResult } from '../hooks/types.js';
import { runCheckForSnapshot } from '../watcher/runner.js';

function quoteShellArg(arg: string): string {
  return `"${arg.replace(/"/g, '\\"')}"`;
}

export function resolveDefaultCollieCommand(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(thisDir, '..', 'index.js');
  const cliEntry = fs.existsSync(candidate)
    ? candidate
    : path.resolve(thisDir, '..', '..', 'dist', 'index.js');
  return `${quoteShellArg(process.execPath)} ${quoteShellArg(cliEntry)}`;
}

export function isNpxCacheCommand(commandOrPath: string): boolean {
  return /(?:^|[\\/])_npx(?:[\\/]|$)/.test(commandOrPath);
}

const DEFAULT_GITIGNORE_CONTENT = `node_modules/\n.env\n.env.*\ndist/\n.next/\ncoverage/\n`;

function sameRealPath(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

export interface PrepareNonGitDirOptions {
  cwd: string;
  homeDir?: string;
  confirmGitInit?: () => Promise<boolean>;
  confirmGitignore?: () => Promise<boolean>;
}

export type PrepareNonGitDirResult =
  | { status: 'already_git'; createdGitignore: false }
  | { status: 'git_missing'; createdGitignore: false }
  | { status: 'blocked_home'; createdGitignore: false }
  | { status: 'declined'; createdGitignore: false }
  | { status: 'initialized_git'; createdGitignore: boolean };

/**
 * Handles running `collie init` in a folder that is not yet a Git repository:
 * - Checks that `git` is installed
 * - Refuses to initialize in the user's home directory
 * - Never creates `.git` or `.gitignore` without explicit user consent
 * - Optionally creates `.gitignore` with `node_modules/`, `.env`, `dist/`, `.next/`, and `coverage/` if absent and approved
 */
export async function prepareNonGitDirForInit(
  options: PrepareNonGitDirOptions,
): Promise<PrepareNonGitDirResult> {
  if (!(await isGitInstalled(options.cwd))) {
    return { status: 'git_missing', createdGitignore: false };
  }

  const homeDir = getUserHomeDir(options.homeDir);
  if (sameRealPath(options.cwd, homeDir)) {
    return { status: 'blocked_home', createdGitignore: false };
  }

  const gitCheck = await execGit(['rev-parse', '--is-inside-work-tree'], {
    cwd: options.cwd,
    allowFailure: true,
  });
  if (gitCheck.exitCode === 0 && gitCheck.stdout.trim() === 'true') {
    return { status: 'already_git', createdGitignore: false };
  }

  if (!options.confirmGitInit) {
    return { status: 'declined', createdGitignore: false };
  }

  const agreedGit = await options.confirmGitInit();
  if (!agreedGit) {
    return { status: 'declined', createdGitignore: false };
  }

  await execGit(['init', '-b', 'main'], { cwd: options.cwd });

  let createdGitignore = false;
  const gitignorePath = path.join(options.cwd, '.gitignore');
  if (!fs.existsSync(gitignorePath) && options.confirmGitignore) {
    const agreedIgnore = await options.confirmGitignore();
    if (agreedIgnore) {
      fs.writeFileSync(gitignorePath, DEFAULT_GITIGNORE_CONTENT, 'utf8');
      createdGitignore = true;
    }
  }

  return { status: 'initialized_git', createdGitignore };
}

export interface InitRepoOptions {
  cwd: string;
  homeDir?: string;
  installHooks?: boolean;
  installPrePush?: boolean;
  agents?: SupportedAgent[];
  collieCommand?: string;
  checkCommandOverride?: string | null;
  checkLabelOverride?: string | null;
  runBaselineCheck?: boolean;
  selectSuggestedCheck?: (candidates: SuggestedCheck[]) => Promise<SuggestedCheck | null>;
}

export interface InitRepoResult {
  paths: RepoPaths;
  config: CollieConfig;
  inferredWarning?: string;
  npxWarning?: string;
  suggestedChecks: SuggestedCheck[];
  hookResults: HookInstallResult[];
  prePushResult?: PrePushInstallResult;
  initialSnapshotId: number;
  baselineStatus: string;
}

/**
 * Zero-footprint repository initialization:
 * - Creates only `<git-common-dir>/collie-id` (36B UUID) — zero files in working tree!
 * - Initializes standalone `~/.collie/repos/<id>/store.git` + `state.db` + `config.json`
 * - Infers check command (handling Vite solution-style tsconfig & testless Python repos)
 * - Installs global agent hooks for detected (or requested) agents in priority order
 */
export async function initRepository(options: InitRepoOptions): Promise<InitRepoResult> {
  const paths = await ensureRepoPaths(options.cwd);
  await ensureStoreInitialized(paths);

  const inferred = inferCheckCommand(paths.repoRoot);
  const existing = loadConfig(paths);
  let checkCommand =
    options.checkCommandOverride !== undefined
      ? options.checkCommandOverride
      : (existing.checkCommand ?? inferred.checkCommand);
  let checkLabel =
    options.checkLabelOverride !== undefined
      ? options.checkLabelOverride
      : (existing.checkLabel ?? inferred.checkLabel);

  if (
    options.checkCommandOverride === undefined &&
    !checkCommand &&
    inferred.suggestedChecks.length > 0 &&
    options.selectSuggestedCheck
  ) {
    const chosen = await options.selectSuggestedCheck(inferred.suggestedChecks);
    if (chosen) {
      checkCommand = chosen.command;
      checkLabel = chosen.label;
    }
  }

  const config = createDefaultConfig({
    ...existing,
    checkCommand,
    checkLabel,
  });
  saveConfig(paths, config);

  const collieCmd = options.collieCommand ?? resolveDefaultCollieCommand();
  const npxWarning = isNpxCacheCommand(collieCmd)
    ? 'Running from an npx cache path — cached hooks can break when npx clears its cache, and `collie` is not installed globally. Install globally with `npm install -g @collie-dev/cli` and re-run `collie init`.'
    : undefined;

  const hookResults: HookInstallResult[] = [];
  if (options.installHooks !== false) {
    const homeDir = getUserHomeDir(options.homeDir);
    const targetAdapters = options.agents
      ? options.agents
          .map((a) => getHookAdapter(a))
          .filter((a): a is NonNullable<typeof a> => a !== undefined)
      : (() => {
          const all = listHookAdapters();
          const detected = all.filter((a) => a.detect(homeDir));
          // If no agent folder exists yet (e.g. fresh environment), install Tier 1 adapters by default
          return detected.length > 0 ? detected : all.filter((a) => a.tier === 1);
        })();

    for (const adapter of targetAdapters) {
      hookResults.push(adapter.install(homeDir, collieCmd));
    }
  }

  let prePushResult: PrePushInstallResult | undefined;
  if (options.installPrePush !== false) {
    prePushResult = await installPrePushHook(paths.repoRoot, paths.gitCommonDir);
  }

  const db = CollieDb.open(paths);
  let initialSnapshotId = 0;
  let baselineStatus = 'UNVERIFIED';
  try {
    const { snapshot } = await captureSnapshot(paths, db, config, {
      triggerSource: 'manual',
      intentSummary: 'Initial baseline snapshot (collie init)',
    });
    initialSnapshotId = snapshot.id;

    if (options.runBaselineCheck !== false && config.checkCommand) {
      const checkRes = await runCheckForSnapshot(paths, db, config, snapshot.id);
      baselineStatus = checkRes.testStatus;
    }
  } finally {
    db.close();
  }

  return {
    paths,
    config,
    inferredWarning: inferred.warning,
    npxWarning,
    suggestedChecks: config.checkCommand ? [] : inferred.suggestedChecks,
    hookResults,
    prePushResult,
    initialSnapshotId,
    baselineStatus,
  };
}
