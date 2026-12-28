import { stripVTControlCharacters } from 'node:util';
import type { SnapshotRecord } from '@collie-dev/shared';
import { loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import { writeWorkingTreeSnapshot } from '../git/store.js';
import { listHookAdapters } from '../hooks/registry.js';
import { getUserHomeDir } from '../hooks/types.js';
import { type CollieLocale, detectLocale, getMessages } from '../i18n/messages.js';

export interface StatusReport {
  healthLine: string;
  installedAgents: string[];
  brokenAgents: string[];
  hasConfiguredCheck: boolean;
  hasUncapturedEdits: boolean;
  latestSnapshotId: number | null;
  snapshots: SnapshotRecord[];
}

export function formatCheckBadge(snap: SnapshotRecord, hasConfiguredCheck?: boolean): string {
  const label = snap.checkLabel ? ` (${snap.checkLabel})` : '';
  switch (snap.testStatus) {
    case 'PASS':
      return `PASS${label}`;
    case 'FAIL':
      return `FAIL${label}`;
    case 'STALE':
      return 'STALE (edited during check)';
    case 'PENDING':
      return `CHECKING${label}...`;
    case 'UNVERIFIED':
    default:
      if (snap.checkCommand || hasConfiguredCheck) {
        return snap.triggerSource === 'prompt' ? 'pre-prompt' : 'UNVERIFIED';
      }
      return 'No check';
  }
}

export function formatRelativeTime(sqliteOrIsoDate: string, nowMs = Date.now()): string {
  const normalized = sqliteOrIsoDate.includes('T')
    ? sqliteOrIsoDate
    : `${sqliteOrIsoDate.replace(' ', 'T')}Z`;
  const parsedMs = Date.parse(normalized);
  if (Number.isNaN(parsedMs)) return sqliteOrIsoDate;

  const diffSec = Math.max(0, Math.floor((nowMs - parsedMs) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

export function formatSnapshotTimelineLine(
  snap: SnapshotRecord,
  hasConfiguredCheck?: boolean,
): string {
  const prefix =
    snap.triggerSource === 'prompt'
      ? `Before: "${snap.intentSummary ?? '(prompt)'}"`
      : snap.intentSummary
        ? `[${snap.triggerSource}] ${snap.intentSummary}`
        : `[${snap.triggerSource}]`;

  const filesPart =
    snap.changedFilesCount > 0
      ? `(${snap.changedFilesCount} files: ${snap.changedFilesSample.slice(0, 3).join(', ')}${snap.changedFilesCount > 3 ? ', ...' : ''})`
      : '(no file diff)';

  return `#${snap.id}  ${prefix}  ${filesPart}  [${formatCheckBadge(snap, hasConfiguredCheck)}]`;
}

const ERROR_LINE_PATTERN =
  /\b(?:error|fail(?:ed|ure)?|syntaxerror|typeerror|referenceerror|exception|cannot|unexpected)\b|error\s+TS\d+:/i;

export function extractKeyErrorLine(checkOutput: string | null): string | null {
  if (!checkOutput) return null;
  const lines = stripVTControlCharacters(checkOutput)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  const matched = lines.find((line) => ERROR_LINE_PATTERN.test(line));
  return truncateText(matched ?? lines[lines.length - 1]!, 140);
}

export function formatSnapshotDetailLines(snap: SnapshotRecord): string[] {
  const details: string[] = [];
  if (snap.testStatus === 'FAIL') {
    const errLine = extractKeyErrorLine(snap.checkOutput);
    if (errLine) {
      details.push(`↳ ${errLine}`);
    }
  }
  if (snap.failureNote && snap.failureNote.trim().length > 0) {
    const noteLine = snap.failureNote.replace(/\r?\n+/g, ' ').trim();
    details.push(`note: ${truncateText(noteLine, 140)}`);
  }
  return details;
}

export function formatRewindPickerLabel(
  snap: SnapshotRecord,
  hasConfiguredCheck?: boolean,
): string {
  const rawPrefix =
    snap.triggerSource === 'prompt'
      ? `Before: "${truncateText(snap.intentSummary ?? '(prompt)', 40)}"`
      : snap.intentSummary
        ? truncateText(snap.intentSummary, 44)
        : `[${snap.triggerSource}]`;

  const fileCount =
    snap.changedFilesCount > 0 ? ` (${snap.changedFilesCount}f)` : '';

  return `#${snap.id}  ${rawPrefix}${fileCount}  [${formatCheckBadge(snap, hasConfiguredCheck)}]`;
}

export async function getStatusReport(
  cwd: string,
  opts?: { limit?: number; homeDir?: string; locale?: CollieLocale },
): Promise<StatusReport> {
  const locale = opts?.locale ?? detectLocale();
  const msg = getMessages(locale);
  const paths = await findInitializedRepoPaths(cwd);
  if (!paths) {
    throw new Error(msg.notInitialized);
  }

  const config = loadConfig(paths);
  const homeDir = getUserHomeDir(opts?.homeDir);
  const adapters = listHookAdapters();
  const installedAgents: string[] = [];
  const brokenAgents: string[] = [];
  for (const adapter of adapters) {
    const health = adapter.getHealth(homeDir);
    if (health === 'installed') {
      installedAgents.push(adapter.displayName);
    } else if (health === 'broken') {
      brokenAgents.push(adapter.displayName);
    }
  }

  const db = CollieDb.open(paths);
  try {
    const snapshots = db.listSnapshots(paths.worktreeId, {
      limit: opts?.limit ?? 15,
      excludePreRewind: true,
    });
    const latest = snapshots[0] ?? null;

    let hasUncapturedEdits = false;
    if (latest) {
      const currentTree = await writeWorkingTreeSnapshot(paths, config);
      hasUncapturedEdits = currentTree !== latest.treeHash;
    }

    const warnings: string[] = [];
    if (brokenAgents.length > 0) {
      warnings.push(msg.statusBrokenHooks(brokenAgents.join(', ')));
    } else if (installedAgents.length === 0) {
      warnings.push(msg.statusNoHooks);
    }
    if (!latest) {
      warnings.push(msg.statusNoSnapshotsWarn);
    } else if (hasUncapturedEdits) {
      warnings.push(msg.statusUncapturedEdits(latest.id));
    }

    const hookParts = [
      ...installedAgents.map((n) => `${n} ✓`),
      ...brokenAgents.map((n) => `${n} ✗`),
    ];
    const hookSummary = hookParts.length > 0 ? `Hooks: ${hookParts.join(', ')}` : 'Hooks: none';

    const healthLine =
      warnings.length > 0
        ? `⚠ ${warnings.join(' | ')} (${hookSummary})`
        : msg.statusSynced(hookSummary, latest!.id);

    return {
      healthLine,
      installedAgents,
      brokenAgents,
      hasConfiguredCheck: Boolean(config.checkCommand),
      hasUncapturedEdits,
      latestSnapshotId: latest?.id ?? null,
      snapshots,
    };
  } finally {
    db.close();
  }
}
