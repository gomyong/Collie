import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { SnapshotRecord } from '@collie-dev/shared';
import { initRepository } from '../commands/init.js';
import { formatRelativeTime, formatRewindPickerLabel } from '../commands/status.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_ENTRY = path.resolve(THIS_DIR, '../../dist/index.js');

function runCli(
  args: string[],
  cwd: string,
  env?: { collieHome: string; userHome: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI_DIST_ENTRY, ...args],
      {
        cwd,
        env: env
          ? { ...process.env, COLLIE_HOME: env.collieHome, COLLIE_USER_HOME: env.userHome }
          : process.env,
        timeout: 5_000,
      },
      (err, stdout, stderr) => {
        const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

describe('CLI UX improvements', () => {
  it('keeps executable Node shebang on compiled dist/index.js and suppresses SQLite warning', async () => {
    const entry = fs.readFileSync(CLI_DIST_ENTRY, 'utf8');
    expect(entry.startsWith('#!/usr/bin/env node\n')).toBe(true);

    const res = await runCli(['--help'], process.cwd());
    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain('ExperimentalWarning');
    expect(res.stderr).not.toContain('SQLite is an experimental feature');
  });

  it('formats relative timestamps and compact single-line rewind picker labels', () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    expect(formatRelativeTime('2026-12-20 11:59:40', now)).toBe('just now');
    expect(formatRelativeTime('2026-12-20 11:58:00', now)).toBe('2m ago');
    expect(formatRelativeTime('2026-12-20 09:00:00', now)).toBe('3h ago');
    expect(formatRelativeTime('2026-12-18 12:00:00', now)).toBe('2d ago');

    const snap: SnapshotRecord = {
      id: 7,
      worktreeId: 'main',
      treeHash: 'aaa',
      commitHash: 'bbb',
      headCommit: 'ccc',
      branch: 'main',
      triggerSource: 'prompt',
      intentSummary: 'Refactor checkout tax calculation logic to handle multi-currency discounts cleanly',
      changedFilesCount: 4,
      changedFilesSample: ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
      testStatus: 'PASS',
      checkCommand: 'npm run typecheck',
      checkLabel: 'typecheck',
      checkDurationMs: 120,
      checkOutput: null,
      failureNote: null,
      rewoundFromId: null,
      createdAt: '2026-12-20 11:58:00',
    };

    const label = formatRewindPickerLabel(snap);
    expect(label).toContain('#7');
    expect(label).toContain('Before: "');
    expect(label).toContain('…');
    expect(label).toContain('(4f)');
    expect(label).toContain('[PASS (typecheck)]');
    expect(label).not.toContain('\n');
  });

  it('runs collie rewind --dry-run immediately without prompting when --to is omitted', async () => {
    const env = await createTempGitRepo({ 'src/tax.ts': 'export const tax = (a: number, b: number) => a + b;\n' });
    try {
      await withIsolatedCollieEnv(env, async () => {
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });

        fs.writeFileSync(
          path.join(env.repoDir, 'src/tax.ts'),
          'export const tax = (a: number, b: number) => a - b;\n',
        );

        const res = await runCli(['rewind', '--dry-run'], env.repoDir, env);
        expect(res.code).toBe(0);
        expect(res.stdout).toContain('Dry-run rewind to #1:');
        expect(res.stdout).toContain('src/tax.ts');
        expect(res.stderr).not.toContain('SQLite is an experimental feature');
      });
    } finally {
      env.cleanup();
    }
  });
});
