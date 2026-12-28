import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface GitExecOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  allowFailure?: boolean;
  maxBuffer?: number;
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export class GitCommandError extends Error {
  readonly args: string[];
  readonly exitCode: number;
  readonly stderr: string;

  constructor(args: string[], exitCode: number, stderr: string) {
    super(`git ${args.join(' ')} failed (exit ${exitCode}): ${stderr.trim()}`);
    this.name = 'GitCommandError';
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

function buildEnv(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  if (!extra) return process.env;
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) {
      delete merged[k];
    } else {
      merged[k] = v;
    }
  }
  return merged;
}

export async function isGitInstalled(cwd: string = process.cwd()): Promise<boolean> {
  try {
    await execFileAsync('git', ['--version'], { cwd, encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}

export async function execGit(args: string[], options: GitExecOptions): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd: options.cwd,
      env: buildEnv(options.env),
      maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
      encoding: 'utf8',
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    const exitCode = typeof e.code === 'number' ? e.code : 1;
    const stdout = e.stdout ?? '';
    const stderr = e.stderr ?? (err instanceof Error ? err.message : String(err));
    if (options.allowFailure) {
      return { stdout, stderr, exitCode };
    }
    throw new GitCommandError(args, exitCode, stderr);
  }
}

export async function execGitBuffer(
  args: string[],
  options: Omit<GitExecOptions, 'allowFailure'>,
): Promise<Buffer> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: options.cwd,
      env: buildEnv(options.env),
      maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
      encoding: 'buffer',
    });
    return stdout;
  } catch (err: unknown) {
    const e = err as { code?: number | string; stderr?: Buffer | string };
    const exitCode = typeof e.code === 'number' ? e.code : 1;
    const stderr = Buffer.isBuffer(e.stderr)
      ? e.stderr.toString('utf8')
      : (e.stderr ?? (err instanceof Error ? err.message : String(err)));
    throw new GitCommandError(args, exitCode, stderr);
  }
}
