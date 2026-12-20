import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";

export type Grid = { cols: number; rows: number };
export type ViewSize = { width: number; height: number };

// Protocol 22 returns only the top left of the source if the requested grid is too small.
// A headless session starts at 120×40. Remember a direct controller's last PTY size because
// the tab layout can keep reporting its old width after release.
const lastControl = new Map<string, Grid>();
// Match the scrollbar reserved by xterm's FitAddon when scrollback is enabled.
const SCROLLBAR_WIDTH = 14;
export function rememberControlGrid(key: string, grid: Grid) {
  lastControl.delete(key);
  lastControl.set(key, grid);
  if (lastControl.size > 64) lastControl.delete(lastControl.keys().next().value!);
}

export function observationGrid(key: string, layout?: Grid): Grid {
  const last = lastControl.get(key);
  if (!layout) return last ?? { cols: 120, rows: 40 };
  // A different client may have widened the source in the meantime. Never ask for less
  // than the advertised layout, even if the last local controller was narrower.
  return { cols: Math.max(2, layout.cols, last?.cols ?? 0), rows: layout.rows };
}

export function fittedScale(space: ViewSize, grid: ViewSize) {
  if (!space.width || !space.height || !grid.width || !grid.height) return 1;
  return Math.min(1, space.width / grid.width, space.height / grid.height);
}

// Herdr may pad a previously controlled 62-column PTY out to the 120-column tab layout.
// Keep the entire source in xterm. Exclude only unused, unstyled space from the zoom calculation.
// The measured width can grow during a session but never collapses between animation frames.
export function visibleColumns(terminal: Terminal, previous: number): number {
  const { cols, rows } = terminal;
  if (previous >= cols || cols * rows > 65536) return cols;
  const buffer = terminal.buffer.active;
  const cell = buffer.getNullCell();
  let used = Math.max(previous, buffer.cursorX + 1);
  for (let y = 0; y < rows && used < cols; y++) {
    const line = buffer.getLine(buffer.viewportY + y);
    if (!line) continue;
    for (let x = cols - 1; x >= used; x--) {
      const item = line.getCell(x, cell);
      if (
        item &&
        (item.getCode() > 32 || !item.isBgDefault() || item.isInverse() || item.isUnderline() || item.isStrikethrough())
      ) {
        used = x + Math.max(1, item.getWidth());
        break;
      }
    }
  }
  return Math.min(cols, used);
}

export function panObservation(viewport: HTMLElement, key: string) {
  const step = Math.max(48, Math.round(viewport.clientWidth / 5));
  switch (key) {
    case "ArrowRight":
      viewport.scrollLeft += step;
      break;
    case "ArrowLeft":
      viewport.scrollLeft -= step;
      break;
    case "ArrowDown":
      viewport.scrollTop += 48;
      break;
    case "ArrowUp":
      viewport.scrollTop -= 48;
      break;
    case "PageDown":
      viewport.scrollTop += viewport.clientHeight;
      break;
    case "PageUp":
      viewport.scrollTop -= viewport.clientHeight;
      break;
    case "Home":
      viewport.scrollTo(0, 0);
      break;
    case "End":
      viewport.scrollTo(viewport.scrollWidth, viewport.scrollHeight);
      break;
    default:
      return false;
  }
  return true;
}

/** Only control may resize the source. In observe we scale the entire xterm or scroll it at 1:1. */
export function createTerminalViewport(
  viewport: HTMLElement,
  stage: HTMLElement,
  mount: HTMLElement,
  terminal: Terminal,
  fit: FitAddon,
  onScale: (scale: number) => void,
) {
  let observing = false;
  let original = false;
  let used = 0;
  const reset = () => {
    stage.style.width = stage.style.height = mount.style.width = mount.style.height = "100%";
    mount.style.transform = "";
    viewport.style.overflow = "hidden";
  };
  const layout = () => {
    if (!viewport.clientWidth || !viewport.clientHeight) return;
    if (!observing) {
      reset();
      fit.fit();
      onScale(1);
      return;
    }
    // Measure untransformed CSS pixels, including when device scale or font metrics change.
    const screen = mount.querySelector<HTMLElement>(".xterm-screen");
    if (!screen?.offsetWidth || !screen.offsetHeight) return;
    const size = { width: screen.offsetWidth + SCROLLBAR_WIDTH, height: screen.offsetHeight };
    const contentWidth = used ? Math.ceil((screen.offsetWidth * used) / terminal.cols) + SCROLLBAR_WIDTH : size.width;
    const scale = fittedScale(
      { width: viewport.clientWidth, height: viewport.clientHeight },
      { width: contentWidth, height: size.height },
    );
    const factor = original ? 1 : scale;
    viewport.style.overflow = original ? "auto" : "hidden";
    stage.style.width = Math.ceil((original ? size.width : contentWidth) * factor) + "px";
    stage.style.height = Math.ceil(size.height * factor) + "px";
    mount.style.width = size.width + "px";
    mount.style.height = size.height + "px";
    mount.style.transform = factor === 1 ? "" : "scale(" + factor + ")";
    onScale(scale);
  };
  return {
    layout,
    updateContent() {
      if (!observing || used === terminal.cols) return;
      const next = visibleColumns(terminal, used);
      if (next !== used) {
        used = next;
        layout();
      }
    },
    setOriginal(value: boolean) {
      original = value;
      layout();
      if (!value) viewport.scrollTo(0, 0);
    },
    setMode(grid: Grid | null) {
      observing = grid !== null;
      used = 0;
      if (grid) terminal.resize(Math.max(2, grid.cols), grid.rows);
      layout();
      viewport.scrollTo(0, 0);
      return { cols: terminal.cols, rows: terminal.rows };
    },
  };
}
