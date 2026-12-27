import type {
  AgentProviderId,
  AgentStreamEvent,
  ChatImage,
  AgentPermission,
  AgentSessionRecord,
  SessionMessageRecord,
} from "@flow/shared";

export interface AgentTurnRequest {
  sessionId: string;
  providerId: AgentProviderId;
  model?: string;
  effort?: string;
  cwd: string;
  prompt: string;
  images?: ChatImage[];
  systemPrompt?: string;
  /** A user can respond to interactive questions in this turn. */
  interactiveChat?: boolean;
  policy: AgentPermission;
  providerSessionId?: string;
}

export interface AgentTurnResult {
  outputText: string;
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

export type InteractiveParams = Pick<AgentTurnRequest, "providerSessionId" | "model" | "effort" | "policy"> & { cwd?: string };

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
