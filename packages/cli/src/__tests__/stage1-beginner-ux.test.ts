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
});
