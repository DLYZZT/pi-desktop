import assert from "node:assert/strict";
import type { BrowserWindow } from "electron";

type Call = <T>(method: string, params?: unknown) => Promise<T>;
type Terminals = { terminals: Array<{ terminalId: string; state: string }> };

const WAIT = `const until = async (read, label) => {
  for (let i = 0; i < 1600; i++) {
    const value = read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(label + ": " + document.getElementById('workspace-right-panel')?.textContent.slice(0, 400));
};
const panel = () => document.querySelector('[data-terminal-panel]');
const screen = () => [...(panel()?.querySelectorAll('.xterm-rows > div') ?? [])].map(row => row.textContent).join('\\n');
const tabs = () => [...(panel()?.querySelectorAll('[role="tab"]') ?? [])];
const selected = () => tabs().findIndex(tab => tab.getAttribute('aria-selected') === 'true');
const focused = () => panel()?.querySelector('.xterm textarea') === document.activeElement;
const endTab = async (index) => {
  const count = tabs().length;
  panel().querySelectorAll('.terminal-close')[index].click();
  const dialog = await until(() => panel().querySelector('dialog[open]'), 'Closing a live shell needs confirmation');
  dialog.querySelector('.terminal-end').click();
  await until(() => tabs().length === count - 1, 'Shell did not close');
};
const openTab = async () => {
  if (document.getElementById('workspace-right-panel').inert)
    document.querySelector('button[aria-controls="workspace-right-panel"]').click();
  (await until(() => document.querySelector('[data-panel-tab-id="terminal"] button'), 'Terminal tab is missing')).click();
  await until(panel, 'Terminal panel did not open');
};`;

/** A real shell behind the real UI: keyboard input, tab switches, a Renderer reload and cleanup. */
export async function runTerminalChecks(win: BrowserWindow, call: Call, projectSession: string): Promise<void> {
  const contents = win.webContents;
  const page = <T>(body: string): Promise<T> =>
    contents.executeJavaScript(`(async () => { ${WAIT}\n${body} })()`) as Promise<T>;
  const press = async (text: string) => {
    for (const char of text) contents.sendInputEvent({ type: "char", keyCode: char });
    contents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
    contents.sendInputEvent({ type: "char", keyCode: "\r" });
    contents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
  };

  const reload = async () => {
    const loaded = new Promise<void>((resolve) => contents.once("did-finish-load", () => resolve()));
    contents.reload();
    await loaded;
    // The moved-project fixture deliberately has a missing cwd and can win a recency tie.
    // Select the fixture rooted in the repository before starting the real shell.
    await page(`const title = ${JSON.stringify(projectSession)};
      const session = await until(() => [...document.querySelectorAll('button[aria-label]')]
        .find(button => button.getAttribute('aria-label') === title), 'Terminal smoke project missing');
      session.click();
      await until(() => document.querySelector('header [role="heading"]')?.textContent === title,
        'Terminal smoke project was not selected');
      await until(() => document.querySelector('[data-panel-tab-id="terminal"]'), 'Page did not reload');`);
  };

  // Earlier checks leave Settings open, and a covered panel does not show its terminal.
  await reload();
  assert.deepEqual((await call<Terminals>("terminal.list")).terminals, [], "no shell may start before the tab is used");
  await page(`await openTab();
    const button = await until(() => panel().querySelector('[data-terminal-open]'), 'Terminal introduction is missing');
    button.click();
    await until(() => panel().querySelector('.xterm-rows'), 'Terminal did not start');
    await until(() => screen().trim(), 'Shell printed no prompt');`);
  win.focus();
  contents.focus();
  await page(`await until(focused, 'Terminal did not take focus');`);
  await press('echo "smoke-$((40+2))"');
  await page(`await until(() => screen().includes('smoke-42'), 'Typed command produced no output');`);

  await page(`panel().querySelector('.terminal-add').click();
    await until(() => tabs().length === 2 && selected() === 1 && focused() && screen().trim(), 'New shell did not activate');
    if (tabs()[0].textContent === tabs()[1].textContent) throw new Error('The two shells are indistinguishable');
  `);
  if (process.platform !== "win32") {
    // Vim requests the current mode. Echoed input alone doesn't establish that the parser survived.
    await press("printf '\\033[?2004$p'; echo mode-$((20+22))");
    await page(`await until(() => screen().includes('mode-42'), 'Mode query froze terminal output');`);
  }
  await page(`tabs()[0].click();
    await until(() => selected() === 0 && focused() && screen().includes('smoke-42'), 'First terminal did not activate');
    document.querySelector('[data-panel-tab-id="explorer"] button').click();
    await until(() => !panel(), 'Terminal panel did not close');
    await openTab();
    await until(() => selected() === 0 && focused() && screen().includes('smoke-42'), 'Switching tools changed the target shell');
    // Choosing a session can bring the panel back. Typing must stay with the sidebar, not reach the shell.
    document.querySelector('[data-panel-tab-id="explorer"] button').click();
    await until(() => !panel(), 'Terminal panel did not close');
    document.querySelector('button[aria-label=' + CSS.escape(${JSON.stringify(projectSession)}) + ']').focus();
    await openTab();
    await until(() => screen().includes('smoke-42'), 'Terminal did not return');
    if (focused()) throw new Error('Terminal took the focus from the sidebar');
    tabs()[0].focus();
    tabs()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await until(() => selected() === 1 && document.activeElement === tabs()[1], 'Arrow key left the tab list');
    tabs()[0].click();
    await until(() => selected() === 0 && focused(), 'First terminal did not activate again');
    panel().querySelector('.xterm textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }));
    const rename = await until(() => panel().querySelector('.terminal-chip input'), 'F2 did not rename the clicked tab');
    rename.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await until(() => !panel().querySelector('.terminal-chip input') && focused(), 'Leaving rename lost the shell');
    panel().querySelectorAll('.terminal-close')[1].click();
    const modal = await until(() => panel().querySelector('dialog[open]'), 'Missing confirmation');
    modal.querySelector('button').click();
    await until(() => tabs().length === 2 && focused(), 'Cancel lost a shell or focus');
    await endTab(1);
    await until(focused, 'Closing a background shell dropped focus');`);
  assert.equal(
    (await call<Terminals>("terminal.list")).terminals.length,
    1,
    "returning to the tab must reuse its shell",
  );

  await reload();
  await page(`await openTab();
    await until(() => screen().includes('smoke-42'), 'Reload did not restore the screen');`);
  const { terminals } = await call<Terminals>("terminal.list");
  assert.equal(terminals.length, 1, "a reload must reattach instead of starting another shell");

  await page(`await endTab(0);
    await until(() => !panel().querySelector('.xterm'), 'Terminal did not close');`);
  assert.deepEqual((await call<Terminals>("terminal.list")).terminals, []);
  console.log("Terminal checks passed: typing, active shell, focus, close confirmation and reload");
}
