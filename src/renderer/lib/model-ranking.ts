import type { ModelInfo } from "@contract/types";

export type ModelOrder = "recommended" | "name";
export const favoriteId = (model: ModelInfo) => JSON.stringify([model.provider, model.id]);
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Keep the SDK's loaded/sleeping order within llama.cpp, which rank alone cannot encode. */
export function sortedModelGroups(
  models: readonly ModelInfo[],
  search: string,
  favorites: ReadonlySet<string>,
  order: ModelOrder,
) {
  const query = search.trim().toLowerCase();
  const compact = (s: string) => s.toLowerCase().replace(/[\s._-]+/gu, "");
  const modelNumber = /\d/u.test(query) ? compact(query) : "";
  const byProvider = new Map<string, ModelInfo[]>();
  const favorite = (m: ModelInfo) => Number(favorites.has(favoriteId(m)));
  const exact = (m: ModelInfo) =>
    Number(!!query && [m.id, m.provider + "/" + m.id].some((s) => s.toLowerCase() === query));
  const priority = (a: ModelInfo, b: ModelInfo) => exact(b) - exact(a) || favorite(b) - favorite(a);
  const alphabetic = (a: ModelInfo, b: ModelInfo) =>
    collator.compare(a.name || a.id, b.name || b.id) || collator.compare(a.id, b.id);
  for (const model of models) {
    if (
      query &&
      ![model.provider + "/" + model.id, model.name, model.label].some(
        (v) => v && (v.toLowerCase().includes(query) || (modelNumber && compact(v).includes(modelNumber))),
      )
    )
      continue;
    const group = byProvider.get(model.provider);
    if (group) group.push(model);
    else byProvider.set(model.provider, [model]);
  }
  const groups = Array.from(byProvider, ([provider, options]) => {
    const preserve = order === "recommended" && provider === "llama.cpp" && options.some((m) => m.rank !== undefined);
    options.sort(
      (a, b) =>
        priority(a, b) ||
        (preserve ? 0 : (order === "recommended" ? (a.rank ?? 0) - (b.rank ?? 0) : 0) || alphabetic(a, b)),
    );
    return { provider, options };
  });
  return groups.sort((a, b) => priority(a.options[0]!, b.options[0]!) || collator.compare(a.provider, b.provider));
}
