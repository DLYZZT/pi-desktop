import { pathToFileURL } from "node:url";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  McpClient,
  McpInitializeRejectedError,
  McpTimeoutError,
  STATELESS_PROTOCOL_VERSION,
  type McpProtocolMode,
  StreamableHttpTransport,
  McpAuthRequiredError,
  type McpTransport,
  type Tool,
  type McpFetch,
} from "@earendil-works/pi-mcp";
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import type { McpInstanceSnapshot, McpServerConfig } from "../../contract/mcp";
import { toolchainRuntime, type ToolchainRuntime } from "../toolchain-runtime";
import { readPiRuntimeVersion } from "../runtime-version";
import { safeChannelError } from "../channels/redaction";
import { ContainedMcpStdioTransport } from "./stdio-transport";
import { McpOAuthStore } from "./oauth-store";
import { validateMcpConfig } from "./config-store";
import { mcpAuthConfiguration } from "./oauth-identity";
import { mcpAuthenticationMode } from "../../shared/mcp-auth-mode";

export async function resolveMcpValue(
  value: string,
  cwd: string,
  trusted: boolean,
  runtime: ToolchainRuntime = toolchainRuntime,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  if (value.startsWith("!")) {
    const { stdout } = await runtime.exec("shell.bash", ["-c", value.slice(1)], {
      cwd,
      trusted,
      intent: "managed-process",
      timeout: 15000,
      maxBuffer: 32768,
      signal,
    });
    return stdout.trim();
  }
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (_match, name: string) => {
    if (process.env[name] === undefined) throw new Error(`MCP environment variable ${name} is not set`);
    return process.env[name]!;
  });
}
export async function resolveMcpMap(
  values: Record<string, string> | undefined,
  cwd: string,
  trusted: boolean,
  runtime?: ToolchainRuntime,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const entries = await Promise.all(
    Object.entries(values ?? {}).map(
      async ([key, value]) => [key, await resolveMcpValue(value, cwd, trusted, runtime, signal)] as const,
    ),
  );
  return Object.fromEntries(entries);
}

export interface McpConnectionOptions {
  snapshot: McpInstanceSnapshot;
  config: McpServerConfig;
  trusted: boolean;
  credentials?: McpOAuthStore;
  runtime?: ToolchainRuntime;
  fetch?: McpFetch;
  providerToken?: (provider: string) => Promise<string | undefined>;
  createTransport?: (config: McpServerConfig, cwd: string, signal: AbortSignal) => McpTransport | Promise<McpTransport>;
  changed: (connection: McpConnection) => void;
}

/** One generation of one server in one session. Closing never replays a failed tool request. */
export class McpConnection {
  private currentClient: McpClient;
  private watching?: Promise<void>;
  private catalogRevision = 0;
  get client(): McpClient {
    return this.currentClient;
  }
  readonly config: McpServerConfig;
  readonly snapshot: McpInstanceSnapshot;
  tools: Tool[] = [];
  private closed = false;
  private closing?: Promise<void>;
  private connecting?: Promise<void>;
  private transport?: McpTransport;
  private auth?: ReturnType<McpOAuthStore["authProvider"]>;
  private readonly controller = new AbortController();
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  constructor(private readonly options: McpConnectionOptions) {
    validateMcpConfig(options.snapshot.name, options.config, options.snapshot.scope);
    this.config = structuredClone(options.config);
    this.snapshot = { ...options.snapshot };
    this.currentClient = this.createClient(this.config.protocol ?? "auto");
  }
  private createClient(protocol: McpProtocolMode, restarting = false): McpClient {
    const client = new McpClient({
      protocol,
      ...(restarting && { connectTimeoutMs: Math.min(10000, (this.config.timeout ?? 60) * 1000) }),
      name: "pi-desktop",
      version: readPiRuntimeVersion(),
      requestTimeoutMs: (this.config.timeout ?? 60) * 1000,
      capabilities: { roots: { listChanged: false } },
      roots: () => [{ uri: pathToFileURL(this.snapshot.cwd).href }],
    });
    client.onClose(() => {
      if (!this.closed && this.currentClient === client && this.snapshot.state === "connected")
        this.state("disconnected");
    });
    client.onNotification("notifications/tools/list_changed", () => {
      if (this.currentClient !== client) return;
      void this.refreshTools().catch((error) => this.state("failed", error));
    });
    return client;
  }
  start(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return (this.connecting ??= this.connect());
  }
  private async connect(): Promise<void> {
    if (this.config.enabled === false) {
      this.state("disabled");
      return;
    }
    this.state("connecting");
    try {
      const createTransport = await this.prepareTransport();
      const connect = async () => {
        this.controller.signal.throwIfAborted();
        this.transport = await createTransport();
        this.controller.signal.throwIfAborted();
        await this.client.connect(this.transport);
      };
      try {
        await connect();
      } catch (error) {
        if (
          this.closed ||
          this.config.url ||
          this.config.protocol === STATELESS_PROTOCOL_VERSION ||
          !(error instanceof McpInitializeRejectedError) ||
          error.discoverError instanceof McpTimeoutError
        )
          throw error;
        await this.transport?.close();
        this.controller.signal.throwIfAborted();
        this.currentClient = this.createClient(STATELESS_PROTOCOL_VERSION, true);
        await connect();
      }
      this.controller.signal.throwIfAborted();
      await this.refreshTools();
      this.controller.signal.throwIfAborted();
      if (this.client.connectionState !== "connected") throw new Error("MCP connection closed during discovery");
      this.state("connected");
      if (
        this.client.protocolVersion === STATELESS_PROTOCOL_VERSION &&
        this.client.serverCapabilities?.tools?.listChanged
      ) {
        this.watching = this.watchToolChanges(this.client);
      }
    } catch (error) {
      if (!this.closed && process.platform === "win32" && this.config.command && /\s/u.test(this.config.command)) {
        const hint = "Keep the full executable path in command. Put each argument in the args array.";
        this.snapshot.diagnostics = [...(this.snapshot.diagnostics ?? []), hint].slice(-8);
      }
      if (!this.closed)
        this.state(
          error instanceof McpOAuthAuthorizationRequiredError || error instanceof McpAuthRequiredError
            ? "needs-auth"
            : "failed",
          error,
        );
      await this.client.close().catch(() => undefined);
      await this.transport?.close().catch(() => undefined);
      if (!this.closed) throw error;
    }
  }
  private async prepareTransport(): Promise<() => McpTransport | Promise<McpTransport>> {
    const cwd = this.snapshot.cwd;
    const factory = this.options.createTransport;
    if (factory) return () => factory(this.config, cwd, this.controller.signal);
    const url = this.config.url;
    if (url) {
      const headers = await resolveMcpMap(
        this.config.headers,
        cwd,
        this.options.trusted,
        this.options.runtime,
        this.controller.signal,
      );
      this.controller.signal.throwIfAborted();
      const oauth = { ...this.config.oauth };
      if (oauth.clientSecret)
        oauth.clientSecret = await resolveMcpValue(
          oauth.clientSecret,
          cwd,
          this.options.trusted,
          this.options.runtime,
          this.controller.signal,
        );
      this.controller.signal.throwIfAborted();
      if (this.config.auth) {
        const provider = this.config.auth.provider;
        const pending = new Set<Promise<string | undefined>>();
        let lastToken: string | undefined;
        this.auth = {
          token: async () => {
            // A DELETE during close can reuse the last token; it must not start a new refresh.
            if (this.closed) return lastToken;
            const operation = Promise.resolve().then(() => {
              this.controller.signal.throwIfAborted();
              return this.options.providerToken?.(provider);
            });
            pending.add(operation);
            let token: string | undefined;
            try {
              token = await operation;
            } finally {
              pending.delete(operation);
            }
            if (!token) {
              const error = new McpOAuthAuthorizationRequiredError();
              error.message = "Sign in to " + provider + " through model settings";
              throw error;
            }
            lastToken = token;
            return token;
          },
          settled: async () => {
            while (pending.size) await Promise.allSettled([...pending]);
          },
        };
      } else if (mcpAuthenticationMode(this.config) === "oauth") {
        this.auth = (this.options.credentials ?? new McpOAuthStore()).authProvider(
          this.snapshot.name,
          url,
          oauth,
          this.options.fetch,
          mcpAuthConfiguration(this.config),
          () => !this.closed && !this.snapshot.pendingApply,
          this.controller.signal,
        );
      }
      const auth = this.auth;
      if (auth) {
        this.auth = {
          ...auth,
          token: async () => {
            try {
              return await auth.token();
            } catch (error) {
              this.authenticationRequired(error);
              throw error;
            }
          },
          onUnauthorized: async (context) => {
            try {
              if (auth.onUnauthorized) return await auth.onUnauthorized(context);
              const token = await auth.token();
              if (token && token !== context.token) return;
              throw new McpOAuthAuthorizationRequiredError();
            } catch (error) {
              this.authenticationRequired(error);
              throw error;
            }
          },
        };
      }
      return () =>
        new StreamableHttpTransport({
          url,
          headers,
          authProvider: this.auth,
          fetch: this.options.fetch,
        });
    }
    const env = await resolveMcpMap(
      this.config.env,
      cwd,
      this.options.trusted,
      this.options.runtime,
      this.controller.signal,
    );
    return () =>
      new ContainedMcpStdioTransport({
        config: this.config,
        cwd: this.config.cwd ? path.resolve(cwd, this.config.cwd) : cwd,
        trusted: this.options.trusted,
        runtime: this.options.runtime,
        env,
        onStderr: (text) => {
          this.snapshot.diagnostics = [...(this.snapshot.diagnostics ?? []), text].slice(-8);
          this.options.changed(this);
        },
      });
  }
  private async watchToolChanges(client: McpClient): Promise<void> {
    const signal = this.controller.signal;
    const retryDelays = [1000, 5000, 30000];
    let failures = 0;
    while (!signal.aborted && client.connectionState === "connected") {
      const started = Date.now();
      try {
        const subscription = await client.listen({ toolsListChanged: true }, { signal });
        if (!subscription.notifications.toolsListChanged) {
          subscription.close();
          return;
        }
        // Reconcile changes between the initial list (or a dropped stream) and acknowledgement.
        void this.refreshTools().catch((error) => this.state("failed", error));
        await subscription.closed;
      } catch {
        // The server may close an individual listen stream while the connection stays usable.
      }
      if (signal.aborted || client.connectionState !== "connected") return;
      if (Date.now() - started > 30000) failures = 0;
      const wait = retryDelays[failures++];
      if (wait === undefined) return;
      await delay(wait, undefined, { signal }).catch(() => undefined);
    }
  }
  authenticationRequired(error: unknown): void {
    if (!this.closed && (error instanceof McpOAuthAuthorizationRequiredError || error instanceof McpAuthRequiredError))
      this.state("needs-auth", error);
  }
  async refreshTools(): Promise<void> {
    if (this.closed) return;
    const revision = ++this.catalogRevision;
    const tools = this.client.serverCapabilities?.tools
      ? await this.client.listTools({ signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(30000)]) })
      : [];
    if (this.closed || revision !== this.catalogRevision) return;
    if (
      tools.length > 5000 ||
      new Set(tools.map((tool) => tool.name)).size !== tools.length ||
      tools.some((tool) => tool.name.length > 512 || JSON.stringify(tool.inputSchema).length > 65536)
    )
      throw new Error("MCP tool catalog exceeds the read budget");
    this.tools = tools;
    this.snapshot.toolCount = tools.length;
    this.options.changed(this);
  }
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.closed = true;
      this.controller.abort();
      const errors: unknown[] = [];
      const attempt = async (action: () => Promise<unknown> | undefined) => {
        try {
          await action();
        } catch (error) {
          errors.push(error);
        }
      };
      await attempt(() => this.client.close());
      await attempt(() => this.transport?.close());
      // connect() owns cleanup of a transport returned after cancellation. Do not report closed before it settles.
      await this.connecting?.catch(() => undefined);
      await attempt(() => this.transport?.close());
      await this.watching;
      await attempt(() => this.auth?.settled());
      this.tools = [];
      this.state("disconnected");
      if (errors.length) throw new AggregateError(errors, "MCP connection cleanup failed");
    })());
  }
  private state(state: McpInstanceSnapshot["state"], error?: unknown): void {
    if (this.closed && state !== "disconnected") return;
    this.snapshot.state = state;
    this.snapshot.observedAt = Date.now();
    if (error) this.snapshot.error = safeChannelError(error);
    else delete this.snapshot.error;
    this.options.changed(this);
  }
}
