import os from 'node:os';
import path from 'node:path';
import type { NormalizedHookEvent, SupportedAgent } from '@collie-dev/shared';

export type HookHealthStatus = 'installed' | 'broken' | 'not_installed';

export interface HookInstallResult {
  agent: SupportedAgent;
  displayName: string;
  configPath: string;
  installed: boolean;
  alreadyInstalled: boolean;
  updated?: boolean;
  notice?: string;
  error?: string;
}

export interface HookAdapter {
  readonly agent: SupportedAgent;
  readonly displayName: string;
  readonly tier: 1 | 2 | 3 | 4;
  getConfigPath(homeDir: string): string;
  detect(homeDir: string): boolean;
  getHealth(homeDir: string): HookHealthStatus;
  isInstalled(homeDir: string): boolean;
  install(homeDir: string, collieCommand: string): HookInstallResult;
  parseStdin(
    payload: Record<string, unknown>,
    phaseHint?: 'pre_prompt' | 'post_turn',
  ): NormalizedHookEvent;
  formatStdout(phase: 'pre_prompt' | 'post_turn'): string;
}

export function getUserHomeDir(override?: string): string {
  if (override) return path.resolve(override);
  if (process.env.COLLIE_USER_HOME && process.env.COLLIE_USER_HOME.trim().length > 0) {
    return path.resolve(process.env.COLLIE_USER_HOME);
  }
  return os.homedir();
}
