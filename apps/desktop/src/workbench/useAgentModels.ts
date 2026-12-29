import { useEffect, useMemo, useState } from "react";
import { AGENT_CATALOG, canLaunch, type AgentCliHealth } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";

export function useAgentModels(agent?: AgentCliHealth) {
  return useAgentModelProbe(agent).loading;
}

// The server coalesces simultaneous requests and publishes the result in
// installedAgents. Keep the current catalog visible while refreshing.
export function useAgentModelProbe(agent?: AgentCliHealth) {
  const connected = useFlowStore(s => s.connected);
  const revision = useFlowStore(s => s.snapshot.agentSettings?.revision);
  const id = agent?.providerId;
  const file = connected && agent && canLaunch(agent, "chat") && (agent.chatBinaryPath ?? agent.binaryPath);
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => id && file && (AGENT_CATALOG[id].acp || id === "gemini")
    ? { type: "agents.probeModels" as const, id, binaryPath: file } : undefined, [id, file, revision, attempt]);
  const [result, setResult] = useState<{ request: NonNullable<typeof request>; found: boolean }>();
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    void useFlowStore.getState().dispatchCommand(request, controller.signal).then(({ found }) => {
      if (!controller.signal.aborted) setResult({ request, found });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ request, found: false });
    });
    return () => controller.abort();
  }, [request]);
  return {
    connected,
    loading: !!request && result?.request !== request && !agent?.models?.length,
    failed: !!request && result?.request === request && !result.found,
    retry: () => setAttempt(n => n + 1),
  };
}
