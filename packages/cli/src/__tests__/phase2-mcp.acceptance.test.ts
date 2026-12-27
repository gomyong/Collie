import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';
import { initRepository } from '../commands/init.js';
import { loadConfig, saveConfig } from '../config/config.js';
import { CollieDb } from '../db/sqlite.js';
import { execGit } from '../git/exec.js';
import { findInitializedRepoPaths } from '../git/paths.js';
import { executeRewind } from '../git/rewind.js';
import { createTempGitRepo, withIsolatedCollieEnv } from './helpers.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_ENTRY = path.resolve(THIS_DIR, '../../dist/index.js');
const FAST_JS_CHECK = `node -e "const fs=require('fs'),p=require('path');for(const f of fs.readdirSync('src')){const t=fs.readFileSync(p.join('src',f),'utf8');if(t.includes('BROKEN_SYNTAX')){console.error('Syntax error in src/'+f);process.exit(1);}}"`;

function parseToolJson(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text?: string }>;
  const firstText = content.find((c) => c.type === 'text')?.text ?? '{}';
  return JSON.parse(firstText) as Record<string, unknown>;
}

describe('Phase 2 — MCP Server End-to-End Stdio Acceptance (AC-10)', () => {
  it('AC-10: enforces non-autonomous rewind by default, embeds recent_failures in tool responses, and verifies cleanly over stdio', async () => {
    const env = await createTempGitRepo({
      'src/tax.ts': 'export const tax = (a: number, b: number) => a + b;\n',
    });

    try {
      await withIsolatedCollieEnv(env, async () => {
        const initRes = await initRepository({
          cwd: env.repoDir,
          homeDir: env.userHome,
          installHooks: false,
          checkCommandOverride: FAST_JS_CHECK,
          checkLabelOverride: 'fast-check',
        });

        // Create a real rewind failure note first so we can verify AC-10 inline delivery
        fs.writeFileSync(path.join(env.repoDir, 'src/tax.ts'), 'export const tax = BROKEN_SYNTAX;\n');
        const paths = (await findInitializedRepoPaths(env.repoDir))!;
        const db = CollieDb.open(paths);
        try {
          await executeRewind(paths, db, loadConfig(paths), {
            targetSnapshotId: initRes.initialSnapshotId,
            failureNote: 'Never remove tax rounding helper',
          });
        } finally {
          db.close();
        }

        // Connect a REAL MCP Client over StdioClientTransport to compiled `collie mcp`
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [CLI_DIST_ENTRY, 'mcp'],
          cwd: env.repoDir,
          env: {
            ...process.env,
            COLLIE_HOME: env.collieHome,
            COLLIE_USER_HOME: env.userHome,
          },
          stderr: 'pipe',
        });
        const client = new Client({ name: 'collie-test-client', version: '1.0.0' });
        await client.connect(transport);

        try {
          // 1. Verify exposed tools & resources
          const tools = await client.listTools();
          expect(tools.tools.map((t) => t.name).sort()).toEqual([
            'collie_check',
            'collie_record_intent',
            'collie_rewind',
            'collie_status',
          ]);

          const resources = await client.listResources();
          expect(resources.resources.map((r) => r.uri).sort()).toEqual([
            'collie://recent-failures',
            'collie://status',
          ]);

          // 2. AC-10: `collie_status` MUST return recent_failures directly inside tool response
          const statusRes = await client.callTool({ name: 'collie_status', arguments: {} });
          expect(statusRes.isError).not.toBe(true);
          const statusData = parseToolJson(statusRes);
          expect(statusData.allowMcpRewind).toBe(false);
          const statusFailures = statusData.recent_failures as Array<{ note: string }>;
          expect(statusFailures.some((f) => f.note === 'Never remove tax rounding helper')).toBe(true);

          // 3. AC-10: `collie_record_intent` captures pre-change snapshot AND returns recent_failures inline
          const intentRes = await client.callTool({
            name: 'collie_record_intent',
            arguments: { intent: 'Add VAT calculation to tax helper', runCheck: true },
          });
          expect(intentRes.isError).not.toBe(true);
          const intentData = parseToolJson(intentRes);
          const recordedSnap = intentData.snapshot as { id: number; intentSummary: string; status: string };
          expect(recordedSnap.intentSummary).toBe('Add VAT calculation to tax helper');
          expect(recordedSnap.status).toBe('PASS');
          const intentFailures = intentData.recent_failures as Array<{ note: string }>;
          expect(intentFailures.some((f) => f.note === 'Never remove tax rounding helper')).toBe(true);

          // Also verify passive resource `collie://recent-failures` works
          const resRead = await client.readResource({ uri: 'collie://recent-failures' });
          const resText = (resRead.contents[0] as { text: string }).text;
          expect(resText).toContain('Never remove tax rounding helper');

          // 4. Break file and verify `collie_check` reports FAIL accurately
          fs.writeFileSync(path.join(env.repoDir, 'src/tax.ts'), 'export const tax = BROKEN_SYNTAX;\n');
          const checkRes = await client.callTool({
            name: 'collie_check',
            arguments: { intent: 'After broken VAT edit' },
          });
          const checkData = parseToolJson(checkRes);
          expect(checkData.testStatus).toBe('FAIL');

          // 5. AC-10: Default `collie_rewind` (`allowMcpRewind: false`) MUST NOT mutate files!
          const blockedRewindRes = await client.callTool({
            name: 'collie_rewind',
            arguments: { targetId: recordedSnap.id, note: 'VAT broke build', confirm: true },
          });
          const blockedData = parseToolJson(blockedRewindRes);
          expect(blockedData.applied).toBe(false);
          expect(blockedData.blockedByPolicy).toBe(true);
          expect(String(blockedData.suggestedCommand)).toContain(`collie rewind --to ${recordedSnap.id}`);
          // File MUST remain untouched!
          expect(fs.readFileSync(path.join(env.repoDir, 'src/tax.ts'), 'utf8')).toContain('BROKEN_SYNTAX');

          // 6. Explicit opt-in (`allowMcpRewind: true` in config.json):
          //    - Without confirm=true -> still dry-run only!
          //    - With confirm=true -> executes commit-free rewind!
          saveConfig(paths, { ...loadConfig(paths), allowMcpRewind: true });

          const dryRes = await client.callTool({
            name: 'collie_rewind',
            arguments: { targetId: recordedSnap.id, confirm: false },
          });
          expect(parseToolJson(dryRes).applied).toBe(false);
          expect(fs.readFileSync(path.join(env.repoDir, 'src/tax.ts'), 'utf8')).toContain('BROKEN_SYNTAX');

          const commitsBefore = (await execGit(['rev-list', '--count', 'HEAD'], { cwd: env.repoDir })).stdout.trim();
          const appliedRes = await client.callTool({
            name: 'collie_rewind',
            arguments: { targetId: recordedSnap.id, note: 'VAT broke build', confirm: true },
          });
          const appliedData = parseToolJson(appliedRes);
          expect(appliedData.applied).toBe(true);
          expect(fs.readFileSync(path.join(env.repoDir, 'src/tax.ts'), 'utf8')).toContain('a + b');
          const commitsAfter = (await execGit(['rev-list', '--count', 'HEAD'], { cwd: env.repoDir })).stdout.trim();
          expect(commitsAfter).toBe(commitsBefore);

          // 7. Error handling on uninitialized directory returns structured isError without crashing server
          const uninitDir = path.join(env.baseDir, 'not-a-repo');
          fs.mkdirSync(uninitDir, { recursive: true });
          const errRes = await client.callTool({
            name: 'collie_status',
            arguments: { cwd: uninitDir },
          });
          expect(errRes.isError).toBe(true);
          expect(String(parseToolJson(errRes).error)).toContain('Collie is not initialized');
        } finally {
          await client.close();
        }
      });
    } finally {
      env.cleanup();
    }
  }, 20_000);
});
