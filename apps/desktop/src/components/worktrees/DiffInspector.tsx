import { useState } from "react";
import { RefreshCw, Camera, FileDiff, Activity, CheckCircle2 } from "lucide-react";
import type { DomainEventRecord, WorktreeDiffSnapshot, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";

interface DiffInspectorProps {
  worktree: WorktreeRecord;
  diff: WorktreeDiffSnapshot | null;
  loading: boolean;
  recentEvents: DomainEventRecord[];
}

export function DiffInspector({ worktree, diff, loading, recentEvents }: DiffInspectorProps) {
  const { refreshDiff, dispatchCommand } = useFlowStore();
  const [tab, setTab] = useState<"diff" | "events">("diff");
  const [checkpointToast, setCheckpointToast] = useState<string | null>(null);

  const handleCreateCheckpoint = async () => {
    const res = await dispatchCommand({
      type: "worktree.checkpoint",
      worktreeId: worktree.id,
      label: `manual-${new Date().toLocaleTimeString()}`,
    });
    setCheckpointToast(res.commitSha.slice(0, 8));
    setTimeout(() => setCheckpointToast(null), 3500);
  };

  return (
    <aside className="flex h-full w-[420px] shrink-0 flex-col border-l border-slate-800/80 bg-slate-950/90">
      {/* Inspector Header */}
      <div className="flex items-center justify-between border-b border-slate-800/80 px-3 py-2">
        <div className="flex items-center gap-1 rounded-lg bg-slate-900 p-0.5">
          <button
            type="button"
            onClick={() => setTab("diff")}
            className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
              tab === "diff"
                ? "bg-slate-800 text-cyan-300 shadow-sm"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            <FileDiff className="h-3.5 w-3.5" />
            <span>Git Diff</span>
            {diff && diff.changedFiles.length > 0 && (
              <span className="rounded-full bg-cyan-500/20 px-1.5 text-[10px] text-cyan-300">
                {diff.changedFiles.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setTab("events")}
            className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
              tab === "events"
                ? "bg-slate-800 text-cyan-300 shadow-sm"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
            <span>Events ({recentEvents.length})</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleCreateCheckpoint()}
            className="flex items-center gap-1 rounded-md border border-slate-700/80 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 transition hover:border-cyan-500/40 hover:text-cyan-300"
            title="Create hidden Git Ref Checkpoint (refs/flow/checkpoints/...) without touching branch commits"
          >
            <Camera className="h-3 w-3 text-cyan-400" />
            <span>{checkpointToast ? `Saved ${checkpointToast}` : "Checkpoint"}</span>
          </button>

          <button
            type="button"
            onClick={() => void refreshDiff(worktree.id)}
            className="rounded-md p-1.5 text-slate-400 transition hover:bg-slate-800 hover:text-slate-200"
            title="Refresh Git Diff"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin text-cyan-400" : ""}`} />
          </button>
        </div>
      </div>

      {tab === "diff" ? (
        <div className="flex flex-1 flex-col overflow-hidden">
          {/* Changed Files Summary */}
          <div className="max-h-44 overflow-y-auto border-b border-slate-800/70 px-3 py-2">
            <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-400">
              <span>
                Base: <code className="text-slate-300">{worktree.baseCommit.slice(0, 8)}</code>
              </span>
              {diff && (
                <span>
                  HEAD: <code className="text-emerald-300">{diff.headCommit.slice(0, 8)}</code>
                </span>
              )}
            </div>

            {!diff || diff.changedFiles.length === 0 ? (
              <div className="flex items-center gap-2 rounded-lg border border-slate-800/70 bg-slate-900/40 px-3 py-2.5 text-xs text-slate-400">
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                <span>工作区干净（相对基准分支无变更）</span>
              </div>
            ) : (
              <div className="space-y-1">
                {diff.changedFiles.map((file) => (
                  <div
                    key={file.path}
                    className="flex items-center justify-between rounded px-2 py-1 text-xs hover:bg-slate-900"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] font-bold ${
                          file.status === "A" || file.status === "?"
                            ? "bg-emerald-500/20 text-emerald-300"
                            : file.status === "D"
                              ? "bg-rose-500/20 text-rose-300"
                              : "bg-amber-500/20 text-amber-300"
                        }`}
                      >
                        {file.status}
                      </span>
                      <span className="truncate font-mono text-[11px] text-slate-200">
                        {file.path}
                      </span>
                    </div>
                    <div className="ml-2 flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
                      <span className="text-emerald-400">+{file.additions}</span>
                      <span className="text-rose-400">-{file.deletions}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Unified Diff Viewer */}
          <div className="flex-1 overflow-auto bg-[#06090f] p-3 font-mono text-[11px] leading-relaxed">
            {diff && diff.unifiedDiff ? (
              diff.unifiedDiff.split("\n").map((line, idx) => {
                let cls = "text-slate-300";
                if (line.startsWith("+++") || line.startsWith("---")) {
                  cls = "text-slate-400 font-semibold";
                } else if (line.startsWith("+")) {
                  cls = "bg-emerald-500/10 text-emerald-300";
                } else if (line.startsWith("-")) {
                  cls = "bg-rose-500/10 text-rose-300";
                } else if (line.startsWith("@@")) {
                  cls = "bg-cyan-500/10 text-cyan-300";
                } else if (line.startsWith("diff --git")) {
                  cls = "mt-2 border-t border-slate-800 pt-2 font-bold text-amber-200";
                }
                return (
                  <div key={idx} className={`whitespace-pre px-1.5 ${cls}`}>
                    {line || " "}
                  </div>
                );
              })
            ) : (
              <div className="flex h-full items-center justify-center text-xs text-slate-500">
                在终端或后续 Agent 会话中修改文件后，此处将实时展示 Unified Diff。
              </div>
            )}
          </div>
        </div>
      ) : (
        /* SQLite Event-Projected Stream Inspector */
        <div className="flex-1 overflow-y-auto p-3 space-y-2">
          {recentEvents.map((ev) => (
            <div
              key={ev.id}
              className="rounded-lg border border-slate-800/80 bg-slate-900/50 p-2.5 text-xs"
            >
              <div className="flex items-center justify-between">
                <span className="font-mono font-semibold text-cyan-300">
                  #{ev.seq} {ev.type}
                </span>
                <span className="text-[10px] text-slate-500">
                  {new Date(ev.createdAt).toLocaleTimeString()}
                </span>
              </div>
              <pre className="mt-1.5 overflow-x-auto font-mono text-[10px] text-slate-400">
                {JSON.stringify(ev.payload, null, 2)}
              </pre>
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}
