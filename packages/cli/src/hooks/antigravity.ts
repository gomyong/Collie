import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedHookEvent } from '@collie-dev/shared';
import { readHookConfigJson } from './json-io.js';
import type { HookAdapter, HookInstallResult } from './types.js';

interface AntigravityHookEntry {
  enabled?: boolean;
  PreInvocation?: Array<{ type?: string; command: string; timeout?: number }>;
  Stop?: Array<{ type?: string; command: string; timeout?: number }>;
  [key: string]: unknown;
}

type AntigravityHooksFile = Record<string, AntigravityHookEntry>;

const HOOK_KEY = 'collie';

function hasValidCollieEntry(data: AntigravityHooksFile): boolean {
  const entry = data[HOOK_KEY];
  return Boolean(
    entry &&
      entry.enabled !== false &&
      Array.isArray(entry.PreInvocation) &&
      entry.PreInvocation.length > 0 &&
      Array.isArray(entry.Stop) &&
      entry.Stop.length > 0,
  );
}

export const antigravityHookAdapter: HookAdapter = {
  agent: 'antigravity',
  displayName: 'Antigravity',
  tier: 1,

  getConfigPath(homeDir: string): string {
    return path.join(homeDir, '.gemini', 'config', 'hooks.json');
  },

  detect(homeDir: string): boolean {
    return (
      fs.existsSync(path.join(homeDir, '.gemini', 'antigravity')) ||
      fs.existsSync(path.join(homeDir, '.gemini', 'config'))
    );
  },

  isInstalled(homeDir: string): boolean {
    const read = readHookConfigJson<AntigravityHooksFile>(this.getConfigPath(homeDir));
    return read.ok && hasValidCollieEntry(read.data);
  },

  install(homeDir: string, collieCommand: string): HookInstallResult {
    const configPath = this.getConfigPath(homeDir);
    const read = readHookConfigJson<AntigravityHooksFile>(configPath);
    if (!read.ok) {
      return {
        agent: this.agent,
        displayName: this.displayName,
        configPath,
        installed: false,
        alreadyInstalled: false,
        error: read.error,
      };
    }
    const data = read.data;

    if (hasValidCollieEntry(data)) {
      return {
        agent: this.agent,
        displayName: this.displayName,
        configPath,
        installed: true,
        alreadyInstalled: true,
      };
    }

    data[HOOK_KEY] = {
      enabled: true,
      PreInvocation: [
        {
          type: 'command',
          command: `${collieCommand} hook antigravity --phase pre_prompt`,
          timeout: 10,
        },
      ],
      Stop: [
        {
          type: 'command',
          command: `${collieCommand} hook antigravity --phase post_turn`,
          timeout: 10,
        },
      ],
    };

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

    return {
      agent: this.agent,
      displayName: this.displayName,
      configPath,
      installed: true,
      alreadyInstalled: false,
    };
  },

  parseStdin(
    payload: Record<string, unknown>,
    phaseHint?: 'pre_prompt' | 'post_turn',
  ): NormalizedHookEvent {
    const isStopPayload =
      'terminationReason' in payload || 'executionNum' in payload || 'fullyIdle' in payload;
    const phase: 'pre_prompt' | 'post_turn' =
      phaseHint ?? (isStopPayload ? 'post_turn' : 'pre_prompt');

    const workspacePaths = Array.isArray(payload.workspacePaths)
      ? payload.workspacePaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
      : [];

    const prompt = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : null;
    const sessionId = typeof payload.conversationId === 'string' ? payload.conversationId : null;

    // Antigravity PreInvocation fires before EVERY model call inside a single user turn.
    // Deduplicate by (conversationId, lastUserInput) so each user prompt produces 1 crisp pre-prompt snapshot!
    let dedupeKey: string | null = null;
    if (phase === 'pre_prompt' && sessionId && prompt) {
      const promptHash = crypto.createHash('sha1').update(prompt).digest('hex').slice(0, 12);
      dedupeKey = `ag:${sessionId}:${promptHash}`;
    }

    return {
      agent: this.agent,
      phase,
      workspacePaths,
      prompt,
      sessionId,
      dedupeKey,
    };
  },

  formatStdout(phase: 'pre_prompt' | 'post_turn'): string {
    // Antigravity Stop expects `{ "decision": ... }` where anything other than "continue" allows stopping.
    return phase === 'post_turn' ? '{"decision":"allow"}' : '{}';
  },
};
