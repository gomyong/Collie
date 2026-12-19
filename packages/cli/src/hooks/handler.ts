import { spawn } from 'node:child_process';
import type { SupportedAgent } from '@collie-dev/shared';
import { loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import { captureSnapshot } from '../git/store.js';
import { runCheckForSnapshot } from '../watcher/runner.js';
import { detectAdapterFromPayload, getHookAdapter } from './registry.js';

export interface HandleHookOptions {
  adapterName?: SupportedAgent;
  phaseHint?: 'pre_prompt' | 'post_turn';
  rawStdin: string;
  /** When true (e.g. in tests), awaits post_turn verification synchronously instead of spawning detached. */
  syncVerify?: boolean;
  /** Command used to spawn detached verification worker when syncVerify is false */
  detachedBin?: { execPath: string; scriptPath: string };
}

export interface HandleHookOutcome {
  stdout: string;
  capturedSnapshotIds: number[];
  skippedUnregistered: number;
  error?: string;
}

/**
 * Processes an agent lifecycle hook payload in strictly fail-open mode:
 * - Uninitialized repos / non-Git dirs are skipped cleanly (<10ms)
 * - Always returns the adapter's exact fail-open stdout JSON so prompts are never blocked
 */
export async function handleHookInvocation(options: HandleHookOptions): Promise<HandleHookOutcome> {
  const capturedSnapshotIds: number[] = [];
  let skippedUnregistered = 0;

  let payload: Record<string, unknown> = {};
  try {
    if (options.rawStdin.trim().length > 0) {
      const parsed = JSON.parse(options.rawStdin);
      if (parsed && typeof parsed === 'object') {
        payload = parsed as Record<string, unknown>;
      }
    }
  } catch (err) {
    const fallbackAdapter = options.adapterName ? getHookAdapter(options.adapterName) : null;
    const phase = options.phaseHint ?? 'pre_prompt';
    return {
      stdout: fallbackAdapter ? fallbackAdapter.formatStdout(phase) : '{}',
      capturedSnapshotIds,
      skippedUnregistered,
      error: `Invalid hook JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const adapter = options.adapterName
    ? getHookAdapter(options.adapterName)
    : detectAdapterFromPayload(payload);

  if (!adapter) {
    return {
      stdout: '{}',
      capturedSnapshotIds,
      skippedUnregistered,
      error: `Unknown hook adapter: ${options.adapterName ?? 'auto'}`,
    };
  }

  const event = adapter.parseStdin(payload, options.phaseHint);
  const stdout = adapter.formatStdout(event.phase);

  try {
    const roots = event.workspacePaths.length > 0 ? event.workspacePaths : [process.cwd()];

    for (const root of roots) {
      const paths = await findInitializedRepoPaths(root);
      if (!paths) {
        skippedUnregistered += 1;
        continue;
      }

      const config = loadConfig(paths);
      const db = CollieDb.open(paths);
      try {
        if (event.phase === 'pre_prompt') {
          const { snapshot } = await captureSnapshot(paths, db, config, {
            triggerSource: 'prompt',
            intentSummary: event.prompt,
            dedupeKey: event.dedupeKey,
          });
          capturedSnapshotIds.push(snapshot.id);
        } else {
          const { snapshot } = await captureSnapshot(paths, db, config, {
            triggerSource: 'turn_end',
            intentSummary: event.prompt,
          });
          capturedSnapshotIds.push(snapshot.id);

          if (config.checkCommand) {
            if (options.syncVerify) {
              await runCheckForSnapshot(paths, db, config, snapshot.id);
            } else if (options.detachedBin) {
              const child = spawn(
                options.detachedBin.execPath,
                [options.detachedBin.scriptPath, '_verify', paths.repoRoot, String(snapshot.id)],
                {
                  cwd: paths.repoRoot,
                  detached: true,
                  stdio: 'ignore',
                  env: process.env,
                },
              );
              child.unref();
            }
          }
        }
      } finally {
        db.close();
      }
    }

    return { stdout, capturedSnapshotIds, skippedUnregistered };
  } catch (err) {
    // Strictly fail-open: return valid stdout JSON even on unexpected internal error
    return {
      stdout,
      capturedSnapshotIds,
      skippedUnregistered,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
