import { CHANNEL_ATTACHMENT_PROMPT_PLACEHOLDER } from "../../shared/channel-message.ts";
import type { SessionInfo } from "./types";

export type SessionDateGroup = "today" | "recent" | "older";

export type InitialSessionRestoreDecision =
  { status: "wait" | "none" | "not-found" } | { status: "restore"; session: SessionInfo };

export function resolveInitialSessionRestore(
  sessions: SessionInfo[],
  initialSessionId: string | null | undefined,
  loading: boolean,
  hasLoadError: boolean,
  alreadyRestored: boolean,
): InitialSessionRestoreDecision {
  if (loading || hasLoadError) return { status: "wait" };
  if (!initialSessionId || alreadyRestored) return { status: "none" };
  const session = sessions.find((item) => item.id === initialSessionId);
  return session ? { status: "restore", session } : { status: "not-found" };
}

type Translate = (key: string, fallback: string) => string;
const english: Translate = (_key, fallback) => fallback;

function sessionPreview(session: SessionInfo, t: Translate): string {
  const count = session.firstMessageImageCount;
  if (count && count > 0) return t("imageMessageTitle", "Image message ({count})").replace("{count}", String(count));
  if (session.firstMessage === CHANNEL_ATTACHMENT_PROMPT_PLACEHOLDER) return t("channelAttachment", "Attachment");
  return session.firstMessage?.trim() ?? "";
}

export function getSessionDisplayTitle(session: SessionInfo, maxLength = 72, t: Translate = english): string {
  const source = session.name?.trim() || sessionPreview(session, t) || session.id;
  const normalized = source.replace(/\s+/g, " ");
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export function sessionDateGroup(modified: string, now = new Date()): SessionDateGroup {
  const date = new Date(modified);
  if (Number.isNaN(date.getTime())) return "older";

  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const recentStart = new Date(todayStart);
  recentStart.setDate(recentStart.getDate() - 6);

  if (date >= todayStart) return "today";
  if (date >= recentStart) return "recent";
  return "older";
}

export function filterSessionsForQuery(
  sessions: SessionInfo[],
  rawQuery: string,
  bodyMatches?: ReadonlyMap<string, string>,
  t: Translate = english,
): SessionInfo[] {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (!query) return sessions;

  const byId = new Map(sessions.map((session) => [session.id, session]));
  const visibleIds = new Set<string>();

  for (const session of sessions) {
    const searchText = [session.name, sessionPreview(session, t), session.id, session.cwd, session.worktreeBranch]
      .filter(Boolean)
      .join("\n")
      .toLocaleLowerCase();
    if (!searchText.includes(query) && !bodyMatches?.has(session.id)) continue;

    visibleIds.add(session.id);
    let parentId = session.parentSessionId;
    const visited = new Set<string>();
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      visibleIds.add(parent.id);
      parentId = parent.parentSessionId;
    }
  }

  return sessions.filter((session) => visibleIds.has(session.id));
}
