import { useEffect, useState } from "react";
import { canLaunch, type AgentCliHealth } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";

// The server coalesces simultaneous requests and publishes the result in
// installedAgents. Keep the current catalog visible while refreshing.
export function useAgentModels(agent?: AgentCliHealth) {
  const connected = useFlowStore(s => s.connected);
  const revision = useFlowStore(s => s.snapshot.agentSettings?.revision);
  const file = connected && agent?.providerId === "antigravity" && canLaunch(agent, "chat") && agent.binaryPath;
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!file) return;
    const controller = new AbortController();
    setLoading(true);
    void useFlowStore.getState().dispatchCommand({
      type: "agents.probeModels", id: "antigravity", binaryPath: file,
    }, controller.signal).catch(() => {}).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [file, revision]);
  return !!file && loading && !agent?.models?.length;
}
