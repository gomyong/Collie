import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execGit } from '../git/exec.js';

export interface TempEnv {
  baseDir: string;
  repoDir: string;
  collieHome: string;
  userHome: string;
  cleanup: () => void;
}

export async function createTempGitRepo(
  initialFiles: Record<string, string>,
  opts?: { withBareRemote?: boolean },
): Promise<TempEnv & { bareRemoteDir?: string }> {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-test-'));
  const repoDir = path.join(baseDir, 'repo');
  const collieHome = path.join(baseDir, 'collie-home');
  const userHome = path.join(baseDir, 'user-home');

  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(collieHome, { recursive: true });
  fs.mkdirSync(userHome, { recursive: true });

  await execGit(['init', '-b', 'main'], { cwd: repoDir });
  await execGit(['config', 'user.email', 'dev@example.com'], { cwd: repoDir });
  await execGit(['config', 'user.name', 'Test Dev'], { cwd: repoDir });

  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }

  await execGit(['add', '-A'], { cwd: repoDir });
  await execGit(['commit', '-m', 'initial commit'], { cwd: repoDir });

  let bareRemoteDir: string | undefined;
  if (opts?.withBareRemote) {
    bareRemoteDir = path.join(baseDir, 'remote.git');
    await execGit(['init', '--bare', '-b', 'main', bareRemoteDir], { cwd: baseDir });
    await execGit(['remote', 'add', 'origin', bareRemoteDir], { cwd: repoDir });
    await execGit(['push', '-u', 'origin', 'main'], { cwd: repoDir });
  }

  return {
    baseDir,
    repoDir,
    collieHome,
    userHome,
    bareRemoteDir,
    cleanup: () => {
      fs.rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

export async function withIsolatedCollieEnv<T>(
  env: { collieHome: string; userHome: string },
  fn: () => Promise<T>,
): Promise<T> {
  const prevCollie = process.env.COLLIE_HOME;
  const prevUser = process.env.COLLIE_USER_HOME;
  process.env.COLLIE_HOME = env.collieHome;
  process.env.COLLIE_USER_HOME = env.userHome;
  try {
    return await fn();
  } finally {
    if (prevCollie === undefined) delete process.env.COLLIE_HOME;
    else process.env.COLLIE_HOME = prevCollie;
    if (prevUser === undefined) delete process.env.COLLIE_USER_HOME;
    else process.env.COLLIE_USER_HOME = prevUser;
  }
}
