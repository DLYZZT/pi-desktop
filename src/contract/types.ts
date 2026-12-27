/** Shared domain types used by the IPC contract. */

import type {
  AgentMessage,
  DeferredContentRef,
  ExtensionStatusItem,
  ExtensionWidgetItem,
  ImageContent,
  SessionTreeNode,
  TextContent,
  ThinkingContent,
  ToolCallContent,
} from "../shared/types";
import type { SessionStatsInfo } from "../shared/pi-types";

export interface SessionInfo {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
  firstMessageImageCount?: number;
  parentSessionId?: string;
  projectRoot?: string;
  worktreeBranch?: string;
}

export interface SessionDetail {
  sessionId: string;
  /** Desktop-owned selection, available without starting a writable Agent session. */
  toolNames?: string[];
  filePath: string;
  info: SessionInfo | null;
  /** The saved cwd when the directory is currently unavailable. History remains readable. */
  unavailableWorkingDirectory?: string;
  tree: SessionTreeNode[];
  leafId: string | null;
  context: PagedContextInfo;
  /** Full-session totals, independent of the requested display page. */
  stats?: SessionStatsInfo;
  agentState?: {
    running: boolean;
    state?: SessionRuntimeState;
  };
}

export interface ContextInfo {
  messages: AgentMessage[];
  entryIds: string[];
  thinkingLevel: string;
  model: { provider: string; modelId: string } | null;
  selectedModel?: { provider: string; modelId: string };
}

export interface HistoryWindow {
  maxTurns?: number;
  maxBytes?: number;
}

export interface PagedContextInfo extends ContextInfo {
  totalMessages: number;
  loadedMessages: number;
  truncatedBefore: boolean;
  previousCursor?: string;
  historyRevision: string;
}

export interface EntryContentResult {
  content: TextContent | ImageContent | ThinkingContent | ToolCallContent;
  deferredContent: DeferredContentRef;
}

export interface EntryDetailsResult {
  details: unknown;
  deferredContent: DeferredContentRef;
}

export type BashOutputPage =
  | { status: "ready"; text: string; offset: number; totalBytes: number; nextOffset?: number }
  | { status: "missing" | "untrusted" | "unavailable" };

export interface SessionRetryInfo {
  failedMessageTimestamp?: number;
  attempt: number;
  maxAttempts: number;
  errorMessage?: string;
  modelSwitch?: { from: string; to: string };
}

export type ModelKind = "chat" | "classifier" | "image";
export interface RadiusBilling {
  provider: string;
  modelId: string;
  pool: "plan" | "payg";
}
export interface SessionRuntimeState {
  billing?: RadiusBilling | null;
  retryInfo?: SessionRetryInfo | null;
  pendingDialogs?: import("../shared/types").ExtensionDialogRequest[];
  pendingEditorEdit?: import("../shared/extension-editor").PendingEditorEdit;
  model?: { provider: string; id: string };
  agentSettled?: { aborted: boolean };
  modelSelectionNotice?: ModelSelectionNotice;
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isCompacting?: boolean;
  extensionStatuses?: ExtensionStatusItem[];
  extensionWidgets?: ExtensionWidgetItem[];
  queuedMessages?: { steering?: string[]; followUp?: string[] } | null;
  [key: string]: unknown;
}

export interface WorktreeInfo {
  path: string;
  branch?: string | null;
  isMain?: boolean;
}

export interface DirEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  isDir: boolean;
  size: number;
  mtime: number;
}

export interface FileContent {
  content: string;
  language?: string;
  size?: number;
  truncated?: boolean;
  encoding?: string;
  [key: string]: unknown;
}

export interface FileMeta {
  size: number;
  mtime: number;
  language?: string;
  kind?: string;
  mime?: string;
  [key: string]: unknown;
}

export interface FuzzyMatch {
  path: string;
  score: number;
  [key: string]: unknown;
}

export interface ModelInfo {
  label?: string;
  rank?: number;
  virtual?: boolean;
  id: string;
  name: string;
  provider: string;
}

export interface ModelCatalogWarning {
  provider: string;
  code:
    "PROVIDER_CONFIG_INVALID" | "PROVIDER_REFRESH_FAILED" | "PROVIDER_AVAILABILITY_FAILED" | "MODEL_REFRESH_TIMEOUT";
  message: string;
}

export interface ModelCatalogStatus {
  source: "network" | "cache" | "offline";
  refreshed: boolean;
  aborted: boolean;
  warnings: ModelCatalogWarning[];
}

export type ModelImageInput = "image" | "text" | "routed";

export interface ModelsListResult {
  defaultSource?: "saved" | "scope" | "recommendation" | "builtin";
  selectionNotice?: ModelSelectionNotice;
  retiredRadiusDefault?: boolean;
  radiusReplacementAvailable?: boolean;
  imageInputs?: Record<string, ModelImageInput>;
  models: ModelInfo[];
  defaultModel: { provider: string; modelId: string } | null;
  thinkingLevels: Record<string, string[]>;
  thinkingLevelMaps: Record<string, Record<string, string | null>>;
  nameMap: Record<string, string>;
  catalog: ModelCatalogStatus;
}

export interface ModelPreferencesResult {
  /** Exact IDs matched by each CLI alias, case variant or glob, without rewriting shared settings. */
  enabledMatches?: Record<string, string[]>;
  unavailableRefs?: string[];
  unavailableProviders?: string[];
  unavailableDefault?: { provider: string; modelId: string; scope: "global" | "project"; version: string };
  retiredRadiusDefault?: { scope: "global" | "project"; version: string };
  models: ModelInfo[];
  /** null means every available model is enabled, including models added later. */
  enabledModels: string[] | null;
}

export interface DiscoveredModel {
  id: string;
  name?: string;
}

export type ModelDiscoveryResult =
  { ok: true; models: DiscoveredModel[]; baseUrl: string } | { ok: false; error: string; status?: number };

export interface ModelsConfig {
  [key: string]: unknown;
}

export interface ModelsConfigSnapshot {
  builtinChatProviders?: string[];
  capabilities?: { typedModelWrite: boolean; typedDraftTest: boolean };
  config: ModelsConfig;
  version: string;
  azureUpgrade?: AzureUpgradeReport;
  issues?: ModelsConfigIssue[];
  /** Non-blocking compatibility notes for schema-valid settings; the configuration stays active. */
  warnings?: ModelsConfigIssue[];
}

export type OpenRouterImageSetting =
  | { provider: string; scope: "provider" }
  | { provider: string; scope: "model"; index: number; modelId: string }
  | { provider: string; scope: "override"; modelId: string };

export interface ModelsConfigIssue {
  code?:
    | "MODEL_API_REQUIRED"
    | "MODEL_BASE_URL_REQUIRED"
    | "PROVIDER_CONFIG_INVALID"
    | "MODEL_API_TYPE"
    | "MODEL_SCHEMA"
    | "MODEL_DUPLICATE";
  provider?: string;
  modelType?: ModelKind;
  repair?: { index: number; api: string; modelId: string; type: "classifier" | "image" };
  openRouterImage?: OpenRouterImageSetting;
  path: string;
  message: string;
}

export interface AzureUpgradeReport {
  status: "unchanged" | "migrated" | "review";
  files: string[];
  backups: string[];
  issues: string[];
}

export interface ModelSelectionNotice {
  requiresChoice: boolean;
  reason:
    | "provider-invalid"
    | "scope-unavailable"
    | "route-unavailable"
    | "azure-renamed"
    | "restore-fallback"
    | "azure-review"
    | "config-invalid"
    | "radius-retired";
  radiusReplacementAvailable?: boolean;
  requested?: { provider: string; modelId: string };
  actual?: { provider: string; modelId: string };
}

export interface TestResult {
  ok: boolean;
  error?: string;
  latencyMs?: number;
  status?: number;
  responseText?: string;
}

export interface ProviderStatus {
  id: string;
  name: string;
  authenticated?: boolean;
  usesCallbackServer: boolean;
  loggedIn: boolean;
  storedAuthType?: "api_key" | "oauth" | null;
  credentialVersion?: string;
}

export interface ApiKeyProviderStatus {
  id: string;
  displayName: string;
  configured: boolean;
  source?: string;
  modelCount: number;
  chatModelCount?: number;
  auxiliaryModels?: Array<{ id: string; name: string; type: "image" | "classifier" }>;
  storedAuthType?: "api_key" | "oauth" | null;
  credentialVersion?: string;
}

export interface SkillInfo {
  name: string;
  description?: string;
  path?: string;
  [key: string]: unknown;
}

export interface AgentCommand {
  type: string;
  [key: string]: unknown;
}

export interface AgentEvent {
  type: string;
  retryInfo?: SessionRetryInfo | null;
  [key: string]: unknown;
}

export interface RunningStateEvent {
  waitingSessionIds?: string[];
  type: "running";
  sessionIds: string[];
}

export interface CredentialMutationWarning {
  code: "MODEL_SYNC_FAILED";
  message: string;
}

export interface CredentialMutationResult {
  ok: true;
  synchronized: boolean;
  warning?: CredentialMutationWarning;
}

export type LoginProgressEvent =
  | { type: "auth"; url: string; instructions: string | null; token: string }
  | {
      type: "device_code";
      userCode: string;
      verificationUri: string;
      verificationUriComplete?: string;
      intervalSeconds: number | null;
      expiresInSeconds: number | null;
    }
  | { type: "progress"; message: string; links?: Array<{ label: string; url: string }> }
  | { type: "select_request"; message: string; options: Array<{ id: string; label: string }>; token: string }
  | { type: "prompt_request"; message: string; placeholder: string | null; token: string; secret: boolean }
  | { type: "success"; warning?: CredentialMutationWarning }
  | { type: "error"; message: string }
  | { type: "cancelled" };

export interface RpcErrorShape {
  code: string;
  message: string;
  detail?: unknown;
}

export class RpcError extends Error {
  code: string;
  detail?: unknown;

  constructor(shape: RpcErrorShape) {
    super(shape.message);
    this.name = "RpcError";
    this.code = shape.code;
    this.detail = shape.detail;
  }
}
