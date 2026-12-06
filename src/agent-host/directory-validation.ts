import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { RpcError } from "../contract/types.ts";
import type { Api } from "../contract/api.ts";

type DirectoryValidation =
  { ok: true; path: string; canonicalPath: string } | Extract<Api["system.validateCwd"]["result"], { ok: false }>;

export function validateExistingDirectory(candidate: unknown): DirectoryValidation {
  const missing = { ok: false, reason: "not-found", error: "Directory does not exist" } as const;
  if (typeof candidate !== "string" || !candidate) return missing;
  try {
    const realpath = realpathSync.native ?? realpathSync;
    const canonicalPath = realpath(candidate);
    if (!statSync(canonicalPath).isDirectory()) return { ok: false, reason: "not-directory", error: "Not a directory" };
    return { ok: true, path: candidate, canonicalPath };
  } catch {
    return missing;
  }
}

export function canonicalPathForComparison(candidate: string): string {
  const resolved = path.resolve(candidate);
  let canonical = resolved;
  try {
    const realpath = realpathSync.native ?? realpathSync;
    canonical = realpath(resolved);
  } catch {
    // Historical session cwd values can refer to directories that no longer exist.
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function assertSessionWorkingDirectory(cwd: string): void {
  if (!validateExistingDirectory(cwd).ok)
    throw new RpcError({
      code: "SESSION_CWD_UNAVAILABLE",
      detail: { cwd },
      message: `The session working directory is unavailable (${cwd}). Restore the directory to resume this session.`,
    });
}
