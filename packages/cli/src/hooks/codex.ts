import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedHookEvent } from '@collie-dev/shared';
import { readHookConfigJson } from './json-io.js';
import type { HookAdapter, HookInstallResult } from './types.js';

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

function hasCollieHook(groups: CodexHookGroup[] | undefined): boolean {
  if (!Array.isArray(groups)) return false;
  return groups.some(
    (g) =>
      Array.isArray(g.hooks) &&
      g.hooks.some((h) => typeof h.command === 'string' && h.command.includes(COLLIE_MARKER)),
  );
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

  isInstalled(homeDir: string): boolean {
    const read = readHookConfigJson<CodexHooksFile>(this.getConfigPath(homeDir));
    if (!read.ok) return false;
    return hasCollieHook(read.data.hooks?.UserPromptSubmit) && hasCollieHook(read.data.hooks?.Stop);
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

    const hadPrompt = hasCollieHook(hooks.UserPromptSubmit);
    const hadStop = hasCollieHook(hooks.Stop);

    const trustNotice =
      'Codex Trust Model requires approving new hooks once via `/hooks` in Codex CLI.';

    if (hadPrompt && hadStop) {
      return {
        agent: this.agent,
        displayName: this.displayName,
        configPath,
        installed: true,
        alreadyInstalled: true,
        notice: trustNotice,
      };
    }

    if (!hadPrompt) {
      const list = Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit : [];
      list.push({
        hooks: [{ type: 'command', command: `${collieCommand} hook codex --phase pre_prompt` }],
      });
      hooks.UserPromptSubmit = list;
    }

    if (!hadStop) {
      const list = Array.isArray(hooks.Stop) ? hooks.Stop : [];
      list.push({
        hooks: [{ type: 'command', command: `${collieCommand} hook codex --phase post_turn` }],
      });
      hooks.Stop = list;
    }

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

    return {
      agent: this.agent,
      displayName: this.displayName,
      configPath,
      installed: true,
      alreadyInstalled: false,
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
