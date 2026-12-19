import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedHookEvent } from '@collie-dev/shared';
import { readHookConfigJson } from './json-io.js';
import type { HookAdapter, HookInstallResult } from './types.js';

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

function hasCollieHook(groups: ClaudeHookMatcherGroup[] | undefined): boolean {
  if (!Array.isArray(groups)) return false;
  return groups.some(
    (g) =>
      Array.isArray(g.hooks) &&
      g.hooks.some((h) => typeof h.command === 'string' && h.command.includes(COLLIE_MARKER)),
  );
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

  isInstalled(homeDir: string): boolean {
    const read = readHookConfigJson<ClaudeSettings>(this.getConfigPath(homeDir));
    if (!read.ok) return false;
    return (
      hasCollieHook(read.data.hooks?.UserPromptSubmit) && hasCollieHook(read.data.hooks?.Stop)
    );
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

    const hadPrompt = hasCollieHook(hooks.UserPromptSubmit);
    const hadStop = hasCollieHook(hooks.Stop);

    if (hadPrompt && hadStop) {
      return {
        agent: this.agent,
        displayName: this.displayName,
        configPath,
        installed: true,
        alreadyInstalled: true,
      };
    }

    if (!hadPrompt) {
      const list = Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit : [];
      list.push({
        matcher: '',
        hooks: [
          {
            type: 'command',
            command: `${collieCommand} hook claude --phase pre_prompt`,
            timeout: 10,
          },
        ],
      });
      hooks.UserPromptSubmit = list;
    }

    if (!hadStop) {
      const list = Array.isArray(hooks.Stop) ? hooks.Stop : [];
      list.push({
        matcher: '',
        hooks: [
          {
            type: 'command',
            command: `${collieCommand} hook claude --phase post_turn`,
            timeout: 10,
          },
        ],
      });
      hooks.Stop = list;
    }

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');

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
