import { isAppLanguage } from "../shared/app-language.ts";
import type { DesktopUiStatePatch } from "../contract/desktop";
import { isChatAppearancePreferences } from "../shared/chat-appearance.ts";
import { isHerdrNotificationLevel, isHerdrSettings } from "../contract/herdr.ts";

const RENDERER_WRITABLE_UI_STATE_FIELDS = new Set([
  "language",
  "backgroundMode",
  "managedProcessesEnabled",
  "terminalEnabled",
  "chatAppearance",
  "herdrSettings",
  "herdrNotifications",
]);

export function validateDesktopUiStatePatch(value: unknown): DesktopUiStatePatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid UI state patch");
  const patch = value as Record<string, unknown>;
  if (Object.keys(patch).some((key) => !RENDERER_WRITABLE_UI_STATE_FIELDS.has(key))) {
    throw new Error("Unsupported UI state field");
  }

  const validated: DesktopUiStatePatch = {};
  if ("language" in patch) {
    if (!isAppLanguage(patch.language)) throw new Error("Invalid app language");
    validated.language = patch.language;
  }
  if ("backgroundMode" in patch) {
    if (typeof patch.backgroundMode !== "boolean") throw new Error("Background mode must be a boolean");
    validated.backgroundMode = patch.backgroundMode;
  }
  if ("managedProcessesEnabled" in patch) {
    if (typeof patch.managedProcessesEnabled !== "boolean") {
      throw new Error("Managed processes setting must be a boolean");
    }
    validated.managedProcessesEnabled = patch.managedProcessesEnabled;
  }
  if ("terminalEnabled" in patch) {
    if (typeof patch.terminalEnabled !== "boolean") throw new Error("Terminal setting must be a boolean");
    validated.terminalEnabled = patch.terminalEnabled;
  }
  if ("chatAppearance" in patch) {
    if (!isChatAppearancePreferences(patch.chatAppearance)) throw new Error("Invalid chat appearance preferences");
    validated.chatAppearance = patch.chatAppearance;
  }
  if ("herdrSettings" in patch) {
    if (!isHerdrSettings(patch.herdrSettings)) throw new Error("Invalid Herdr settings");
    validated.herdrSettings = patch.herdrSettings;
  }
  if ("herdrNotifications" in patch) {
    if (!isHerdrNotificationLevel(patch.herdrNotifications)) throw new Error("Invalid Herdr notification setting");
    validated.herdrNotifications = patch.herdrNotifications;
  }
  return validated;
}
