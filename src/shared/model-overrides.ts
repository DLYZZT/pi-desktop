const maps = new Set(["modelOverrides", "imageModelOverrides", "classifierModelOverrides"]);

/** Only these empty collections are equivalent to clearing a field in the editor.
 * Unknown properties, auth, proxy URLs and headers must survive a save. */
export function emptyModelOverrides(entry: unknown, allowMetadata = false) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  return Object.entries(entry).every(([key, value]) => {
    if (value === undefined) return true;
    if (allowMetadata && (key === "name" || key === "api") && typeof value === "string") return true;
    if (key === "models") return Array.isArray(value) && value.length === 0;
    return (
      maps.has(key) && !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0
    );
  });
}

export function pruneClearedProviders<T extends { providers?: Record<string, unknown> }>(config: T): T {
  const providers = config.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return config;
  const entries = Object.entries(providers);
  const kept = entries.filter(([, entry]) => !emptyModelOverrides(entry));
  return kept.length === entries.length ? config : { ...config, providers: Object.fromEntries(kept) };
}
