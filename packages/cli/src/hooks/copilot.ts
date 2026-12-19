import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedHookEvent } from '@collie-dev/shared';
import { readHookConfigJson } from './json-io.js';
import type { HookAdapter, HookInstallResult } from './types.js';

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

function hasCollieHook(list: CopilotHookCommand[] | undefined): boolean {
  if (!Array.isArray(list)) return false;
  return list.some((h) => typeof h.bash === 'string' && h.bash.includes(COLLIE_MARKER));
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

  isInstalled(homeDir: string): boolean {
    const read = readHookConfigJson<CopilotHooksFile>(this.getConfigPath(homeDir));
    if (!read.ok) return false;
    return hasCollieHook(read.data.userPromptSubmit) && hasCollieHook(read.data.Stop);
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

    const hadPrompt = hasCollieHook(data.userPromptSubmit);
    const hadStop = hasCollieHook(data.Stop);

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
      const list = Array.isArray(data.userPromptSubmit) ? data.userPromptSubmit : [];
      const cmd = `${collieCommand} hook copilot --phase pre_prompt`;
      list.push({ type: 'command', bash: cmd, powershell: cmd, timeoutSec: 10 });
      data.userPromptSubmit = list;
    }

    if (!hadStop) {
      const list = Array.isArray(data.Stop) ? data.Stop : [];
      const cmd = `${collieCommand} hook copilot --phase post_turn`;
      list.push({ type: 'command', bash: cmd, powershell: cmd, timeoutSec: 10 });
      data.Stop = list;
    }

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
