import { Minimatch } from "minimatch";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { stripThinkingSuffix } from "../shared/thinking-levels";
import { resolveModelScopeFromModels } from "./pi-sdk-core";

type Chat = ReturnType<ModelRuntime["getAvailableSnapshot"]>[number];

function qualifiedMatches(pattern: string, available: readonly Chat[]) {
  // Bracketed context sizes are literal parts of IDs, even when offline.
  const glob = pattern.replace(/\[\d+[km]\]/gi, (suffix) => "\\" + suffix);
  if (!/[*?]|(?<!\\)\[/.test(glob)) return [];
  const options = { nocase: true, nonegate: true, nocomment: true, noext: true };
  const slash = glob.indexOf("/");
  const provider = new Minimatch(glob.slice(0, slash), options);
  const id = new Minimatch(glob.slice(slash + 1), options);
  return available.filter((m) => provider.match(m.provider) && (glob.slice(slash + 1) === "*" || id.match(m.id)));
}

// Resolve qualified identities before considering CLI shorthand. A provider
// prefix can never be satisfied by the bare ID of an unrelated gateway.
export function enabledScope(available: readonly Chat[], patterns?: readonly string[]) {
  const matches = new Set<Chat>();
  const unavailable: string[] = [];
  const diagnostics: ReturnType<typeof resolveModelScopeFromModels>["diagnostics"][number][] = [];
  const aliases: [string, string[]][] = [];
  const ref = (m: Chat) => m.provider + "/" + m.id;
  if (!patterns?.length)
    return { models: [...available], unavailable, diagnostics, aliases: {} as Record<string, string[]> };
  const exact = new Map<string, Chat[]>(),
    folded = new Map<string, Chat[]>(),
    bare = new Map<string, Chat[]>();
  const add = (index: Map<string, Chat[]>, key: string, model: Chat) => {
    const list = index.get(key);
    if (list) list.push(model);
    else index.set(key, [model]);
  };
  for (const model of available) {
    add(exact, ref(model), model);
    add(folded, ref(model).toLowerCase(), model);
    const id = model.id.toLowerCase();
    if (!id.includes("/") || id.startsWith(model.provider.toLowerCase() + "/")) add(bare, id, model);
  }
  for (const raw of patterns) {
    const pattern = stripThinkingSuffix(raw);
    const key = pattern.toLowerCase();
    const qualified = pattern.includes("/");
    let items = exact.get(pattern) ?? folded.get(key) ?? bare.get(key) ?? [];
    if (qualified) {
      if (!items.length) items = qualifiedMatches(pattern, available);
    } else if (pattern && (!items.length || items.length > 1)) {
      const resolved = resolveModelScopeFromModels([pattern], available);
      diagnostics.push(...resolved.diagnostics.filter((d) => d.code !== "no-match"));
      if (!items.length) items = resolved.scopedModels.map((s) => s.model);
    }
    if (!items.length) unavailable.push(raw);
    else if (items.some((m) => ref(m) !== pattern && (qualified || m.id !== pattern)) || (qualified && bare.has(key)))
      aliases.push([pattern, items.map(ref)]);
    for (const item of items) matches.add(item);
  }
  return {
    models: [...matches],
    unavailable,
    diagnostics,
    aliases: Object.fromEntries(aliases),
  };
}
