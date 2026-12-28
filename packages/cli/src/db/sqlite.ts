import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  FailureNoteRecord,
  QuarantinedFile,
  SnapshotRecord,
  TestStatus,
  TriggerSource,
} from '@collie-dev/shared';
import type { RepoPaths } from '../git/paths.js';

export interface InsertSnapshotInput {
  worktreeId: string;
  treeHash: string;
  commitHash: string;
  headCommit: string;
  branch: string;
  triggerSource: TriggerSource;
  intentSummary: string | null;
  changedFilesCount: number;
  changedFilesSample: string[];
  testStatus?: TestStatus;
  checkCommand?: string | null;
  checkLabel?: string | null;
  checkDurationMs?: number | null;
  checkOutput?: string | null;
  dedupeKey?: string | null;
}

export interface RewindHistoryRecord {
  id: number;
  worktreeId: string;
  preRewindSnapshotId: number;
  targetSnapshotId: number;
  quarantinedFiles: QuarantinedFile[];
  restoredFiles: string[] | null;
  recreatedFiles: string[];
  failureNote: string | null;
  undone: boolean;
  createdAt: string;
}

interface RawSnapshotRow {
  id: number;
  worktree_id: string;
  tree_hash: string;
  commit_hash: string;
  head_commit: string;
  branch: string;
  trigger_source: string;
  intent_summary: string | null;
  changed_files_count: number;
  changed_files_sample: string;
  test_status: string;
  check_command: string | null;
  check_label: string | null;
  check_duration_ms: number | null;
  check_output: string | null;
  failure_note: string | null;
  rewound_from_id: number | null;
  created_at: string;
}

function mapSnapshotRow(row: RawSnapshotRow): SnapshotRecord {
  let sample: string[] = [];
  try {
    const parsed = JSON.parse(row.changed_files_sample);
    if (Array.isArray(parsed)) sample = parsed.map(String);
  } catch {
    sample = [];
  }
  return {
    id: row.id,
    worktreeId: row.worktree_id,
    treeHash: row.tree_hash,
    commitHash: row.commit_hash,
    headCommit: row.head_commit,
    branch: row.branch,
    triggerSource: row.trigger_source as TriggerSource,
    intentSummary: row.intent_summary,
    changedFilesCount: row.changed_files_count,
    changedFilesSample: sample,
    testStatus: row.test_status as TestStatus,
    checkCommand: row.check_command,
    checkLabel: row.check_label,
    checkDurationMs: row.check_duration_ms,
    checkOutput: row.check_output,
    failureNote: row.failure_note,
    rewoundFromId: row.rewound_from_id,
    createdAt: row.created_at,
  };
}

export class CollieDb {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        worktree_id TEXT NOT NULL,
        tree_hash TEXT NOT NULL,
        commit_hash TEXT NOT NULL,
        head_commit TEXT NOT NULL,
        branch TEXT NOT NULL,
        trigger_source TEXT NOT NULL,
        intent_summary TEXT,
        changed_files_count INTEGER DEFAULT 0,
        changed_files_sample TEXT DEFAULT '[]',
        test_status TEXT DEFAULT 'UNVERIFIED',
        check_command TEXT,
        check_label TEXT,
        check_duration_ms INTEGER,
        check_output TEXT,
        failure_note TEXT,
        rewound_from_id INTEGER,
        dedupe_key TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_snapshots_wt_id
        ON snapshots (worktree_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_snapshots_wt_status
        ON snapshots (worktree_id, test_status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_snapshots_dedupe
        ON snapshots (worktree_id, dedupe_key);
      CREATE INDEX IF NOT EXISTS idx_snapshots_tree_hash
        ON snapshots (tree_hash, id DESC);

      CREATE TABLE IF NOT EXISTS rewind_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        worktree_id TEXT NOT NULL,
        pre_rewind_snapshot_id INTEGER NOT NULL,
        target_snapshot_id INTEGER NOT NULL,
        quarantined_files_json TEXT DEFAULT '[]',
        restored_files_json TEXT,
        recreated_files_json TEXT DEFAULT '[]',
        failure_note TEXT,
        undone INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    const cols = this.db.prepare('PRAGMA table_info(rewind_history)').all() as unknown as Array<{
      name: string;
    }>;
    if (!cols.some((c) => c.name === 'recreated_files_json')) {
      this.db.exec("ALTER TABLE rewind_history ADD COLUMN recreated_files_json TEXT DEFAULT '[]'");
    }
    if (!cols.some((c) => c.name === 'restored_files_json')) {
      this.db.exec('ALTER TABLE rewind_history ADD COLUMN restored_files_json TEXT');
    }
  }

  static open(paths: RepoPaths): CollieDb {
    fs.mkdirSync(paths.repoDataDir, { recursive: true });
    return new CollieDb(paths.dbPath);
  }

  close(): void {
    this.db.close();
  }

  insertSnapshot(input: InsertSnapshotInput): SnapshotRecord {
    const stmt = this.db.prepare(`
      INSERT INTO snapshots (
        worktree_id, tree_hash, commit_hash, head_commit, branch,
        trigger_source, intent_summary, changed_files_count, changed_files_sample,
        test_status, check_command, check_label, check_duration_ms, check_output, dedupe_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      input.worktreeId,
      input.treeHash,
      input.commitHash,
      input.headCommit,
      input.branch,
      input.triggerSource,
      input.intentSummary,
      input.changedFilesCount,
      JSON.stringify(input.changedFilesSample),
      input.testStatus ?? 'UNVERIFIED',
      input.checkCommand ?? null,
      input.checkLabel ?? null,
      input.checkDurationMs ?? null,
      input.checkOutput ?? null,
      input.dedupeKey ?? null,
    );
    const id = Number(info.lastInsertRowid);
    const created = this.getSnapshotById(id);
    if (!created) throw new Error(`Failed to fetch newly inserted snapshot #${id}`);
    return created;
  }

  getSnapshotById(id: number): SnapshotRecord | null {
    const row = this.db.prepare('SELECT * FROM snapshots WHERE id = ?').get(id) as
      | RawSnapshotRow
      | undefined;
    return row ? mapSnapshotRow(row) : null;
  }

  getLatestSnapshot(worktreeId: string, opts?: { excludePreRewind?: boolean }): SnapshotRecord | null {
    const sql = opts?.excludePreRewind
      ? "SELECT * FROM snapshots WHERE worktree_id = ? AND trigger_source != 'pre_rewind' ORDER BY id DESC LIMIT 1"
      : 'SELECT * FROM snapshots WHERE worktree_id = ? ORDER BY id DESC LIMIT 1';
    const row = this.db.prepare(sql).get(worktreeId) as RawSnapshotRow | undefined;
    return row ? mapSnapshotRow(row) : null;
  }

  getLatestPassSnapshot(worktreeId: string): SnapshotRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM snapshots WHERE worktree_id = ? AND test_status = 'PASS' AND trigger_source != 'pre_rewind' ORDER BY id DESC LIMIT 1",
      )
      .get(worktreeId) as RawSnapshotRow | undefined;
    return row ? mapSnapshotRow(row) : null;
  }

  findByDedupeKey(worktreeId: string, dedupeKey: string): SnapshotRecord | null {
    const row = this.db
      .prepare('SELECT * FROM snapshots WHERE worktree_id = ? AND dedupe_key = ? ORDER BY id DESC LIMIT 1')
      .get(worktreeId, dedupeKey) as RawSnapshotRow | undefined;
    return row ? mapSnapshotRow(row) : null;
  }

  findVerifiedByTreeHash(
    worktreeId: string,
    treeHash: string,
    checkCommand: string,
  ): SnapshotRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM snapshots WHERE worktree_id = ? AND tree_hash = ? AND check_command = ? AND test_status IN ('PASS', 'FAIL') ORDER BY id DESC LIMIT 1",
      )
      .get(worktreeId, treeHash, checkCommand) as RawSnapshotRow | undefined;
    return row ? mapSnapshotRow(row) : null;
  }

  listSnapshots(
    worktreeId: string,
    opts?: { limit?: number; triggerSources?: TriggerSource[]; excludePreRewind?: boolean },
  ): SnapshotRecord[] {
    const limit = opts?.limit ?? 30;
    const clauses = ['worktree_id = ?'];
    const params: Array<string | number> = [worktreeId];

    if (opts?.excludePreRewind) {
      clauses.push("trigger_source != 'pre_rewind'");
    }
    if (opts?.triggerSources && opts.triggerSources.length > 0) {
      const placeholders = opts.triggerSources.map(() => '?').join(', ');
      clauses.push(`trigger_source IN (${placeholders})`);
      params.push(...opts.triggerSources);
    }

    params.push(limit);
    const sql = `SELECT * FROM snapshots WHERE ${clauses.join(' AND ')} ORDER BY id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params) as unknown as RawSnapshotRow[];
    return rows.map(mapSnapshotRow);
  }

  updateCheckResult(
    id: number,
    result: {
      testStatus: TestStatus;
      checkCommand: string | null;
      checkLabel: string | null;
      checkDurationMs: number | null;
      checkOutput: string | null;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE snapshots
         SET test_status = ?, check_command = ?, check_label = ?, check_duration_ms = ?, check_output = ?
         WHERE id = ?`,
      )
      .run(
        result.testStatus,
        result.checkCommand,
        result.checkLabel,
        result.checkDurationMs,
        result.checkOutput,
        id,
      );
  }

  updateFailureNote(id: number, note: string, rewoundFromId?: number): void {
    this.db
      .prepare('UPDATE snapshots SET failure_note = ?, rewound_from_id = COALESCE(?, rewound_from_id) WHERE id = ?')
      .run(note, rewoundFromId ?? null, id);
  }

  getRecentFailures(worktreeId: string, limit = 5): FailureNoteRecord[] {
    const rows = this.db
      .prepare(
        `SELECT target_snapshot_id AS snapshot_id, failure_note AS note, created_at
         FROM rewind_history
         WHERE worktree_id = ? AND failure_note IS NOT NULL AND TRIM(failure_note) != ''
         UNION ALL
         SELECT id AS snapshot_id, failure_note AS note, created_at
         FROM snapshots
         WHERE worktree_id = ? AND failure_note IS NOT NULL AND TRIM(failure_note) != ''
         ORDER BY created_at DESC, snapshot_id DESC
         LIMIT ?`,
      )
      .all(worktreeId, worktreeId, limit * 2) as unknown as Array<{
      snapshot_id: number;
      note: string;
      created_at: string;
    }>;

    const seen = new Set<string>();
    const results: FailureNoteRecord[] = [];
    for (const row of rows) {
      const key = `${row.snapshot_id}:${row.note}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        snapshotId: row.snapshot_id,
        note: row.note,
        createdAt: row.created_at,
      });
      if (results.length >= limit) break;
    }
    return results;
  }

  recordRewind(input: {
    worktreeId: string;
    preRewindSnapshotId: number;
    targetSnapshotId: number;
    quarantinedFiles: QuarantinedFile[];
    restoredFiles?: string[];
    recreatedFiles?: string[];
    failureNote: string | null;
  }): number {
    const info = this.db
      .prepare(
        `INSERT INTO rewind_history (worktree_id, pre_rewind_snapshot_id, target_snapshot_id, quarantined_files_json, restored_files_json, recreated_files_json, failure_note)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.worktreeId,
        input.preRewindSnapshotId,
        input.targetSnapshotId,
        JSON.stringify(input.quarantinedFiles),
        JSON.stringify(input.restoredFiles ?? []),
        JSON.stringify(input.recreatedFiles ?? []),
        input.failureNote,
      );
    return Number(info.lastInsertRowid);
  }

  updateRewindQuarantinedFiles(rewindId: number, quarantinedFiles: QuarantinedFile[]): void {
    this.db
      .prepare('UPDATE rewind_history SET quarantined_files_json = ? WHERE id = ?')
      .run(JSON.stringify(quarantinedFiles), rewindId);
  }

  getLatestUndoableRewind(worktreeId: string): RewindHistoryRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM rewind_history WHERE worktree_id = ? AND undone = 0 ORDER BY id DESC LIMIT 1',
      )
      .get(worktreeId) as
      | {
          id: number;
          worktree_id: string;
          pre_rewind_snapshot_id: number;
          target_snapshot_id: number;
          quarantined_files_json: string;
          restored_files_json?: string | null;
          recreated_files_json?: string | null;
          failure_note: string | null;
          undone: number;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    let quarantinedFiles: QuarantinedFile[] = [];
    try {
      quarantinedFiles = JSON.parse(row.quarantined_files_json) as QuarantinedFile[];
    } catch {
      quarantinedFiles = [];
    }
    let restoredFiles: string[] | null = null;
    if (typeof row.restored_files_json === 'string') {
      try {
        const parsed: unknown = JSON.parse(row.restored_files_json);
        if (Array.isArray(parsed)) {
          restoredFiles = parsed.map(String);
        }
      } catch {
        restoredFiles = null;
      }
    }
    let recreatedFiles: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.recreated_files_json ?? '[]');
      if (Array.isArray(parsed)) {
        recreatedFiles = parsed.map(String);
      }
    } catch {
      recreatedFiles = [];
    }
    return {
      id: row.id,
      worktreeId: row.worktree_id,
      preRewindSnapshotId: row.pre_rewind_snapshot_id,
      targetSnapshotId: row.target_snapshot_id,
      quarantinedFiles,
      restoredFiles,
      recreatedFiles,
      failureNote: row.failure_note,
      undone: row.undone === 1,
      createdAt: row.created_at,
    };
  }

  markRewindUndone(rewindId: number): void {
    this.db.prepare('UPDATE rewind_history SET undone = 1 WHERE id = ?').run(rewindId);
  }

  listAllSnapshotsForPrune(worktreeId: string): SnapshotRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM snapshots WHERE worktree_id = ? ORDER BY id DESC')
      .all(worktreeId) as unknown as RawSnapshotRow[];
    return rows.map(mapSnapshotRow);
  }

  deleteSnapshotsByIds(ids: number[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    this.db.prepare(`DELETE FROM snapshots WHERE id IN (${placeholders})`).run(...ids);
  }

  /**
   * AC-5: Finds the latest completed verification (`PASS` or `FAIL`) whose stored Git tree hash
   * matches `treeHash` byte-for-byte. Ignores `STALE`, `PENDING`, and `UNVERIFIED` records.
   */
  findLatestCheckedSnapshotByTreeHash(treeHash: string): SnapshotRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM snapshots
         WHERE tree_hash = ? AND test_status IN ('PASS', 'FAIL')
         ORDER BY id DESC
         LIMIT 1`,
      )
      .get(treeHash) as RawSnapshotRow | undefined;
    return row ? mapSnapshotRow(row) : null;
  }

  hasAnyPassingSnapshot(worktreeId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS found FROM snapshots
         WHERE worktree_id = ? AND test_status = 'PASS'
         LIMIT 1`,
      )
      .get(worktreeId) as { found: number } | undefined;
    return Boolean(row?.found);
  }

  listBranchPromptIntents(
    worktreeId: string,
    branch: string,
    relevantHeadCommits: string[],
    limit = 15,
  ): string[] {
    const headSet = [...new Set(relevantHeadCommits.filter(Boolean))];
    if (headSet.length === 0) return [];
    const placeholders = headSet.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT intent_summary FROM snapshots
         WHERE worktree_id = ?
           AND branch = ?
           AND trigger_source = 'prompt'
           AND intent_summary IS NOT NULL
           AND TRIM(intent_summary) != ''
           AND head_commit IN (${placeholders})
         ORDER BY id ASC`,
      )
      .all(worktreeId, branch, ...headSet) as unknown as Array<{ intent_summary: string }>;

    const seen = new Set<string>();
    const results: string[] = [];
    for (const row of rows) {
      const normalized = row.intent_summary.trim();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      results.push(normalized);
      if (results.length >= limit) break;
    }
    return results;
  }

  countRewindsForCommits(
    worktreeId: string,
    branch: string,
    relevantHeadCommits: string[],
  ): number {
    const headSet = [...new Set(relevantHeadCommits.filter(Boolean))];
    if (headSet.length === 0) return 0;
    const placeholders = headSet.map(() => '?').join(', ');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM rewind_history rh
         JOIN snapshots s ON s.id = rh.pre_rewind_snapshot_id
         WHERE rh.worktree_id = ?
           AND rh.undone = 0
           AND s.branch = ?
           AND s.head_commit IN (${placeholders})`,
      )
      .get(worktreeId, branch, ...headSet) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }
}
