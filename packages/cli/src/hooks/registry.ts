import type { SupportedAgent } from '@collie-dev/shared';
import { antigravityHookAdapter } from './antigravity.js';
import { claudeHookAdapter } from './claude.js';
import { codexHookAdapter } from './codex.js';
import { copilotHookAdapter } from './copilot.js';
import { grokBuildHookAdapter } from './grok-build.js';
import type { HookAdapter } from './types.js';

/**
 * Priority-ordered adapter registry:
 * Tier 1: Claude Code & Antigravity
 * Tier 2: Codex
 * Tier 3: GitHub Copilot
 * Tier 4: Grok Build (formerly Cursor)
 */
const ADAPTERS: HookAdapter[] = [
  claudeHookAdapter,
  antigravityHookAdapter,
  codexHookAdapter,
  copilotHookAdapter,
  grokBuildHookAdapter,
];

export function listHookAdapters(): HookAdapter[] {
  return [...ADAPTERS];
}

export function getHookAdapter(agent: SupportedAgent): HookAdapter | undefined {
  return ADAPTERS.find((a) => a.agent === agent);
}

/**
 * Infers the agent adapter from a raw stdin JSON payload when no explicit adapter arg is provided.
 */
export function detectAdapterFromPayload(payload: Record<string, unknown>): HookAdapter | null {
  if ('conversationId' in payload || 'workspacePaths' in payload || 'lastUserInput' in payload) {
    return getHookAdapter('antigravity') ?? null;
  }
  if ('workspace_roots' in payload || 'cursor_version' in payload) {
    return getHookAdapter('grok-build') ?? null;
  }
  if ('hook_event_name' in payload) {
    const name = String(payload.hook_event_name);
    if (name === 'beforeSubmitPrompt' || name === 'stop' || name === 'afterAgentResponse') {
      return getHookAdapter('grok-build') ?? null;
    }
    if (name === 'userPromptSubmit' || name === 'userPromptSubmitted') {
      return getHookAdapter('copilot') ?? null;
    }
    return getHookAdapter('claude') ?? null;
  }
  return getHookAdapter('claude') ?? null;
}
