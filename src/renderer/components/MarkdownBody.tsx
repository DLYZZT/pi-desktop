import {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ImgHTMLAttributes,
  type JSX,
  type MouseEvent,
  type ReactNode,
} from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import { SyntaxHighlighter, vs, vscDarkPlus } from "@/lib/syntax-highlight";
import { useTheme } from "@/hooks/useTheme";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { resolveLocalFileHref } from "@/lib/file-links";
import { useMarkdownPlugins } from "@/lib/markdown";
import { normalizeMarkdownSource } from "@/lib/markdown-source";
import { svgPreviewUrl } from "@/lib/svg-preview";
import { shouldHighlightCode } from "@/lib/code-highlight-policy";
import {
  parseOpenFenceTail,
  resolveStreamingDefinitions,
  splitStreamingMarkdown,
  STREAMING_TAIL_PARSE_LIMIT,
} from "@/lib/streaming-markdown";
import { mermaidCacheKey, renderMermaidSvg } from "@/lib/mermaid-renderer";
import { SessionProfiler } from "./SessionProfiler";
import { useI18n } from "@/i18n";
import { scaledChatFont } from "@/lib/chat-appearance";

interface MarkdownBodyProps {
  children: string;
  className?: string;
  isStreaming?: boolean;
  cwd?: string;
  imageBasePath?: string;
  sourceSessionId?: string | null;
  onOpenFile?: (filePath: string) => void;
}

type MarkdownRenderContextValue = Pick<
  MarkdownBodyProps,
  "isStreaming" | "cwd" | "imageBasePath" | "sourceSessionId" | "onOpenFile"
>;

const MarkdownRenderContext = createContext<MarkdownRenderContextValue>({});

type MarkdownComponentProps<Tag extends keyof JSX.IntrinsicElements> = JSX.IntrinsicElements[Tag] & {
  node?: unknown;
};

function MarkdownCode({ className, children, node: _node, ...props }: MarkdownComponentProps<"code">) {
  const { isStreaming } = useContext(MarkdownRenderContext);
  const lang = className?.replace("language-", "").toLowerCase() ?? "";
  const raw = String(children);
  const isBlock = className?.includes("language-") || raw.includes("\n");
  if (isBlock) {
    if (lang === "svg") return <SvgBlock code={raw.replace(/\n$/, "")} isStreaming={isStreaming} />;
    if (lang === "mermaid") {
      return <MermaidBlock code={raw.replace(/\n$/, "")} isStreaming={isStreaming} />;
    }
    return <CodeBlock code={raw.replace(/\n$/, "")} lang={lang} isStreaming={isStreaming} />;
  }
  return (
    <code className="markdown-inline-code" {...props}>
      {children}
    </code>
  );
}

function MarkdownPre({ children }: MarkdownComponentProps<"pre">) {
  return <>{children}</>;
}

function MarkdownAnchor({ href, children, node: _node, ...props }: MarkdownComponentProps<"a">) {
  const { cwd, onOpenFile } = useContext(MarkdownRenderContext);
  const { language, t } = useI18n();
  const [menuError, setMenuError] = useState(false);
  const filePath = onOpenFile ? resolveLocalFileHref(href, cwd) : null;
  if (!filePath || !onOpenFile) {
    return (
      <a href={href} {...props}>
        {children}
      </a>
    );
  }

  // Absolute links (attachments, agent-printed paths) reveal in Explorer;
  // relative repo links still open in the in-app viewer.
  const hrefText = typeof href === "string" ? href : "";
  const revealInFolder = /^file:/i.test(hrefText) || /^[a-zA-Z]:[\\/]/.test(hrefText) || hrefText.startsWith("/");

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.currentTarget.getAttribute("target");
    if (target && target !== "_self") return;
    event.preventDefault();
    if (revealInFolder && window.piBridge?.showItemInFolder) {
      void window.piBridge.showItemInFolder(filePath);
      return;
    }
    onOpenFile(filePath);
  };

  const handleContextMenu = (event: MouseEvent<HTMLAnchorElement>) => {
    // Chromium (Electron 43) does not reliably report file: links in the
    // native context-menu event, so we show the rich file menu ourselves.
    if (event.defaultPrevented) return;
    event.preventDefault();
    const request = window.piBridge.showFileContextMenu({
      href: filePath,
      cwd,
      source: "rendered-agent-text",
      language,
    });
    void request.then((result) => setMenuError(!result.shown)).catch(() => setMenuError(true));
  };

  return (
    <>
      <a href={href} {...props} onClick={handleClick} onContextMenu={handleContextMenu}>
        {children}
      </a>
      {menuError && (
        <span role="status" style={{ marginLeft: 4, color: "var(--danger)", fontSize: "0.85em" }}>
          {t("fileContextMenuUnavailable", "The file menu could not be opened.")}
        </span>
      )}
    </>
  );
}

function MarkdownImg({ src, alt, node: _node, ...props }: MarkdownComponentProps<"img">) {
  const { cwd, imageBasePath, sourceSessionId } = useContext(MarkdownRenderContext);
  return (
    <MarkdownImage
      src={src}
      alt={alt}
      cwd={cwd}
      relativeBase={imageBasePath ?? cwd}
      sourceSessionId={sourceSessionId}
      {...props}
    />
  );
}

function MarkdownTable({ children }: MarkdownComponentProps<"table">) {
  return (
    <div className="markdown-table-wrap">
      <table>{children}</table>
    </div>
  );
}

const markdownComponents: Components = {
  code: MarkdownCode,
  pre: MarkdownPre,
  a: MarkdownAnchor,
  img: MarkdownImg,
  table: MarkdownTable,
};

// react-markdown 10 strips non-web protocols from href/src via defaultUrlTransform
// (file: becomes ""). Local file links are this app's core feature, so allow file:.
type UrlTransform = (url: string, key: string, node: unknown) => string;
const fileAwareUrlTransform: UrlTransform = (url, key, node) => {
  if (/^file:/i.test(url)) return url;
  return (defaultUrlTransform as UrlTransform)(url, key, node);
};

/** `definitions` carries link definitions from other streaming blocks; it renders nothing itself. */
const MarkdownDocument = memo(function MarkdownDocument({
  source,
  definitions = "",
}: {
  source: string;
  definitions?: string;
}) {
  const normalizedMarkdown = useMemo(() => normalizeMarkdownSource(source + definitions), [source, definitions]);
  const { remarkPlugins, rehypePlugins } = useMarkdownPlugins(normalizedMarkdown);
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      urlTransform={fileAwareUrlTransform}
      components={markdownComponents}
    >
      {normalizedMarkdown}
    </ReactMarkdown>
  );
});

/** The unfinished last block: re-rendered on every streaming update, so it stays bounded. */
const StreamingTailBlock = memo(function StreamingTailBlock({
  source,
  definitions,
}: {
  source: string;
  definitions: string;
}) {
  const openFence = useMemo(() => parseOpenFenceTail(source), [source]);
  if (openFence) {
    return openFence.lang === "mermaid" ? (
      <MermaidBlock code={openFence.code} isStreaming />
    ) : (
      <CodeBlock code={openFence.code} lang={openFence.lang} isStreaming />
    );
  }
  if (source.trim() === "") return null;
  if (source.length > STREAMING_TAIL_PARSE_LIMIT) {
    return (
      <div data-streaming-preview style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        {source}
      </div>
    );
  }
  return <MarkdownDocument source={source} definitions={definitions} />;
});

export const MarkdownBody = memo(function MarkdownBody({
  children,
  className,
  isStreaming,
  cwd,
  imageBasePath,
  sourceSessionId,
  onOpenFile,
}: MarkdownBodyProps) {
  // While content grows, finished blocks keep their rendered output and only the
  // unfinished tail is parsed again; settlement renders the original source in full.
  const streamingBlocks = useMemo(
    () => (isStreaming ? splitStreamingMarkdown(children) : null),
    [children, isStreaming],
  );
  const blockDefinitions = useMemo(
    () => (streamingBlocks ? resolveStreamingDefinitions(streamingBlocks) : null),
    [streamingBlocks],
  );
  const renderContext = useMemo(
    () => ({ isStreaming, cwd, imageBasePath, sourceSessionId, onOpenFile }),
    [cwd, imageBasePath, isStreaming, onOpenFile, sourceSessionId],
  );
  // Finished blocks are final, so their code can be highlighted before the message settles.
  const finishedBlockContext = useMemo(
    () => ({ isStreaming: false, cwd, imageBasePath, sourceSessionId, onOpenFile }),
    [cwd, imageBasePath, onOpenFile, sourceSessionId],
  );

  return (
    <SessionProfiler id="MarkdownBody">
      <div className={["markdown-body", className].filter(Boolean).join(" ")}>
        {streamingBlocks ? (
          <>
            <MarkdownRenderContext.Provider value={finishedBlockContext}>
              {streamingBlocks.slice(0, -1).map((block, index) => (
                <MarkdownDocument key={index} source={block} definitions={blockDefinitions?.[index]} />
              ))}
            </MarkdownRenderContext.Provider>
            <MarkdownRenderContext.Provider value={renderContext}>
              <StreamingTailBlock
                key={streamingBlocks.length - 1}
                source={streamingBlocks[streamingBlocks.length - 1]}
                definitions={blockDefinitions?.[streamingBlocks.length - 1] ?? ""}
              />
            </MarkdownRenderContext.Provider>
          </>
        ) : (
          <MarkdownRenderContext.Provider value={renderContext}>
            <MarkdownDocument source={children} />
          </MarkdownRenderContext.Provider>
        )}
      </div>
    </SessionProfiler>
  );
});

export function getMarkdownComponentIdentityForTest(): Components {
  return markdownComponents;
}

function MarkdownImage({
  src,
  alt,
  cwd,
  relativeBase,
  sourceSessionId,
  ...props
}: ImgHTMLAttributes<HTMLImageElement> & {
  cwd?: string;
  relativeBase?: string;
  sourceSessionId?: string | null;
}) {
  const localPath = useMemo(
    () => resolveLocalFileHref(typeof src === "string" ? src : undefined, cwd, relativeBase),
    [cwd, relativeBase, src],
  );
  const [previewSrc, setPreviewSrc] = useState<string | null>(localPath ? null : typeof src === "string" ? src : null);
  const [failed, setFailed] = useState(false);
  const { t } = useI18n();

  useEffect(() => {
    if (!localPath) {
      setPreviewSrc(typeof src === "string" ? src : null);
      setFailed(false);
      return;
    }

    let disposed = false;
    let revoke: (() => void) | null = null;
    setPreviewSrc(null);
    setFailed(false);

    void import("@/lib/file-blob")
      .then(({ fileToObjectUrl }) => fileToObjectUrl(localPath, sourceSessionId))
      .then((result) => {
        if (disposed) {
          result.revoke();
          return;
        }
        revoke = result.revoke;
        setPreviewSrc(result.url);
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });

    return () => {
      disposed = true;
      revoke?.();
    };
  }, [localPath, sourceSessionId, src]);

  if (failed) {
    return (
      <span className="markdown-image-error" title={localPath ?? undefined}>
        {alt || "Image failed to load"}
      </span>
    );
  }

  if (!previewSrc) {
    return <span className="markdown-image-loading" aria-label={alt || t("replyImageLoading", "Loading image…")} />;
  }

  return <img src={previewSrc} alt={alt ?? ""} loading="lazy" referrerPolicy="no-referrer" {...props} />;
}

function SvgBlock({ code, isStreaming }: { code: string; isStreaming?: boolean }) {
  const { t } = useI18n();
  const [source, setSource] = useState(false);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const url = useMemo(() => (isStreaming ? null : svgPreviewUrl(code)), [isStreaming, code]);
  if (isStreaming) return <CodeBlock code={code} lang="svg" isStreaming />;
  if (!url || failedUrl === url) {
    return (
      <CodeBlock
        code={code}
        lang="svg"
        headerAction={
          <span className="svg-preview-unavailable" role="status">
            {t("chatSvgUnavailable", "Preview unavailable")}
          </span>
        }
      />
    );
  }
  const toggle = (
    <button
      type="button"
      className="markdown-code-action"
      aria-label={source ? t("chatSvgShowPreview", "Preview SVG") : t("chatSvgShowSource", "Show SVG source")}
      onClick={() => setSource((value) => !value)}
    >
      {source ? t("chatMermaidPreview", "Preview") : t("chatMermaidSource", "Source")}
    </button>
  );
  const preview = source ? undefined : (
    <div className="svg-preview">
      <img
        src={url}
        alt={t("chatSvgDiagram", "SVG diagram")}
        loading="lazy"
        draggable={false}
        referrerPolicy="no-referrer"
        onError={() => setFailedUrl(url)}
      />
    </div>
  );
  return <CodeBlock code={code} lang="svg" headerAction={toggle} preview={preview} />;
}

function MermaidBlock({ code, isStreaming }: { code: string; isStreaming?: boolean }) {
  const { isDark } = useTheme();
  const [showPreview, setShowPreview] = useState(true);
  const { t } = useI18n();
  const [svg, setSvg] = useState<string | null>(null);
  const [renderedKey, setRenderedKey] = useState("");
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const currentKey = mermaidCacheKey(code, isDark);

  useEffect(() => {
    if (!showPreview || isStreaming) return;

    let cancelled = false;
    setFailedKey(null);

    const render = async () => {
      const rendered = await renderMermaidSvg(code, isDark);
      if (!cancelled) {
        setSvg(rendered);
        setRenderedKey(currentKey);
      }
    };

    render().catch(() => {
      if (!cancelled) setFailedKey(currentKey);
    });

    return () => {
      cancelled = true;
    };
  }, [code, currentKey, isDark, isStreaming, showPreview]);

  const previewButton = (
    <button
      onClick={() => setShowPreview((v) => !v)}
      disabled={isStreaming}
      title={
        isStreaming
          ? t("chatMermaidPreviewAfterStreaming", "Preview available after streaming")
          : showPreview
            ? t("chatMermaidShowSource", "Show Mermaid source")
            : t("chatMermaidShowPreview", "Preview Mermaid diagram")
      }
      className={["markdown-code-action", showPreview ? "is-active" : ""].filter(Boolean).join(" ")}
    >
      {showPreview ? t("chatMermaidSource", "Source") : t("chatMermaidPreview", "Preview")}
    </button>
  );

  if (!showPreview || isStreaming) {
    return <CodeBlock code={code} lang="mermaid" headerAction={previewButton} isStreaming={isStreaming} />;
  }

  const body =
    failedKey === currentKey ? (
      <div className="mermaid-block mermaid-block-error">{t("chatMermaidInvalid", "Invalid Mermaid diagram")}</div>
    ) : !svg || renderedKey !== currentKey ? (
      <div
        className="mermaid-block mermaid-block-loading"
        aria-label={t("chatMermaidRendering", "Rendering Mermaid diagram")}
      />
    ) : (
      <div className="mermaid-block" dangerouslySetInnerHTML={{ __html: svg }} />
    );

  return (
    <div className="markdown-code-block">
      <div className="markdown-code-header">
        <span className="markdown-code-lang">mermaid</span>
        {previewButton}
      </div>
      {body}
    </div>
  );
}

const CodeBlock = memo(function CodeBlock({
  code,
  lang,
  headerAction,
  preview,
  isStreaming,
}: {
  code: string;
  lang: string;
  headerAction?: ReactNode;
  preview?: ReactNode;
  isStreaming?: boolean;
}) {
  const { isDark } = useTheme();
  const { label: copyLabel, copy } = useCopyFeedback();

  return (
    <div className="markdown-code-block">
      <div className="markdown-code-header">
        <span className="markdown-code-lang">{lang || "text"}</span>
        <div className="markdown-code-actions">
          {headerAction}
          <button onClick={() => void copy(code)} className="markdown-code-action">
            <span aria-live="polite">{copyLabel}</span>
          </button>
        </div>
      </div>
      {preview ??
        (!isStreaming && shouldHighlightCode(code) ? (
          <SyntaxHighlighter
            language={lang || "text"}
            style={isDark ? vscDarkPlus : vs}
            showLineNumbers
            lineNumberStyle={{ color: "var(--text-dim)", fontStyle: "normal" }}
            customStyle={{
              margin: 0,
              padding: "11px 13px",
              fontSize: scaledChatFont(12.5),
              lineHeight: 1.62,
              borderRadius: 0,
              background: "color-mix(in srgb, var(--bg) 92%, var(--bg-panel))",
            }}
            codeTagProps={{ style: { fontFamily: "var(--font-mono)" } }}
          >
            {code}
          </SyntaxHighlighter>
        ) : (
          <pre
            style={{
              margin: 0,
              padding: "11px 13px",
              fontSize: scaledChatFont(12.5),
              lineHeight: 1.62,
              overflow: "auto",
              whiteSpace: "pre",
              fontFamily: "var(--font-mono)",
              background: "color-mix(in srgb, var(--bg) 92%, var(--bg-panel))",
            }}
          >
            <code>{code}</code>
          </pre>
        ))}
    </div>
  );
});
