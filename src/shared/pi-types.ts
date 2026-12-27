import type {
  AgentSession,
  AgentSessionEvent,
  SessionManager,
  SettingsManager,
  SlashCommandInfo,
  ToolInfo as SdkToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionUiConfirmLocalization } from "./types";

export interface ContextUsage {
  percent: number | null;
  contextWindow: number;
  tokens: number | null;
}

export interface ModelLike {
  input?: readonly string[];
  baseUrl?: string;
  id: string;
  provider: string;
  api?: string;
}

export interface ToolInfo {
  name: string;
  description: string;
  exposure?: SdkToolInfo["exposure"];
  namespace?: SdkToolInfo["namespace"];
  annotations?: SdkToolInfo["annotations"];
  active?: boolean;
  callable?: boolean;
  executionAllowed?: boolean;
  available?: boolean;
}

export interface NavigateTreeResult {
  editorText?: string;
  cancelled: boolean;
  aborted?: boolean;
}

export interface SessionStatsInfo {
  sessionFile?: string;
  sessionId: string;
  sessionName?: string;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost: number;
  modelUsage?: Array<{ provider: string; model: string; tokens: number; cost: number }>;
  contextUsage?: ContextUsage;
}

interface PromptTemplateLike {
  name: string;
  description?: string;
  sourceInfo: SlashCommandInfo["sourceInfo"];
}

interface SkillLike {
  name: string;
  description?: string;
  sourceInfo: SlashCommandInfo["sourceInfo"];
}

interface ResourceLoaderLike {
  getExtensions?(): { errors: { path: string; error: string }[]; warnings?: { path: string; warning: string }[] };
  getSkills(): { skills: SkillLike[] };
}

interface ExtensionRunnerLike {
  getRegisteredCommands(): Array<{
    invocationName: string;
    description?: string;
    sourceInfo: SlashCommandInfo["sourceInfo"];
  }>;
  setUIContext?(uiContext?: unknown, mode?: "tui" | "rpc" | "json" | "print"): void;
}

type DialogOptionsLike = {
  blockedKind?: import("./types").DialogBlockedKind;
  signal?: AbortSignal;
  timeout?: number;
};

type WidgetOptionsLike = {
  placement?: "aboveEditor" | "belowEditor";
};

export interface ExtensionUiContextLike {
  select(title: string, options: string[], opts?: DialogOptionsLike): Promise<string | undefined>;
  confirm(title: string, message: string, opts?: DialogOptionsLike): Promise<boolean>;
  confirmLocalized?(
    title: string,
    message: string,
    localization: ExtensionUiConfirmLocalization,
    opts?: DialogOptionsLike,
  ): Promise<boolean>;
  input(title: string, placeholder?: string, opts?: DialogOptionsLike): Promise<string | undefined>;
  editor(title: string, prefill?: string, opts?: DialogOptionsLike): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  onTerminalInput(): () => void;
  setStatus(key: string, text: string | undefined): void;
  setWorkingMessage(message?: string): void;
  setWorkingVisible(visible: boolean): void;
  setWorkingIndicator(options?: { frames?: string[]; intervalMs?: number }): void;
  setHiddenThinkingLabel(label?: string): void;
  setWidget(
    key: string,
    content: string[] | ((...args: never[]) => unknown) | undefined,
    options?: WidgetOptionsLike,
  ): void;
  setFooter(factory: unknown): void;
  setHeader(factory: unknown): void;
  setTitle(title: string): void;
  custom<T = unknown>(...args: unknown[]): Promise<T>;
  pasteToEditor(text: string): void;
  setEditorText(text: string): void;
  getEditorText(): string;
  addAutocompleteProvider(): void;
  setEditorComponent(): void;
  getEditorComponent(): undefined;
  readonly theme: unknown;
  getAllThemes(): unknown[];
  getTheme(name: string): undefined;
  setTheme(theme: unknown): { success: boolean; error?: string };
  getToolsExpanded(): boolean;
  setToolsExpanded(expanded: boolean): void;
}

export interface AgentSessionLike {
  readonly sessionId: string;
  readonly sessionFile: string | undefined;
  readonly isStreaming: boolean;
  readonly isCompacting: boolean;
  readonly autoCompactionEnabled: boolean;
  readonly autoRetryEnabled: boolean;
  readonly model: ModelLike | undefined;
  readonly sessionName: string | undefined;
  readonly systemPrompt?: string;
  readonly modelRuntime: {
    getAvailableSnapshot?: import("@earendil-works/pi-coding-agent").ModelRuntime["getAvailableSnapshot"];
    getModel: (provider: string, modelId: string) => ModelLike | undefined;
    refresh?: (options: { allowNetwork: boolean }) => Promise<unknown>;
    getError?: () => string | undefined;
  };
  readonly sessionManager: SessionManager;
  readonly settingsManager: SettingsManager;
  readonly agent: { state?: { readonly systemPrompt?: string; thinkingLevel?: string; messages?: unknown[] } };
  readonly extensionRunner: ExtensionRunnerLike;
  readonly promptTemplates: readonly PromptTemplateLike[];
  readonly resourceLoader: ResourceLoaderLike;

  readonly bindExtensions?: unknown;
  reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void>;
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
  prompt(
    text: string,
    options?: {
      images?: Array<{ type: "image"; data: string; mimeType: string }>;
      expandPromptTemplates?: boolean;
      streamingBehavior?: "steer" | "followUp";
      source?: "interactive" | "rpc";
      preflightResult?: (result: "started" | "queued" | "handled") => void;
    },
  ): Promise<void>;
  sendCustomMessage(
    message: {
      customType: string;
      content: string | Array<{ type: "text"; text: string }>;
      display: boolean;
      details?: unknown;
    },
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): Promise<void>;
  dispose?: () => void;
  abort(): Promise<void>;
  waitForIdle(): Promise<void>;
  setModel(model: ModelLike): Promise<void>;
  navigateTree(targetId: string, options?: { summarize?: boolean }): Promise<NavigateTreeResult>;
  setThinkingLevel(level: string): void;
  compact(customInstructions?: string): Promise<unknown>;
  setSessionName(name: string): void;
  getSessionStats(): Omit<SessionStatsInfo, "sessionName">;
  getLastAssistantText(): string | undefined;
  setAutoCompactionEnabled(enabled: boolean): void;
  setAutoRetryEnabled(enabled: boolean): void;
  setCacheWarmingMode(mode: "off" | "streaming" | "idle"): void;
  steer: AgentSession["steer"];
  followUp: AgentSession["followUp"];
  readonly pendingMessageCount: number;
  getSteeringMessages(): readonly string[];
  getFollowUpMessages(): readonly string[];
  clearQueue(): { steering: string[]; followUp: string[] };
  getAllTools(): ToolInfo[];
  getToolDefinition?: AgentSession["getToolDefinition"];
  getCallableToolNames?: AgentSession["getCallableToolNames"];
  getActiveToolNames(): string[];
  setActiveToolsByName(names: string[]): void;
  abortCompaction(): void;
  getContextUsage(): ContextUsage | undefined;
}
