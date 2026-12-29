import { spawn } from 'node:child_process';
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

const MAX_LINE_CHUNK_CHARS = 1_024 * 1_024; // 1 MiB sliding chunk for giant single-line diffs
const LINE_CHUNK_OVERLAP = 512;

export type SecretKind =
  | 'env_file'
  | 'private_key_file'
  | 'private_key'
  | 'ai_api_key'
  | 'google_api_key'
  | 'github_token'
  | 'aws_access_key'
  | 'slack_token'
  | 'stripe_live_key'
  | 'supabase_secret_key'
  | 'supabase_service_role_jwt'
  | 'db_url_password';

const STATIC_SECRET_PATTERNS: Array<{ kind: SecretKind; pattern: RegExp }> = [
  {
    kind: 'private_key',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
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

const PREFIXED_AI_KEY_REGEX =
  /\bsk-(?:proj|svcacct|admin|ant(?:-api\d{2}|-admin\d{2})?|or-v1)-([A-Za-z0-9_-]{20,})\b/g;
const LEGACY_AI_KEY_REGEX = /\bsk-([A-Za-z0-9]{20,})\b/g;
const SUPABASE_SECRET_REGEX = /\bsb_secret_([A-Za-z0-9_-]{16,})\b/g;
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const DB_URL_REGEX =
  /\b(?:postgres(?:ql)?|mysql2?|mongodb(?:\+srv)?|rediss?|mssql|sqlserver|amqps?):\/\/[^:\s/'"`]+:([^@\s/'"`]+)@[^\s'"`]+/gi;

const PLACEHOLDER_PASSWORDS = new Set([
  'password',
  'pass',
  'passwd',
  'pwd',
  'secret',
  'your_password',
  'your-password',
  'yourpassword',
  'my_password',
  'my-password',
  'changeme',
  'change_me',
  'change-me',
  'replace_me',
  'replace-me',
  'example',
  'sample',
  'placeholder',
  'todo',
]);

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

export interface ScanErrorFinding {
  commitShort: string;
  reason: string;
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
  scanErrors: ScanErrorFinding[];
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
  return [
    '#!/bin/sh',
    PRE_PUSH_HOOK_MARKER,
    `NODE_BIN=${escapePosixArg(execPath)}`,
    `CLI_ENTRY=${escapePosixArg(cliEntryPath)}`,
    'if [ ! -x "$NODE_BIN" ] || [ ! -f "$CLI_ENTRY" ]; then',
    '  case "${COLLIE_LANG:-${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}}" in',
    '    ko*|KO*)',
    '      printf \'%s\\n\' "⚠ Collie pre-push 안전장치가 작동하지 않습니다 (node 또는 Collie 실행 파일을 찾을 수 없음)." >&2',
    '      printf \'%s\\n\' "  다음 할 일: \'collie init\'을 다시 실행해 훅을 복구하세요. (push는 막지 않고 계속 진행합니다.)" >&2',
    '      ;;',
    '    *)',
    '      printf \'%s\\n\' "⚠ Collie pre-push safety hook is not running (node or Collie entry file is missing)." >&2',
    '      printf \'%s\\n\' "  Next step: Run \'collie init\' again to repair the hook. (Push will continue without blocking.)" >&2',
    '      ;;',
    '  esac',
    '  exit 0',
    'fi',
    'exec "$NODE_BIN" "$CLI_ENTRY" _pre-push "$@"',
    '',
  ].join('\n');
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

  if (base === '.envrc') {
    return 'env_file';
  }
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

function hasKeyEntropy(token: string): boolean {
  const hasDigit = /\d/.test(token);
  const hasUpper = /[A-Z]/.test(token);
  const hasLower = /[a-z]/.test(token);
  return hasDigit || (hasUpper && hasLower);
}

function isPlaceholderValue(value: string): boolean {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed) return true;
  if (
    trimmed.startsWith('$') ||
    trimmed.startsWith('<') ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('[') ||
    trimmed.endsWith('>')
  ) {
    return true;
  }
  if (PLACEHOLDER_PASSWORDS.has(lower)) return true;
  if (/^(?:x+|\*+|\.+|-+|_+)$/i.test(lower)) return true;
  if (/(?:your[_-]|example|placeholder|changeme|replace[_-]?me)/i.test(lower)) return true;
  return false;
}

function isSupabaseServiceRoleJwt(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const payloadB64 = parts[1];
  const sig = parts[2];
  if (!payloadB64 || !sig || isPlaceholderValue(sig)) return false;
  try {
    const decoded = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(decoded);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const role = (parsed as { role?: unknown }).role;
      return role === 'service_role';
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Detects secret-like values in a single line (or chunk) and returns ONLY kind labels.
 * Never returns or logs matched secret text.
 */
export function detectSecretKindsInLine(line: string): SecretKind[] {
  const hits: SecretKind[] = [];
  const seen = new Set<SecretKind>();
  const add = (kind: SecretKind) => {
    if (!seen.has(kind)) {
      seen.add(kind);
      hits.push(kind);
    }
  };

  for (const { kind, pattern } of STATIC_SECRET_PATTERNS) {
    if (pattern.test(line)) {
      add(kind);
    }
  }

  PREFIXED_AI_KEY_REGEX.lastIndex = 0;
  for (let m = PREFIXED_AI_KEY_REGEX.exec(line); m !== null; m = PREFIXED_AI_KEY_REGEX.exec(line)) {
    const suffix = m[1] ?? '';
    if (hasKeyEntropy(suffix) && !isPlaceholderValue(suffix)) {
      add('ai_api_key');
      break;
    }
  }

  if (!seen.has('ai_api_key')) {
    LEGACY_AI_KEY_REGEX.lastIndex = 0;
    for (let m = LEGACY_AI_KEY_REGEX.exec(line); m !== null; m = LEGACY_AI_KEY_REGEX.exec(line)) {
      const suffix = m[1] ?? '';
      if (hasKeyEntropy(suffix) && !isPlaceholderValue(suffix)) {
        add('ai_api_key');
        break;
      }
    }
  }

  SUPABASE_SECRET_REGEX.lastIndex = 0;
  for (let m = SUPABASE_SECRET_REGEX.exec(line); m !== null; m = SUPABASE_SECRET_REGEX.exec(line)) {
    const suffix = m[1] ?? '';
    if (!isPlaceholderValue(suffix)) {
      add('supabase_secret_key');
      break;
    }
  }

  JWT_REGEX.lastIndex = 0;
  for (let m = JWT_REGEX.exec(line); m !== null; m = JWT_REGEX.exec(line)) {
    if (isSupabaseServiceRoleJwt(m[0])) {
      add('supabase_service_role_jwt');
      break;
    }
  }

  DB_URL_REGEX.lastIndex = 0;
  for (let m = DB_URL_REGEX.exec(line); m !== null; m = DB_URL_REGEX.exec(line)) {
    const password = m[1] ?? '';
    if (!isPlaceholderValue(password)) {
      add('db_url_password');
      break;
    }
  }

  return hits;
}

function scanAddedTextWithChunking(text: string, onKind: (kind: SecretKind) => void): void {
  if (text.length <= MAX_LINE_CHUNK_CHARS) {
    for (const kind of detectSecretKindsInLine(text)) {
      onKind(kind);
    }
    return;
  }
  const step = MAX_LINE_CHUNK_CHARS - LINE_CHUNK_OVERLAP;
  for (let offset = 0; offset < text.length; offset += step) {
    const slice = text.slice(offset, offset + MAX_LINE_CHUNK_CHARS);
    for (const kind of detectSecretKindsInLine(slice)) {
      onKind(kind);
    }
    if (offset + MAX_LINE_CHUNK_CHARS >= text.length) break;
  }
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

async function inspectObjectForCommit(
  cwd: string,
  oid: string,
): Promise<{ status: 'commit'; commitSha: string } | { status: 'non_commit' } | { status: 'error'; reason: string }> {
  const typeRes = await execGit(['cat-file', '-t', oid], { cwd, allowFailure: true });
  if (typeRes.exitCode !== 0) {
    return {
      status: 'error',
      reason: typeRes.stderr.trim() || `git cat-file -t failed (exit ${typeRes.exitCode})`,
    };
  }
  const objType = typeRes.stdout.trim();
  if (objType === 'blob' || objType === 'tree') {
    return { status: 'non_commit' };
  }
  const revRes = await execGit(['rev-parse', '--verify', `${oid}^{commit}`], {
    cwd,
    allowFailure: true,
  });
  if (revRes.exitCode !== 0 || !revRes.stdout.trim()) {
    return {
      status: 'error',
      reason: revRes.stderr.trim() || `Failed to resolve commit for ${oid.slice(0, 7)}`,
    };
  }
  return { status: 'commit', commitSha: revRes.stdout.trim() };
}

async function getCommitParentCount(cwd: string, commitSha: string): Promise<{ count: number; error?: string }> {
  const res = await execGit(['rev-list', '--parents', '-n', '1', commitSha], {
    cwd,
    allowFailure: true,
  });
  if (res.exitCode !== 0) {
    return {
      count: 0,
      error: res.stderr.trim() || `git rev-list --parents failed (exit ${res.exitCode})`,
    };
  }
  const tokens = res.stdout.trim().split(/\s+/).filter(Boolean);
  return { count: Math.max(0, tokens.length - 1) };
}

async function listCommitsForNewRef(
  cwd: string,
  localCommit: string,
  remoteName?: string,
): Promise<{ commits: string[]; error?: string }> {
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
    return {
      commits: [],
      error: res.stderr.trim() || `git rev-list failed (exit ${res.exitCode})`,
    };
  }
  return {
    commits: res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

function streamGitStdoutLines(
  args: string[],
  cwd: string,
  onLine: (line: string) => void,
): Promise<{ exitCode: number | null; stderr: string; spawnError?: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let remainder = '';
    let stderr = '';
    let spawnError: string | undefined;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      const combined = remainder + chunk;
      const lines = combined.split(/\r?\n/);
      remainder = lines.pop() ?? '';
      for (const line of lines) {
        onLine(line);
      }
      // Prevent unbounded memory growth if a single line has no newline for tens of MB
      if (remainder.length > MAX_LINE_CHUNK_CHARS * 2) {
        onLine(remainder.slice(0, MAX_LINE_CHUNK_CHARS));
        remainder = remainder.slice(MAX_LINE_CHUNK_CHARS - LINE_CHUNK_OVERLAP);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 2_000) {
        stderr += chunk;
      }
    });

    child.on('error', (err) => {
      spawnError = err.message;
    });

    child.on('close', (code) => {
      if (remainder.length > 0) {
        onLine(remainder);
        remainder = '';
      }
      resolve({ exitCode: code, stderr: stderr.trim(), spawnError });
    });
  });
}

async function scanCommitForSecrets(
  cwd: string,
  commitSha: string,
): Promise<{ findings: SecretFinding[]; error?: ScanErrorFinding }> {
  const commitShort = commitSha.slice(0, 7);
  const findings: SecretFinding[] = [];
  const seen = new Set<string>();

  const addFinding = (filePath: string, kind: SecretKind) => {
    const key = `${commitShort}\0${filePath}\0${kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ commitShort, filePath, kind });
  };

  const parentInfo = await getCommitParentCount(cwd, commitSha);
  if (parentInfo.error) {
    return { findings, error: { commitShort, reason: parentInfo.error } };
  }
  const isMerge = parentInfo.count >= 2;
  const addedPrefix = isMerge ? '+'.repeat(parentInfo.count) : '+';

  // 1. Check all added/modified file paths (catches empty .env/.envrc files and binary key files too)
  const nameArgs = [
    '-c',
    'core.quotepath=false',
    'diff-tree',
    '--no-commit-id',
    '-r',
    ...(isMerge ? ['--cc'] : ['--root']),
    '--diff-filter=AM',
    '--no-renames',
    '-z',
    commitSha,
  ];
  const namesRes = await execGit(nameArgs, { cwd, allowFailure: true });
  if (namesRes.exitCode !== 0) {
    return {
      findings,
      error: {
        commitShort,
        reason: namesRes.stderr.trim() || `git diff-tree -r failed (exit ${namesRes.exitCode})`,
      },
    };
  }
  if (namesRes.stdout) {
    const tokens = namesRes.stdout.split('\0');
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const filePath = tokens[i + 1];
      if (!filePath) continue;
      const fileKind = classifyBlockedSecretFilePath(filePath);
      if (fileKind) {
        addFinding(filePath, fileKind);
      }
    }
  }

  // 2. Stream added lines for secret-like content (no maxBuffer cap, never logs line text)
  const patchArgs = [
    '-c',
    'core.quotepath=false',
    'diff-tree',
    '--no-commit-id',
    '-p',
    ...(isMerge ? ['--cc'] : ['--root']),
    '--diff-filter=AM',
    '--no-renames',
    '--no-ext-diff',
    '--no-color',
    '-U0',
    '--format=',
    commitSha,
  ];

  let currentFile: string | null = null;
  let isBinary = false;
  let inHunk = false;

  const streamRes = await streamGitStdoutLines(patchArgs, cwd, (line) => {
    if (line.startsWith('diff --git ') || line.startsWith('diff --cc ') || line.startsWith('diff --combined ')) {
      currentFile = null;
      isBinary = false;
      inHunk = false;
      return;
    }
    if (line.startsWith('@@')) {
      inHunk = true;
      return;
    }
    if (line.startsWith('GIT binary patch') || /^Binary files .* differ$/.test(line)) {
      isBinary = true;
      return;
    }
    if (!inHunk && line.startsWith('+++ b/')) {
      currentFile = line.slice('+++ b/'.length).replace(/\t$/, '');
      return;
    }
    if (!inHunk || isBinary || !currentFile) return;

    if (line.startsWith(addedPrefix)) {
      // For normal commits ignore accidental `+++` header (already gated by `inHunk`),
      // and for merge commits extract only the line content after the combined `+` markers.
      const addedText = line.slice(addedPrefix.length);
      scanAddedTextWithChunking(addedText, (kind) => addFinding(currentFile!, kind));
    }
  });

  if (streamRes.spawnError || streamRes.exitCode !== 0) {
    return {
      findings,
      error: {
        commitShort,
        reason:
          streamRes.spawnError ||
          streamRes.stderr ||
          `git diff-tree -p failed (exit ${streamRes.exitCode ?? 'unknown'})`,
      },
    };
  }

  return { findings };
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
  const scanErrors: ScanErrorFinding[] = [];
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

    const obj = await inspectObjectForCommit(options.cwd, update.localSha);
    if (obj.status === 'non_commit') {
      continue;
    }
    if (obj.status === 'error') {
      scanErrors.push({ commitShort: update.localSha.slice(0, 7), reason: obj.reason });
      continue;
    }

    const localCommit = obj.commitSha;
    refCommitsForFailCheck.push({ remoteRef: update.remoteRef, localCommit });

    if (!isZeroSha(update.remoteSha)) {
      const remoteObj = await inspectObjectForCommit(options.cwd, update.remoteSha);
      if (remoteObj.status !== 'commit') {
        forceFindings.push({ remoteRef: update.remoteRef, reason: 'unknown_remote_history' });
        const listRes = await listCommitsForNewRef(options.cwd, localCommit, options.remoteName);
        if (listRes.error) {
          scanErrors.push({ commitShort: localCommit.slice(0, 7), reason: listRes.error });
        } else {
          for (const sha of listRes.commits) commitsToScan.add(sha);
        }
      } else {
        const remoteCommit = remoteObj.commitSha;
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
        if (rangeRes.exitCode !== 0) {
          scanErrors.push({
            commitShort: localCommit.slice(0, 7),
            reason: rangeRes.stderr.trim() || `git rev-list failed (exit ${rangeRes.exitCode})`,
          });
        } else {
          for (const sha of rangeRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
            commitsToScan.add(sha);
          }
        }
      }
    } else {
      const listRes = await listCommitsForNewRef(options.cwd, localCommit, options.remoteName);
      if (listRes.error) {
        scanErrors.push({ commitShort: localCommit.slice(0, 7), reason: listRes.error });
      } else {
        for (const sha of listRes.commits) commitsToScan.add(sha);
      }
    }
  }

  for (const commitSha of commitsToScan) {
    const res = await scanCommitForSecrets(options.cwd, commitSha);
    secretFindings.push(...res.findings);
    if (res.error) {
      scanErrors.push(res.error);
    }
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
    lines.push(msg.prePushDeleteNext);
    lines.push('');
  }

  for (const force of forceFindings) {
    if (force.reason === 'non_fast_forward') {
      lines.push(`${msg.prePushForceHeader} (${force.remoteRef})`);
      lines.push(msg.prePushForceNext);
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
    lines.push(msg.prePushSecretNext);
    lines.push('');
  }

  if (scanErrors.length > 0) {
    lines.push(msg.prePushScanErrorHeader);
    for (const e of scanErrors) {
      lines.push(`  - [${e.commitShort}] ${e.reason}`);
    }
    lines.push(msg.prePushScanErrorNext);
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
    deleteFindings.length > 0 ||
    forceFindings.length > 0 ||
    secretFindings.length > 0 ||
    scanErrors.length > 0;

  if (blocked || failWarnings.length > 0) {
    lines.push(msg.prePushSkipAndDisableHint(hookPath));
  }

  return {
    blocked,
    hookPath,
    secretFindings,
    scanErrors,
    forceFindings,
    deleteFindings,
    failWarnings,
    output: lines.join('\n'),
  };
}
