// Pure path-comparison helpers shared by the Agent Host and the renderer.
// Keep this module free of Node.js dependencies — the renderer bundles it.
import { normalizeSlashes } from "./allowed-roots.ts";

// The sandboxed renderer main world has no `process` global (accessing it
// throws), so the platform must come from piBridge, which the preload
// exposes, when running there. Without either source, "" keeps comparison
// case-sensitive instead of crashing.
function detectComparisonPlatform(): NodeJS.Platform | "" {
  if (typeof process !== "undefined" && process.platform) return process.platform;
  const bridge = (globalThis as { piBridge?: { platform?: NodeJS.Platform } }).piBridge;
  return bridge?.platform ?? "";
}

// Only Windows treats a backslash as a separator. On POSIX it is an ordinary
// file-name character, so `a\b` and `a/b` are different directories and must not match
// (a false match would let removeWorktree pick the wrong worktree).
export function normalizeWorktreePathForComparison(
  filePath: string,
  platform: NodeJS.Platform | "" = detectComparisonPlatform(),
): string {
  const windows = platform === "win32";
  let normalized = windows ? normalizeSlashes(filePath) : filePath;
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) normalized = normalized.replace(/\/+$/, "");
  return windows ? normalized.toLocaleLowerCase("en-US") : normalized;
}

export function worktreePathsEqual(
  left: string | null | undefined,
  right: string | null | undefined,
  platform: NodeJS.Platform | "" = detectComparisonPlatform(),
): boolean {
  if (left == null || right == null) return left === right;
  return normalizeWorktreePathForComparison(left, platform) === normalizeWorktreePathForComparison(right, platform);
}
