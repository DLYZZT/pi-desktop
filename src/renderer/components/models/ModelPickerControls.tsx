import { useMemo, useState, useSyncExternalStore } from "react";
import type { ModelInfo } from "@contract/types";
import { useI18n } from "@/i18n";
import { scaledChatFont } from "@/lib/chat-appearance";
import { favoriteId, sortedModelGroups, type ModelOrder } from "@/lib/model-ranking";

const key = "pi-desktop:model-favorites";
const listeners = new Set<() => void>();
let memory: string | undefined;
function read() {
  try {
    return memory ?? window.localStorage.getItem(key) ?? "[]";
  } catch {
    return memory ?? "[]";
  }
}
function parse(raw: string): Set<string> {
  try {
    const ids: unknown = JSON.parse(raw);
    if (Array.isArray(ids)) return new Set(ids.filter((id) => typeof id === "string"));
  } catch {
    /* Ignore damaged local display preferences. */
  }
  return new Set();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  const storage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) {
      memory = undefined;
      listener();
    }
  };
  if (typeof window !== "undefined") window.addEventListener?.("storage", storage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener?.("storage", storage);
  };
}
function toggle(model: ModelInfo) {
  const id = favoriteId(model),
    ids = parse(read());
  if (ids.has(id)) ids.delete(id);
  else ids.add(id);
  const value = JSON.stringify([...ids]);
  try {
    window.localStorage.setItem(key, value);
    memory = undefined;
  } catch {
    memory = value;
  }
  for (const listener of listeners) listener();
}

export function useModelPicker(models: readonly ModelInfo[], query: string) {
  const [order, setOrder] = useState<ModelOrder>("recommended");
  const raw = useSyncExternalStore(subscribe, read, () => "[]");
  const favorites = useMemo(() => parse(raw), [raw]);
  const groups = useMemo(() => sortedModelGroups(models, query, favorites, order), [models, query, favorites, order]);
  return { groups, order, setOrder, favorites };
}

export function ModelPickerControls({
  query,
  onQuery,
  picker,
  chat = false,
  onClose,
}: {
  query: string;
  onQuery: (value: string) => void;
  picker: ReturnType<typeof useModelPicker>;
  chat?: boolean;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const search = t("modelSearchModels", "Search models…");
  const style = {
    border: "1px solid var(--border)",
    borderRadius: 6,
    padding: "6px 8px",
    minWidth: 0,
    color: "var(--text)",
    background: "var(--bg-panel)",
    fontSize: chat ? scaledChatFont(12) : 12,
  };
  return (
    <div
      style={{
        display: "flex",
        gap: 6,
        background: "var(--bg)",
        ...(chat ? { position: "sticky", top: 0, zIndex: 1, padding: 8 } : {}),
      }}
    >
      <input
        type="search"
        value={query}
        autoFocus={chat}
        placeholder={search}
        aria-label={chat ? search : t("modelSearchProviderModels", "Search provider models")}
        style={{ ...style, flex: 1 }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            if (query) onQuery("");
            else onClose?.();
          }
        }}
        onChange={(event) => onQuery(event.target.value)}
      />
      <select
        aria-label={t("modelOrder", "Sort models")}
        style={{ ...style, maxWidth: "44%" }}
        value={picker.order}
        onChange={(e) => picker.setOrder(e.target.value === "name" ? "name" : "recommended")}
      >
        <option value="recommended">{t("modelRecommendedOrder", "Recommended")}</option>
        <option value="name">{t("modelNameOrder", "By name")}</option>
      </select>
    </div>
  );
}

export function FavoriteModelButton({ model, favorites }: { model: ModelInfo; favorites: ReadonlySet<string> }) {
  const { t } = useI18n();
  const selected = favorites.has(favoriteId(model));
  const title = (
    selected ? t("modelUnfavorite", "Remove {model} from favorites") : t("modelFavorite", "Add {model} to favorites")
  ).replace("{model}", model.provider + "/" + model.id);
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={selected}
      onClick={() => toggle(model)}
      style={{
        display: "grid",
        placeItems: "center",
        alignSelf: "center",
        flexShrink: 0,
        width: 30,
        height: 30,
        padding: 0,
        cursor: "pointer",
        border: 0,
        background: "transparent",
        color: selected ? "var(--accent)" : "var(--text-dim)",
      }}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        width="15"
        height="15"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
        fill={selected ? "currentColor" : "none"}
      >
        <path d="m12 2.8 2.85 5.9 6.55.9-4.75 4.6 1.14 6.5L12 17.64 6.2 20.7l1.15-6.5L2.6 9.6l6.55-.9z" />
      </svg>
    </button>
  );
}

export function ModelLabel({ label }: { label?: string }) {
  return label ? (
    <small
      style={{
        display: "inline-block",
        maxWidth: "100%",
        overflowWrap: "anywhere",
        whiteSpace: "normal",
        fontSize: "0.85em",
        lineHeight: 1.45,
        marginLeft: 5,
        padding: "1px 5px",
        borderRadius: 4,
        color: "var(--text-muted)",
        background: "var(--bg-hover)",
      }}
    >
      {label}
    </small>
  ) : null;
}
