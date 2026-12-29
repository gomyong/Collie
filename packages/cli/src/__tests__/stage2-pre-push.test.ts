import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { initRepository } from '../commands/init.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import { PRE_PUSH_HOOK_MARKER } from '../git/pre-push.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_ENTRY = path.resolve(THIS_DIR, '../../dist/index.js');

// Build synthetic secrets at runtime so this test file itself never contains literal secret prefixes.
function makeFakeOpenAiKey(): string {
  return ['sk', 'proj', 'AbCdEf1234567890XyZ123456'].join('-');
}

function makeFakePrivateKeyBlock(): string {
  const header = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
  const footer = ['-----END', 'RSA', 'PRIVATE KEY-----'].join(' ');
  return `${header}\nMIIEFAKEKEYCONTENTLINE1234567890\n${footer}\n`;
}

function makeFakeJwt(role: 'service_role' | 'anon'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iss: 'supabase', role, iat: 1700000000 })).toString(
    'base64url',
  );
  const sig = ['fake', 'sig', '9876543210abcdef'].join('_');
  return `${header}.${payload}.${sig}`;
}

function makeFakeSupabaseSecret(): string {
  return ['sb', 'secret', 'AbCdEf1234567890XyZ999'].join('_');
}

function makeFakeDbUrl(password: string, protocol = 'postgresql'): string {
  return `${protocol}://appuser:${password}@db.example.internal:5432/mydb`;
}

function makeGitEnv(env: { collieHome: string; userHome: string }, lang = 'ko_KR.UTF-8') {
  return {
    ...process.env,
    COLLIE_HOME: env.collieHome,
    COLLIE_USER_HOME: env.userHome,
    COLLIE_LANG: lang.startsWith('ko') ? 'ko' : 'en',
    LANG: lang,
    LC_ALL: lang,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
}

function createBareRemote(baseDir: string, name = 'remote.git'): string {
  const bareDir = path.join(baseDir, name);
  fs.mkdirSync(bareDir, { recursive: true });
  execFileSync('git', ['init', '--bare', '-b', 'main', bareDir], { stdio: 'pipe' });
  return bareDir;
}

function gitRun(cwd: string, args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync('git', args, { cwd, env, encoding: 'utf8' });
}

describe('Stage 2 — Git pre-push safety hook', () => {
  it('blocks .env, intermediate deleted API keys, and private keys without leaking raw secret values; allows clean commits and .env.example', async () => {
    const env = await createTempGitRepo({
      'app.js': 'export const ok = true;\n',
      '.env.example': 'API_KEY=replace-me\n',
      '.env.sample': 'TOKEN=sample\n',
      '.env.template': 'SECRET=template\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const bareDir = createBareRemote(env.baseDir);
        const gitEnvKo = makeGitEnv(env, 'ko_KR.UTF-8');
        const gitEnvEn = makeGitEnv(env, 'en_US.UTF-8');

        expect(gitRun(env.repoDir, ['remote', 'add', 'origin', bareDir], gitEnvKo).status).toBe(0);

        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });
        expect(initRes.prePushResult?.status).toBe('installed');

        // 1. Clean commit + .env.example / .env.sample / .env.template -> ALLOWED
        const cleanPush = gitRun(env.repoDir, ['push', '-u', 'origin', 'main'], gitEnvKo);
        expect(cleanPush.status).toBe(0);

        // 2. Intermediate commit adds API key, next commit deletes it -> STILL BLOCKED, key NEVER printed!
        const fakeKey = makeFakeOpenAiKey();
        const keyFile = path.join(env.repoDir, 'config.js');
        fs.writeFileSync(keyFile, `export const key = "${fakeKey}";\n`, 'utf8');
        gitRun(env.repoDir, ['add', 'config.js'], gitEnvKo);
        gitRun(env.repoDir, ['commit', '-m', 'chore: add config'], gitEnvKo);

        fs.writeFileSync(keyFile, 'export const key = process.env.API_KEY;\n', 'utf8');
        gitRun(env.repoDir, ['add', 'config.js'], gitEnvKo);
        gitRun(env.repoDir, ['commit', '-m', 'chore: remove key'], gitEnvKo);

        const blockedKeyKo = gitRun(env.repoDir, ['push', 'origin', 'main'], gitEnvKo);
        expect(blockedKeyKo.status).not.toBe(0);
        const koOut = `${blockedKeyKo.stdout}\n${blockedKeyKo.stderr}`;
        expect(koOut).toContain('config.js');
        expect(koOut).toContain('git push --no-verify');
        expect(koOut).toMatch(/pre-push/);
        expect(koOut).toMatch(/[가-힣]/);
        expect(koOut).not.toContain(fakeKey);

        // Verify English message too
        const blockedKeyEn = gitRun(env.repoDir, ['push', 'origin', 'main'], gitEnvEn);
        expect(blockedKeyEn.status).not.toBe(0);
        const enOut = `${blockedKeyEn.stdout}\n${blockedKeyEn.stderr}`;
        expect(enOut).toContain('config.js');
        expect(enOut).toContain('Push blocked');
        expect(enOut).toContain('Next step:');
        expect(enOut).not.toContain(fakeKey);

        // 3. Explicit --no-verify skips hook intentionally
        const skipPush = gitRun(env.repoDir, ['push', '--no-verify', 'origin', 'main'], gitEnvKo);
        expect(skipPush.status).toBe(0);

        // 4. Empty .env file commit -> BLOCKED
        fs.writeFileSync(path.join(env.repoDir, '.env'), '', 'utf8');
        gitRun(env.repoDir, ['add', '-f', '.env'], gitEnvKo);
        gitRun(env.repoDir, ['commit', '-m', 'chore: add empty env'], gitEnvKo);

        const blockedEnv = gitRun(env.repoDir, ['push', 'origin', 'main'], gitEnvKo);
        expect(blockedEnv.status).not.toBe(0);
        expect(`${blockedEnv.stdout}\n${blockedEnv.stderr}`).toContain('.env');

        // Undo .env commit by checking out clean branch from origin/main
        gitRun(env.repoDir, ['checkout', '-b', 'privkey-branch', 'origin/main'], gitEnvKo);

        // 5. Private key block commit -> BLOCKED, key body NEVER printed
        const fakePem = makeFakePrivateKeyBlock();
        fs.writeFileSync(path.join(env.repoDir, 'cert.pem'), fakePem, 'utf8');
        gitRun(env.repoDir, ['add', 'cert.pem'], gitEnvKo);
        gitRun(env.repoDir, ['commit', '-m', 'chore: add cert'], gitEnvKo);

        const blockedPem = gitRun(env.repoDir, ['push', 'origin', 'privkey-branch'], gitEnvKo);
        expect(blockedPem.status).not.toBe(0);
        const pemOut = `${blockedPem.stdout}\n${blockedPem.stderr}`;
        expect(pemOut).toContain('cert.pem');
        expect(pemOut).not.toContain('MIIEFAKEKEYCONTENTLINE1234567890');
      });
    } finally {
      env.cleanup();
    }
  });

  it('blocks force push and remote branch deletion, warns without blocking on FAIL check, and works in git worktree', async () => {
    const env = await createTempGitRepo({
      'package.json': JSON.stringify(
        {
          name: 'demo-pre-push-ops',
          scripts: {
            check: 'node -e "const fs=require(\'fs\');process.exit(fs.existsSync(\'FAIL_FLAG\')?1:0)"',
          },
        },
        null,
        2,
      ),
      'app.js': 'export const x = 1;\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const bareDir = createBareRemote(env.baseDir);
        const gitEnvKo = makeGitEnv(env, 'ko_KR.UTF-8');
        expect(gitRun(env.repoDir, ['remote', 'add', 'origin', bareDir], gitEnvKo).status).toBe(0);

        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: 'npm run check',
          checkLabelOverride: 'check',
        });

        expect(gitRun(env.repoDir, ['push', '-u', 'origin', 'main'], gitEnvKo).status).toBe(0);

        // 1. Force push rewriting remote history -> BLOCKED
        fs.writeFileSync(path.join(env.repoDir, 'app.js'), 'export const x = 2;\n', 'utf8');
        gitRun(env.repoDir, ['add', 'app.js'], gitEnvKo);
        gitRun(env.repoDir, ['commit', '--amend', '--no-edit'], gitEnvKo);

        const forcePush = gitRun(env.repoDir, ['push', '--force', 'origin', 'main'], gitEnvKo);
        expect(forcePush.status).not.toBe(0);
        const forceOut = `${forcePush.stdout}\n${forcePush.stderr}`;
        expect(forceOut).toMatch(/강제|overwrite/i);
        expect(forceOut).toContain('git push --no-verify');

        // Reset back to origin/main cleanly
        gitRun(env.repoDir, ['checkout', '-B', 'feature', 'origin/main'], gitEnvKo);
        fs.writeFileSync(path.join(env.repoDir, 'feature.js'), 'export const f = 1;\n', 'utf8');
        gitRun(env.repoDir, ['add', 'feature.js'], gitEnvKo);
        gitRun(env.repoDir, ['commit', '-m', 'feat: add feature'], gitEnvKo);
        expect(gitRun(env.repoDir, ['push', '-u', 'origin', 'feature'], gitEnvKo).status).toBe(0);

        // 2. Remote branch deletion -> BLOCKED
        const deletePush = gitRun(env.repoDir, ['push', 'origin', '--delete', 'feature'], gitEnvKo);
        expect(deletePush.status).not.toBe(0);
        const delOut = `${deletePush.stdout}\n${deletePush.stderr}`;
        expect(delOut).toContain('refs/heads/feature');
        expect(delOut).toMatch(/삭제|deleting/i);

        // 3. FAIL check snapshot -> WARNS only, push SUCCEEDS!
        gitRun(env.repoDir, ['checkout', '-B', 'fail-branch', 'origin/main'], gitEnvKo);
        fs.writeFileSync(path.join(env.repoDir, 'FAIL_FLAG'), 'fail\n', 'utf8');
        gitRun(env.repoDir, ['add', 'FAIL_FLAG'], gitEnvKo);
        gitRun(env.repoDir, ['commit', '-m', 'chore: trigger failing check'], gitEnvKo);

        // Capture snapshot & run failing check on this exact committed tree via CLI `collie save`
        const saveRes = spawnSync(process.execPath, [CLI_DIST_ENTRY, 'save', 'failing state'], {
          cwd: env.repoDir,
          env: gitEnvKo,
          encoding: 'utf8',
        });
        expect(saveRes.status).toBe(0);
        expect(saveRes.stdout).toContain('FAIL');

        const warnPush = gitRun(env.repoDir, ['push', '-u', 'origin', 'fail-branch'], gitEnvKo);
        expect(warnPush.status).toBe(0);
        const warnOut = `${warnPush.stdout}\n${warnPush.stderr}`;
        expect(warnOut).toContain('FAIL');
        expect(warnOut).toMatch(/경고|Warning/i);
        expect(warnOut).toContain('collie status');

        // 4. Linked git worktree shares the pre-push hook automatically!
        const wtDir = path.join(env.baseDir, 'linked-wt');
        expect(
          gitRun(env.repoDir, ['worktree', 'add', '-b', 'wt-branch', wtDir, 'origin/main'], gitEnvKo)
            .status,
        ).toBe(0);
        fs.writeFileSync(path.join(wtDir, '.env'), 'SECRET=1\n', 'utf8');
        gitRun(wtDir, ['add', '-f', '.env'], gitEnvKo);
        gitRun(wtDir, ['commit', '-m', 'chore: leak env in worktree'], gitEnvKo);

        const wtPush = gitRun(wtDir, ['push', 'origin', 'wt-branch'], gitEnvKo);
        expect(wtPush.status).not.toBe(0);
        expect(`${wtPush.stdout}\n${wtPush.stderr}`).toContain('.env');
      });
    } finally {
      env.cleanup();
    }
  });

  it('never overwrites an existing pre-push hook or core.hooksPath (e.g. husky), and updates outdated Collie hooks in-place', async () => {
    // Case A: existing custom pre-push hook
    const envExisting = await createTempGitRepo({ 'a.txt': '1\n' });
    // Case B: core.hooksPath configured
    const envHooksPath = await createTempGitRepo({ 'a.txt': '1\n' });
    // Case C: outdated Collie pre-push hook updated idempotently
    const envUpdate = await createTempGitRepo({ 'a.txt': '1\n' });

    try {
      await withIsolatedCollieEnv(envExisting, async () => {
        const pathsBefore = (await findInitializedRepoPaths(envExisting.repoDir)) ?? null;
        expect(pathsBefore).toBeNull();
        const customHookPath = path.join(envExisting.repoDir, '.git', 'hooks', 'pre-push');
        const customContent = '#!/bin/sh\necho "user custom hook"\nexit 0\n';
        fs.mkdirSync(path.dirname(customHookPath), { recursive: true });
        fs.writeFileSync(customHookPath, customContent, { mode: 0o755 });

        const res = await initRepository({
          cwd: envExisting.repoDir,
          homeDir: envExisting.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });
        expect(res.prePushResult?.status).toBe('skipped_existing');
        expect(fs.readFileSync(customHookPath, 'utf8')).toBe(customContent);
      });

      await withIsolatedCollieEnv(envHooksPath, async () => {
        const huskyDir = path.join(envHooksPath.repoDir, '.husky');
        fs.mkdirSync(huskyDir, { recursive: true });
        const huskyHook = path.join(huskyDir, 'pre-push');
        const huskyContent = '#!/bin/sh\necho "husky hook"\n';
        fs.writeFileSync(huskyHook, huskyContent, { mode: 0o755 });
        execFileSync('git', ['config', 'core.hooksPath', '.husky'], { cwd: envHooksPath.repoDir });

        const res = await initRepository({
          cwd: envHooksPath.repoDir,
          homeDir: envHooksPath.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });
        expect(res.prePushResult?.status).toBe('skipped_hooks_path');
        expect(fs.readFileSync(huskyHook, 'utf8')).toBe(huskyContent);
        expect(
          fs.existsSync(path.join(envHooksPath.repoDir, '.git', 'hooks', 'pre-push')),
        ).toBe(false);
      });

      await withIsolatedCollieEnv(envUpdate, async () => {
        const hookPath = path.join(envUpdate.repoDir, '.git', 'hooks', 'pre-push');
        fs.mkdirSync(path.dirname(hookPath), { recursive: true });
        fs.writeFileSync(hookPath, `#!/bin/sh\n${PRE_PUSH_HOOK_MARKER}\nexec old-collie\n`, {
          mode: 0o755,
        });

        const res1 = await initRepository({
          cwd: envUpdate.repoDir,
          homeDir: envUpdate.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });
        expect(res1.prePushResult?.status).toBe('updated');
        expect(fs.readFileSync(hookPath, 'utf8')).toContain('_pre-push');

        const res2 = await initRepository({
          cwd: envUpdate.repoDir,
          homeDir: envUpdate.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });
        expect(res2.prePushResult?.status).toBe('already_installed');

        // `--no-pre-push` CLI option skips installing pre-push hook
        fs.rmSync(hookPath, { force: true });
        const cliRes = spawnSync(
          process.execPath,
          [CLI_DIST_ENTRY, 'init', '--no-hooks', '--no-pre-push'],
          {
            cwd: envUpdate.repoDir,
            env: makeGitEnv(envUpdate, 'ko_KR.UTF-8'),
            encoding: 'utf8',
          },
        );
        expect(cliRes.status).toBe(0);
        expect(fs.existsSync(hookPath)).toBe(false);
      });
    } finally {
      envExisting.cleanup();
      envHooksPath.cleanup();
      envUpdate.cleanup();
    }
  });

  it('1: catches a fake API key added while resolving a merge conflict', async () => {
    const env = await createTempGitRepo({ 'config.js': 'export const cfg = "base";\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const bareDir = createBareRemote(env.baseDir);
        const gitEnv = makeGitEnv(env, 'ko_KR.UTF-8');
        expect(gitRun(env.repoDir, ['remote', 'add', 'origin', bareDir], gitEnv).status).toBe(0);

        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });
        expect(gitRun(env.repoDir, ['push', '-u', 'origin', 'main'], gitEnv).status).toBe(0);

        // Create conflicting edits on main and side branch
        gitRun(env.repoDir, ['checkout', '-b', 'side'], gitEnv);
        fs.writeFileSync(path.join(env.repoDir, 'config.js'), 'export const cfg = "side";\n');
        gitRun(env.repoDir, ['add', 'config.js'], gitEnv);
        gitRun(env.repoDir, ['commit', '-m', 'feat: side edit'], gitEnv);

        gitRun(env.repoDir, ['checkout', 'main'], gitEnv);
        fs.writeFileSync(path.join(env.repoDir, 'config.js'), 'export const cfg = "main";\n');
        gitRun(env.repoDir, ['add', 'config.js'], gitEnv);
        gitRun(env.repoDir, ['commit', '-m', 'feat: main edit'], gitEnv);

        // Merge causes conflict; resolve conflict by introducing a fake key!
        const mergeAttempt = gitRun(env.repoDir, ['merge', 'side'], gitEnv);
        expect(mergeAttempt.status).not.toBe(0);

        const fakeMergeKey = makeFakeOpenAiKey();
        fs.writeFileSync(
          path.join(env.repoDir, 'config.js'),
          `export const cfg = "${fakeMergeKey}";\n`,
        );
        gitRun(env.repoDir, ['add', 'config.js'], gitEnv);
        expect(gitRun(env.repoDir, ['commit', '--no-edit'], gitEnv).status).toBe(0);

        const mergePush = gitRun(env.repoDir, ['push', 'origin', 'main'], gitEnv);
        expect(mergePush.status).not.toBe(0);
        const out = `${mergePush.stdout}\n${mergePush.stderr}`;
        expect(out).toContain('config.js');
        expect(out).not.toContain(fakeMergeKey);
      });
    } finally {
      env.cleanup();
    }
  });

  it('2: streams diffs larger than 64MB without crashing and blocks when scan fails', async () => {
    const env = await createTempGitRepo({ 'index.js': 'export const ok = true;\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const bareDir = createBareRemote(env.baseDir);
        const gitEnv = makeGitEnv(env, 'en_US.UTF-8');
        expect(gitRun(env.repoDir, ['remote', 'add', 'origin', bareDir], gitEnv).status).toBe(0);

        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });
        expect(gitRun(env.repoDir, ['push', '-u', 'origin', 'main'], gitEnv).status).toBe(0);

        // Write a >70MB highly compressible file with a fake key at the very end (exceeds 64MiB maxBuffer)
        const hugeKey = makeFakeOpenAiKey();
        const hugePath = path.join(env.repoDir, 'big-generated.txt');
        const chunk = `${'a'.repeat(99)}\n`;
        const repeated = chunk.repeat(10_000); // 1 MB chunk
        const fd = fs.openSync(hugePath, 'w');
        try {
          for (let i = 0; i < 70; i++) {
            fs.writeSync(fd, repeated);
          }
          fs.writeSync(fd, `const k = "${hugeKey}";\n`);
        } finally {
          fs.closeSync(fd);
        }

        gitRun(env.repoDir, ['add', 'big-generated.txt'], gitEnv);
        gitRun(env.repoDir, ['commit', '-m', 'chore: huge file'], gitEnv);

        const hugePush = gitRun(env.repoDir, ['push', 'origin', 'main'], gitEnv);
        expect(hugePush.status).not.toBe(0);
        const hugeOut = `${hugePush.stdout}\n${hugePush.stderr}`;
        expect(hugeOut).toContain('big-generated.txt');
        expect(hugeOut).not.toContain(hugeKey);

        // Fail-closed behavior on git error / unreadable object SHA
        const { runPrePushCheck } = await import('../git/pre-push.js');
        const errRes = await runPrePushCheck({
          cwd: env.repoDir,
          rawStdin: `refs/heads/bad ${'f'.repeat(40)} refs/heads/bad ${'0'.repeat(40)}\n`,
          remoteName: 'origin',
          locale: 'ko',
        });
        expect(errRes.blocked).toBe(true);
        expect(errRes.scanErrors.length).toBeGreaterThan(0);
        expect(errRes.output).toMatch(/검사하지 못해/);
      });
    } finally {
      env.cleanup();
    }
  });

  it('3: warns in KO/EN and does not block push when hook node or Collie entry is missing', async () => {
    const env = await createTempGitRepo({ 'app.js': 'export const ok = 1;\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const bareDir = createBareRemote(env.baseDir);
        const gitEnvKo = makeGitEnv(env, 'ko_KR.UTF-8');
        const gitEnvEn = makeGitEnv(env, 'en_US.UTF-8');
        expect(gitRun(env.repoDir, ['remote', 'add', 'origin', bareDir], gitEnvKo).status).toBe(0);

        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });
        const hookPath = initRes.prePushResult!.hookPath;
        const originalHook = fs.readFileSync(hookPath, 'utf8');

        // Break CLI entry path inside the hook
        const brokenHook = originalHook.replace(
          CLI_DIST_ENTRY.replace(/\\/g, '/'),
          '/nonexistent/path/to/collie/index.js',
        );
        expect(brokenHook).not.toBe(originalHook);
        fs.writeFileSync(hookPath, brokenHook, { mode: 0o755 });

        const koPush = gitRun(env.repoDir, ['push', '-u', 'origin', 'main'], gitEnvKo);
        expect(koPush.status).toBe(0);
        const koOut = `${koPush.stdout}\n${koPush.stderr}`;
        expect(koOut).toContain('collie init');
        expect(koOut).toMatch(/작동하지/);

        // Break node path inside the hook and verify English warning too
        fs.writeFileSync(path.join(env.repoDir, 'app.js'), 'export const ok = 2;\n');
        gitRun(env.repoDir, ['add', 'app.js'], gitEnvEn);
        gitRun(env.repoDir, ['commit', '-m', 'chore: update'], gitEnvEn);
        const brokenNodeHook = originalHook.replace(
          process.execPath.replace(/\\/g, '/'),
          '/nonexistent/bin/node',
        );
        fs.writeFileSync(hookPath, brokenNodeHook, { mode: 0o755 });

        const enPush = gitRun(env.repoDir, ['push', 'origin', 'main'], gitEnvEn);
        expect(enPush.status).toBe(0);
        const enOut = `${enPush.stdout}\n${enPush.stderr}`;
        expect(enOut).toContain('collie init');
        expect(enOut).toMatch(/not running/i);
      });
    } finally {
      env.cleanup();
    }
  });

  it('4 & 5: detects Supabase service_role JWT, sb_secret_, DB password URL, and .envrc; ignores anon JWT, example values, and sk- CSS classes while catching real sk- keys', async () => {
    const env = await createTempGitRepo({
      'styles.css':
        '.sk-background-primary-button { color: red; }\n.sk-header-navigation-wrapper-lg { display: flex; }\n.sk-proj-header-navigation-bar-item { padding: 4px; }\n',
      'public.js': `export const anon = "${makeFakeJwt('anon')}";\nexport const exampleDb = "${makeFakeDbUrl('your_password')}";\nexport const envDb = "${makeFakeDbUrl('${DB_PASSWORD}')}";\n`,
      'sample.env.example': `DATABASE_URL=${makeFakeDbUrl('<password>')}\n`,
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const bareDir = createBareRemote(env.baseDir);
        const gitEnv = makeGitEnv(env, 'ko_KR.UTF-8');
        expect(gitRun(env.repoDir, ['remote', 'add', 'origin', bareDir], gitEnv).status).toBe(0);

        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });

        // Clean baseline: CSS sk-* classes, anon JWT, and example DB URLs MUST PASS
        const cleanPush = gitRun(env.repoDir, ['push', '-u', 'origin', 'main'], gitEnv);
        expect(cleanPush.status).toBe(0);

        // Supabase service_role JWT -> BLOCKED without printing token
        const serviceJwt = makeFakeJwt('service_role');
        gitRun(env.repoDir, ['checkout', '-B', 'b-jwt', 'origin/main'], gitEnv);
        fs.writeFileSync(path.join(env.repoDir, 'srv.js'), `export const k = "${serviceJwt}";\n`);
        gitRun(env.repoDir, ['add', 'srv.js'], gitEnv);
        gitRun(env.repoDir, ['commit', '-m', 'add srv'], gitEnv);
        const jwtPush = gitRun(env.repoDir, ['push', 'origin', 'b-jwt'], gitEnv);
        expect(jwtPush.status).not.toBe(0);
        expect(`${jwtPush.stdout}\n${jwtPush.stderr}`).not.toContain(serviceJwt);
        expect(`${jwtPush.stdout}\n${jwtPush.stderr}`).toContain('srv.js');

        // Supabase sb_secret_ -> BLOCKED without printing secret
        const sbSecret = makeFakeSupabaseSecret();
        gitRun(env.repoDir, ['checkout', '-B', 'b-sb', 'origin/main'], gitEnv);
        fs.writeFileSync(path.join(env.repoDir, 'sb.js'), `export const s = "${sbSecret}";\n`);
        gitRun(env.repoDir, ['add', 'sb.js'], gitEnv);
        gitRun(env.repoDir, ['commit', '-m', 'add sb'], gitEnv);
        const sbPush = gitRun(env.repoDir, ['push', 'origin', 'b-sb'], gitEnv);
        expect(sbPush.status).not.toBe(0);
        expect(`${sbPush.stdout}\n${sbPush.stderr}`).not.toContain(sbSecret);
        expect(`${sbPush.stdout}\n${sbPush.stderr}`).toContain('sb.js');

        // DB connection URL with real-looking password -> BLOCKED without printing password
        const realPw = 'S3cr3tP4ssW0rd99!';
        gitRun(env.repoDir, ['checkout', '-B', 'b-db', 'origin/main'], gitEnv);
        fs.writeFileSync(
          path.join(env.repoDir, 'db.js'),
          `export const url = "${makeFakeDbUrl(realPw)}";\n`,
        );
        gitRun(env.repoDir, ['add', 'db.js'], gitEnv);
        gitRun(env.repoDir, ['commit', '-m', 'add db'], gitEnv);
        const dbPush = gitRun(env.repoDir, ['push', 'origin', 'b-db'], gitEnv);
        expect(dbPush.status).not.toBe(0);
        expect(`${dbPush.stdout}\n${dbPush.stderr}`).not.toContain(realPw);
        expect(`${dbPush.stdout}\n${dbPush.stderr}`).toContain('db.js');

        // .envrc -> BLOCKED
        gitRun(env.repoDir, ['checkout', '-B', 'b-envrc', 'origin/main'], gitEnv);
        fs.writeFileSync(path.join(env.repoDir, '.envrc'), 'export FOO=bar\n');
        gitRun(env.repoDir, ['add', '-f', '.envrc'], gitEnv);
        gitRun(env.repoDir, ['commit', '-m', 'add envrc'], gitEnv);
        const envrcPush = gitRun(env.repoDir, ['push', 'origin', 'b-envrc'], gitEnv);
        expect(envrcPush.status).not.toBe(0);
        expect(`${envrcPush.stdout}\n${envrcPush.stderr}`).toContain('.envrc');

        // Legacy & Anthropic sk- keys -> STILL BLOCKED
        const legacyKey = ['sk', 'AbCdEf1234567890XyZ1234'].join('-');
        const antKey = ['sk', 'ant', 'api03', 'AbCdEf1234567890XyZ1234'].join('-');
        gitRun(env.repoDir, ['checkout', '-B', 'b-sk', 'origin/main'], gitEnv);
        fs.writeFileSync(
          path.join(env.repoDir, 'ai.js'),
          `export const a = "${legacyKey}";\nexport const b = "${antKey}";\n`,
        );
        gitRun(env.repoDir, ['add', 'ai.js'], gitEnv);
        gitRun(env.repoDir, ['commit', '-m', 'add ai keys'], gitEnv);
        const skPush = gitRun(env.repoDir, ['push', 'origin', 'b-sk'], gitEnv);
        expect(skPush.status).not.toBe(0);
        const skOut = `${skPush.stdout}\n${skPush.stderr}`;
        expect(skOut).not.toContain(legacyKey);
        expect(skOut).not.toContain(antKey);
        expect(skOut).toContain('ai.js');
      });
    } finally {
      env.cleanup();
    }
  });

  it('6: block guidance includes beginner next steps and a copy-paste AI prompt in KO and EN', async () => {
    const env = await createTempGitRepo({ 'a.js': 'export const a = 1;\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const bareDir = createBareRemote(env.baseDir);
        const gitEnvKo = makeGitEnv(env, 'ko_KR.UTF-8');
        const gitEnvEn = makeGitEnv(env, 'en_US.UTF-8');
        expect(gitRun(env.repoDir, ['remote', 'add', 'origin', bareDir], gitEnvKo).status).toBe(0);

        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: null,
        });
        expect(gitRun(env.repoDir, ['push', '-u', 'origin', 'main'], gitEnvKo).status).toBe(0);

        fs.writeFileSync(path.join(env.repoDir, '.env'), 'FOO=secret\n');
        gitRun(env.repoDir, ['add', '-f', '.env'], gitEnvKo);
        gitRun(env.repoDir, ['commit', '-m', 'add env'], gitEnvKo);

        const koPush = gitRun(env.repoDir, ['push', 'origin', 'main'], gitEnvKo);
        expect(koPush.status).not.toBe(0);
        const koOut = `${koPush.stdout}\n${koPush.stderr}`;
        expect(koOut).toContain('AI');
        expect(koOut).toMatch(/1\./);
        expect(koOut).toMatch(/2\./);
        expect(koOut).toMatch(/붙여|요청/);

        const enPush = gitRun(env.repoDir, ['push', 'origin', 'main'], gitEnvEn);
        expect(enPush.status).not.toBe(0);
        const enOut = `${enPush.stdout}\n${enPush.stderr}`;
        expect(enOut).toContain('AI');
        expect(enOut).toMatch(/1\./);
        expect(enOut).toMatch(/2\./);
        expect(enOut).toMatch(/paste|ask your AI/i);
      });
    } finally {
      env.cleanup();
    }
  });
});
