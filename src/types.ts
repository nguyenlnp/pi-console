export type Session = {
  id: string;
  file: string;
  cwd: string | null;
  created: string | null;
  parentSession: string | null;
  name: string | null;
  title: string;
  firstPrompt: string | null;
  lastPrompt: string | null;
  userCount: number;
  assistantCount: number;
  model: string | null;
  cost: number;
  tokens: number;
  lastError: string | null;
  updated: string;
  updatedMs: number;
  size: number;
  liveId: string | null;
  liveStatus: LiveStatus | null;
  activeElsewhere: boolean;
  archived: boolean;
  pinned: boolean;
};

export type Group = { id: string; name: string; parentId: string | null; created: string };
export type Placement = { groupId?: string; parentSessionId?: string };
export type Meta = {
  groups: Group[];
  placements: Record<string, Placement>;
  archived: Record<string, true>;
  pinned: Record<string, true>;
  folders?: { path: string; added: string }[];
  keep?: Record<string, true>;
  autoArchive?: ArchiveRule | null;
};
export type ArchiveRule = { days: number; maxPrompts: number | null; includePlaced: boolean };

/** cost and tokens per local day (YYYY-MM-DD) and model */
export type UsageDays = Record<string, Record<string, [number, number]>>;
export type UsageView = { sessions: { id: string; title: string; cwd: string | null; days: UsageDays }[] };

export type LiveStatus = 'starting' | 'idle' | 'streaming' | 'compacting' | 'exited';

export type UiRequest = {
  type: 'extension_ui_request';
  id: string;
  method: 'select' | 'confirm' | 'input' | 'editor' | string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
};

export type Live = {
  liveId: string;
  status: LiveStatus;
  cwd: string;
  label: string | null;
  startedAt: string;
  lastActivity: string;
  sessionId: string | null;
  sessionFile: string | null;
  sessionName: string | null;
  model: { provider: string; id: string; name?: string; contextWindow?: number; reasoning?: boolean; input?: string[] } | null;
  thinkingLevel: string | null;
  messageCount: number;
  pendingMessageCount: number;
  queue: { steering: string[]; followUp: string[] };
  pendingUi: UiRequest[];
  statusLines: Record<string, string>;
  notices: { at: number; message: string; level?: string }[];
  exitCode: number | null;
  stderrTail?: string;
};

export type SessionsView = { sessions: Session[]; pendingLive: Live[]; meta: Meta; sessionsDir: string };

export type Block =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; redacted?: boolean }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown>; argsText?: string };

export type AgentMessage = {
  role: string;
  content?: string | Block[];
  timestamp?: number;
  entryId?: string;
  // assistant
  provider?: string;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  usage?: { totalTokens?: number; cost?: { total?: number } };
  // toolResult
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  // bash
  command?: string;
  output?: string;
  exitCode?: number;
  // summaries / notices
  summary?: string;
  tokensBefore?: number;
  customType?: string;
  text?: string;
};

export type ModelInfo = { provider: string; id: string; context: string; maxOut: string; thinking: boolean; images: boolean };
export type ModelsView = { models: ModelInfo[]; scoped: string[]; defaultModel: string | null; defaultThinking: string | null; error: string | null };

export type McpServer = {
  name: string;
  scope: 'user' | 'project';
  file: string;
  kind: 'stdio' | 'http' | 'override';
  enabled: boolean;
  exposure: string;
  description: string;
  command: string | null;
  args: string[];
  cwd: string | null;
  url: string | null;
  type: string | null;
  timeout: number | null;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  unknownFields: string[];
};

export type Skill = {
  name: string;
  description: string;
  dir: string;
  root: string;
  enabled: boolean;
  loaded: boolean;
  why: string | null;
  valid: boolean;
  duplicateOf: string | null;
  linked: boolean;
  manualOnly: boolean;
};

export type SkillsView = {
  roots: { id: string; label: string; dir: string; source: string; entry?: string; exists: boolean; count: number; enabled: number }[];
  patterns: string[];
  claudeSkillsDir: string;
  claudeSkillsAdded: boolean;
  total: number;
  loaded: number;
  estPromptTokens: number;
  skills: Skill[];
};
