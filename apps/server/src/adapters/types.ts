import type {
  AgentProviderId,
  AgentStreamEvent,
  ChatImage,
  ComposerEntry,
  AgentPermission,
  AgentSessionRecord,
  SessionMessageRecord,
} from "@flow/shared";

export type Steer = (input: { id: string; prompt: string; images: ChatImage[] }) => Promise<"accepted" | "rejected">;

export interface TaskAssignment {
  runId: string;
  title: string;
  dependencies: string[];
  summary: boolean;
  /** Enforces unattended read-only guard for ACP agents mapped from plan_readonly. */
  readOnly?: boolean;
}

export interface AgentTurnRequest {
  /** Short-lived tools for a direct, user-initiated chat only. */
  pluginMcp?: import("../plugins/agentBridge.js").PluginMcp;
  sessionId: string;
  providerId: AgentProviderId;
  model?: string;
  effort?: string;
  fast?: boolean;
  cwd: string;
  prompt: string;
  images?: ChatImage[];
  systemPrompt?: string;
  /** A user can respond to interactive questions in this turn. */
  interactiveChat?: boolean;
  /** This direct chat explicitly opts in to a two-way question transport. */
  nativeQuestions?: boolean;
  /** Opt-in on a direct user send. Recheck the queue just before sampling. */
  shouldSampleSuggestion?: () => boolean;
  /** A draft may have seen ACP commands before the new session reports them. */
  cachedCommands?: ComposerEntry[];
  /** Offered by a live transport only after it can accept a follow-up. */
  onInput?: (input?: "interrupt" | Steer) => void;
  /** Only supplied for an existing Flow chat, never for background tasks. */
  onCatalog?: (providerSessionId: string, entries: ComposerEntry[]) => void;
  policy: AgentPermission;
  /** Auto-denies tool permission prompts during read-only background dispatches. */
  readOnly?: boolean;
  /** A one-shot side question. Do not create a resumable transcript. */
  ephemeral?: true;
  providerSessionId?: string;
  /** Set by the local dispatcher only. Mock must never interpret evidence as test commands. */
  mockAssignment?: TaskAssignment;
}

export interface AgentTurnResult {
  outputText: string;
  /** Outbound images are stored separately from transcript text and stream deltas. */
  outputImages?: ChatImage[];
  suggestion?: string | Promise<string | undefined>;
  thinkingText?: string;
  /** Native checkpoint of this reply, when reported by the provider. */
  providerTurnId?: string;
  providerSessionId?: string;
  transcriptPath?: string;
  exitCode: number;
  durationMs: number;
}

export interface InteractiveCliLaunchSpec {
  command: string;
  description: string;
  executable?: { file: string; args: string[]; env: NodeJS.ProcessEnv };
}

export type InteractiveParams = Pick<AgentTurnRequest, "providerSessionId" | "model" | "effort" | "fast" | "policy"> & { cwd?: string };

export interface ForkRequest {
  source: AgentSessionRecord;
  cwd: string;
  history: SessionMessageRecord[];
  signal: AbortSignal;
  /** Persist the attempt synchronously, immediately before the native side effect. */
  beforeCreate: () => void;
  verifiedId?: string;
}

export interface ForkResult {
  providerSessionId: string;
  transcriptPath?: string;
  discard?: () => void;
}

export interface AgentAdapter {
  readonly providerId: AgentProviderId;
  /** Prepare a separate resumable history before the child is published in Flow. */
  forkSession?(req: ForkRequest): Promise<ForkResult>;
  runTurn(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AgentTurnResult>;
  buildInteractiveCliCommand(params: InteractiveParams): InteractiveCliLaunchSpec;
}
