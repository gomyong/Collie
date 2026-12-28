import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/config.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_ENTRY = path.resolve(THIS_DIR, '../../dist/index.js');

describe('v0.2.0 Polish Fixes', () => {
  it('1: non-interactive collie init prints suggested test/build candidates and supports --check-command', async () => {
    const env = await createTempGitRepo({
      'package.json': JSON.stringify(
        {
          name: 'demo-non-interactive',
          scripts: {
            test: 'node -e "process.exit(0)"',
            build: 'node -e "process.exit(0)"',
          },
        },
        null,
        2,
      ),
      'src/app.js': 'export const ok = 1;\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const cliEnv = {
          ...process.env,
          LANG: 'ko_KR.UTF-8',
          LC_ALL: 'ko_KR.UTF-8',
          COLLIE_HOME: env.collieHome,
          COLLIE_USER_HOME: env.userHome,
        };

        // 1. Non-interactive init prints candidates + exact `--check-command` hint
        const initOut = execFileSync(process.execPath, [CLI_DIST_ENTRY, 'init', '--no-hooks'], {
          cwd: env.repoDir,
          encoding: 'utf8',
          env: cliEnv,
        });
        expect(initOut).toContain('npm run test');
        expect(initOut).toContain('npm run build');
        expect(initOut).toContain('collie init --check-command');

        // 2. Explicit `--check-command "npm run build"` configures and runs the check
        const setOut = execFileSync(
          process.execPath,
          [CLI_DIST_ENTRY, 'init', '--no-hooks', '--check-command', 'npm run build'],
          {
            cwd: env.repoDir,
            encoding: 'utf8',
            env: cliEnv,
          },
        );
        expect(setOut).toContain('npm run build');
        expect(setOut).toContain('PASS');

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const cfg = loadConfig(paths);
        expect(cfg.checkCommand).toBe('npm run build');
      });
    } finally {
      env.cleanup();
    }
  });

  it('2: init shows Korean/English Git installation guidance when git binary is missing', async () => {
    const env = await createTempGitRepo({ 'a.txt': 'hello\n' });
    const emptyBinDir = path.join(env.baseDir, 'empty-bin');
    fs.mkdirSync(emptyBinDir, { recursive: true });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const koRes = spawnSync(process.execPath, [CLI_DIST_ENTRY, 'init', '--no-hooks'], {
          cwd: env.repoDir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: emptyBinDir,
            LANG: 'ko_KR.UTF-8',
            LC_ALL: 'ko_KR.UTF-8',
            COLLIE_HOME: env.collieHome,
            COLLIE_USER_HOME: env.userHome,
          },
        });
        expect(koRes.status).toBe(1);
        expect(koRes.stderr).toContain('Git');
        expect(koRes.stderr).toContain('git-scm.com');
        expect(koRes.stderr).toMatch(/설치/);
        expect(koRes.stderr).not.toContain('    at ');

        const enRes = spawnSync(process.execPath, [CLI_DIST_ENTRY, 'init', '--no-hooks'], {
          cwd: env.repoDir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: emptyBinDir,
            LANG: 'en_US.UTF-8',
            LC_ALL: 'en_US.UTF-8',
            COLLIE_HOME: env.collieHome,
            COLLIE_USER_HOME: env.userHome,
          },
        });
        expect(enRes.status).toBe(1);
        expect(enRes.stderr).toContain('Git');
        expect(enRes.stderr).toContain('git-scm.com');
        expect(enRes.stderr).not.toMatch(/[가-힣]/);
        expect(enRes.stderr).not.toContain('    at ');
      });
    } finally {
      env.cleanup();
    }
  });

  it('3: rewind --to <missing> and unexpected command errors show plain guidance without stack traces', async () => {
    const env = await createTempGitRepo({ 'a.txt': 'v1\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        execFileSync(process.execPath, [CLI_DIST_ENTRY, 'init', '--no-hooks'], {
          cwd: env.repoDir,
          encoding: 'utf8',
          env: {
            ...process.env,
            COLLIE_HOME: env.collieHome,
            COLLIE_USER_HOME: env.userHome,
          },
        });

        // 1. Missing snapshot ID in Korean
        const koMissing = spawnSync(process.execPath, [CLI_DIST_ENTRY, 'rewind', '--to', '999'], {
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
        expect(koMissing.status).toBe(1);
        expect(koMissing.stderr).toContain('999');
        expect(koMissing.stderr).toContain('collie status');
        expect(koMissing.stderr).toMatch(/[가-힣]/);
        expect(koMissing.stderr).not.toContain('    at ');

        // 2. Missing snapshot ID in English
        const enMissing = spawnSync(process.execPath, [CLI_DIST_ENTRY, 'rewind', '--to', '999'], {
          cwd: env.repoDir,
          encoding: 'utf8',
          env: {
            ...process.env,
            LANG: 'en_US.UTF-8',
            LC_ALL: 'en_US.UTF-8',
            COLLIE_HOME: env.collieHome,
            COLLIE_USER_HOME: env.userHome,
          },
        });
        expect(enMissing.status).toBe(1);
        expect(enMissing.stderr).toContain('999');
        expect(enMissing.stderr).toContain('collie status');
        expect(enMissing.stderr).not.toMatch(/[가-힣]/);
        expect(enMissing.stderr).not.toContain('    at ');

        // 3. Unexpected error in another command (corrupted config.json on `collie prune`) -> no stack trace!
        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        fs.writeFileSync(paths.configPath, '{broken json', 'utf8');
        const badPrune = spawnSync(process.execPath, [CLI_DIST_ENTRY, 'prune'], {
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
        expect(badPrune.status).toBe(1);
        expect(badPrune.stderr).toContain('Invalid JSON');
        expect(badPrune.stderr).not.toContain('    at ');
      });
    } finally {
      env.cleanup();
    }
  });
});
