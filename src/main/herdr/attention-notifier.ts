import {
  isHerdrAgentAttention,
  isHerdrNotificationLevel,
  type HerdrAgentAttention,
  type HerdrNotificationLevel,
} from "../../contract/herdr.ts";
import type { AppLanguage } from "../../shared/app-language.ts";

export interface HerdrAttentionCopy {
  title: string;
  body: string;
}

interface ShownNotification {
  close(): void;
}

interface HerdrAttentionNotifierOptions {
  /** Raw saved preference; anything unknown falls back to the default. */
  level: () => unknown;
  language: () => AppLanguage;
  isWindowFocused: () => boolean;
  show: (copy: HerdrAttentionCopy, onClick: () => void) => ShownNotification | null;
  openPane: (paneId: string) => void;
}

function resolveLevel(value: unknown): HerdrNotificationLevel {
  return isHerdrNotificationLevel(value) ? value : "blocked";
}

export function herdrAttentionCopy(attention: HerdrAgentAttention, language: AppLanguage): HerdrAttentionCopy {
  const kind = attention.kind.replace(/^unknown:/, "");
  const agent = attention.name && attention.name !== kind ? `${attention.name} (${kind})` : kind;
  const blocked = attention.reason === "blocked";
  if (language === "zh-CN") {
    return blocked
      ? { title: "Agent 可能在等待确认", body: `${agent} 需要你处理，点击查看。` }
      : { title: "Agent 已完成", body: `${agent} 已完成工作，点击查看。` };
  }
  if (language === "zh-TW") {
    return blocked
      ? { title: "Agent 可能在等待確認", body: `${agent} 需要你處理，點擊查看。` }
      : { title: "Agent 已完成", body: `${agent} 已完成工作，點擊查看。` };
  }
  return blocked
    ? { title: "Agent may need your input", body: `${agent} appears to be waiting. Click to view.` }
    : { title: "Agent finished", body: `${agent} finished working. Click to view.` };
}

/** Turns Host attention messages into system notifications while the window is in the background. */
export class HerdrAttentionNotifier {
  // Also keeps the notification alive: a collected one no longer reports clicks.
  private readonly shown = new Map<string, ShownNotification>();

  private readonly options: HerdrAttentionNotifierOptions;

  constructor(options: HerdrAttentionNotifierOptions) {
    this.options = options;
  }

  /** Returns whether a notification was shown. */
  handle(value: unknown): boolean {
    if (!isHerdrAgentAttention(value)) return false;
    const level = resolveLevel(this.options.level());
    if (level === "off" || (level === "blocked" && value.reason !== "blocked")) return false;
    if (this.options.isWindowFocused()) return false;
    const { paneId } = value;
    this.shown.get(paneId)?.close();
    this.shown.delete(paneId);
    const notification = this.options.show(herdrAttentionCopy(value, this.options.language()), () => {
      this.shown.delete(paneId);
      this.options.openPane(paneId);
    });
    if (!notification) return false;
    this.shown.set(paneId, notification);
    return true;
  }
}
