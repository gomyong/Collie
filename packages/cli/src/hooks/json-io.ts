import fs from 'node:fs';

export type ReadJsonResult<T extends Record<string, unknown>> =
  | { ok: true; data: T }
  | { ok: false; error: string };

/**
 * Safely reads a JSON config object without silently replacing malformed files with `{}`.
 * Callers must refuse to overwrite the file when `ok === false`.
 */
export function readHookConfigJson<T extends Record<string, unknown>>(
  filePath: string,
): ReadJsonResult<T> {
  if (!fs.existsSync(filePath)) {
    return { ok: true, data: {} as T };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return {
      ok: false,
      error: `Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (raw.trim().length === 0) {
    return { ok: true, data: {} as T };
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        error: `Refusing to overwrite ${filePath}: expected a JSON object at top level.`,
      };
    }
    return { ok: true, data: parsed as T };
  } catch (err) {
    return {
      ok: false,
      error: `Refusing to overwrite ${filePath}: invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    };
  }
}
