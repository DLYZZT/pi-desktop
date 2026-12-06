/** Reads an environment variable the way the target platform does: names are case-insensitive on Windows. */
export function envValue(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[key];
  const lowerKey = key.toLowerCase();
  const actual = Object.keys(env).find((candidate) => candidate.toLowerCase() === lowerKey);
  return actual ? env[actual] : undefined;
}
