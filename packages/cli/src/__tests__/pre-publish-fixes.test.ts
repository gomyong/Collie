import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { initRepository } from '../commands/init.js';
import { getStatusReport } from '../commands/status.js';
import { listHookAdapters } from '../hooks/registry.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

describe('Pre-Publish Review Fixes (v0.1.1)', () => {
  it('A-1: detects broken hook paths in status and repairs them in-place via init across all 5 adapters without duplicates or touching user hooks', async () => {
    const env = await createTempGitRepo({ 'src/app.ts': 'export const ok = 1;\n' });

    try {
      await withIsolatedCollieEnv(env, async () => {
        // Seed existing user hooks & unrelated settings for every adapter
        fs.mkdirSync(path.join(env.userHome, '.claude'), { recursive: true });
        fs.writeFileSync(
          path.join(env.userHome, '.claude', 'settings.json'),
          JSON.stringify(
            {
              theme: 'dark',
              hooks: {
                UserPromptSubmit: [
                  { matcher: '', hooks: [{ type: 'command', command: 'echo user-claude' }] },
                ],
              },
            },
            null,
            2,
          ),
        );

        fs.mkdirSync(path.join(env.userHome, '.gemini', 'config'), { recursive: true });
        fs.writeFileSync(
          path.join(env.userHome, '.gemini', 'config', 'hooks.json'),
          JSON.stringify(
            {
              otherPlugin: { enabled: true, Stop: [{ type: 'command', command: 'echo user-ag' }] },
            },
            null,
            2,
          ),
        );

        fs.mkdirSync(path.join(env.userHome, '.codex'), { recursive: true });
        fs.writeFileSync(
          path.join(env.userHome, '.codex', 'hooks.json'),
          JSON.stringify(
            {
              hooks: {
                UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo user-codex' }] }],
              },
            },
            null,
            2,
          ),
        );

        fs.mkdirSync(path.join(env.userHome, '.copilot', 'hooks'), { recursive: true });
        fs.writeFileSync(
          path.join(env.userHome, '.copilot', 'hooks', 'collie.json'),
          JSON.stringify(
            {
              userPromptSubmit: [{ type: 'command', bash: 'echo user-copilot', powershell: 'echo user-copilot' }],
            },
            null,
            2,
          ),
        );

        fs.mkdirSync(path.join(env.userHome, '.cursor'), { recursive: true });
        fs.writeFileSync(
          path.join(env.userHome, '.cursor', 'hooks.json'),
          JSON.stringify(
            {
              version: 1,
              hooks: {
                beforeSubmitPrompt: [{ command: 'echo user-cursor' }],
              },
            },
            null,
            2,
          ),
        );

        const allAgents = ['claude', 'antigravity', 'codex', 'copilot', 'grok-build'] as const;
        const realCliEntry = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../dist/index.js');
        const goodCmd = `"${process.execPath}" "${realCliEntry}"`;
        await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          agents: [...allAgents],
          collieCommand: goodCmd,
          checkCommandOverride: null,
        });

        const adapters = listHookAdapters();
        const brokenCmd = `"${process.execPath}" "${path.join(env.baseDir, 'does-not-exist', 'index.js')}"`;
        const escapedGood = JSON.stringify(goodCmd).slice(1, -1);
        const escapedBroken = JSON.stringify(brokenCmd).slice(1, -1);

        // Corrupt every adapter's Collie hook path to a nonexistent script file
        for (const adapter of adapters) {
          const cfgPath = adapter.getConfigPath(env.userHome);
          const raw = fs.readFileSync(cfgPath, 'utf8');
          expect(raw).toContain(escapedGood);
          fs.writeFileSync(cfgPath, raw.replaceAll(escapedGood, escapedBroken), 'utf8');
        }

        // 1. status MUST warn about broken hooks and recommend `collie init`, NEVER show `✓`
        const brokenReport = await getStatusReport(env.repoDir, { homeDir: env.userHome });
        expect(brokenReport.installedAgents).toEqual([]);
        expect(brokenReport.healthLine).toContain('collie init');
        for (const adapter of adapters) {
          expect(brokenReport.healthLine).not.toContain(`${adapter.displayName} ✓`);
          expect(brokenReport.healthLine).toContain(adapter.displayName);
          expect(adapter.isInstalled(env.userHome)).toBe(false);
        }

        // 2. Re-running init MUST repair every broken hook in-place (not say alreadyInstalled)
        const repairRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          agents: [...allAgents],
          collieCommand: goodCmd,
          checkCommandOverride: null,
        });
        for (const h of repairRes.hookResults) {
          expect(h.installed).toBe(true);
          expect(h.alreadyInstalled).toBe(false);
        }

        // 3. Verify repaired commands, zero duplicate Collie hooks, and preserved user hooks/settings
        const healthyReport = await getStatusReport(env.repoDir, { homeDir: env.userHome });
        expect(healthyReport.installedAgents).toHaveLength(5);
        for (const adapter of adapters) {
          const cfgPath = adapter.getConfigPath(env.userHome);
          const raw = fs.readFileSync(cfgPath, 'utf8');
          expect(raw).toContain(escapedGood);
          expect(raw).not.toContain('does-not-exist');
          expect(adapter.isInstalled(env.userHome)).toBe(true);
          // Count occurrences of `--phase pre_prompt` and `--phase post_turn` (Copilot stores bash+powershell = 2 each)
          const expectedCount = adapter.agent === 'copilot' ? 2 : 1;
          expect(raw.split('--phase pre_prompt').length - 1).toBe(expectedCount);
          expect(raw.split('--phase post_turn').length - 1).toBe(expectedCount);
        }

        // User hooks and unrelated settings preserved
        expect(fs.readFileSync(path.join(env.userHome, '.claude', 'settings.json'), 'utf8')).toContain('echo user-claude');
        expect(fs.readFileSync(path.join(env.userHome, '.claude', 'settings.json'), 'utf8')).toContain('"theme": "dark"');
        expect(fs.readFileSync(path.join(env.userHome, '.gemini', 'config', 'hooks.json'), 'utf8')).toContain('echo user-ag');
        expect(fs.readFileSync(path.join(env.userHome, '.codex', 'hooks.json'), 'utf8')).toContain('echo user-codex');
        expect(fs.readFileSync(path.join(env.userHome, '.copilot', 'hooks', 'collie.json'), 'utf8')).toContain('echo user-copilot');
        expect(fs.readFileSync(path.join(env.userHome, '.cursor', 'hooks.json'), 'utf8')).toContain('echo user-cursor');

        // 4. Re-running init again with the SAME healthy command IS idempotent
        const thirdRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          agents: [...allAgents],
          collieCommand: goodCmd,
          checkCommandOverride: null,
        });
        for (const h of thirdRes.hookResults) {
          expect(h.alreadyInstalled).toBe(true);
        }
      });
    } finally {
      env.cleanup();
    }
  });
});
