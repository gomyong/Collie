import fs from 'node:fs';
import path from 'node:path';
import type { CollieConfig } from '@collie-dev/shared';
import type { RepoPaths } from '../git/paths.js';

export const DEFAULT_EXCLUDE_PATTERNS: string[] = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa',
  'id_rsa.*',
  'id_ed25519',
  'id_ed25519.*',
];

export function createDefaultConfig(overrides?: Partial<CollieConfig>): CollieConfig {
  return {
    version: 1,
    checkCommand: null,
    checkLabel: null,
    checkTimeoutMs: 60_000,
    debounceMs: 1_500,
    maxSnapshots: 1_000,
    maxAgeDays: 14,
    excludePatterns: [...DEFAULT_EXCLUDE_PATTERNS],
    allowMcpRewind: false,
    ...overrides,
  };
}

export function loadConfig(paths: RepoPaths): CollieConfig {
  if (!fs.existsSync(paths.configPath)) {
    return createDefaultConfig();
  }
  let rawText: string;
  try {
    rawText = fs.readFileSync(paths.configPath, 'utf8');
  } catch (err) {
    throw new Error(
      `Failed to read config at ${paths.configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected a JSON object');
    }
    return createDefaultConfig(parsed as Partial<CollieConfig>);
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${paths.configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function saveConfig(paths: RepoPaths, config: CollieConfig): void {
  fs.mkdirSync(paths.repoDataDir, { recursive: true });
  fs.writeFileSync(paths.configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

/**
 * Strips JSONC single-line comments, block comments, and trailing commas for tsconfig parsing.
 */
export function parseJsonc(text: string): unknown {
  let out = '';
  let inString = false;
  let escape = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(withoutTrailingCommas);
}

interface TsConfigLike {
  files?: unknown[];
  include?: unknown[];
  references?: Array<{ path?: string }>;
  compilerOptions?: Record<string, unknown>;
}

function readTsConfig(filePath: string): TsConfigLike | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return parseJsonc(fs.readFileSync(filePath, 'utf8')) as TsConfigLike;
  } catch {
    return null;
  }
}

function isSolutionStyleTsConfig(ts: TsConfigLike): boolean {
  const hasRefs = Array.isArray(ts.references) && ts.references.length > 0;
  const hasEmptyFiles = Array.isArray(ts.files) && ts.files.length === 0;
  const hasNoInclude = !Array.isArray(ts.include) || ts.include.length === 0;
  return hasRefs && (hasEmptyFiles || hasNoInclude);
}

function resolveReferencedTsConfigs(repoRoot: string, rootTs: TsConfigLike): string[] {
  if (!Array.isArray(rootTs.references)) return [];
  const results: string[] = [];

  for (const ref of rootTs.references) {
    if (!ref?.path) continue;
    const rawTarget = path.resolve(repoRoot, ref.path);
    const candidate =
      fs.existsSync(rawTarget) && fs.statSync(rawTarget).isDirectory()
        ? path.join(rawTarget, 'tsconfig.json')
        : rawTarget;

    if (!fs.existsSync(candidate)) continue;
    const child = readTsConfig(candidate);
    if (child && isSolutionStyleTsConfig(child)) continue;
    results.push(path.relative(repoRoot, candidate));
  }

  return results;
}

function hasPythonTestFiles(repoRoot: string): boolean {
  const testsDir = path.join(repoRoot, 'tests');
  if (fs.existsSync(testsDir) && fs.statSync(testsDir).isDirectory()) {
    const stack = [testsDir];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!entry.name.startsWith('.') && entry.name !== '__pycache__') {
            stack.push(path.join(dir, entry.name));
          }
        } else if (entry.name.endsWith('.py')) {
          return true;
        }
      }
    }
  }

  const rootEntries = fs.readdirSync(repoRoot, { withFileTypes: true });
  for (const entry of rootEntries) {
    if (
      entry.isFile() &&
      entry.name.endsWith('.py') &&
      (entry.name.startsWith('test_') || entry.name.endsWith('_test.py'))
    ) {
      return true;
    }
  }
  return false;
}

export interface SuggestedCheck {
  command: string;
  label: string;
  kind: 'test' | 'build';
}

export interface InferredCheck {
  checkCommand: string | null;
  checkLabel: string | null;
  suggestedChecks: SuggestedCheck[];
  warning?: string;
}

const NPM_DEFAULT_TEST_PATTERN = /no test specified/i;

function collectSuggestedNpmChecks(scripts: Record<string, string>): SuggestedCheck[] {
  const candidates: SuggestedCheck[] = [];
  const testScript = scripts.test?.trim();
  if (testScript && !NPM_DEFAULT_TEST_PATTERN.test(testScript)) {
    candidates.push({ command: 'npm run test', label: 'test', kind: 'test' });
  }
  const buildScript = scripts.build?.trim();
  if (buildScript) {
    candidates.push({ command: 'npm run build', label: 'build', kind: 'build' });
  }
  return candidates;
}

/**
 * Outcome-focused check command inference (handles Vite solution-style tsconfig,
 * TS <=5.5 & composite monorepos via `-p <ref>`, Vite `typecheck: tsc --noEmit` trap,
 * and testless Python repos).
 */
export function inferCheckCommand(repoRoot: string): InferredCheck {
  const pkgPath = path.join(repoRoot, 'package.json');
  const rootTsPath = path.join(repoRoot, 'tsconfig.json');
  const rootTs = readTsConfig(rootTsPath);
  const solutionTs = rootTs ? isSolutionStyleTsConfig(rootTs) : false;
  let suggestedChecks: SuggestedCheck[] = [];

  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      suggestedChecks = collectSuggestedNpmChecks(scripts);

      for (const scriptName of ['typecheck', 'check', 'test:fast']) {
        const scriptVal = scripts[scriptName];
        if (!scriptVal) continue;

        // Guard against Vite trap: `"typecheck": "tsc --noEmit"` on solution-style tsconfig (files: [], references: [...])
        const isBareTscNoEmit =
          /^\s*(?:npx\s+)?tsc\b/.test(scriptVal) &&
          /\s--noEmit\b/.test(scriptVal) &&
          !/\s(?:-b|--build)\b/.test(scriptVal) &&
          (!/\s(?:-p|--project)\b/.test(scriptVal) || /\s(?:-p|--project)\s+(?:\.|\.\/tsconfig\.json|tsconfig\.json)(?:\s|$)/.test(scriptVal));
        if (solutionTs && isBareTscNoEmit && rootTs) {
          const refs = resolveReferencedTsConfigs(repoRoot, rootTs);
          if (refs.length > 0) {
            const cmd = refs
              .map((r) => `npx tsc --noEmit --composite false --incremental false -p ${r}`)
              .join(' && ');
            return {
              checkCommand: cmd,
              checkLabel: 'tsc',
              suggestedChecks: [],
              warning: `package.json "${scriptName}" runs bare "tsc --noEmit" on a solution-style tsconfig.json (which silently skips referenced projects). Using referenced configs instead: ${cmd}`,
            };
          }
        }

        return {
          checkCommand: `npm run ${scriptName}`,
          checkLabel: scriptName,
          suggestedChecks: [],
        };
      }
    } catch {
      // Ignore malformed package.json and continue fallback
    }
  }

  if (rootTs) {
    if (solutionTs) {
      const refs = resolveReferencedTsConfigs(repoRoot, rootTs);
      if (refs.length > 0) {
        const cmd = refs
          .map((r) => `npx tsc --noEmit --composite false --incremental false -p ${r}`)
          .join(' && ');
        return {
          checkCommand: cmd,
          checkLabel: 'tsc',
          suggestedChecks: [],
        };
      }
      return {
        checkCommand: null,
        checkLabel: null,
        suggestedChecks,
        warning: 'Solution-style tsconfig.json has no verifiable referenced configs.',
      };
    }

    return {
      checkCommand: 'npx tsc --noEmit --composite false --incremental false',
      checkLabel: 'tsc',
      suggestedChecks: [],
    };
  }

  const hasPythonProject =
    fs.existsSync(path.join(repoRoot, 'pyproject.toml')) ||
    fs.existsSync(path.join(repoRoot, 'pytest.ini')) ||
    fs.existsSync(path.join(repoRoot, 'setup.cfg'));

  if (hasPythonProject) {
    if (hasPythonTestFiles(repoRoot)) {
      return {
        checkCommand: 'pytest -q',
        checkLabel: 'pytest',
        suggestedChecks: [],
      };
    }
    return {
      checkCommand: null,
      checkLabel: null,
      suggestedChecks,
      warning: 'Python project detected but no test files found — verification disabled.',
    };
  }

  return { checkCommand: null, checkLabel: null, suggestedChecks };
}

/**
 * Matches a workspace-relative path against simple glob patterns (e.g. `.env*`, `*.pem`).
 */
export function matchesExcludePattern(relPath: string, patterns: string[]): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  const base = path.posix.basename(normalized);

  for (const pattern of patterns) {
    const escaped = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');
    const regex = new RegExp(`^${escaped}$`);
    if (regex.test(base) || regex.test(normalized)) {
      return true;
    }
  }
  return false;
}
