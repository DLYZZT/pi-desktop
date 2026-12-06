import assert from "node:assert/strict";
import test from "node:test";

import { copyText } from "./clipboard.ts";

function installDom(t, { clipboard, execCommand }) {
  const appended = [];
  const textarea = {
    value: "",
    style: {},
    selected: false,
    removed: false,
    select() {
      this.selected = true;
    },
    remove() {
      this.removed = true;
    },
  };
  const document = {
    createElement: () => textarea,
    body: { appendChild: (node) => appended.push(node), removeChild: (node) => node.remove() },
    execCommand,
  };
  for (const [name, value] of Object.entries({ navigator: { clipboard }, document })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  return { textarea, appended };
}

test("copyText uses the Clipboard API when it is available", async (t) => {
  const written = [];
  installDom(t, {
    clipboard: { writeText: async (text) => written.push(text) },
    execCommand: () => assert.fail("fallback must not run"),
  });
  await copyText("hello");
  assert.deepEqual(written, ["hello"]);
});

test("copyText propagates a Clipboard API rejection", async (t) => {
  installDom(t, {
    clipboard: { writeText: async () => Promise.reject(new Error("denied")) },
    execCommand: () => true,
  });
  await assert.rejects(copyText("hello"), /denied/);
});

test("copyText fallback resolves when execCommand copies", async (t) => {
  const commands = [];
  const { textarea, appended } = installDom(t, {
    clipboard: undefined,
    execCommand: (command) => (commands.push(command), true),
  });
  await copyText("hello");
  assert.deepEqual(commands, ["copy"]);
  assert.equal(appended[0], textarea);
  assert.equal(textarea.value, "hello");
  assert.equal(textarea.selected, true);
  assert.equal(textarea.removed, true);
});

test("copyText fallback rejects when execCommand reports failure", async (t) => {
  const { textarea } = installDom(t, { clipboard: undefined, execCommand: () => false });
  await assert.rejects(copyText("hello"), /Copy to clipboard failed/);
  assert.equal(textarea.removed, true);
});

test("copyText fallback rejects when execCommand throws", async (t) => {
  const { textarea } = installDom(t, {
    clipboard: undefined,
    execCommand: () => {
      throw new Error("unsupported");
    },
  });
  await assert.rejects(copyText("hello"), /unsupported/);
  assert.equal(textarea.removed, true);
});

test("fallback restores focus to the composer after success or refusal", async (t) => {
  class Element {
    focus() {
      globalThis.document.activeElement = this;
    }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: Element });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "HTMLElement", previous);
    else delete globalThis.HTMLElement;
  });
  let allowed = true;
  const { textarea } = installDom(t, { execCommand: () => allowed });
  const composer = new Element();
  composer.focus();
  textarea.select = () => {
    globalThis.document.activeElement = textarea;
  };
  textarea.remove = () => {
    globalThis.document.activeElement = null;
  };
  await copyText("first reply");
  assert.equal(globalThis.document.activeElement, composer);
  allowed = false;
  await assert.rejects(copyText("second reply"), /Copy to clipboard failed/);
  assert.equal(globalThis.document.activeElement, composer);
});
