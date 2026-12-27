import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedHookEvent } from '@collie-dev/shared';
import { evaluateHookPairHealth } from './command.js';
import { readHookConfigJson } from './json-io.js';
import type { HookAdapter, HookHealthStatus, HookInstallResult } from './types.js';

interface CodexHookCommand {
  type: 'command';
  command: string;
}

interface CodexHookGroup {
  hooks: CodexHookCommand[];
}

interface CodexHooksFile {
  hooks?: {
    UserPromptSubmit?: CodexHookGroup[];
    Stop?: CodexHookGroup[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

const COLLIE_MARKER = 'hook codex';

function isCollieCommand(cmd: unknown): cmd is string {
  return typeof cmd === 'string' && cmd.includes(COLLIE_MARKER);
}

function extractCollieCommands(groups: CodexHookGroup[] | undefined): string[] {
  if (!Array.isArray(groups)) return [];
  const cmds: string[] = [];
  for (const g of groups) {
    if (!Array.isArray(g.hooks)) continue;
    for (const h of g.hooks) {
      if (isCollieCommand(h.command)) cmds.push(h.command);
    }
  }
  return cmds;
}

function upsertCollieHook(
  groups: CodexHookGroup[] | undefined,
  desiredCommand: string,
): { groups: CodexHookGroup[]; changed: boolean; existed: boolean } {
  const list = Array.isArray(groups) ? groups : [];
  let found = false;
  let changed = false;
  const nextGroups: CodexHookGroup[] = [];

  for (const group of list) {
    if (!Array.isArray(group.hooks)) {
      nextGroups.push(group);
      continue;
    }
    const nextHooks: CodexHookCommand[] = [];
    for (const hook of group.hooks) {
      if (isCollieCommand(hook.command)) {
        if (!found) {
          found = true;
          if (hook.command !== desiredCommand) {
            changed = true;
            nextHooks.push({ ...hook, type: 'command', command: desiredCommand });
          } else {
            nextHooks.push(hook);
          }
        } else {
          changed = true;
        }
      } else {
        nextHooks.push(hook);
      }
    }
    if (nextHooks.length > 0) {
      nextGroups.push({ ...group, hooks: nextHooks });
    } else if (group.hooks.length > 0) {
      changed = true;
    }
  }

  if (!found) {
    nextGroups.push({
      hooks: [{ type: 'command', command: desiredCommand }],
    });
    changed = true;
  }

  return { groups: nextGroups, changed, existed: found };
}

export const codexHookAdapter: HookAdapter = {
  agent: 'codex',
  displayName: 'Codex',
  tier: 2,

  getConfigPath(homeDir: string): string {
    return path.join(homeDir, '.codex', 'hooks.json');
  },

  detect(homeDir: string): boolean {
    return fs.existsSync(path.join(homeDir, '.codex'));
  },

  getHealth(homeDir: string): HookHealthStatus {
    const read = readHookConfigJson<CodexHooksFile>(this.getConfigPath(homeDir));
    if (!read.ok) return 'not_installed';
    return evaluateHookPairHealth(
      extractCollieCommands(read.data.hooks?.UserPromptSubmit),
      extractCollieCommands(read.data.hooks?.Stop),
    );
  },

  isInstalled(homeDir: string): boolean {
    return this.getHealth(homeDir) === 'installed';
  },

  install(homeDir: string, collieCommand: string): HookInstallResult {
    const configPath = this.getConfigPath(homeDir);
    const read = readHookConfigJson<CodexHooksFile>(configPath);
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
    const hooks = (data.hooks ??= {});

    const trustNotice =
      'Codex Trust Model requires approving new hooks once via `/hooks` in Codex CLI.';

    const promptRes = upsertCollieHook(
      hooks.UserPromptSubmit,
      `${collieCommand} hook codex --phase pre_prompt`,
    );
    const stopRes = upsertCollieHook(
      hooks.Stop,
      `${collieCommand} hook codex --phase post_turn`,
    );

    if (!promptRes.changed && !stopRes.changed) {
      return {
        agent: this.agent,
        displayName: this.displayName,
        configPath,
        installed: true,
        alreadyInstalled: true,
        notice: trustNotice,
      };
    }

    hooks.UserPromptSubmit = promptRes.groups;
    hooks.Stop = stopRes.groups;

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

    return {
      agent: this.agent,
      displayName: this.displayName,
      configPath,
      installed: true,
      alreadyInstalled: false,
      updated: promptRes.existed || stopRes.existed,
      notice: trustNotice,
    };
  },

  parseStdin(
    payload: Record<string, unknown>,
    phaseHint?: 'pre_prompt' | 'post_turn',
  ): NormalizedHookEvent {
    const eventName = typeof payload.hook_event_name === 'string' ? payload.hook_event_name : '';
    const isNotifyStop = payload.type === 'agent-turn-complete';
    const phase: 'pre_prompt' | 'post_turn' =
      phaseHint ?? (eventName === 'Stop' || isNotifyStop ? 'post_turn' : 'pre_prompt');
    const cwd = typeof payload.cwd === 'string' && payload.cwd.length > 0 ? [payload.cwd] : [];
    const prompt = typeof payload.prompt === 'string' ? payload.prompt : null;
    const sessionId =
      typeof payload.session_id === 'string'
        ? payload.session_id
        : typeof payload['thread-id'] === 'string'
          ? payload['thread-id']
          : null;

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
