import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { initRepository, prepareNonGitDirForInit } from '../commands/init.js';
import { loadConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import { captureSnapshot } from '../git/store.js';
import { getMessages } from '../i18n/messages.js';
import { runCheckForSnapshot } from '../watcher/runner.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

describe('v0.2.1 Build Artifact STALE & .gitignore Fixes', () => {
  it('1: passes across 3 edit+save+build rounds when dist/ is untracked and not gitignored, but marks STALE when check mutates Git-tracked src/build/a.js or non-artifact files', async () => {
    const buildScript = `node -e "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/bundle.js','// built\\n'+fs.readFileSync('app.js','utf8'));"`;
    const env = await createTempGitRepo({
      'package.json': JSON.stringify(
        {
          name: 'demo-build-unignored',
          scripts: {
            build: buildScript,
          },
        },
        null,
        2,
      ),
      'app.js': 'export const version = 0;\n',
      'src/build/a.js': 'export const helper = "v0";\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: 'npm run build',
          checkLabelOverride: 'build',
        });
        expect(initRes.baselineStatus).toBe('PASS');

        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const config = loadConfig(paths);
        const db = CollieDb.open(paths);

        try {
          // Edit app.js + save + run build 3 times in a row (dist/ is NOT in .gitignore and NOT tracked by Git)
          for (let round = 1; round <= 3; round++) {
            fs.writeFileSync(
              path.join(env.repoDir, 'app.js'),
              `export const version = ${round};\n`,
              'utf8',
            );
            const { snapshot } = await captureSnapshot(paths, db, config, {
              triggerSource: 'manual',
              intentSummary: `edit round ${round}`,
              forceNew: true,
            });
            const checkRes = await runCheckForSnapshot(paths, db, config, snapshot.id);
            expect(checkRes.testStatus).toBe('PASS');
            expect(checkRes.mutatedDuringCheck).toBe(false);
          }

          // Modifying a Git-tracked file inside a build/ folder (`src/build/a.js`) MUST mark STALE
          const { snapshot: snapTracked } = await captureSnapshot(paths, db, config, {
            triggerSource: 'manual',
            forceNew: true,
          });
          const trackedRes = await runCheckForSnapshot(
            paths,
            db,
            {
              ...config,
              checkCommand: `node -e "const fs=require('fs');fs.writeFileSync('src/build/a.js','export const helper = \\"mutated\\";\\n');"`,
            },
            snapTracked.id,
          );
          expect(trackedRes.testStatus).toBe('STALE');
          expect(trackedRes.mutatedDuringCheck).toBe(true);

          // Creating/modifying an untracked file OUTSIDE build artifact folders MUST still mark STALE
          const { snapshot: snapNonArtifact } = await captureSnapshot(paths, db, config, {
            triggerSource: 'manual',
            forceNew: true,
          });
          const nonArtifactRes = await runCheckForSnapshot(
            paths,
            db,
            {
              ...config,
              checkCommand: `node -e "const fs=require('fs');fs.writeFileSync('notes.txt','mutated during check\\n');"`,
            },
            snapNonArtifact.id,
          );
          expect(nonArtifactRes.testStatus).toBe('STALE');
          expect(nonArtifactRes.mutatedDuringCheck).toBe(true);
        } finally {
          db.close();
        }
      });
    } finally {
      env.cleanup();
    }
  });

  it('2: init creates .gitignore including dist/, .next/, coverage/ with matching messages, and never modifies an existing .gitignore', async () => {
    const env = await createTempGitRepo({ 'a.txt': 'ok\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        // 1. Non-git folder without .gitignore -> creates .gitignore with dist/, .next/, coverage/
        const freshDir = path.join(env.baseDir, 'fresh-non-git');
        fs.mkdirSync(freshDir, { recursive: true });
        fs.writeFileSync(path.join(freshDir, 'app.js'), 'console.log(1);\n');

        const freshRes = await prepareNonGitDirForInit({
          cwd: freshDir,
          homeDir: env.userHome,
          confirmGitInit: async () => true,
          confirmGitignore: async () => true,
        });
        expect(freshRes.status).toBe('initialized_git');
        expect(freshRes.createdGitignore).toBe(true);

        const giLines = fs
          .readFileSync(path.join(freshDir, '.gitignore'), 'utf8')
          .split(/\r?\n/)
          .filter(Boolean);
        expect(giLines).toContain('node_modules/');
        expect(giLines).toContain('.env');
        expect(giLines).toContain('.env.*');
        expect(giLines).toContain('dist/');
        expect(giLines).toContain('.next/');
        expect(giLines).toContain('coverage/');

        // 2. Non-git folder WITH an existing .gitignore -> leaves it completely untouched
        const existingDir = path.join(env.baseDir, 'existing-gi-non-git');
        fs.mkdirSync(existingDir, { recursive: true });
        const originalContent = 'custom.log\n# keep me intact\n';
        fs.writeFileSync(path.join(existingDir, '.gitignore'), originalContent, 'utf8');

        let askedGitignore = false;
        const existingRes = await prepareNonGitDirForInit({
          cwd: existingDir,
          homeDir: env.userHome,
          confirmGitInit: async () => true,
          confirmGitignore: async () => {
            askedGitignore = true;
            return true;
          },
        });
        expect(existingRes.status).toBe('initialized_git');
        expect(existingRes.createdGitignore).toBe(false);
        expect(askedGitignore).toBe(false);
        expect(fs.readFileSync(path.join(existingDir, '.gitignore'), 'utf8')).toBe(originalContent);

        // 3. Guidance messages (KO & EN) mention dist/, .next/, coverage/
        for (const locale of ['ko', 'en'] as const) {
          const msg = getMessages(locale);
          for (const text of [msg.initGitignorePrompt, msg.initGitignoreCreated]) {
            expect(text).toContain('dist/');
            expect(text).toContain('.next/');
            expect(text).toContain('coverage/');
          }
        }
      });
    } finally {
      env.cleanup();
    }
  });
});
