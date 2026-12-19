import { Terminal, type ITerminalOptions } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

const BASE_OPTIONS: ITerminalOptions = {
  allowProposedApi: false,
  allowTransparency: false,
  convertEol: false,
  cursorStyle: "block",
  drawBoldTextInBrightColors: true,
  // The last two only supply prompt symbols that the system fonts lack, when the user has installed them.
  fontFamily:
    'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Symbols Nerd Font Mono", "MesloLGS NF", monospace',
  fontSize: 13,
  letterSpacing: 0.15,
  lineHeight: 1.22,
  minimumContrastRatio: 5,
  scrollback: 10_000,
  scrollOnUserInput: true,
  theme: {
    background: "#09101d",
    foreground: "#dbe7f3",
    cursor: "#93c5fd",
    selectionBackground: "#31577d99",
    black: "#111827",
    brightBlack: "#64748b",
    blue: "#60a5fa",
    brightBlue: "#93c5fd",
    cyan: "#22d3ee",
    brightCyan: "#67e8f9",
    green: "#4ade80",
    brightGreen: "#86efac",
    magenta: "#c084fc",
    brightMagenta: "#d8b4fe",
    red: "#f87171",
    brightRed: "#fca5a5",
    white: "#e2e8f0",
    brightWhite: "#f8fafc",
    yellow: "#facc15",
    brightYellow: "#fde047",
  },
  windowOptions: {},
};

/** Shared by the Herdr pane view and local terminals. */
export function createXterm(options: ITerminalOptions): { terminal: Terminal; fit: FitAddon } {
  const terminal = new Terminal({ ...BASE_OPTIONS, ...options });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  // OSC 52 would let any program in the terminal replace the user's clipboard.
  terminal.parser.registerOscHandler(52, () => true);
  return { terminal, fit };
}
