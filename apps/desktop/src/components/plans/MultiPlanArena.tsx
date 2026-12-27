import { useMemo, useState } from "react";
import {
  Layers,
  Sparkles,
  Check,
  X,
  RotateCcw,
  GitMerge,
  Flag,
  FileJson,
  GitBranch,
  Trash2,
  CheckCircle2,
  XCircle,
  Loader2,
  AlertTriangle,
  Copy,
  Workflow,
} from "lucide-react";
import type {
  AgentCliHealth,
  AgentProviderId,
  PlanDecisionAction,
  PlanDecisionsExport,
  PlanRecord,
  WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { desk, show } from "../../workbench/actions";
import { useNoticeEditor } from "../../workbench/notifications";

const initialPresets = ["mock-minimal", "mock-refactor"];

interface CandidatePreset {
  key: string;
  providerId: AgentProviderId;
  strategyLabel: string;
  badge: string;
  available: boolean;
}

interface MultiPlanArenaProps {
  worktree: WorktreeRecord;
  plans: PlanRecord[];
  installedAgents: AgentCliHealth[];
}

export function MultiPlanArena({ worktree, plans, installedAgents }: MultiPlanArenaProps) {
  const { serverUrl, dispatchCommand, selectWorktree, setActiveNav } = useFlowStore();

  const presets: CandidatePreset[] = useMemo(() => {
    const list: CandidatePreset[] = [
      {
        key: "mock-minimal",
        providerId: "mock",
        strategyLabel: "策略 A：最小安全修复 (Minimal Fix)",
        badge: "MOCK · 0 Token",
        available: true,
      },
      {
        key: "mock-refactor",
        providerId: "mock",
        strategyLabel: "策略 B：模块化重构与加固 (Refactor)",
        badge: "MOCK · 0 Token",
        available: true,
      },
    ];
    for (const agent of installedAgents) {
      if (!["codex", "claude", "gemini"].includes(agent.providerId) || agent.enabled === false) continue;
      list.push({
        key: `cli-${agent.providerId}`,
        providerId: agent.providerId,
        strategyLabel: `${agent.displayName} 独立规划方案`,
        badge: agent.installed ? agent.providerId.toUpperCase() : "未安装",
        available: agent.installed,
      });
    }
    return list;
  }, [installedAgents]);

  const [prompt, setPrompt] = useState("");
  const [selectedPresets, setSelectedPresets] = useState(initialPresets);
  const [generating, setGenerating] = useState(false);

  const [selectedPlanIds, setSelectedPlanIds] = useState<string[]>([]);
  const [verifyCommand, setVerifyCommand] = useState("npm test");
  const [racing, setRacing] = useState(false);
  const [revisingPlanId, setRevisingPlanId] = useState<string | null>(null);
  const [showSuperseded, setShowSuperseded] = useState(false);
  const [exportedJson, setExportedJson] = useState<PlanDecisionsExport | null>(null);
  const [copiedExport, setCopiedExport] = useState(false);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const edited = prompt || verifyCommand !== "npm test" || selectedPlanIds.length || Object.keys(noteDrafts).length ||
    selectedPresets.length !== initialPresets.length || initialPresets.some(id => !selectedPresets.includes(id));
  useNoticeEditor(edited ? "多方案评审" : undefined, generating || racing || !!revisingPlanId);

  const projectPlans = useMemo(
    () =>
      plans.filter(
        (p) =>
          p.projectId === worktree.projectId &&
          (showSuperseded || p.status !== "superseded")
      ),
    [plans, worktree.projectId, showSuperseded]
  );

  const togglePreset = (key: string) => {
    setSelectedPresets((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  };

  const toggleSelectPlan = (planId: string) => {
    setSelectedPlanIds((prev) =>
      prev.includes(planId) ? prev.filter((id) => id !== planId) : [...prev, planId]
    );
  };

  const handleGenerateArena = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || selectedPresets.length === 0 || generating) return;
    setGenerating(true);
    try {
      const candidates = selectedPresets
        .map((key) => presets.find((p) => p.key === key))
        .filter((p): p is CandidatePreset => Boolean(p))
        .map((p) => ({
          providerId: p.providerId,
          strategyLabel: p.strategyLabel,
        }));

      const res = await dispatchCommand({
        type: "plan.arena.generate",
        projectId: worktree.projectId,
        worktreeId: worktree.id,
        prompt: prompt.trim(),
        candidates,
      });
      setSelectedPlanIds(res.plans.map((p) => p.id));
    } finally {
      setGenerating(false);
    }
  };

  const handleDecideStep = async (
    planId: string,
    stepId: string,
    decision: PlanDecisionAction,
    reviewerNote?: string
  ) => {
    await dispatchCommand({
      type: "plan.step.decide",
      planId,
      stepId,
      decision,
      reviewerNote,
    });
  };

  const handleRevisePlan = async (planId: string) => {
    setRevisingPlanId(planId);
    try {
      const res = await dispatchCommand({
        type: "plan.revise",
        planId,
      });
      setSelectedPlanIds((prev) => [...prev.filter((id) => id !== planId), res.plan.id]);
    } finally {
      setRevisingPlanId(null);
    }
  };

  const handleSynthesize = async () => {
    if (selectedPlanIds.length < 2) return;
    const res = await dispatchCommand({
      type: "plan.synthesize",
      projectId: worktree.projectId,
      worktreeId: worktree.id,
      sourcePlanIds: selectedPlanIds,
    });
    setSelectedPlanIds([res.plan.id]);
  };

  const handleRunRace = async () => {
    if (selectedPlanIds.length === 0 || racing) return;
    setRacing(true);
    try {
      await dispatchCommand({
        type: "plan.race.start",
        planIds: selectedPlanIds,
        verifyCommand: verifyCommand.trim() || "npm test",
      });
    } finally {
      setRacing(false);
    }
  };

  const handleExportDecisions = async (planId: string) => {
    const res = await fetch(`${serverUrl}/api/plans/${encodeURIComponent(planId)}/decisions`);
    const json = (await res.json()) as { ok: boolean; exportData?: PlanDecisionsExport };
    if (json.ok && json.exportData) {
      setExportedJson(json.exportData);
      setCopiedExport(false);
    }
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-[var(--canvas)]">
      {/* Top Arena Launcher */}
      <form
        onSubmit={(e) => void handleGenerateArena(e)}
        className="border-b border-slate-800/90 bg-slate-950/90 px-5 py-4"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-cyan-400" />
            <h2 className="text-sm font-bold text-slate-100">
              比较方案
            </h2>
            <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-slate-300">
              Base: {worktree.branch} ({worktree.baseCommit.slice(0, 7)})
            </span>
          </div>
          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-400">
            <input
              type="checkbox"
              checked={showSuperseded}
              onChange={(e) => setShowSuperseded(e.target.checked)}
              className="accent-cyan-500"
            />
            <span>显示历史版本</span>
          </label>
        </div>

        <div className="mt-3 flex gap-3">
          <textarea
            rows={2}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="描述要解决的问题，选择下方的智能体分别制定方案…"
            className="flex-1 resize-none rounded-xl border border-slate-800 bg-slate-900/90 px-3.5 py-2 text-xs text-slate-100 placeholder-slate-500 focus:border-cyan-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={generating || selectedPresets.length === 0 || !prompt.trim()}
            className="flex shrink-0 items-center gap-2 rounded-xl bg-cyan-500 px-5 py-2 text-xs font-semibold text-slate-950 transition hover:bg-cyan-400 disabled:opacity-45"
          >
            {generating ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Sparkles className="h-4 w-4" />
            )}
            <span>{generating ? "正在规划…" : `生成 ${selectedPresets.length} 个方案`}</span>
          </button>
        </div>

        {/* Multi-Agent Candidate Toggle Chips */}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[11px] text-slate-400">规划智能体</span>
          {presets.map((preset) => {
            const active = selectedPresets.includes(preset.key);
            return (
              <button
                key={preset.key}
                type="button"
                disabled={!preset.available}
                onClick={() => togglePreset(preset.key)}
                className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] transition ${
                  active
                    ? "border-cyan-500/60 bg-cyan-500/15 text-cyan-200"
                    : preset.available
                      ? "border-slate-800 bg-slate-900 text-slate-400 hover:border-slate-700 hover:text-slate-200"
                      : "cursor-not-allowed border-slate-800/50 bg-slate-950 text-slate-600"
                }`}
              >
                <span className="font-medium">{preset.strategyLabel}</span>
                <span className="rounded bg-slate-950/70 px-1 font-mono text-[9px] text-slate-400">
                  {preset.badge}
                </span>
              </button>
            );
          })}
        </div>
      </form>

      {/* Cross-Plan Synthesis & Parallel Worktree Race Toolbar */}
      {projectPlans.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 bg-slate-900/60 px-5 py-2 text-xs">
          <div className="flex items-center gap-2 text-slate-300">
            <span>
              已勾选 <strong className="text-cyan-300">{selectedPlanIds.length}</strong> /{" "}
              {projectPlans.length} 套方案
            </span>
            <button
              type="button"
              onClick={() =>
                setSelectedPlanIds(
                  selectedPlanIds.length === projectPlans.length
                    ? []
                    : projectPlans.map((p) => p.id)
                )
              }
              className="rounded px-2 py-0.5 text-[11px] text-cyan-400 hover:bg-slate-800"
            >
              {selectedPlanIds.length === projectPlans.length ? "取消全选" : "全选"}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={selectedPlanIds.length < 2}
              onClick={() => void handleSynthesize()}
              className="flex items-center gap-1.5 rounded-lg border border-purple-500/40 bg-purple-500/15 px-3 py-1.5 text-xs font-medium text-purple-200 transition hover:bg-purple-500/25 disabled:opacity-40"
              title="提取所选多套 Plan 中所有标记为 Take 的步骤，去重合并生成一套融合方案"
            >
              <GitMerge className="h-3.5 w-3.5" />
              <span>合成已选 Take 步骤</span>
            </button>

            <div className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 px-2 py-1">
              <span className="text-[10px] text-slate-500">验收命令:</span>
              <input
                type="text"
                value={verifyCommand}
                onChange={(e) => setVerifyCommand(e.target.value)}
                className="w-28 bg-transparent font-mono text-[11px] text-emerald-300 focus:outline-none"
              />
            </div>

            <button
              type="button"
              disabled={selectedPlanIds.length === 0 || racing}
              onClick={() => void handleRunRace()}
              className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-45"
              title="为每个已选 Plan 拉出独立 Git Worktree 并行编码，跑统一验收命令，生成 Needs You 裁决单"
            >
              {racing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Flag className="h-3.5 w-3.5" />
              )}
              <span>{racing ? "并行竞赛执行中..." : "启动多 Worktree 竞赛 (Race)"}</span>
            </button>
          </div>
        </div>
      )}

      {/* Side-by-Side Plan Comparison Cards */}
      <div className="flex-1 overflow-y-auto p-5">
        {projectPlans.length === 0 ? (
          <div className="mx-auto mt-14 max-w-lg rounded-2xl border border-dashed border-slate-800 bg-slate-900/40 p-8 text-center">
            <Layers className="mx-auto h-9 w-9 text-cyan-400" />
            <h3 className="mt-3 text-sm font-semibold text-slate-100">
              还没有方案
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
              在上方输入需求，比较不同的实现步骤。默认的两个 Mock 选项使用本地示例，
              选择已安装的智能体可以生成项目方案。
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            {projectPlans.map((plan) => {
              const isChecked = selectedPlanIds.includes(plan.id);
              const takeCount = plan.steps.filter((s) => s.decision === "take").length;
              const skipCount = plan.steps.filter((s) => s.decision === "skip").length;
              const reworkCount = plan.steps.filter((s) => s.decision === "needs_work").length;
              const reviewedCount = takeCount + skipCount + reworkCount;

              return (
                <div
                  key={plan.id}
                  className={`flex flex-col rounded-2xl border bg-slate-900/70 transition ${
                    isChecked
                      ? "border-cyan-500/60 shadow-[0_0_24px_-12px_rgba(34,211,238,0.45)]"
                      : "border-slate-800/90"
                  }`}
                >
                  {/* Plan Card Header */}
                  <div className="flex items-start justify-between gap-3 border-b border-slate-800/80 px-4 py-3">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => toggleSelectPlan(plan.id)}
                        className="mt-1 h-4 w-4 cursor-pointer accent-cyan-500"
                      />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <h3 className="text-sm font-bold text-slate-100">{plan.title}</h3>
                          <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-cyan-300">
                            v{plan.version}
                          </span>
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] uppercase text-slate-300">
                            {plan.providerId}
                          </span>
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              plan.status === "approved" || plan.status === "completed"
                                ? "bg-emerald-500/15 text-emerald-300"
                                : plan.status === "superseded"
                                  ? "bg-slate-800 text-slate-500 line-through"
                                  : "bg-amber-500/15 text-amber-300"
                            }`}
                          >
                            {plan.status}
                          </span>
                        </div>
                        <p className="mt-1 text-xs leading-relaxed text-slate-400">
                          {plan.summary}
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => show({
                        type: "confirm", title: "删除方案？", accept: "删除方案", message: plan.title,
                        run: async () => {
                          await dispatchCommand({ type: "plan.delete", planId: plan.id });
                          setSelectedPlanIds(ids => ids.filter(id => id !== plan.id));
                        },
                      })}
                      className="rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300"
                      title="删除此 Plan"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  {/* Batch Review Counter Bar */}
                  <div className="flex items-center justify-between border-b border-slate-800/60 bg-slate-950/60 px-4 py-1.5 text-[11px]">
                    <span className="text-slate-400">
                      已审 <strong className="text-slate-200">{reviewedCount}</strong>/
                      {plan.steps.length}
                    </span>
                    <div className="flex items-center gap-3 font-mono text-[10px]">
                      <span className="text-emerald-400">Take {takeCount}</span>
                      <span className="text-slate-400">Skip {skipCount}</span>
                      <span className="text-amber-400">Needs work {reworkCount}</span>
                    </div>
                  </div>

                  {/* Steps List with Orca Batch Review Controls */}
                  <div className="flex-1 space-y-2.5 p-4">
                    {plan.steps.map((step) => {
                      const noteKey = `${plan.id}:${step.id}`;
                      const draftNote =
                        noteDrafts[noteKey] !== undefined
                          ? noteDrafts[noteKey]
                          : step.reviewerNote ?? "";

                      return (
                        <div
                          key={step.id}
                          className={`rounded-xl border p-3 transition ${
                            step.decision === "take"
                              ? "border-emerald-500/40 bg-emerald-950/15"
                              : step.decision === "skip"
                                ? "border-slate-800/60 bg-slate-950/40 opacity-60"
                                : step.decision === "needs_work"
                                  ? "border-amber-500/50 bg-amber-950/15"
                                  : "border-slate-800 bg-slate-950/70"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-slate-100">
                                {step.order}. {step.title}
                              </div>
                              <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                                {step.description}
                              </p>
                            </div>

                            {/* Take / Skip / Needs work Segmented Pills */}
                            <div className="flex shrink-0 items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 p-0.5">
                              <button
                                type="button"
                                onClick={() =>
                                  void handleDecideStep(plan.id, step.id, "take", draftNote)
                                }
                                className={`flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-semibold transition ${
                                  step.decision === "take"
                                    ? "bg-emerald-500 text-slate-950"
                                    : "text-slate-400 hover:text-emerald-300"
                                }`}
                              >
                                <Check className="h-3 w-3" />
                                <span>Take</span>
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  void handleDecideStep(plan.id, step.id, "skip", draftNote)
                                }
                                className={`flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-semibold transition ${
                                  step.decision === "skip"
                                    ? "bg-slate-600 text-white"
                                    : "text-slate-400 hover:text-slate-200"
                                }`}
                              >
                                <X className="h-3 w-3" />
                                <span>Skip</span>
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  void handleDecideStep(plan.id, step.id, "needs_work", draftNote)
                                }
                                className={`flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-semibold transition ${
                                  step.decision === "needs_work"
                                    ? "bg-amber-500 text-slate-950"
                                    : "text-slate-400 hover:text-amber-300"
                                }`}
                              >
                                <RotateCcw className="h-3 w-3" />
                                <span>Needs work</span>
                              </button>
                            </div>
                          </div>

                          {/* Target Files & Verify Cmd */}
                          {(step.targetFiles.length > 0 || step.verificationCommand) && (
                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                              {step.targetFiles.map((f) => (
                                <span
                                  key={f}
                                  className="rounded bg-slate-800/90 px-1.5 py-0.5 font-mono text-[10px] text-cyan-300"
                                >
                                  {f}
                                </span>
                              ))}
                              {step.verificationCommand && (
                                <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                                  $ {step.verificationCommand}
                                </span>
                              )}
                            </div>
                          )}

                          {/* Inline Reviewer Note */}
                          <div className="mt-2">
                            <input
                              type="text"
                              value={draftNote}
                              onChange={(e) =>
                                setNoteDrafts((prev) => ({ ...prev, [noteKey]: e.target.value }))
                              }
                              onBlur={() => {
                                if (draftNote !== (step.reviewerNote ?? "")) {
                                  void handleDecideStep(
                                    plan.id,
                                    step.id,
                                    step.decision,
                                    draftNote
                                  );
                                }
                              }}
                              placeholder="添加评审备注（例如：空数组只导出表头，保留向后兼容）..."
                              className="w-full rounded border border-slate-800/90 bg-slate-950/90 px-2.5 py-1 text-[11px] text-slate-200 placeholder-slate-600 focus:border-cyan-500/60 focus:outline-none"
                            />
                          </div>
                        </div>
                      );
                    })}

                    {/* Risks */}
                    {plan.risks.length > 0 && (
                      <div className="rounded-xl border border-amber-500/20 bg-amber-950/10 p-2.5">
                        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-300">
                          <AlertTriangle className="h-3.5 w-3.5" />
                          <span>风险与待确认边界</span>
                        </div>
                        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-amber-200/80">
                          {plan.risks.map((r, i) => (
                            <li key={i}>{r}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {/* Worktree Race Scorecard (if executed) */}
                    {plan.raceWorktreeId && (
                      <div className="rounded-xl border border-cyan-500/30 bg-slate-950/90 p-3">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs font-semibold">
                            {plan.raceStatus === "passed" ? (
                              <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                            ) : plan.raceStatus === "failed" ? (
                              <XCircle className="h-4 w-4 text-rose-400" />
                            ) : (
                              <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
                            )}
                            <span className="text-slate-100">
                              Worktree Race: {plan.raceStatus?.toUpperCase()}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              selectWorktree(plan.raceWorktreeId!);
                              desk().showPanel("diff", false);
                            }}
                            className="flex items-center gap-1 rounded-md bg-cyan-500/15 px-2.5 py-1 text-[11px] font-medium text-cyan-300 hover:bg-cyan-500/25"
                          >
                            <GitBranch className="h-3 w-3" />
                            <span>查看隔离 Worktree &amp; Diff</span>
                          </button>
                        </div>
                        {plan.raceDiffSummary && (
                          <p className="mt-1.5 font-mono text-[10px] text-slate-400">
                            {plan.raceDiffSummary}
                          </p>
                        )}
                        {plan.raceVerifyOutput && (
                          <details className="mt-2">
                            <summary className="cursor-pointer text-[11px] text-cyan-400 select-none">
                              查看验收命令输出 ({plan.raceVerifyCommand})
                            </summary>
                            <pre className="mt-1.5 max-h-36 overflow-auto rounded bg-slate-950/60 p-2 font-mono text-[10px] text-slate-300">
                              {plan.raceVerifyOutput}
                            </pre>
                          </details>
                        )}
                      </div>
                    )}

                    {/* Compiled DAG Preview (Ready for Step 4) */}
                    {plan.compiledDagJson && (
                      <details className="rounded-xl border border-emerald-500/30 bg-emerald-950/10 p-2.5">
                        <summary className="flex cursor-pointer items-center gap-1.5 text-[11px] font-semibold text-emerald-300 select-none">
                          <Workflow className="h-3.5 w-3.5" />
                          <span>已生成工作流，可在画布中查看和运行</span>
                        </summary>
                        <pre className="mt-2 max-h-44 overflow-auto rounded bg-slate-950 p-2 font-mono text-[10px] text-emerald-200/90">
                          {plan.compiledDagJson}
                        </pre>
                      </details>
                    )}
                  </div>

                  {/* Per-Plan Action Footer */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 bg-slate-950/70 px-4 py-2.5">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={revisingPlanId === plan.id}
                        onClick={() => void handleRevisePlan(plan.id)}
                        className="flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
                      >
                        {revisingPlanId === plan.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <RotateCcw className="h-3 w-3" />
                        )}
                        <span>按批注修订生成 v{plan.version + 1}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleExportDecisions(plan.id)}
                        className="flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-300 hover:border-cyan-500/40 hover:text-cyan-200"
                      >
                        <FileJson className="h-3 w-3" />
                        <span>decisions.json</span>
                      </button>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          void dispatchCommand({ type: "plan.approve", planId: plan.id })
                        }
                        className="flex items-center gap-1 rounded-lg bg-cyan-500/20 px-3 py-1 text-[11px] font-semibold text-cyan-200 ring-1 ring-cyan-500/40 hover:bg-cyan-500/30"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>批准并编译</span>
                      </button>

                      <button
                        type="button"
                        onClick={async () => {
                          await dispatchCommand({ type: "workflow.fromPlan", planId: plan.id });
                          setActiveNav("workflows");
                        }}
                        className="flex items-center gap-1 rounded-lg bg-emerald-500/20 px-3 py-1 text-[11px] font-semibold text-emerald-200 ring-1 ring-emerald-500/40 hover:bg-emerald-500/30"
                        title="将此 Plan 转为正式 JSON DAG Workflow 并打开 React Flow 画布"
                      >
                        <Workflow className="h-3.5 w-3.5" />
                        <span>送入 Workflow 画布</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Export decisions.json Modal */}
      {exportedJson && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs">
          <div className="w-full max-w-2xl rounded-xl border border-slate-800 bg-slate-900 p-5 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <FileJson className="h-4 w-4 text-cyan-400" />
                <h3 className="text-sm font-semibold text-slate-100">
                  decisions.json · {exportedJson.title} (v{exportedJson.version})
                </h3>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(JSON.stringify(exportedJson, null, 2));
                    setCopiedExport(true);
                  }}
                  className="flex items-center gap-1 rounded-md bg-cyan-500/20 px-2.5 py-1 text-xs text-cyan-300 hover:bg-cyan-500/30"
                >
                  <Copy className="h-3.5 w-3.5" />
                  <span>{copiedExport ? "已复制" : "复制 JSON"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setExportedJson(null)}
                  className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <pre className="mt-3 max-h-[60vh] overflow-auto rounded-lg bg-slate-950 p-3 font-mono text-[11px] text-emerald-200">
              {JSON.stringify(exportedJson, null, 2)}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
