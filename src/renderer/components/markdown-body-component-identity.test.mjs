import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";

const { MarkdownBody, getMarkdownComponentIdentityForTest, parseStats } = await importTestBundle(
  "src/renderer/components/markdown-body-component-identity",
  {
    stdin: {
      contents:
        'export { MarkdownBody, getMarkdownComponentIdentityForTest } from "./MarkdownBody.tsx"; export { parseStats } from "@/lib/markdown";',
      resolveDir: import.meta.dirname,
      loader: "ts",
    },
    jsx: "automatic",
    external: ["react", "react/jsx-runtime", "react-markdown", "mermaid"],
    plugins: [
      {
        name: "markdown-body-stubs",
        setup(build) {
          build.onResolve({ filter: /^@\/lib\/(?:streaming-markdown|markdown-source|svg-preview)$/ }, (args) => ({
            path: path.resolve(import.meta.dirname, "../" + args.path.slice(2) + ".ts"),
          }));
          build.onResolve({ filter: /^@\// }, (args) => ({ path: args.path, namespace: "stub" }));
          build.onResolve({ filter: /^\.\/SessionProfiler$/ }, () => ({ path: "profiler", namespace: "stub" }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
            loader: "js",
            contents:
              args.path === "@/hooks/useTheme"
                ? "export const useTheme = () => ({ isDark: false });"
                : args.path === "@/i18n"
                  ? "export const useI18n = () => ({ language: 'en-US', t: (_key, fallback) => fallback });"
                  : args.path === "@/lib/file-links"
                    ? "export const resolveLocalFileHref = () => null;"
                    : args.path === "@/lib/markdown"
                      ? "export const parseStats = { count: 0 }; const remarkPlugins = [() => () => { parseStats.count++; }]; export const useMarkdownPlugins = () => ({ remarkPlugins, rehypePlugins: [] });"
                      : args.path === "@/lib/code-highlight-policy"
                        ? "export const shouldHighlightCode = () => false;"
                        : args.path === "@/lib/chat-appearance"
                          ? "export const scaledChatFont = (value) => `${value}px`;"
                          : args.path === "@/lib/mermaid-renderer"
                            ? "export const mermaidCacheKey = () => 'key'; export const renderMermaidSvg = async () => '<svg />';"
                            : args.path === "@/hooks/useCopyFeedback"
                              ? "export const useCopyFeedback = () => ({ copied: false, label: 'Copy', copy: async () => true });"
                              : args.path === "@/lib/syntax-highlight"
                                ? "export const SyntaxHighlighter = 'pre'; export const vs = {}; export const vscDarkPlus = {};"
                                : "export const SessionProfiler = ({ children }) => children;",
          }));
        },
      },
    ],
  },
);

test("Markdown custom component types are module-stable", () => {
  const first = getMarkdownComponentIdentityForTest();
  const second = getMarkdownComponentIdentityForTest();

  assert.equal(first, second);
  for (const name of ["code", "pre", "a", "img", "table"]) assert.equal(first[name], second[name]);
});

test("stable Markdown skips parsing and streaming updates re-parse only the unfinished block", async (t) => {
  const oldAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer;
  t.after(async () => {
    if (renderer) await act(async () => renderer.unmount());
    if (oldAct === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = oldAct;
  });
  const before = parseStats.count;
  await act(async () => {
    renderer = create(createElement(MarkdownBody, null, "stable content"));
  });
  assert.equal(parseStats.count, before + 1);
  await act(async () => renderer.update(createElement(MarkdownBody, null, "stable content")));
  assert.equal(parseStats.count, before + 1);
  const finished = "finished paragraph\n\n".repeat(40);
  await act(async () => renderer.update(createElement(MarkdownBody, { isStreaming: true }, finished + "tail")));
  const afterFirstStreamingRender = parseStats.count;
  assert.equal(afterFirstStreamingRender, before + 1 + 41);
  for (let i = 0; i < 10; i++) {
    await act(async () =>
      renderer.update(
        createElement(MarkdownBody, { isStreaming: true }, finished + "tail " + "growing ".repeat(i + 1)),
      ),
    );
  }
  assert.equal(parseStats.count, afterFirstStreamingRender + 10);
  // An oversized unfinished block is previewed as text instead of being parsed on every update.
  const oversized = finished + "growing ".repeat(2000);
  for (let i = 0; i < 5; i++) {
    await act(async () => renderer.update(createElement(MarkdownBody, { isStreaming: true }, oversized + i)));
  }
  assert.equal(parseStats.count, afterFirstStreamingRender + 10);
  await act(async () => renderer.update(createElement(MarkdownBody, { isStreaming: false }, oversized + 4)));
  assert.equal(parseStats.count, afterFirstStreamingRender + 11);
});

test("SVG source and preview share their controls, and decode failure returns to copyable code", async (t) => {
  const oldAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer;
  t.after(async () => {
    if (renderer) await act(async () => renderer.unmount());
    if (oldAct === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = oldAct;
  });
  const code = '<svg viewBox="0 0 10 10"><circle r="5"/></svg>';
  await act(async () => {
    renderer = create(createElement(MarkdownBody, null, "~~~svg\n" + code + "\n~~~"));
  });
  const buttons = () => renderer.root.findAllByType("button");
  const [toggle, copy] = buttons();
  assert.equal(toggle.props["aria-label"], "Show SVG source");
  assert.equal(renderer.root.findAllByType("img").length, 1);
  await act(async () => toggle.props.onClick());
  assert.equal(buttons()[0], toggle);
  assert.equal(buttons()[1], copy);
  assert.equal(toggle.props["aria-label"], "Preview SVG");
  assert.equal(renderer.root.findByType("code").children[0], code);
  await act(async () => toggle.props.onClick());
  await act(async () => renderer.root.findByType("img").props.onError());
  assert.equal(renderer.root.findAllByType("img").length, 0);
  assert.equal(renderer.root.findByType("code").children[0], code);
  assert.equal(renderer.root.findByProps({ role: "status" }).children[0], "Preview unavailable");
});
