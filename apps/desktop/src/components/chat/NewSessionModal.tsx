import { useState } from "react";
import { Sparkles, X, ShieldCheck, ShieldAlert, MessageSquare, TerminalSquare } from "lucide-react";
import type {
  AgentCliHealth,
  AgentProviderId,
  PermissionPolicy,
  SessionSurfaceMode,
  WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";

interface NewSessionModalProps {
  worktree: WorktreeRecord;
  installedAgents: AgentCliHealth[];
  onClose: () => void;
}

export function NewSessionModal({ worktree, installedAgents, onClose }: NewSessionModalProps) {
  const { dispatchCommand, selectSession, selectTerminal } = useFlowStore();
  const defaultProvider =
    installedAgents.find((a) => a.installed && a.providerId !== "mock")?.providerId ?? "mock";

  const [providerId, setProviderId] = useState<AgentProviderId>(defaultProvider);
  const [policy, setPolicy] = useState<PermissionPolicy>("worktree_write");
  const [surface, setSurface] = useState<SessionSurfaceMode>("chat");
  const [title, setTitle] = useState("");
  const [model, setModel] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const res = await dispatchCommand({
        type: "session.create",
        worktreeId: worktree.id,
        providerId,
        policy,
        surface,
        title: title.trim() || undefined,
        model: model.trim() || undefined,
      });
      selectSession(res.session.id);
      if (res.terminal) {
        selectTerminal(res.terminal.id);
      }
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs">
      <div className="w-full max-w-lg rounded-xl border border-slate-800 bg-slate-900 p-5 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-cyan-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              新建多 Agent 会话 · {worktree.name}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleCreate(e)} className="mt-4 space-y-4">
          {/* Provider Grid */}
          <div>
            <label className="block text-xs font-medium text-slate-300">选择 Agent Harness</label>
            <div className="mt-1.5 grid grid-cols-2 gap-2">
              {installedAgents.map((agent) => {
                const selected = providerId === agent.providerId;
                return (
                  <button
                    key={agent.providerId}
                    type="button"
                    disabled={!agent.installed}
                    onClick={() => setProviderId(agent.providerId)}
                    className={`flex flex-col items-start rounded-lg border p-2.5 text-left transition ${
                      selected
                        ? "border-cyan-500 bg-cyan-500/10 text-cyan-100"
                        : agent.installed
                          ? "border-slate-800 bg-slate-950/70 text-slate-300 hover:border-slate-700"
                          : "cursor-not-allowed border-slate-800/50 bg-slate-950/30 text-slate-600"
                    }`}
                  >
                    <div className="flex w-full items-center justify-between">
                      <span className="text-xs font-semibold">{agent.displayName}</span>
                      <span
                        className={`h-2 w-2 rounded-full ${
                          agent.installed ? "bg-emerald-400" : "bg-slate-600"
                        }`}
                      />
                    </div>
                    <span className="mt-0.5 font-mono text-[10px] text-slate-500">
                      {agent.installed ? agent.version || "ready" : "not installed"}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Starting Surface Mode */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-300">初始交互视图</label>
              <div className="mt-1.5 grid grid-cols-2 gap-1 rounded-lg border border-slate-800 bg-slate-950 p-1">
                <button
                  type="button"
                  onClick={() => setSurface("chat")}
                  className={`flex items-center justify-center gap-1 rounded-md py-1.5 text-xs font-medium transition ${
                    surface === "chat"
                      ? "bg-cyan-500 text-slate-950 font-semibold"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  <span>Chat</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSurface("cli")}
                  className={`flex items-center justify-center gap-1 rounded-md py-1.5 text-xs font-medium transition ${
                    surface === "cli"
                      ? "bg-cyan-500 text-slate-950 font-semibold"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  <TerminalSquare className="h-3.5 w-3.5" />
                  <span>CLI</span>
                </button>
              </div>
              <p className="mt-1 text-[10px] text-slate-500">创建后可随时在顶栏无缝切换</p>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300">权限边界</label>
              <div className="mt-1.5 grid grid-cols-2 gap-1 rounded-lg border border-slate-800 bg-slate-950 p-1">
                <button
                  type="button"
                  onClick={() => setPolicy("worktree_write")}
                  className={`flex items-center justify-center gap-1 rounded-md py-1.5 text-xs font-medium transition ${
                    policy === "worktree_write"
                      ? "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>可写</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPolicy("plan_readonly")}
                  className={`flex items-center justify-center gap-1 rounded-md py-1.5 text-xs font-medium transition ${
                    policy === "plan_readonly"
                      ? "bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  <ShieldAlert className="h-3.5 w-3.5" />
                  <span>只读</span>
                </button>
              </div>
              <p className="mt-1 text-[10px] text-slate-500">只读模式用于规划与独立评审</p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-300">会话标题 (可选)</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如: 修复 CSV 空导出"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:border-cyan-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300">指定模型 (可选)</label>
              <input
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="留空使用 CLI 默认模型"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:border-cyan-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 border-t border-slate-800 pt-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-cyan-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
            >
              {submitting ? "正在启动..." : "创建并进入会话"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
