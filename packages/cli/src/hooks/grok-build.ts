import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedHookEvent } from '@collie-dev/shared';
import { readHookConfigJson } from './json-io.js';
import type { HookAdapter, HookInstallResult } from './types.js';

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

function hasCollieHook(list: GrokCursorHookCommand[] | undefined): boolean {
  if (!Array.isArray(list)) return false;
  return list.some((h) => typeof h.command === 'string' && h.command.includes(COLLIE_MARKER));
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

  isInstalled(homeDir: string): boolean {
    const read = readHookConfigJson<GrokCursorHooksFile>(this.getConfigPath(homeDir));
    if (!read.ok) return false;
    return hasCollieHook(read.data.hooks?.beforeSubmitPrompt) && hasCollieHook(read.data.hooks?.stop);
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

    const hadPrompt = hasCollieHook(hooks.beforeSubmitPrompt);
    const hadStop = hasCollieHook(hooks.stop);
    const cliNotice =
      'IDE mode fires hooks reliably; if using headless CLI mode where user hooks may not load, use `collie save` or `collie watch`.';

    if (hadPrompt && hadStop) {
      return {
        agent: this.agent,
        displayName: this.displayName,
        configPath,
        installed: true,
        alreadyInstalled: true,
        notice: cliNotice,
      };
    }

    if (!hadPrompt) {
      const list = Array.isArray(hooks.beforeSubmitPrompt) ? hooks.beforeSubmitPrompt : [];
      list.push({ command: `${collieCommand} hook grok-build --phase pre_prompt` });
      hooks.beforeSubmitPrompt = list;
    }

    if (!hadStop) {
      const list = Array.isArray(hooks.stop) ? hooks.stop : [];
      list.push({ command: `${collieCommand} hook grok-build --phase post_turn` });
      hooks.stop = list;
    }

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

    return {
      agent: this.agent,
      displayName: this.displayName,
      configPath,
      installed: true,
      alreadyInstalled: false,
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
