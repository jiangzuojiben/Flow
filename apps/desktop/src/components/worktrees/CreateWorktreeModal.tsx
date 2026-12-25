import { useEffect, useState } from "react";
import { GitBranch, X } from "lucide-react";
import type { ProjectRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";

interface CreateWorktreeModalProps {
  project: ProjectRecord;
  onClose: () => void;
}

export function CreateWorktreeModal({ project, onClose }: CreateWorktreeModalProps) {
  const { fetchBranches, dispatchCommand, selectWorktree } = useFlowStore();
  const [name, setName] = useState("");
  const [baseRef, setBaseRef] = useState(project.defaultBranch);
  const [comment, setComment] = useState("");
  const [branches, setBranches] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    void fetchBranches(project.id).then((list) => {
      setBranches(list);
      if (list.length > 0 && !list.includes(project.defaultBranch)) {
        setBaseRef(list[0]);
      }
    });
  }, [project.id, project.defaultBranch, fetchBranches]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || submitting) return;
    setSubmitting(true);
    try {
      const { worktree } = await dispatchCommand({
        type: "worktree.create",
        projectId: project.id,
        name: name.trim(),
        baseRef,
        comment: comment.trim() || undefined,
      });
      selectWorktree(worktree.id);
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs">
      <div className="w-full max-w-md rounded-xl border border-slate-800 bg-slate-900 p-5 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-cyan-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              新建隔离 Git Worktree · {project.name}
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

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 space-y-3.5">
          <div>
            <label className="block text-xs font-medium text-slate-300">
              任务 / Worktree 名称
            </label>
            <input
              type="text"
              required
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如: feat-workflow-dag 或 fix-empty-export"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:border-cyan-500 focus:outline-none"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              将自动检出独立目录并创建分支 <code className="text-cyan-400">flow/&lt;slug&gt;</code>
            </p>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300">起点分支 (Base Ref)</label>
            {branches.length > 0 ? (
              <select
                value={baseRef}
                onChange={(e) => setBaseRef(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-cyan-500 focus:outline-none"
              >
                {branches.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={baseRef}
                onChange={(e) => setBaseRef(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-cyan-500 focus:outline-none"
              />
            )}
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300">任务备注 (可选)</label>
            <input
              type="text"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="验收目标或关联说明"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:border-cyan-500 focus:outline-none"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={!name.trim() || submitting}
              className="rounded-lg bg-cyan-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
            >
              {submitting ? "正在创建..." : "创建隔离 Worktree"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
