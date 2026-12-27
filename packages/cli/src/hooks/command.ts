import fs from 'node:fs';
import path from 'node:path';
import type { HookHealthStatus } from './types.js';

export function splitShellCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length && (command[i + 1] === '"' || command[i + 1] === '\\')) {
        escape = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }

  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function hasPathSeparator(token: string): boolean {
  return token.includes('/') || token.includes('\\') || /^[a-zA-Z]:/.test(token);
}

function commandExistsOnPath(binName: string): boolean {
  const pathEnv = process.env.PATH ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, ext && !binName.toLowerCase().endsWith(ext.toLowerCase()) ? `${binName}${ext}` : binName);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return true;
        }
      } catch {
        // Ignore unreadable PATH entries
      }
    }
  }
  return false;
}

/**
 * Verifies that the executable and any script file referenced before `hook <agent>` actually exist on disk.
 */
export function isHookCommandHealthy(command: string): boolean {
  const tokens = splitShellCommand(command.trim());
  if (tokens.length === 0) return false;

  const hookIdx = tokens.indexOf('hook');
  const prefix = hookIdx > 0 ? tokens.slice(0, hookIdx) : [tokens[0]!];
  if (prefix.length === 0) return false;

  const executable = prefix[0]!;
  if (hasPathSeparator(executable)) {
    if (!fs.existsSync(executable)) return false;
  } else if (!commandExistsOnPath(executable)) {
    return false;
  }

  for (const arg of prefix.slice(1)) {
    if (arg.startsWith('-')) continue;
    if (!fs.existsSync(arg)) return false;
  }

  return true;
}

export function evaluateHookPairHealth(
  preCommands: string[],
  postCommands: string[],
): HookHealthStatus {
  if (preCommands.length === 0 && postCommands.length === 0) {
    return 'not_installed';
  }
  if (preCommands.length === 0 || postCommands.length === 0) {
    return 'broken';
  }
  if (preCommands.every(isHookCommandHealthy) && postCommands.every(isHookCommandHealthy)) {
    return 'installed';
  }
  return 'broken';
}
