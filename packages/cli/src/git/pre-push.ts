import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractKeyErrorLine } from '../commands/status.js';
import { CollieDb } from '../db/sqlite.js';
import { type CollieLocale, detectLocale, getMessages } from '../i18n/messages.js';
import { execGit } from './exec.js';
import { findInitializedRepoPaths } from './paths.js';

export const PRE_PUSH_HOOK_MARKER = '# collie-pre-push-hook';

const SAFE_ENV_BASENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  '.env.schema',
]);

const PRIVATE_KEY_BASENAMES = new Set(['id_rsa', 'id_ed25519']);
const PRIVATE_KEY_EXTENSIONS = ['.p12', '.pfx'];

export type SecretKind =
  | 'env_file'
  | 'private_key_file'
  | 'private_key'
  | 'ai_api_key'
  | 'google_api_key'
  | 'github_token'
  | 'aws_access_key'
  | 'slack_token'
  | 'stripe_live_key';

const SECRET_LINE_PATTERNS: Array<{ kind: SecretKind; pattern: RegExp }> = [
  {
    kind: 'private_key',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
  },
  {
    kind: 'ai_api_key',
    pattern: /\bsk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    kind: 'google_api_key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    kind: 'github_token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/,
  },
  {
    kind: 'aws_access_key',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    kind: 'slack_token',
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  },
  {
    kind: 'stripe_live_key',
    pattern: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/,
  },
];

export interface PrePushInstallResult {
  status:
    | 'installed'
    | 'updated'
    | 'already_installed'
    | 'skipped_hooks_path'
    | 'skipped_existing';
  hookPath: string;
  hooksPath?: string;
}

export interface PrePushUpdate {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}

export interface SecretFinding {
  commitShort: string;
  filePath: string;
  kind: SecretKind;
}

export interface ForcePushFinding {
  remoteRef: string;
  reason: 'non_fast_forward' | 'unknown_remote_history';
}

export interface DeleteRefFinding {
  remoteRef: string;
}

export interface CheckFailWarning {
  remoteRef: string;
  commitShort: string;
  checkLabel: string;
  keyErrorLine: string | null;
}

export interface PrePushCheckResult {
  blocked: boolean;
  hookPath: string;
  secretFindings: SecretFinding[];
  forceFindings: ForcePushFinding[];
  deleteFindings: DeleteRefFinding[];
  failWarnings: CheckFailWarning[];
  output: string;
}

function escapePosixArg(value: string): string {
  const normalized = process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  const escaped = normalized.replace(/(["$`\\])/g, '\\$1');
  return `"${escaped}"`;
}

export function resolveDefaultCliEntryPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(thisDir, '..', 'index.js');
  return fs.existsSync(candidate)
    ? candidate
    : path.resolve(thisDir, '..', '..', 'dist', 'index.js');
}

export function buildPrePushHookScript(
  execPath: string = process.execPath,
  cliEntryPath: string = resolveDefaultCliEntryPath(),
): string {
  return `#!/bin/sh\n${PRE_PUSH_HOOK_MARKER}\nexec ${escapePosixArg(execPath)} ${escapePosixArg(cliEntryPath)} _pre-push "$@"\n`;
}

async function getCoreHooksPath(cwd: string): Promise<string | null> {
  const res = await execGit(['config', '--get', 'core.hooksPath'], {
    cwd,
    allowFailure: true,
  });
  if (res.exitCode !== 0) return null;
  const val = res.stdout.trim();
  return val.length > 0 ? val : null;
}

export function installPrePushHookSync(
  gitCommonDir: string,
  hookScript: string,
): PrePushInstallResult {
  const hooksDir = path.join(gitCommonDir, 'hooks');
  const hookPath = path.join(hooksDir, 'pre-push');

  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, 'utf8');
    if (!existing.includes(PRE_PUSH_HOOK_MARKER)) {
      return { status: 'skipped_existing', hookPath };
    }
    if (existing === hookScript) {
      return { status: 'already_installed', hookPath };
    }
    fs.writeFileSync(hookPath, hookScript, { encoding: 'utf8', mode: 0o755 });
    try {
      fs.chmodSync(hookPath, 0o755);
    } catch {
      // Ignore chmod errors on filesystems without POSIX mode bits (e.g. Windows)
    }
    return { status: 'updated', hookPath };
  }

  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(hookPath, hookScript, { encoding: 'utf8', mode: 0o755 });
  try {
    fs.chmodSync(hookPath, 0o755);
  } catch {
    // Ignore chmod errors on filesystems without POSIX mode bits (e.g. Windows)
  }
  return { status: 'installed', hookPath };
}

export async function installPrePushHook(
  cwd: string,
  gitCommonDir: string,
  execPath: string = process.execPath,
  cliEntryPath: string = resolveDefaultCliEntryPath(),
): Promise<PrePushInstallResult> {
  const hooksPath = await getCoreHooksPath(cwd);
  if (hooksPath) {
    return {
      status: 'skipped_hooks_path',
      hookPath: path.resolve(cwd, hooksPath, 'pre-push'),
      hooksPath,
    };
  }
  const script = buildPrePushHookScript(execPath, cliEntryPath);
  return installPrePushHookSync(gitCommonDir, script);
}

export function isZeroSha(sha: string): boolean {
  return sha.length > 0 && /^0+$/.test(sha);
}

export function parsePrePushUpdates(rawStdin: string): PrePushUpdate[] {
  const updates: PrePushUpdate[] = [];
  for (const rawLine of rawStdin.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    updates.push({
      localRef: parts[0]!,
      localSha: parts[1]!,
      remoteRef: parts[2]!,
      remoteSha: parts[3]!,
    });
  }
  return updates;
}

export function classifyBlockedSecretFilePath(relPath: string): SecretKind | null {
  const normalized = relPath.replace(/\\/g, '/');
  const base = path.posix.basename(normalized).toLowerCase();

  if (base === '.env' || base.startsWith('.env.')) {
    return SAFE_ENV_BASENAMES.has(base) ? null : 'env_file';
  }
  if (PRIVATE_KEY_BASENAMES.has(base)) {
    return 'private_key_file';
  }
  if (PRIVATE_KEY_EXTENSIONS.some((ext) => base.endsWith(ext))) {
    return 'private_key_file';
  }
  return null;
}

/**
 * Detects secret-like values in a single line and returns ONLY kind labels.
 * Never returns or logs the matched secret text.
 */
export function detectSecretKindsInLine(line: string): SecretKind[] {
  const hits: SecretKind[] = [];
  for (const { kind, pattern } of SECRET_LINE_PATTERNS) {
    if (pattern.test(line)) {
      hits.push(kind);
    }
  }
  return hits;
}

async function resolveHookPathForDisplay(cwd: string): Promise<string> {
  const res = await execGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
    allowFailure: true,
  });
  if (res.exitCode === 0 && res.stdout.trim()) {
    return path.join(path.resolve(res.stdout.trim()), 'hooks', 'pre-push');
  }
  return '.git/hooks/pre-push';
}

async function resolveCommitOid(cwd: string, oid: string): Promise<string | null> {
  const res = await execGit(['rev-parse', '--verify', '--quiet', `${oid}^{commit}`], {
    cwd,
    allowFailure: true,
  });
  return res.exitCode === 0 ? res.stdout.trim() || null : null;
}

async function listCommitsForNewRef(
  cwd: string,
  localCommit: string,
  remoteName?: string,
): Promise<string[]> {
  let useNamedRemote = false;
  if (remoteName && !remoteName.includes('/') && !remoteName.includes(':')) {
    const remoteCfg = await execGit(['config', '--get', `remote.${remoteName}.url`], {
      cwd,
      allowFailure: true,
    });
    useNamedRemote = remoteCfg.exitCode === 0 && remoteCfg.stdout.trim().length > 0;
  }

  const args = useNamedRemote
    ? ['rev-list', localCommit, '--not', `--remotes=${remoteName}`]
    : ['rev-list', localCommit, '--not', '--remotes'];
  const res = await execGit(args, { cwd, allowFailure: true });
  if (res.exitCode !== 0) {
    const fallback = await execGit(['rev-list', localCommit], { cwd, allowFailure: true });
    return fallback.exitCode === 0
      ? fallback.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      : [localCommit];
  }
  return res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

async function scanCommitForSecrets(cwd: string, commitSha: string): Promise<SecretFinding[]> {
  const commitShort = commitSha.slice(0, 7);
  const findings: SecretFinding[] = [];
  const seen = new Set<string>();

  const addFinding = (filePath: string, kind: SecretKind) => {
    const key = `${commitShort}\0${filePath}\0${kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ commitShort, filePath, kind });
  };

  // 1. Check all added/modified file paths (catches empty .env files and binary key files too)
  const namesRes = await execGit(
    ['-c', 'core.quotepath=false', 'diff-tree', '--no-commit-id', '-r', '--root', '--diff-filter=AM', '--no-renames', '-z', commitSha],
    { cwd, allowFailure: true },
  );
  if (namesRes.exitCode === 0 && namesRes.stdout) {
    const tokens = namesRes.stdout.split('\0');
    // `diff-tree -r -z` outputs `<metadata>\0<path>\0...`
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const filePath = tokens[i + 1];
      if (!filePath) continue;
      const fileKind = classifyBlockedSecretFilePath(filePath);
      if (fileKind) {
        addFinding(filePath, fileKind);
      }
    }
  }

  // 2. Scan added lines for secret-like content (skips binary patches, never logs line text)
  const patchRes = await execGit(
    [
      '-c',
      'core.quotepath=false',
      'diff-tree',
      '--no-commit-id',
      '-p',
      '--root',
      '--diff-filter=AM',
      '--no-renames',
      '--no-ext-diff',
      '--no-color',
      '-U0',
      '--format=',
      commitSha,
    ],
    { cwd, allowFailure: true },
  );

  if (patchRes.exitCode === 0 && patchRes.stdout) {
    let currentFile: string | null = null;
    let isBinary = false;
    for (const line of patchRes.stdout.split(/\r?\n/)) {
      if (line.startsWith('diff --git ')) {
        currentFile = null;
        isBinary = false;
        continue;
      }
      if (line.startsWith('GIT binary patch') || /^Binary files .* differ$/.test(line)) {
        isBinary = true;
        continue;
      }
      if (line.startsWith('+++ b/')) {
        currentFile = line.slice('+++ b/'.length).replace(/\t$/, '');
        continue;
      }
      if (isBinary || !currentFile) continue;
      if (line.startsWith('+') && !line.startsWith('+++')) {
        const addedText = line.slice(1);
        for (const kind of detectSecretKindsInLine(addedText)) {
          addFinding(currentFile, kind);
        }
      }
    }
  }

  return findings;
}

export async function runPrePushCheck(options: {
  cwd: string;
  rawStdin: string;
  remoteName?: string;
  locale?: CollieLocale;
}): Promise<PrePushCheckResult> {
  const locale = options.locale ?? detectLocale();
  const msg = getMessages(locale);
  const hookPath = await resolveHookPathForDisplay(options.cwd);
  const updates = parsePrePushUpdates(options.rawStdin);

  const secretFindings: SecretFinding[] = [];
  const forceFindings: ForcePushFinding[] = [];
  const deleteFindings: DeleteRefFinding[] = [];
  const failWarnings: CheckFailWarning[] = [];

  const commitsToScan = new Set<string>();
  const refCommitsForFailCheck: Array<{ remoteRef: string; localCommit: string }> = [];

  for (const update of updates) {
    if (isZeroSha(update.localSha)) {
      deleteFindings.push({ remoteRef: update.remoteRef });
      continue;
    }

    const localCommit = await resolveCommitOid(options.cwd, update.localSha);
    if (!localCommit) {
      // Tag or ref pointing to a non-commit object (blob/tree) -> skip commit checks safely
      continue;
    }

    refCommitsForFailCheck.push({ remoteRef: update.remoteRef, localCommit });

    if (!isZeroSha(update.remoteSha)) {
      const remoteCommit = await resolveCommitOid(options.cwd, update.remoteSha);
      if (!remoteCommit) {
        forceFindings.push({ remoteRef: update.remoteRef, reason: 'unknown_remote_history' });
        for (const sha of await listCommitsForNewRef(options.cwd, localCommit, options.remoteName)) {
          commitsToScan.add(sha);
        }
      } else {
        const ancestorRes = await execGit(
          ['merge-base', '--is-ancestor', remoteCommit, localCommit],
          { cwd: options.cwd, allowFailure: true },
        );
        if (ancestorRes.exitCode !== 0) {
          forceFindings.push({ remoteRef: update.remoteRef, reason: 'non_fast_forward' });
        }
        const rangeRes = await execGit(['rev-list', `${remoteCommit}..${localCommit}`], {
          cwd: options.cwd,
          allowFailure: true,
        });
        if (rangeRes.exitCode === 0) {
          for (const sha of rangeRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
            commitsToScan.add(sha);
          }
        }
      }
    } else {
      for (const sha of await listCommitsForNewRef(options.cwd, localCommit, options.remoteName)) {
        commitsToScan.add(sha);
      }
    }
  }

  for (const commitSha of commitsToScan) {
    const found = await scanCommitForSecrets(options.cwd, commitSha);
    secretFindings.push(...found);
  }

  // Check FAIL warning only (never blocks push)
  const paths = await findInitializedRepoPaths(options.cwd);
  if (paths && refCommitsForFailCheck.length > 0) {
    let db: CollieDb | null = null;
    try {
      db = CollieDb.open(paths);
      for (const { remoteRef, localCommit } of refCommitsForFailCheck) {
        const treeRes = await execGit(['rev-parse', '--verify', `${localCommit}^{tree}`], {
          cwd: options.cwd,
          allowFailure: true,
        });
        if (treeRes.exitCode !== 0) continue;
        const treeHash = treeRes.stdout.trim();
        if (!treeHash) continue;
        const snap = db.findLatestCheckedSnapshotByTreeHash(treeHash);
        if (snap && snap.testStatus === 'FAIL') {
          failWarnings.push({
            remoteRef,
            commitShort: localCommit.slice(0, 7),
            checkLabel: snap.checkLabel ?? snap.checkCommand ?? 'check',
            keyErrorLine: extractKeyErrorLine(snap.checkOutput),
          });
        }
      }
    } catch {
      // Never break push safety checks if local DB cannot be opened
    } finally {
      db?.close();
    }
  }

  const lines: string[] = [];

  for (const del of deleteFindings) {
    lines.push(msg.prePushDeleteHeader(del.remoteRef));
    lines.push(`  ${msg.prePushDeleteNext}`);
    lines.push('');
  }

  for (const force of forceFindings) {
    if (force.reason === 'non_fast_forward') {
      lines.push(`${msg.prePushForceHeader} (${force.remoteRef})`);
      lines.push(`  ${msg.prePushForceNext}`);
    } else {
      lines.push(`${msg.prePushUnknownRemoteHeader} (${force.remoteRef})`);
      lines.push(`  ${msg.prePushUnknownRemoteNext}`);
    }
    lines.push('');
  }

  if (secretFindings.length > 0) {
    lines.push(msg.prePushSecretHeader);
    for (const f of secretFindings) {
      lines.push(`  - [${f.commitShort}] ${f.filePath} — ${msg.prePushSecretKind(f.kind)}`);
    }
    lines.push(`  ${msg.prePushSecretNext}`);
    lines.push('');
  }

  for (const warn of failWarnings) {
    lines.push(msg.prePushFailWarnHeader(warn.remoteRef, warn.commitShort, warn.checkLabel));
    if (warn.keyErrorLine) {
      lines.push(`  ${warn.keyErrorLine}`);
    }
    lines.push(`  ${msg.prePushFailWarnNext}`);
    lines.push('');
  }

  const blocked =
    deleteFindings.length > 0 || forceFindings.length > 0 || secretFindings.length > 0;

  if (blocked || failWarnings.length > 0) {
    lines.push(msg.prePushSkipAndDisableHint(hookPath));
  }

  return {
    blocked,
    hookPath,
    secretFindings,
    forceFindings,
    deleteFindings,
    failWarnings,
    output: lines.join('\n'),
  };
}
