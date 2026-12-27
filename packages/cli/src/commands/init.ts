import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CollieConfig, SupportedAgent } from '@collie-dev/shared';
import { createDefaultConfig, inferCheckCommand, loadConfig, saveConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { ensureRepoPaths, type RepoPaths } from '../git/paths.js';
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

export interface InitRepoOptions {
  cwd: string;
  homeDir?: string;
  installHooks?: boolean;
  agents?: SupportedAgent[];
  collieCommand?: string;
  checkCommandOverride?: string | null;
  checkLabelOverride?: string | null;
  runBaselineCheck?: boolean;
}

export interface InitRepoResult {
  paths: RepoPaths;
  config: CollieConfig;
  inferredWarning?: string;
  npxWarning?: string;
  hookResults: HookInstallResult[];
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
  const checkCommand =
    options.checkCommandOverride !== undefined
      ? options.checkCommandOverride
      : (existing.checkCommand ?? inferred.checkCommand);
  const checkLabel =
    options.checkLabelOverride !== undefined
      ? options.checkLabelOverride
      : (existing.checkLabel ?? inferred.checkLabel);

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
    hookResults,
    initialSnapshotId,
    baselineStatus,
  };
}
