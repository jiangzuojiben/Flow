import { useEffect, useMemo, useState } from "react";
import { AGENT_CATALOG, type AgentProviderId, type ComposerCatalog, type FlowCommand, type WorktreeRecord } from "@flow/shared";
import { flow } from "./actions";

type Request = Extract<FlowCommand, { type: "agents.discover" }>;
type Result = { request: Request; catalog?: ComposerCatalog };

export function useComposerCatalog(enabled: boolean, wt: WorktreeRecord, providerId: AgentProviderId,
  sessionId: string | undefined, revision: number | undefined) {
  // Identity changes on close/reopen and context changes, never per keystroke.
  // Only render results from this exact open, even before effect cleanup.
  const request = useMemo<Request | undefined>(() => enabled && providerId !== "mock"
    ? { type: "agents.discover", worktreeId: wt.id, providerId, sessionId } : undefined,
  [enabled, wt.id, wt.branch, providerId, sessionId, revision]);
  const [result, setResult] = useState<Result>();
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const acp = AGENT_CATALOG[providerId].acp || providerId === "gemini";
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(acp ? 20000 : 5000)]);
    void flow().dispatchCommand(request, signal).then(catalog => {
      if (!Array.isArray(catalog?.entries) || !catalog.entries.every(entry =>
        (entry?.kind === "command" || entry?.kind === "skill") && typeof entry.source === "string" &&
        (entry.description === undefined || typeof entry.description === "string" && entry.description.length <= 240) &&
        typeof entry.token === "string" && /^[/$][\p{L}\p{N}_.:-]{1,102}$/u.test(entry.token))) {
        throw new Error("无法识别智能体命令列表");
      }
      if (!controller.signal.aborted) setResult({ request, catalog });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ request });
    });
    return () => controller.abort();
  }, [request]);
  if (!request) return { entries: [], note: "", loading: false };
  if (result?.request !== request) return { entries: [], note: "正在查找命令和技能…", loading: true };
  const { catalog } = result;
  const note = !catalog ? "发现失败，仍可使用 Flow 内置命令" : catalog.partial ? "仅显示部分结果" :
    catalog.entries.length ? "选择智能体条目只会填入文本" : "未发现智能体命令或技能";
  return { entries: catalog?.entries ?? [], note, loading: false };
}
