import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { initRepository } from '../commands/init.js';
import { execGit } from '../git/exec.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_ENTRY = path.resolve(THIS_DIR, '../../dist/index.js');

describe('Stage 1 — Beginner-Friendly UX', () => {
  it('1-1: switches plain guidance between Korean and English (including Windows Intl fallback) while keeping pr-brief and --json unchanged', async () => {
    const { detectLocale } = await import('../i18n/messages.js');

    expect(detectLocale({ LANG: 'ko_KR.UTF-8' }, 'en-US')).toBe('ko');
    expect(detectLocale({ LC_ALL: 'ko_KR.UTF-8', LANG: 'en_US.UTF-8' }, 'en-US')).toBe('ko');
    // Windows: no LANG/LC_* env vars -> falls back to Intl locale
    expect(detectLocale({}, 'ko-KR')).toBe('ko');
    expect(detectLocale({}, 'en-US')).toBe('en');
    // C.UTF-8 falls back to Intl locale
    expect(detectLocale({ LANG: 'C.UTF-8' }, 'ko-KR')).toBe('ko');
    expect(detectLocale({ LANG: 'C.UTF-8' }, 'en-US')).toBe('en');
    // Explicit English overrides Korean Intl
    expect(detectLocale({ LANG: 'en_US.UTF-8' }, 'ko-KR')).toBe('en');

    const env = await createTempGitRepo({ 'src/app.ts': 'export const ok = 1;\n' });
    try {
      await withIsolatedCollieEnv(env, async () => {
        const uninitDir = path.join(env.baseDir, 'uninit');
        fs.mkdirSync(uninitDir, { recursive: true });

        // Uninitialized status in Korean shows plain Korean explanation + next action (`collie init`)
        const koErr = spawnSync(process.execPath, [CLI_DIST_ENTRY, 'status'], {
          cwd: uninitDir,
          encoding: 'utf8',
          env: {
            ...process.env,
            LANG: 'ko_KR.UTF-8',
            LC_ALL: 'ko_KR.UTF-8',
            COLLIE_HOME: env.collieHome,
            COLLIE_USER_HOME: env.userHome,
          },
        });
        expect(koErr.status).toBe(1);
        expect(koErr.stderr).toMatch(/아직|준비/);
        expect(koErr.stderr).toContain('collie init');

        // Same error in English shows plain English explanation + next action
        const enErr = spawnSync(process.execPath, [CLI_DIST_ENTRY, 'status'], {
          cwd: uninitDir,
          encoding: 'utf8',
          env: {
            ...process.env,
            LANG: 'en_US.UTF-8',
            LC_ALL: 'en_US.UTF-8',
            COLLIE_HOME: env.collieHome,
            COLLIE_USER_HOME: env.userHome,
          },
        });
        expect(enErr.status).toBe(1);
        expect(enErr.stderr).toContain('collie init');
        expect(enErr.stderr).not.toMatch(/[가-힣]/);

        // Initialize repo and check Korean status + unchanged pr-brief / --json
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });

        const koStatus = execFileSync(process.execPath, [CLI_DIST_ENTRY, 'status'], {
          cwd: env.repoDir,
          encoding: 'utf8',
          env: {
            ...process.env,
            LANG: 'ko_KR.UTF-8',
            LC_ALL: 'ko_KR.UTF-8',
            COLLIE_HOME: env.collieHome,
            COLLIE_USER_HOME: env.userHome,
          },
        });
        expect(koStatus).toMatch(/[가-힣]/);
        expect(koStatus).toContain('collie init');

        // pr-brief Markdown and --json MUST NOT be translated even under Korean locale
        await execGit(['checkout', '-b', 'feat/ko-check'], { cwd: env.repoDir });
        fs.writeFileSync(path.join(env.repoDir, 'src/app.ts'), 'export const ok = 2;\n');
        await execGit(['add', 'src/app.ts'], { cwd: env.repoDir });
        await execGit(['commit', '-m', 'feat: update app'], { cwd: env.repoDir });

        const briefMd = execFileSync(
          process.execPath,
          [CLI_DIST_ENTRY, 'pr-brief', '--base', 'main'],
          {
            cwd: env.repoDir,
            encoding: 'utf8',
            env: {
              ...process.env,
              LANG: 'ko_KR.UTF-8',
              LC_ALL: 'ko_KR.UTF-8',
              COLLIE_HOME: env.collieHome,
              COLLIE_USER_HOME: env.userHome,
            },
          },
        );
        expect(briefMd).toContain('## Collie Verification Brief');
        expect(briefMd).not.toMatch(/[가-힣]/);

        const briefJson = JSON.parse(
          execFileSync(
            process.execPath,
            [CLI_DIST_ENTRY, 'pr-brief', '--base', 'main', '--json'],
            {
              cwd: env.repoDir,
              encoding: 'utf8',
              env: {
                ...process.env,
                LANG: 'ko_KR.UTF-8',
                LC_ALL: 'ko_KR.UTF-8',
                COLLIE_HOME: env.collieHome,
                COLLIE_USER_HOME: env.userHome,
              },
            },
          ),
        ) as { branch: string };
        expect(briefJson.branch).toBe('feat/ko-check');
      });
    } finally {
      env.cleanup();
    }
  });

  it('1-2: shows interactive menu only when running bare collie on TTY, keeping non-TTY help unchanged', async () => {
    const { shouldShowInteractiveMenu } = await import('../commands/menu.js');
    expect(shouldShowInteractiveMenu(['node', 'collie'], true)).toBe(true);
    expect(shouldShowInteractiveMenu(['node', 'collie'], false)).toBe(false);
    expect(shouldShowInteractiveMenu(['node', 'collie', '--help'], true)).toBe(false);
    expect(shouldShowInteractiveMenu(['node', 'collie', 'status'], true)).toBe(false);

    // Non-TTY bare `collie` keeps Commander default help behavior
    const nonTty = spawnSync(process.execPath, [CLI_DIST_ENTRY], { encoding: 'utf8' });
    const combinedNonTty = `${nonTty.stdout}\n${nonTty.stderr}`;
    expect(combinedNonTty).toContain('Usage: collie');
    expect(combinedNonTty).toContain('Commands:');
  });

  it('1-3: init refuses home directory, creates nothing without consent in non-git folder, and runs git init + optional .gitignore on consent', async () => {
    const { prepareNonGitDirForInit } = await import('../commands/init.js');
    const env = await createTempGitRepo({ 'src/a.ts': 'export const a = 1;\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        // 1. Refuses home directory completely
        const homeRes = await prepareNonGitDirForInit({
          cwd: env.userHome,
          homeDir: env.userHome,
          confirmGitInit: async () => true,
          confirmGitignore: async () => true,
        });
        expect(homeRes.status).toBe('blocked_home');
        expect(fs.existsSync(path.join(env.userHome, '.git'))).toBe(false);
        expect(fs.existsSync(path.join(env.userHome, '.gitignore'))).toBe(false);

        // 2. Non-git folder: declining creates NOTHING
        const declinedDir = path.join(env.baseDir, 'plain-declined');
        fs.mkdirSync(declinedDir, { recursive: true });
        fs.writeFileSync(path.join(declinedDir, 'index.js'), 'console.log(1);\n');
        const declinedRes = await prepareNonGitDirForInit({
          cwd: declinedDir,
          homeDir: env.userHome,
          confirmGitInit: async () => false,
          confirmGitignore: async () => true,
        });
        expect(declinedRes.status).toBe('declined');
        expect(fs.existsSync(path.join(declinedDir, '.git'))).toBe(false);
        expect(fs.existsSync(path.join(declinedDir, '.gitignore'))).toBe(false);

        // 3. Non-git folder: consenting to git init + .gitignore creates both and allows initRepository
        const acceptedDir = path.join(env.baseDir, 'plain-accepted');
        fs.mkdirSync(acceptedDir, { recursive: true });
        fs.writeFileSync(path.join(acceptedDir, 'index.js'), 'console.log(1);\n');
        const acceptedRes = await prepareNonGitDirForInit({
          cwd: acceptedDir,
          homeDir: env.userHome,
          confirmGitInit: async () => true,
          confirmGitignore: async () => true,
        });
        expect(acceptedRes.status).toBe('initialized_git');
        expect(acceptedRes.createdGitignore).toBe(true);
        expect(fs.existsSync(path.join(acceptedDir, '.git'))).toBe(true);
        const gi = fs.readFileSync(path.join(acceptedDir, '.gitignore'), 'utf8');
        expect(gi).toContain('node_modules');
        expect(gi).toContain('.env');

        const initRes = await initRepository({
          cwd: acceptedDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });
        expect(initRes.initialSnapshotId).toBeGreaterThan(0);

        // 4. Non-git folder: consenting to git init but declining .gitignore creates only .git
        const noGiDir = path.join(env.baseDir, 'plain-no-gi');
        fs.mkdirSync(noGiDir, { recursive: true });
        const noGiRes = await prepareNonGitDirForInit({
          cwd: noGiDir,
          homeDir: env.userHome,
          confirmGitInit: async () => true,
          confirmGitignore: async () => false,
        });
        expect(noGiRes.status).toBe('initialized_git');
        expect(noGiRes.createdGitignore).toBe(false);
        expect(fs.existsSync(path.join(noGiDir, '.git'))).toBe(true);
        expect(fs.existsSync(path.join(noGiDir, '.gitignore'))).toBe(false);
      });
    } finally {
      env.cleanup();
    }
  });

  it('1-4: suggests test/build (excluding npm default test), respects consent, avoids STALE on build artifacts, and reports timeout', async () => {
    const { inferCheckCommand, loadConfig } = await import('../config/config.js');
    const { CollieDb } = await import('../db/sqlite.js');
    const { findInitializedRepoPaths } = await import('../git/paths.js');
    const { captureSnapshot } = await import('../git/store.js');
    const { runCheckForSnapshot } = await import('../watcher/runner.js');

    // 1. Excludes npm default "no test specified" placeholder, suggests build
    const env1 = await createTempGitRepo({
      'package.json': JSON.stringify(
        {
          name: 'demo-app',
          scripts: {
            test: 'echo "Error: no test specified" && exit 1',
            build: `node -e "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/bundle.js','ok');"`,
          },
        },
        null,
        2,
      ),
      'src/app.js': 'export const ok = 1;\n',
    });

    try {
      await withIsolatedCollieEnv(env1, async () => {
        const inferred1 = inferCheckCommand(env1.repoDir);
        expect(inferred1.checkCommand).toBeNull();
        expect(inferred1.suggestedChecks.map((c) => c.label)).toEqual(['build']);

        // Declining suggested check leaves checkCommand null
        const declinedInit = await initRepository({
          cwd: env1.repoDir,
          homeDir: env1.userHome,
          installHooks: false,
          selectSuggestedCheck: async () => null,
        });
        expect(declinedInit.config.checkCommand).toBeNull();

        // Accepting suggested build check configures it AND build artifacts in dist/ MUST NOT trigger STALE!
        const acceptedInit = await initRepository({
          cwd: env1.repoDir,
          homeDir: env1.userHome,
          installHooks: false,
          selectSuggestedCheck: async (candidates) => candidates[0] ?? null,
        });
        expect(acceptedInit.config.checkCommand).toBe('npm run build');
        expect(acceptedInit.baselineStatus).toBe('PASS');
        expect(fs.existsSync(path.join(env1.repoDir, 'dist/bundle.js'))).toBe(true);

        // Editing a real source file during check MUST STILL mark STALE!
        const paths = (await findInitializedRepoPaths(env1.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);
        try {
          const { snapshot } = await captureSnapshot(paths, db, config, {
            triggerSource: 'manual',
            forceNew: true,
          });
          const mutatingConfig = {
            ...config,
            checkCommand: `node -e "const fs=require('fs');fs.writeFileSync('src/app.js','export const ok = 2;\\n');"`,
          };
          const staleRes = await runCheckForSnapshot(paths, db, mutatingConfig, snapshot.id);
          expect(staleRes.testStatus).toBe('STALE');

          // Timeout reports FAIL with clear timeout explanation
          const { snapshot: snap2 } = await captureSnapshot(paths, db, config, {
            triggerSource: 'manual',
            forceNew: true,
          });
          const timeoutConfig = {
            ...config,
            checkCommand: `node -e "setTimeout(() => {}, 5000)"`,
            checkTimeoutMs: 250,
          };
          const timeoutRes = await runCheckForSnapshot(paths, db, timeoutConfig, snap2.id);
          expect(timeoutRes.testStatus).toBe('FAIL');
          expect(timeoutRes.output.toLowerCase()).toContain('timed out');
        } finally {
          db.close();
        }
      });
    } finally {
      env1.cleanup();
    }

    // 2. Real test script + build script -> both suggested in order [test, build]
    const env2 = await createTempGitRepo({
      'package.json': JSON.stringify(
        {
          name: 'demo-app-2',
          scripts: {
            test: 'node -e "process.exit(0)"',
            build: 'node -e "process.exit(0)"',
          },
        },
        null,
        2,
      ),
    });
    try {
      const inferred2 = inferCheckCommand(env2.repoDir);
      expect(inferred2.checkCommand).toBeNull();
      expect(inferred2.suggestedChecks.map((c) => c.label)).toEqual(['test', 'build']);
    } finally {
      env2.cleanup();
    }
  });

  it('1-5: clearly displays "no automatic check — verify manually" in init, status, and rewind when no check is configured', async () => {
    const env = await createTempGitRepo({ 'notes.txt': 'hello v1\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const run = (args: string[], lang: string) =>
          execFileSync(process.execPath, [CLI_DIST_ENTRY, ...args], {
            cwd: env.repoDir,
            encoding: 'utf8',
            env: {
              ...process.env,
              LANG: lang,
              LC_ALL: lang,
              COLLIE_HOME: env.collieHome,
              COLLIE_USER_HOME: env.userHome,
            },
          });

        const initKo = run(['init', '--no-hooks'], 'ko_KR.UTF-8');
        expect(initKo).toContain('자동 검사 없음');
        expect(initKo).toContain('직접 실행해서 확인하세요');

        const statusKo = run(['status'], 'ko_KR.UTF-8');
        expect(statusKo).toContain('자동 검사 없음');
        expect(statusKo).toContain('직접 실행해서 확인하세요');

        fs.writeFileSync(path.join(env.repoDir, 'notes.txt'), 'hello v2\n');
        const rewindKo = run(['rewind', '--to', '1'], 'ko_KR.UTF-8');
        expect(rewindKo).toContain('자동 검사 없음');
        expect(rewindKo).toContain('직접 실행해서 확인하세요');

        const statusEn = run(['status'], 'en_US.UTF-8');
        expect(statusEn).toContain('No automatic check');
        expect(statusEn).toContain('manually');
      });
    } finally {
      env.cleanup();
    }
  });
});
