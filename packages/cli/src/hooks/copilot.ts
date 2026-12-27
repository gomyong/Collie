import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedHookEvent } from '@collie-dev/shared';
import { evaluateHookPairHealth } from './command.js';
import { readHookConfigJson } from './json-io.js';
import type { HookAdapter, HookHealthStatus, HookInstallResult } from './types.js';

interface CopilotHookCommand {
  type: 'command';
  bash: string;
  powershell: string;
  timeoutSec?: number;
}

interface CopilotHooksFile {
  userPromptSubmit?: CopilotHookCommand[];
  Stop?: CopilotHookCommand[];
  [key: string]: unknown;
}

const COLLIE_MARKER = 'hook copilot';

function isCollieEntry(h: CopilotHookCommand): boolean {
  return (
    (typeof h.bash === 'string' && h.bash.includes(COLLIE_MARKER)) ||
    (typeof h.powershell === 'string' && h.powershell.includes(COLLIE_MARKER))
  );
}

function extractCollieCommands(list: CopilotHookCommand[] | undefined): string[] {
  if (!Array.isArray(list)) return [];
  const cmds: string[] = [];
  for (const h of list) {
    if (!isCollieEntry(h)) continue;
    if (typeof h.bash === 'string') cmds.push(h.bash);
    if (typeof h.powershell === 'string') cmds.push(h.powershell);
  }
  return cmds;
}

function upsertCollieHook(
  list: CopilotHookCommand[] | undefined,
  desiredCommand: string,
): { list: CopilotHookCommand[]; changed: boolean; existed: boolean } {
  const existing = Array.isArray(list) ? list : [];
  let found = false;
  let changed = false;
  const next: CopilotHookCommand[] = [];

  for (const item of existing) {
    if (isCollieEntry(item)) {
      if (!found) {
        found = true;
        if (item.bash !== desiredCommand || item.powershell !== desiredCommand) {
          changed = true;
          next.push({
            ...item,
            type: 'command',
            bash: desiredCommand,
            powershell: desiredCommand,
            timeoutSec: item.timeoutSec ?? 10,
          });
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
    next.push({
      type: 'command',
      bash: desiredCommand,
      powershell: desiredCommand,
      timeoutSec: 10,
    });
    changed = true;
  }

  return { list: next, changed, existed: found };
}

export const copilotHookAdapter: HookAdapter = {
  agent: 'copilot',
  displayName: 'GitHub Copilot',
  tier: 3,

  getConfigPath(homeDir: string): string {
    return path.join(homeDir, '.copilot', 'hooks', 'collie.json');
  },

  detect(homeDir: string): boolean {
    return fs.existsSync(path.join(homeDir, '.copilot'));
  },

  getHealth(homeDir: string): HookHealthStatus {
    const read = readHookConfigJson<CopilotHooksFile>(this.getConfigPath(homeDir));
    if (!read.ok) return 'not_installed';
    return evaluateHookPairHealth(
      extractCollieCommands(read.data.userPromptSubmit),
      extractCollieCommands(read.data.Stop),
    );
  },

  isInstalled(homeDir: string): boolean {
    return this.getHealth(homeDir) === 'installed';
  },

  install(homeDir: string, collieCommand: string): HookInstallResult {
    const configPath = this.getConfigPath(homeDir);
    const read = readHookConfigJson<CopilotHooksFile>(configPath);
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

    const promptRes = upsertCollieHook(
      data.userPromptSubmit,
      `${collieCommand} hook copilot --phase pre_prompt`,
    );
    const stopRes = upsertCollieHook(
      data.Stop,
      `${collieCommand} hook copilot --phase post_turn`,
    );

    if (!promptRes.changed && !stopRes.changed) {
      return {
        agent: this.agent,
        displayName: this.displayName,
        configPath,
        installed: true,
        alreadyInstalled: true,
      };
    }

    data.userPromptSubmit = promptRes.list;
    data.Stop = stopRes.list;

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

    return {
      agent: this.agent,
      displayName: this.displayName,
      configPath,
      installed: true,
      alreadyInstalled: false,
      updated: promptRes.existed || stopRes.existed,
    };
  },

  parseStdin(
    payload: Record<string, unknown>,
    phaseHint?: 'pre_prompt' | 'post_turn',
  ): NormalizedHookEvent {
    const eventName = typeof payload.hook_event_name === 'string' ? payload.hook_event_name : '';
    const isPromptEvent =
      eventName === 'userPromptSubmit' || eventName === 'userPromptSubmitted';
    const phase: 'pre_prompt' | 'post_turn' =
      phaseHint ?? (isPromptEvent ? 'pre_prompt' : eventName === 'Stop' ? 'post_turn' : 'pre_prompt');
    const cwd = typeof payload.cwd === 'string' && payload.cwd.length > 0 ? [payload.cwd] : [];
    const prompt = typeof payload.prompt === 'string' ? payload.prompt : null;
    const sessionId = typeof payload.session_id === 'string' ? payload.session_id : null;

    return {
      agent: this.agent,
      phase,
      workspacePaths: cwd,
      prompt,
      sessionId,
      dedupeKey: null,
    };
  },

  formatStdout(): string {
    return '{}';
  },
};
