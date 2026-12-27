import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedHookEvent } from '@collie-dev/shared';
import { evaluateHookPairHealth } from './command.js';
import { readHookConfigJson } from './json-io.js';
import type { HookAdapter, HookHealthStatus, HookInstallResult } from './types.js';

interface ClaudeHookCommand {
  type: 'command';
  command: string;
  timeout?: number;
}

interface ClaudeHookMatcherGroup {
  matcher?: string;
  hooks: ClaudeHookCommand[];
}

interface ClaudeSettings {
  hooks?: {
    UserPromptSubmit?: ClaudeHookMatcherGroup[];
    Stop?: ClaudeHookMatcherGroup[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

const COLLIE_MARKER = 'hook claude';

function isCollieCommand(cmd: unknown): cmd is string {
  return typeof cmd === 'string' && cmd.includes(COLLIE_MARKER);
}

function extractCollieCommands(groups: ClaudeHookMatcherGroup[] | undefined): string[] {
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
  groups: ClaudeHookMatcherGroup[] | undefined,
  desiredCommand: string,
): { groups: ClaudeHookMatcherGroup[]; changed: boolean; existed: boolean } {
  const list = Array.isArray(groups) ? groups : [];
  let found = false;
  let changed = false;
  const nextGroups: ClaudeHookMatcherGroup[] = [];

  for (const group of list) {
    if (!Array.isArray(group.hooks)) {
      nextGroups.push(group);
      continue;
    }
    const nextHooks: ClaudeHookCommand[] = [];
    for (const hook of group.hooks) {
      if (isCollieCommand(hook.command)) {
        if (!found) {
          found = true;
          if (hook.command !== desiredCommand) {
            changed = true;
            nextHooks.push({ ...hook, type: 'command', command: desiredCommand, timeout: hook.timeout ?? 10 });
          } else {
            nextHooks.push(hook);
          }
        } else {
          // Drop duplicate Collie hook entry
          changed = true;
        }
      } else {
        nextHooks.push(hook);
      }
    }
    if (nextHooks.length > 0) {
      nextGroups.push({ ...group, hooks: nextHooks });
    } else if (group.hooks.length > 0) {
      // Group only held duplicate Collie hooks
      changed = true;
    }
  }

  if (!found) {
    nextGroups.push({
      matcher: '',
      hooks: [{ type: 'command', command: desiredCommand, timeout: 10 }],
    });
    changed = true;
  }

  return { groups: nextGroups, changed, existed: found };
}

export const claudeHookAdapter: HookAdapter = {
  agent: 'claude',
  displayName: 'Claude Code',
  tier: 1,

  getConfigPath(homeDir: string): string {
    return path.join(homeDir, '.claude', 'settings.json');
  },

  detect(homeDir: string): boolean {
    return fs.existsSync(path.join(homeDir, '.claude'));
  },

  getHealth(homeDir: string): HookHealthStatus {
    const read = readHookConfigJson<ClaudeSettings>(this.getConfigPath(homeDir));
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
    const read = readHookConfigJson<ClaudeSettings>(configPath);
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
    const settings = read.data;
    const hooks = (settings.hooks ??= {});

    const promptRes = upsertCollieHook(
      hooks.UserPromptSubmit,
      `${collieCommand} hook claude --phase pre_prompt`,
    );
    const stopRes = upsertCollieHook(
      hooks.Stop,
      `${collieCommand} hook claude --phase post_turn`,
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

    hooks.UserPromptSubmit = promptRes.groups;
    hooks.Stop = stopRes.groups;

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');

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
    const phase: 'pre_prompt' | 'post_turn' =
      phaseHint ?? (eventName === 'Stop' ? 'post_turn' : 'pre_prompt');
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
