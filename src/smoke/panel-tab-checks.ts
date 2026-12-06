import assert from "node:assert/strict";
import type { BrowserWindow } from "electron";

/** Exercise the actual pointer sequence, including capture, hit testing and the click after release. */
export async function runPanelTabChecks(win: BrowserWindow): Promise<void> {
  const contents = win.webContents;
  const setup = (await contents.executeJavaScript(`(async () => {
    const panel = document.getElementById('workspace-right-panel');
    const toggle = document.querySelector('button[aria-controls="workspace-right-panel"]');
    const wasClosed = panel.inert;
    if (wasClosed) toggle.click();
    const until = async (read, label) => {
      for (let i = 0; i < 160; i++) {
        const value = read();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error(label + "; panel width " + panel.clientWidth + "; " + panel.textContent.slice(0, 240));
    };
    await until(() => !panel.inert && panel.clientWidth >= parseInt(panel.style.getPropertyValue("--right-panel-width")) - 2,
      "Right panel did not open");
    const files = [];
    for (const name of ['README.md','package.json']) {
      panel.querySelector('[data-panel-tab-id="explorer"] button').click();
      const button = await until(() => [...panel.querySelectorAll('button[aria-label][title]')].find(el =>
        el.title.replaceAll(String.fromCharCode(92), '/').endsWith('/' + name)), "Explorer did not list " + name);
      button.click();
      const tab = await until(() => [...panel.querySelectorAll('[data-panel-tab-kind="file"]')].find(el =>
        el.querySelector('button[aria-pressed="true"]')?.title === button.title), "Viewer did not open " + name);
      files.push(tab.dataset.panelTabId);
    }
    return {wasClosed, files};
  })()`)) as { wasClosed: boolean; files: [string, string] };

  const debug = contents.debugger;
  debug.attach("1.3");
  try {
    async function movePointer(from: string, to?: string, after = false, cancel = false) {
      const [start, end] = (await contents.executeJavaScript(`(async () => {
        const tabs = [...document.querySelectorAll('[data-panel-tab-id]')];
        const source = tabs.find(el => el.dataset.panelTabId === ${JSON.stringify(from)}).querySelector('button');
        const target = tabs.find(el => el.dataset.panelTabId === ${JSON.stringify(to ?? null)});
        const tabAt = p => document.elementFromPoint(p.x,p.y)?.closest('[data-panel-tab-id]');
        for (let attempt = 0; attempt < 40; attempt++) {
          source.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
          target?.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
          await new Promise(resolve => setTimeout(resolve,25));
          const a=source.getBoundingClientRect(), b=target?.getBoundingClientRect();
          const start = {x:a.left+a.width/2,y:a.top+a.height/2};
          const end = b ? {x:b.left+b.width*${after ? 0.7 : 0.3},y:b.top+b.height/2} : start;
          if (tabAt(start)?.contains(source) && (!target || tabAt(end) === target)) return [start,end];
        }
        throw new Error("Pointer test could not hit the visible tab controls");
      })()`)) as Array<{ x: number; y: number }>;
      await debug.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...start });
      await debug.sendCommand("Input.dispatchMouseEvent", {
        type: "mousePressed",
        ...start,
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      if (to) await debug.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...end, buttons: 1 });
      if (cancel) {
        await debug.sendCommand("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
        });
        await debug.sendCommand("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
        });
      }
      await debug.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...end,
        button: "left",
        clickCount: 1,
      });
      // The debugger acknowledges input delivery before React necessarily commits the new order.
      await contents.executeJavaScript(
        "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
      );
    }
    const order = (kind: string): Promise<string[]> =>
      contents.executeJavaScript(
        `[...document.querySelectorAll('[data-panel-tab-kind="${kind}"]')].map(el=>el.dataset.panelTabId)`,
      );
    const [first, second] = setup.files;
    await movePointer("browser", "explorer");
    assert.deepEqual((await order("tool")).slice(0, 2), ["browser", "explorer"]);
    await movePointer(first, second, true);
    assert.deepEqual(await order("file"), [second, first]);
    await movePointer(second, "herdr-terminal");
    await movePointer(second, first, true, true);
    assert.deepEqual(await order("file"), [second, first]);
    const selectedFile = () =>
      contents.executeJavaScript(
        `document.querySelector('[data-panel-tab-kind="file"] button[aria-pressed="true"]')?.parentElement.dataset.panelTabId`,
      );
    assert.equal(await selectedFile(), second);
    await movePointer(first);
    assert.equal(await selectedFile(), first);
    console.log(
      "Panel tab pointer checks passed: tool and file ordering, cross-kind drops, Escape, active selection and ordinary clicks",
    );
  } finally {
    debug.detach();
    if (setup.wasClosed)
      await contents.executeJavaScript(
        `document.querySelector('button[aria-controls="workspace-right-panel"]').click()`,
      );
  }
}
