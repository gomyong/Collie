import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { initRepository } from '../commands/init.js';
import {
  formatPrBriefMarkdown,
  generatePrBrief,
  postPrBriefWithGh,
} from '../commands/pr-brief.js';
import { loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { execGit } from '../git/exec.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import { executeRewind } from '../git/rewind.js';
import { captureSnapshot } from '../git/store.js';
import { runCheckForSnapshot } from '../watcher/runner.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_ENTRY = path.resolve(THIS_DIR, '../../dist/index.js');
const FAST_JS_CHECK = `node -e "const fs=require('fs'),p=require('path');for(const f of fs.readdirSync('src')){const t=fs.readFileSync(p.join('src',f),'utf8');if(t.includes('BROKEN_SYNTAX')){console.error('Syntax error in src/'+f);process.exit(1);}}"`;

describe('Phase 3 — PR Brief & Exact Tree-Hash Verification (AC-5)', () => {
  it('AC-5: rejects false PASS on partial staging/partial commit and marks PASS only when Git tree hash matches exactly', async () => {
    const env = await createTempGitRepo({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: FAST_JS_CHECK,
          checkLabelOverride: 'fast-check',
        });

        await execGit(['checkout', '-b', 'feat/checkout'], { cwd: env.repoDir });

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);

        try {
          // Record prompt intent and modify BOTH a.ts and b.ts
          await captureSnapshot(paths, db, config, {
            triggerSource: 'prompt',
            intentSummary: 'Update checkout a and b helpers',
            forceNew: true,
          });
          fs.writeFileSync(path.join(env.repoDir, 'src/a.ts'), 'export const a = 10;\n');
          fs.writeFileSync(path.join(env.repoDir, 'src/b.ts'), 'export const b = 20;\n');

          // Verify combined working tree (a=10, b=20) -> PASS
          const { snapshot: combinedSnap } = await captureSnapshot(paths, db, config, {
            triggerSource: 'turn_end',
            forceNew: true,
          });
          const checkRes = await runCheckForSnapshot(paths, db, config, combinedSnap.id);
          expect(checkRes.testStatus).toBe('PASS');

          // 1. Partial staging: stage ONLY src/a.ts (staged tree has a=10, b=2 != verified tree a=10, b=20)
          await execGit(['add', 'src/a.ts'], { cwd: env.repoDir });
          const partialStagedBrief = await generatePrBrief({ cwd: env.repoDir, base: 'main' });
          expect(partialStagedBrief.staged.hasStagedChanges).toBe(true);
          expect(partialStagedBrief.staged.verification.status).toBe('UNVERIFIED');
          expect(partialStagedBrief.staged.verification.treeMatched).toBe(false);
          expect(partialStagedBrief.staged.verification.reason).toContain('partial staging');

          // 2. Partial commit: commit ONLY src/a.ts -> commit tree MUST be UNVERIFIED, NOT PASS!
          await execGit(['commit', '-m', 'feat: partial update a'], { cwd: env.repoDir });
          const afterPartialCommit = await generatePrBrief({ cwd: env.repoDir, base: 'main' });
          expect(afterPartialCommit.commits).toHaveLength(1);
          expect(afterPartialCommit.commits[0]!.verification.status).toBe('UNVERIFIED');
          expect(afterPartialCommit.verifiedCommitCount).toBe(0);
          expect(afterPartialCommit.unverifiedCommitCount).toBe(1);

          // 3. Stage remaining src/b.ts -> NOW staged tree matches verified snapshot treeHash EXACTLY!
          await execGit(['add', 'src/b.ts'], { cwd: env.repoDir });
          const exactStagedBrief = await generatePrBrief({ cwd: env.repoDir, base: 'main' });
          expect(exactStagedBrief.staged.hasStagedChanges).toBe(true);
          expect(exactStagedBrief.staged.verification.status).toBe('PASS');
          expect(exactStagedBrief.staged.verification.treeMatched).toBe(true);
          expect(exactStagedBrief.staged.verification.checkLabel).toBe('fast-check');
          expect(exactStagedBrief.staged.verification.treeHash).toBe(combinedSnap.treeHash);

          // 4. Commit src/b.ts -> 2nd commit matches verified treeHash (PASS), 1st stays UNVERIFIED!
          await execGit(['commit', '-m', 'feat: complete update b'], { cwd: env.repoDir });
          const finalBrief = await generatePrBrief({ cwd: env.repoDir, base: 'main' });
          expect(finalBrief.commits).toHaveLength(2);
          expect(finalBrief.commits[0]!.verification.status).toBe('UNVERIFIED');
          expect(finalBrief.commits[1]!.verification.status).toBe('PASS');
          expect(finalBrief.commits[1]!.verification.checkLabel).toBe('fast-check');
          expect(finalBrief.verifiedCommitCount).toBe(1);
          expect(finalBrief.unverifiedCommitCount).toBe(1);
          expect(finalBrief.staged.hasStagedChanges).toBe(false);
          expect(finalBrief.changedFiles.map((f) => f.path).sort()).toEqual([
            'src/a.ts',
            'src/b.ts',
          ]);
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('AC-5: treats extra untracked files during check, FAIL checks, and STALE checks honestly', async () => {
    const env = await createTempGitRepo({
      'src/app.ts': 'export const v = 1;\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: FAST_JS_CHECK,
          checkLabelOverride: 'fast-check',
        });

        await execGit(['checkout', '-b', 'feat/honesty'], { cwd: env.repoDir });

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);

        try {
          // Case 1: Extra untracked file present during PASS check -> committing only src/app.ts is UNVERIFIED
          fs.writeFileSync(path.join(env.repoDir, 'src/app.ts'), 'export const v = 2;\n');
          fs.writeFileSync(path.join(env.repoDir, 'src/untracked-helper.ts'), 'export const h = 1;\n');
          const { snapshot: withExtra } = await captureSnapshot(paths, db, config, {
            triggerSource: 'manual',
            forceNew: true,
          });
          expect((await runCheckForSnapshot(paths, db, config, withExtra.id)).testStatus).toBe('PASS');

          await execGit(['add', 'src/app.ts'], { cwd: env.repoDir });
          await execGit(['commit', '-m', 'feat: update app without untracked helper'], {
            cwd: env.repoDir,
          });
          const beforeCleanCheck = await generatePrBrief({ cwd: env.repoDir, base: 'main' });
          expect(beforeCleanCheck.commits[0]!.verification.status).toBe('UNVERIFIED');

          // Remove untracked file and re-verify -> exact commit tree now matches PASS
          fs.rmSync(path.join(env.repoDir, 'src/untracked-helper.ts'));
          const { snapshot: cleanSnap } = await captureSnapshot(paths, db, config, {
            triggerSource: 'manual',
            forceNew: true,
          });
          expect((await runCheckForSnapshot(paths, db, config, cleanSnap.id)).testStatus).toBe('PASS');
          const afterCleanCheck = await generatePrBrief({ cwd: env.repoDir, base: 'main' });
          expect(afterCleanCheck.commits[0]!.verification.status).toBe('PASS');

          // Case 2: Exact tree with FAIL check -> reports FAIL (fast-check)
          fs.writeFileSync(path.join(env.repoDir, 'src/app.ts'), 'export const v = BROKEN_SYNTAX;\n');
          const { snapshot: failSnap } = await captureSnapshot(paths, db, config, {
            triggerSource: 'manual',
            forceNew: true,
          });
          expect((await runCheckForSnapshot(paths, db, config, failSnap.id)).testStatus).toBe('FAIL');
          await execGit(['add', 'src/app.ts'], { cwd: env.repoDir });
          await execGit(['commit', '-m', 'wip: broken commit'], { cwd: env.repoDir });

          // Case 3: Exact tree with STALE check -> reports UNVERIFIED (never PASS)
          fs.writeFileSync(path.join(env.repoDir, 'src/app.ts'), 'export const v = 3;\n');
          const { snapshot: staleSnap } = await captureSnapshot(paths, db, config, {
            triggerSource: 'manual',
            forceNew: true,
          });
          db.updateCheckResult(staleSnap.id, {
            testStatus: 'STALE',
            checkCommand: config.checkCommand,
            checkLabel: config.checkLabel,
            checkDurationMs: 10,
            checkOutput: '',
          });
          await execGit(['add', 'src/app.ts'], { cwd: env.repoDir });
          await execGit(['commit', '-m', 'feat: stale check commit'], { cwd: env.repoDir });

          const brief = await generatePrBrief({ cwd: env.repoDir, base: 'main' });
          expect(brief.commits).toHaveLength(3);
          expect(brief.commits[0]!.verification.status).toBe('PASS');
          expect(brief.commits[1]!.verification.status).toBe('FAIL');
          expect(brief.commits[2]!.verification.status).toBe('UNVERIFIED');
          expect(brief.verifiedCommitCount).toBe(1);
          expect(brief.failedCommitCount).toBe(1);
          expect(brief.unverifiedCommitCount).toBe(1);
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('produces private, honest, sanitized Markdown without local IDs, local paths, SAFE claims, or leaked failure notes', async () => {
    const env = await createTempGitRepo({
      'src/tax.ts': 'export const tax = (x: number) => x * 0.1;\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: FAST_JS_CHECK,
          checkLabelOverride: 'tsc',
        });

        await execGit(['checkout', '-b', 'feat/tax-brief'], { cwd: env.repoDir });

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);

        try {
          const { snapshot: promptSnap } = await captureSnapshot(paths, db, config, {
            triggerSource: 'prompt',
            intentSummary: 'Fix <script>alert(1)</script> & `tax` | rounding',
            forceNew: true,
          });

          // Trigger a real rewind with a private failure note
          fs.writeFileSync(path.join(env.repoDir, 'src/tax.ts'), 'export const tax = BROKEN_SYNTAX;\n');
          await executeRewind(paths, db, config, {
            targetSnapshotId: promptSnap.id,
            failureNote: 'SECRET_PRIVATE_RANT_DO_NOT_LEAK',
          });

          // Make clean edit, verify, commit
          fs.writeFileSync(path.join(env.repoDir, 'src/tax.ts'), 'export const tax = (x: number) => Math.round(x * 0.1);\n');
          const { snapshot: passSnap } = await captureSnapshot(paths, db, config, {
            triggerSource: 'turn_end',
            forceNew: true,
          });
          await runCheckForSnapshot(paths, db, config, passSnap.id);
          await execGit(['add', 'src/tax.ts'], { cwd: env.repoDir });
          await execGit(['commit', '-m', 'feat: round tax calculation'], { cwd: env.repoDir });

          // Default omits prompts; opt-in includePrompts includes sanitized prompt list
          const defaultBrief = await generatePrBrief({ cwd: env.repoDir, base: 'main' });
          expect(defaultBrief.promptIntents).toEqual([]);
          const mdDefault = formatPrBriefMarkdown(defaultBrief);
          expect(mdDefault).not.toContain('Recorded Prompt Checkpoints');
          expect(mdDefault).not.toContain('rounding');

          const brief = await generatePrBrief({
            cwd: env.repoDir,
            base: 'main',
            includePrompts: true,
          });
          expect(brief.rewindCount).toBe(1);
          expect(brief.promptIntents).toEqual(['Fix <script>alert(1)</script> & `tax` | rounding']);

          const md = formatPrBriefMarkdown(brief, { includePrompts: true });
          expect(md.startsWith('<!-- collie-pr-brief -->')).toBe(true);
          expect(md).toContain('PASS (tsc)');
          expect(md).toContain('1 Collie rewind(s)');
          expect(md).toContain('Fix &lt;script&gt;alert(1)&lt;/script&gt; &amp; \'tax\' \\| rounding');

          // Hard privacy & honesty invariants
          expect(md).not.toMatch(/\bSAFE\b/);
          expect(md).not.toMatch(/\bGREEN\b/);
          expect(md).not.toContain('collie rewind --to');
          expect(md).not.toContain('SECRET_PRIVATE_RANT_DO_NOT_LEAK');
          expect(md).not.toContain(env.repoDir);
          expect(md).not.toContain(env.collieHome);

          // `--no-prompts` / includePrompts: false omits prompt section completely
          const mdNoPrompts = formatPrBriefMarkdown(brief, { includePrompts: false });
          expect(mdNoPrompts).not.toContain('Recorded Prompt Checkpoints');
          expect(mdNoPrompts).not.toContain('rounding');

          // Compiled CLI end-to-end check (`collie pr-brief --json --base main`)
          const cliOut = execFileSync(
            process.execPath,
            [CLI_DIST_ENTRY, 'pr-brief', '--json', '--base', 'main'],
            {
              cwd: env.repoDir,
              encoding: 'utf8',
              env: {
                ...process.env,
                COLLIE_HOME: env.collieHome,
                COLLIE_USER_HOME: env.userHome,
              },
            },
          );
          const parsed = JSON.parse(cliOut) as { verifiedCommitCount: number; branch: string };
          expect(parsed.branch).toBe('feat/tax-brief');
          expect(parsed.verifiedCommitCount).toBe(1);
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('handles gh posting via stdin safely, validates --pr strictly, and reports missing gh or unborn HEAD cleanly', async () => {
    // 1. Valid gh invocation passes Markdown via stdin without shell interpolation
    let capturedArgs: string[] = [];
    let capturedInput = '';
    const postRes = await postPrBriefWithGh('<!-- collie-pr-brief -->\nhello\n', {
      cwd: process.cwd(),
      pr: '42',
      execGh: async (args, input) => {
        capturedArgs = args;
        capturedInput = input;
        return { exitCode: 0, stdout: 'https://github.com/gomyong/Collie/pull/42#issuecomment-1', stderr: '' };
      },
    });
    expect(capturedArgs).toEqual(['pr', 'comment', '42', '--body-file', '-']);
    expect(capturedInput).toContain('<!-- collie-pr-brief -->');
    expect(postRes.stdout).toContain('pull/42');

    // 2. Rejects invalid --pr values
    await expect(
      postPrBriefWithGh('body', {
        cwd: process.cwd(),
        pr: '42; rm -rf /',
        execGh: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      }),
    ).rejects.toThrow('Invalid --pr value');

    // 3. Missing `gh` (ENOENT) gives actionable guidance
    await expect(
      postPrBriefWithGh('body', {
        cwd: process.cwd(),
        execGh: async () => {
          const err = new Error('spawn gh ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        },
      }),
    ).rejects.toThrow('GitHub CLI (`gh`) is not installed');

    // 4. Unborn HEAD repository fails cleanly instead of raw git error
    const env = await createTempGitRepo({ 'README.md': '# temp\n' });
    try {
      await withIsolatedCollieEnv(env, async () => {
        // Create a fresh unborn git repo inside env.baseDir
        const unbornDir = path.join(env.baseDir, 'unborn-repo');
        fs.mkdirSync(unbornDir, { recursive: true });
        await execGit(['init', '-b', 'main'], { cwd: unbornDir });
        await initRepository({
          cwd: unbornDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });
        await expect(generatePrBrief({ cwd: unbornDir })).rejects.toThrow('no commits yet');
      });
    } finally {
      env.cleanup();
    }
  });
});
