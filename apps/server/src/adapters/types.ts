import type {
  AgentProviderId,
  AgentStreamEvent,
  ChatImage,
  AgentPermission,
} from "@flow/shared";

export interface AgentTurnRequest {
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
  policy: AgentPermission;
  providerSessionId?: string;
}

export interface AgentTurnResult {
  outputText: string;
  thinkingText?: string;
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

export interface AgentAdapter {
  readonly providerId: AgentProviderId;
  runTurn(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AgentTurnResult>;
  buildInteractiveCliCommand(params: InteractiveParams): InteractiveCliLaunchSpec;
}
