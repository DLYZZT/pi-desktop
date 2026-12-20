import {
  RIGHT_PANEL_DEFAULT_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  loadRightPanelPreferredWidth,
  saveRightPanelPreferredWidth,
} from "./layout-preferences.ts";
import type { RightPanelWidthKind } from "./right-panel-tools.ts";

const widthKeys = {
  browser: "pi-desktop.browser-panel-width",
  terminal: "pi-desktop.terminal-panel-width",
};

/** About 80 columns at the terminal font, so a prompt and a short command stay on one line. */
export const TERMINAL_PANEL_DEFAULT_WIDTH = 720;
const BROWSER_PANEL_DEFAULT_WIDTH = 520;

export function initialRightPanelPreferredWidth(kind: RightPanelWidthKind = "files"): number {
  const key = (kind === "browser" || kind === "terminal") && widthKeys[kind];
  try {
    if (!key) return loadRightPanelPreferredWidth(window.localStorage);
    const value = Number(window.localStorage.getItem(key));
    if (Number.isFinite(value) && value >= RIGHT_PANEL_MIN_WIDTH) return Math.round(value);
  } catch {
    // Storage is optional.
  }
  return kind === "terminal"
    ? TERMINAL_PANEL_DEFAULT_WIDTH
    : key
      ? BROWSER_PANEL_DEFAULT_WIDTH
      : RIGHT_PANEL_DEFAULT_WIDTH;
}

export function persistRightPanelPreferredWidth(width: number, kind: RightPanelWidthKind): void {
  if (!Number.isFinite(width) || width < RIGHT_PANEL_MIN_WIDTH) return;
  try {
    if (kind === "browser" || kind === "terminal")
      window.localStorage.setItem(widthKeys[kind], String(Math.round(width)));
    else saveRightPanelPreferredWidth(window.localStorage, width);
  } catch {
    // Resizing remains useful for the current session even when persistence fails.
  }
}
