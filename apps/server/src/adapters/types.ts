import type {
  AgentProviderId,
  AgentStreamEvent,
  ChatImage,
  ComposerEntry,
  AgentPermission,
} from "@flow/shared";

export type Steer = (input: { id: string; prompt: string; images: ChatImage[] }) => Promise<"accepted" | "rejected">;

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
  /** Offered by a live transport only after it can accept a follow-up. */
  onInput?: (input?: "interrupt" | Steer) => void;
  /** Only supplied for an existing Flow chat, never for background tasks. */
  onCatalog?: (providerSessionId: string, entries: ComposerEntry[]) => void;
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

export type InteractiveParams = Pick<AgentTurnRequest, "providerSessionId" | "model" | "effort" | "policy"> & { cwd?: string };

export interface AgentAdapter {
  readonly providerId: AgentProviderId;
  runTurn(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AgentTurnResult>;
  buildInteractiveCliCommand(params: InteractiveParams): InteractiveCliLaunchSpec;
}
