import { spawn } from 'node:child_process';
import type { CollieConfig, TestStatus } from '@collie-dev/shared';
import type { CollieDb } from '../db/sqlite.js';
import type { RepoPaths } from '../git/paths.js';
import { computeDiffPaths, listTrackedGitFiles, writeWorkingTreeSnapshot } from '../git/store.js';

const MAX_OUTPUT_CHARS = 4_000;

export interface CheckRunResult {
  testStatus: TestStatus;
  exitCode: number | null;
  durationMs: number;
  output: string;
  mutatedDuringCheck: boolean;
}

function truncateTail(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `...[truncated]\n${trimmed.slice(trimmed.length - maxChars)}`;
}

export async function runShellCheck(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number | null; durationMs: number; output: string; timedOut: boolean }> {
  const startedAt = Date.now();
  const useProcessGroup = process.platform !== 'win32';

  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: useProcessGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: 'true' },
    });

    let combined = '';
    let timedOut = false;
    let closed = false;
    let killTimer: NodeJS.Timeout | null = null;

    const killTree = (signal: NodeJS.Signals) => {
      if (useProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Fall back to direct child signal
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Process already exited
      }
    };

    const append = (chunk: Buffer | string) => {
      combined += chunk.toString();
      if (combined.length > MAX_OUTPUT_CHARS * 4) {
        combined = combined.slice(combined.length - MAX_OUTPUT_CHARS * 2);
      }
    };

    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      killTimer = setTimeout(() => {
        if (!closed) {
          killTree('SIGKILL');
        }
      }, 1_000);
      killTimer.unref();
    }, timeoutMs);

    const finish = (exitCode: number | null, extraOutput?: string) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        exitCode,
        durationMs: Date.now() - startedAt,
        output: truncateTail(extraOutput ? `${combined}\n${extraOutput}` : combined),
        timedOut,
      });
    };

    child.on('error', (err) => finish(1, err.message));
    child.on('close', (code) => finish(code));
  });
}

function isPytestCommand(command: string): boolean {
  return /\bpytest\b/.test(command);
}

const BUILD_ARTIFACT_DIRS = new Set([
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.astro',
  '.vite',
  '.turbo',
  '.parcel-cache',
  'coverage',
]);

export function isBuildArtifactPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.endsWith('.tsbuildinfo')) return true;
  const segments = normalized.split('/');
  return segments.some((seg) => BUILD_ARTIFACT_DIRS.has(seg));
}

/**
 * Runs the configured check command against the workspace and enforces the
 * Before/After TreeHash integrity guard:
 * - If working tree mutated during execution -> marks `STALE` (NEVER `PASS`)
 * - If pytest exits with code 5 (no tests collected) -> marks `UNVERIFIED` (NEVER `FAIL`)
 */
export async function runCheckForSnapshot(
  paths: RepoPaths,
  db: CollieDb,
  config: CollieConfig,
  snapshotId: number,
): Promise<CheckRunResult> {
  const snapshot = db.getSnapshotById(snapshotId);
  if (!snapshot) {
    throw new Error(`Snapshot #${snapshotId} not found`);
  }

  if (!config.checkCommand) {
    db.updateCheckResult(snapshotId, {
      testStatus: 'UNVERIFIED',
      checkCommand: null,
      checkLabel: null,
      checkDurationMs: null,
      checkOutput: null,
    });
    return {
      testStatus: 'UNVERIFIED',
      exitCode: null,
      durationMs: 0,
      output: '',
      mutatedDuringCheck: false,
    };
  }

  db.updateCheckResult(snapshotId, {
    testStatus: 'PENDING',
    checkCommand: config.checkCommand,
    checkLabel: config.checkLabel ?? config.checkCommand,
    checkDurationMs: null,
    checkOutput: null,
  });

  const { exitCode, durationMs, output, timedOut } = await runShellCheck(
    config.checkCommand,
    paths.repoRoot,
    config.checkTimeoutMs,
  );

  // Before/After TreeHash mutation guard:
  // Ignore changes inside build artifact folders ONLY when none of those files are tracked
  // by the user's Git; tracked files (even inside build/ or dist/) and any changes outside
  // build artifact folders always mark STALE.
  const afterTreeHash = await writeWorkingTreeSnapshot(paths, config);
  let mutatedDuringCheck = afterTreeHash !== snapshot.treeHash;
  if (mutatedDuringCheck) {
    const diffPaths = await computeDiffPaths(paths, snapshot.treeHash, afterTreeHash);
    if (diffPaths.length > 0 && diffPaths.every(isBuildArtifactPath)) {
      const trackedFiles = await listTrackedGitFiles(paths.repoRoot);
      if (diffPaths.every((relPath) => !trackedFiles.has(relPath))) {
        mutatedDuringCheck = false;
      }
    }
  }

  const finalOutput = timedOut
    ? truncateTail(
        `${output ? `${output}\n` : ''}Check timed out after ${Math.max(1, Math.round(config.checkTimeoutMs / 1000))}s`,
      )
    : output;

  let testStatus: TestStatus;
  if (mutatedDuringCheck) {
    testStatus = 'STALE';
  } else if (timedOut) {
    testStatus = 'FAIL';
  } else if (exitCode === 0) {
    testStatus = 'PASS';
  } else if (exitCode === 5 && isPytestCommand(config.checkCommand)) {
    // pytest exit code 5 = no tests collected -> honest UNVERIFIED instead of false FAIL
    testStatus = 'UNVERIFIED';
  } else {
    testStatus = 'FAIL';
  }

  db.updateCheckResult(snapshotId, {
    testStatus,
    checkCommand: config.checkCommand,
    checkLabel: config.checkLabel ?? config.checkCommand,
    checkDurationMs: durationMs,
    checkOutput: finalOutput || null,
  });

  return {
    testStatus,
    exitCode,
    durationMs,
    output: finalOutput,
    mutatedDuringCheck,
  };
}
