import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedHookEvent } from '@collie-dev/shared';
import { evaluateHookPairHealth } from './command.js';
import { readHookConfigJson } from './json-io.js';
import type { HookAdapter, HookHealthStatus, HookInstallResult } from './types.js';

interface GrokCursorHookCommand {
  command: string;
}

interface GrokCursorHooksFile {
  version?: number;
  hooks?: {
    beforeSubmitPrompt?: GrokCursorHookCommand[];
    stop?: GrokCursorHookCommand[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

const COLLIE_MARKER = 'hook grok-build';

function isCollieCommand(cmd: unknown): cmd is string {
  return typeof cmd === 'string' && cmd.includes(COLLIE_MARKER);
}

function extractCollieCommands(list: GrokCursorHookCommand[] | undefined): string[] {
  if (!Array.isArray(list)) return [];
  return list.map((h) => h.command).filter(isCollieCommand);
}

function upsertCollieHook(
  list: GrokCursorHookCommand[] | undefined,
  desiredCommand: string,
): { list: GrokCursorHookCommand[]; changed: boolean; existed: boolean } {
  const existing = Array.isArray(list) ? list : [];
  let found = false;
  let changed = false;
  const next: GrokCursorHookCommand[] = [];

  for (const item of existing) {
    if (isCollieCommand(item.command)) {
      if (!found) {
        found = true;
        if (item.command !== desiredCommand) {
          changed = true;
          next.push({ ...item, command: desiredCommand });
        } else {
          next.push(item);
        }
      } else {
        changed = true;
      }
    } else {
      next.push(item);
    }
  }

  if (!found) {
    next.push({ command: desiredCommand });
    changed = true;
  }

  return { list: next, changed, existed: found };
}

export const grokBuildHookAdapter: HookAdapter = {
  agent: 'grok-build',
  displayName: 'Grok Build (Cursor)',
  tier: 4,

  getConfigPath(homeDir: string): string {
    // Grok Build natively reads ~/.cursor/hooks.json (legacy Cursor path)
    return path.join(homeDir, '.cursor', 'hooks.json');
  },

  detect(homeDir: string): boolean {
    return (
      fs.existsSync(path.join(homeDir, '.cursor')) ||
      fs.existsSync(path.join(homeDir, '.grok'))
    );
  },

  getHealth(homeDir: string): HookHealthStatus {
    const read = readHookConfigJson<GrokCursorHooksFile>(this.getConfigPath(homeDir));
    if (!read.ok) return 'not_installed';
    return evaluateHookPairHealth(
      extractCollieCommands(read.data.hooks?.beforeSubmitPrompt),
      extractCollieCommands(read.data.hooks?.stop),
    );
  },

  isInstalled(homeDir: string): boolean {
    return this.getHealth(homeDir) === 'installed';
  },

  install(homeDir: string, collieCommand: string): HookInstallResult {
    const configPath = this.getConfigPath(homeDir);
    const read = readHookConfigJson<GrokCursorHooksFile>(configPath);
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
    if (typeof data.version !== 'number') {
      data.version = 1;
    }
    const hooks = (data.hooks ??= {});

    const cliNotice =
      'IDE mode fires hooks reliably; if using headless CLI mode where user hooks may not load, use `collie save` or `collie watch`.';

    const promptRes = upsertCollieHook(
      hooks.beforeSubmitPrompt,
      `${collieCommand} hook grok-build --phase pre_prompt`,
    );
    const stopRes = upsertCollieHook(
      hooks.stop,
      `${collieCommand} hook grok-build --phase post_turn`,
    );

    if (!promptRes.changed && !stopRes.changed) {
      return {
        agent: this.agent,
        displayName: this.displayName,
        configPath,
        installed: true,
        alreadyInstalled: true,
        notice: cliNotice,
      };
    }

    hooks.beforeSubmitPrompt = promptRes.list;
    hooks.stop = stopRes.list;

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

    return {
      agent: this.agent,
      displayName: this.displayName,
      configPath,
      installed: true,
      alreadyInstalled: false,
      updated: promptRes.existed || stopRes.existed,
      notice: cliNotice,
    };
  },

  parseStdin(
    payload: Record<string, unknown>,
    phaseHint?: 'pre_prompt' | 'post_turn',
  ): NormalizedHookEvent {
    const eventName = typeof payload.hook_event_name === 'string' ? payload.hook_event_name : '';
    const phase: 'pre_prompt' | 'post_turn' =
      phaseHint ?? (eventName === 'stop' || eventName === 'afterAgentResponse' ? 'post_turn' : 'pre_prompt');

    const workspacePaths = Array.isArray(payload.workspace_roots)
      ? payload.workspace_roots.filter((p): p is string => typeof p === 'string' && p.length > 0)
      : typeof payload.cwd === 'string' && payload.cwd.length > 0
        ? [payload.cwd]
        : [];

    const prompt = typeof payload.prompt === 'string' ? payload.prompt : null;
    const sessionId =
      typeof payload.conversation_id === 'string' ? payload.conversation_id : null;

    return {
      agent: this.agent,
      phase,
      workspacePaths,
      prompt,
      sessionId,
      dedupeKey: null,
    };
  },

  formatStdout(phase: 'pre_prompt' | 'post_turn'): string {
    // Grok Build / Cursor beforeSubmitPrompt MUST receive {"continue":true} to allow prompt submission!
    return phase === 'pre_prompt' ? '{"continue":true}' : '{}';
  },
};
