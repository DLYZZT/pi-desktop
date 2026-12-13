import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { McpConnection } from "./connection";
import type { McpServerConfig } from "../../contract/mcp";
import { canonicalMcpExposure } from "../../shared/mcp-exposure";
import { mcpNamespace } from "./oauth-identity";

export function mcpExposures(config: McpServerConfig): Set<string> {
  return new Set(
    [config.exposure ?? "codemode", ...Object.values(config.toolExposure ?? {})].map(canonicalMcpExposure),
  );
}
function summary(config: McpServerConfig) {
  return config.description
    ?.replace(/[\r\n\t]+/gu, " ")
    .slice(0, 250)
    .replace(/[<>&]/gu, (ch) => ({ "<": "\\u003c", ">": "\\u003e", "&": "\\u0026" })[ch]!);
}

export function serverNamespace(connection: McpConnection) {
  const { name } = connection.snapshot;
  return { name: mcpNamespace(name), aliases: [name], description: summary(connection.config) };
}

/** Register synchronously, before a script can take its snapshot of pending namespaces. */
export function startMcpConnection(
  pi: ExtensionAPI,
  connection: McpConnection,
  installed: () => Promise<void> | undefined,
) {
  const attempt = connection.start();
  const exposures = mcpExposures(connection.config);
  if (connection.config.enabled === false || !(exposures.has("codemode") || exposures.has("deferred"))) {
    void attempt.catch(() => undefined);
    return;
  }
  const ready = new Promise<void>((resolve, reject) => {
    const closed = () => reject(new Error("MCP connection closed"));
    connection.signal.addEventListener("abort", closed, { once: true });
    const fail = () =>
      reject(new Error(connection.snapshot.state === "needs-auth" ? "MCP sign-in required" : "MCP connection failed"));
    void attempt
      .then(installed)
      .then(() => {
        if (connection.snapshot.state === "connected") resolve();
        else fail();
      }, fail)
      .finally(() => connection.signal.removeEventListener("abort", closed));
  });
  pi.registerPendingNamespace(serverNamespace(connection), ready);
}

export function catalogFailures(connections: readonly McpConnection[], name: string, input: unknown) {
  const code = (input as { code?: unknown } | null)?.code;
  if (
    name !== "codemode" ||
    typeof code !== "string" ||
    !/\b(api|searchTools|describeNamespace|describeTool|ALL_TOOLS)\b/u.test(code)
  )
    return [];
  return connections.filter(({ config, snapshot }) => {
    const exposures = mcpExposures(config);
    return (
      config.enabled !== false &&
      (exposures.has("codemode") || exposures.has("deferred")) &&
      ["failed", "needs-auth", "disconnected"].includes(snapshot.state)
    );
  });
}

export function neededMcpServers(
  connections: readonly McpConnection[],
  toolName: string,
  input: unknown,
  reachesTools?: (input: Record<string, unknown>) => "all" | readonly string[],
): McpConnection[] {
  const params = input && typeof input === "object" ? (input as { code?: unknown; server?: unknown }) : {};
  const enabled = connections.filter((connection) => connection.config.enabled !== false);
  if (["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"].includes(toolName))
    return enabled.filter(
      (connection) => typeof params.server !== "string" || params.server === connection.snapshot.name,
    );
  // The SDK handles computed calls too. Keep the text fallback only for legacy replacement tools.
  if (reachesTools) {
    let reach: "all" | readonly string[];
    try {
      reach = reachesTools(params);
    } catch {
      return enabled;
    }
    return reach === "all"
      ? enabled
      : enabled.filter((connection) => reach.some((word) => word.includes(mcpNamespace(connection.snapshot.name))));
  }
  if (toolName === "tool_search") return enabled;
  if (toolName !== "codemode" || typeof params.code !== "string") return [];
  const code = params.code;
  if (/\b(api|searchTools|describeNamespace|describeTool|ALL_TOOLS)\b|\btools\s*\[/u.test(code)) return enabled;
  return enabled.filter((connection) => code.includes(mcpNamespace(connection.snapshot.name)));
}

/** Abortable and bounded, including transports whose initialization ignores the caller's signal. */
export async function waitForMcpConnections(
  connections: readonly McpConnection[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const pending = () =>
    connections.some((connection) => ["not-started", "connecting"].includes(connection.snapshot.state));
  while (pending() && Date.now() < deadline) {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        reject(signal!.reason);
      };
      const timer = setTimeout(done, Math.min(25, Math.max(1, deadline - Date.now())));
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  signal?.throwIfAborted();
}

export function mcpAvailabilityNotice(connections: readonly McpConnection[]): string | undefined {
  const unavailable = connections.filter((connection) => connection.snapshot.state !== "connected");
  if (!unavailable.length) return;
  return (
    "MCP catalog is incomplete: " +
    unavailable
      .slice(0, 24)
      .map((connection) => `${mcpNamespace(connection.snapshot.name)} (${connection.snapshot.state})`)
      .join(", ") +
    ". An empty search is not proof that these servers have no tools. Retry after connection or sign-in completes."
  );
}

/** Only bounded configuration summaries enter the prompt. Server instructions remain namespace data. */
export function mcpServersSection(
  connections: readonly McpConnection[],
  callers: ReadonlySet<string>,
  listed: ReadonlySet<string> = new Set(),
): string | undefined {
  const lines: string[] = [
    "MCP server metadata. Discover tools before calling them; discovery never grants execution permission.",
  ];
  for (const connection of [...connections].sort((a, b) => a.snapshot.name.localeCompare(b.snapshot.name))) {
    if (connection.config.enabled === false || listed.has(mcpNamespace(connection.snapshot.name))) continue;
    const exposures = mcpExposures(connection.config);
    const modes: string[] = [];
    if (exposures.has("codemode") && callers.has("codemode")) modes.push("codemode");
    if (exposures.has("deferred") && callers.has("tool_search")) modes.push("tool_search");
    if (exposures.has("direct") && connection.snapshot.state !== "connected") modes.push("direct tools pending");
    if (!modes.length) continue;
    const description = summary(connection.config);
    const quoted = description ? " " + JSON.stringify(description) : "";
    const line = `- ${mcpNamespace(connection.snapshot.name)} (${modes.join(", ")}; ${connection.snapshot.state})${quoted}`;
    if ([...lines, line].join("\n").length > 3900) {
      lines.push("Additional configured servers can be discovered with searchTools().");
      break;
    }
    lines.push(line);
  }
  return lines.length > 1 ? lines.join("\n") : undefined;
}
