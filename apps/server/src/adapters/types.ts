import type {
  AgentProviderId,
  AgentStreamEvent,
  ChatImage,
  PermissionPolicy,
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
  policy: PermissionPolicy;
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
}

export interface AgentAdapter {
  readonly providerId: AgentProviderId;
  runTurn(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AgentTurnResult>;
  buildInteractiveCliCommand(params: {
    providerSessionId?: string;
    model?: string;
    effort?: string;
    policy: PermissionPolicy;
    cwd: string;
  }): InteractiveCliLaunchSpec;
}
