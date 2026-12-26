import { useMemo, useState } from "react";
import { GitBranch, Inbox, Loader2, Play, Plus, Settings, ShieldCheck, Trash2, Users } from "lucide-react";
import type { RoleBotRecord, TeamReviewPipelineRecord, TeamRoomRecord, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { botChat, createRoom, deleteRoom, desk, openRoom, report, show } from "../../workbench/actions";
import { Avatar, IconButton, relativeTime } from "../../workbench/ui";
import { providerNames } from "../../workbench/tabs";

interface TeamWorkHubProps {
  worktree: WorktreeRecord;
  roleBots: RoleBotRecord[];
  teamPipelines: TeamReviewPipelineRecord[];
  teamRooms: TeamRoomRecord[];
}

export function TeamWorkHub({
  worktree,
  roleBots,
  teamPipelines,
  teamRooms,
}: TeamWorkHubProps) {
  const {
    dispatchCommand,
    selectWorktree,
    setActiveNav,
  } = useFlowStore();

  const [subTab, setSubTab] = useState<"pipeline" | "rooms" | "bots">("pipeline");

  // --- Topology A: Supervisor + Writer + Read-Only Reviewer Pipeline State ---
  const defaultCoord = roleBots.find((b) => b.role === "coordinator")?.id ?? roleBots[0]?.id ?? "";
  const defaultWriter = roleBots.find((b) => b.role === "implementer")?.id ?? roleBots[0]?.id ?? "";
  const defaultReviewer = roleBots.find((b) => b.role === "reviewer")?.id ?? roleBots[0]?.id ?? "";

  const [pipeTitle, setPipeTitle] = useState("");
  const [pipeObjective, setPipeObjective] = useState("");
  const [pipeVerify, setPipeVerify] = useState("npm test");
  const [coordBotId, setCoordBotId] = useState(defaultCoord);
  const [writerBotId, setWriterBotId] = useState(defaultWriter);
  const [reviewerBotId, setReviewerBotId] = useState(defaultReviewer);
  const [maxReworkRounds, setMaxReworkRounds] = useState(2);
  const [startingPipeline, setStartingPipeline] = useState(false);

  // --- Topology B: Moderated Group Room State ---
  const projectRooms = useMemo(
    () => teamRooms.filter((r) => r.projectId === worktree.projectId),
    [teamRooms, worktree.projectId]
  );
  const projectPipelines = useMemo(
    () => teamPipelines.filter((p) => p.projectId === worktree.projectId),
    [teamPipelines, worktree.projectId]
  );

  const handleStartPipeline = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pipeTitle.trim() || !pipeObjective.trim() || startingPipeline) return;
    setStartingPipeline(true);
    try {
      await dispatchCommand({
        type: "team.pipeline.start",
        projectId: worktree.projectId,
        worktreeId: worktree.id,
        title: pipeTitle.trim(),
        objective: pipeObjective.trim(),
        verifyCommand: pipeVerify.trim() || "npm test",
        coordinatorBotId: coordBotId || defaultCoord,
        writerBotId: writerBotId || defaultWriter,
        reviewerBotId: reviewerBotId || defaultReviewer,
        maxReworkRounds,
      });
    } finally {
      setStartingPipeline(false);
    }
  };

  const botById = (id: string) => roleBots.find((b) => b.id === id);

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-[var(--canvas)]">
      <div className="scope-tabs team-navigation">
        <button onClick={() => setSubTab("pipeline")} aria-pressed={subTab === "pipeline"}>
          代码评审 ({projectPipelines.length})
        </button>
        <button onClick={() => setSubTab("rooms")} aria-pressed={subTab === "rooms"}>
          群聊 ({projectRooms.length})
        </button>
        <button onClick={() => setSubTab("bots")} aria-pressed={subTab === "bots"}>
          Bots ({roleBots.length})
        </button>
      </div>

      {/* TAB 1: Supervisor + Isolated Writer + Cross-Model Read-Only Reviewer */}
      {subTab === "pipeline" && (
        <div className="flex flex-1 overflow-hidden pipeline">
          {/* Launcher Column */}
          <form
            onSubmit={(e) => report(handleStartPipeline(e))}
            className="w-96 shrink-0 overflow-y-auto border-r border-slate-800/80 bg-slate-950/70 p-4 space-y-3.5 text-xs"
          >
            <div>
              <h3 className="font-bold text-slate-100">新建实现与评审任务</h3>
              <p className="mt-1 text-[11px] text-slate-400">
                Flow 会创建独立工作树，由实现者修改代码，评审员只读检查差异。超过返工次数后，任务将出现在「活动」中。
              </p>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-300">任务标题</label>
              <input
                type="text"
                required
                value={pipeTitle} placeholder="简要描述要完成的任务"
                onChange={(e) => setPipeTitle(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-100"
              />
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-300">任务目标与约束</label>
              <textarea
                rows={3}
                required
                value={pipeObjective} placeholder="说明要解决的问题、改动范围和验收条件"
                onChange={(e) => setPipeObjective(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 p-2.5 text-xs text-slate-100"
              />
              <details className="mt-2 text-slate-400"><summary>填入本地 Mock 示例</summary>
              <div className="mt-1 flex flex-wrap gap-1">
                <button
                  type="button"
                  onClick={() =>
                    setPipeObjective(
                      "修复 src/csvExporter.ts 空数组抛错与转义 [REQUEST_ONE_REWORK]"
                    )
                  }
                  className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-cyan-300 hover:bg-slate-700"
                >
                  模拟：第1轮打回→第2轮通过
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setPipeObjective(
                      "修复高风险并发边界并验证熔断机制 [FORCE_BLOCKER]"
                    )
                  }
                  className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-amber-300 hover:bg-slate-700"
                >
                  模拟：触发返工熔断升级
                </button>
              </div></details>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] font-medium text-slate-300">验收命令</label>
                <input
                  type="text"
                  value={pipeVerify}
                  onChange={(e) => setPipeVerify(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-emerald-300"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-300">最多返工</label>
                <select
                  value={maxReworkRounds}
                  onChange={(e) => setMaxReworkRounds(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
                >
                  <option value={1}>1 轮</option>
                  <option value={2}>2 轮 (推荐)</option>
                  <option value={3}>3 轮</option>
                </select>
              </div>
            </div>

            <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-900/60 p-3">
              <div className="text-[11px] font-semibold text-slate-300">分配角色</div>
              <div>
                <label className="block text-[10px] text-slate-400">协调人</label>
                <select
                  value={coordBotId}
                  onChange={(e) => setCoordBotId(e.target.value)}
                  className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs"
                >
                  {roleBots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.providerId})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[10px] text-emerald-400">实现者</label>
                <select
                  value={writerBotId}
                  onChange={(e) => setWriterBotId(e.target.value)}
                  className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs"
                >
                  {roleBots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.providerId})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[10px] text-amber-400">评审员（只读）</label>
                <select
                  value={reviewerBotId}
                  onChange={(e) => setReviewerBotId(e.target.value)}
                  className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs"
                >
                  {roleBots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.providerId})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <button
              type="submit"
              disabled={startingPipeline || !pipeTitle.trim() || !pipeObjective.trim()}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
            >
              {startingPipeline ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5 fill-current" />
              )}
              <span>在新工作树中开始</span>
            </button>
          </form>

          {/* Pipelines Timeline List */}
          <div className="flex-1 overflow-y-auto p-5 space-y-4">
            {projectPipelines.length === 0 ? (
              <div className="mx-auto mt-14 max-w-md rounded-2xl border border-dashed border-slate-800 p-8 text-center">
                <ShieldCheck className="mx-auto h-9 w-9 text-cyan-400" />
                <h3 className="mt-3 text-sm font-semibold text-slate-100">暂无评审任务</h3>
                <p className="mt-1.5 text-xs text-slate-400">
                  在左侧填写任务和验收命令，选择负责实现与评审的 Bot。
                </p>
              </div>
            ) : (
              projectPipelines.map((pipe) => (
                <div
                  key={pipe.id}
                  className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-bold text-slate-100">{pipe.title}</h3>
                        <span
                          className={`rounded px-2 py-0.5 font-mono text-[10px] font-bold uppercase ${
                            pipe.status === "approved"
                              ? "bg-emerald-500/20 text-emerald-300"
                              : pipe.status === "escalated_gate"
                                ? "bg-amber-500/20 text-amber-300"
                                : pipe.status === "running"
                                  ? "bg-cyan-500/20 text-cyan-300"
                                  : "bg-rose-500/20 text-rose-300"
                          }`}
                        >
                          {pipe.status} (Round {pipe.currentRound}/{pipe.maxReworkRounds})
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-400">{pipe.objective}</p>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          selectWorktree(pipe.worktreeId);
                          desk().showPanel("diff", false);
                        }}
                        className="flex items-center gap-1 rounded-lg bg-cyan-500/15 px-3 py-1.5 text-xs font-medium text-cyan-300 hover:bg-cyan-500/25"
                      >
                        <GitBranch className="h-3.5 w-3.5" />
                        <span>查看代码差异</span>
                      </button>

                      {pipe.gateId && (
                        <button
                          type="button"
                          onClick={() => setActiveNav("inbox")}
                          className="flex items-center gap-1 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
                        >
                          <Inbox className="h-3.5 w-3.5" />
                          <span>处理待决事项</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Round-by-Round Evidence */}
                  <div className="space-y-2.5">
                    {pipe.rounds.map((r) => (
                      <div
                        key={r.roundNumber}
                        className="rounded-xl border border-slate-800 bg-slate-950/75 p-3 text-xs space-y-1.5"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-bold text-slate-200">第 {r.roundNumber} 轮</span>
                          <div className="flex items-center gap-2">
                            <span
                              className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                                r.verifyPassed
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : "bg-rose-500/15 text-rose-300"
                              }`}
                            >
                              {r.verifyCommand}: {r.verifyPassed ? "PASS" : "FAIL"}
                            </span>
                            <span
                              className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${
                                r.reviewerVerdict === "approved"
                                  ? "bg-emerald-500/20 text-emerald-300"
                                  : r.reviewerVerdict === "policy_violation"
                                    ? "bg-rose-500/25 text-rose-200"
                                    : "bg-amber-500/20 text-amber-300"
                              }`}
                            >
                              Reviewer: {r.reviewerVerdict}
                            </span>
                          </div>
                        </div>
                        <div className="text-[11px] text-slate-400">
                          <strong className="text-slate-300">Writer ({botById(pipe.writerBotId)?.name}):</strong>{" "}
                          {r.writerSummary}
                        </div>
                        <div className="font-mono text-[10px] text-cyan-300/90">Diff: {r.diffSummary}</div>
                        <div className="text-[11px] text-slate-300">
                          <strong className="text-amber-300">Reviewer ({botById(pipe.reviewerBotId)?.name}):</strong>{" "}
                          {r.reviewerReport}
                        </div>
                        {r.blockers.length > 0 && (
                          <ul className="list-disc pl-4 text-[11px] text-rose-300">
                            {r.blockers.map((b, i) => (
                              <li key={i}>{b}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ))}
                  </div>

                  {pipe.finalReport && (
                    <pre className="rounded-xl border border-emerald-500/30 bg-emerald-950/15 p-3 font-mono text-[11px] text-emerald-200 whitespace-pre-wrap">
                      {pipe.finalReport}
                    </pre>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {subTab === "rooms" && <div className="team-list">
        <div className="row"><h2>项目群聊</h2><div className="spacer"/>
          <button className="primary" onClick={createRoom}><Plus size={14}/>新建群聊</button>
        </div>
        {projectRooms.map(room => <article key={room.id}>
          <button className="team-item" onClick={() => openRoom(room)}>
            <span className="room-icon"><Users size={18}/></span>
            <span><strong>{room.name}</strong><small className="truncate">{room.topic}</small></span>
            <time>{relativeTime(room.updatedAt)}</time>
          </button>
          <IconButton label={"删除群聊 " + room.name} disabled={room.status === "running"} onClick={() => deleteRoom(room)}>
            <Trash2/>
          </IconButton>
        </article>)}
        {!projectRooms.length && <div className="empty-note">选择多位 Bot 和一位主持人，围绕项目问题展开讨论。</div>}
      </div>}
      {subTab === "bots" && <div className="team-list">
        <div className="row"><h2>我的 Bots</h2><div className="spacer"/>
          <button className="primary" onClick={() => show({ type: "bot" })}><Plus size={14}/>新建 Bot</button>
        </div>
        {roleBots.map(bot => <article key={bot.id}>
          <button className="team-item" onClick={() => botChat(bot)}>
            <Avatar bot={bot}/>
            <span><strong>{bot.name}</strong><small className="truncate">{bot.systemPrompt}</small></span>
            <time>{providerNames[bot.providerId]}</time>
          </button>
          <IconButton label={"设置 " + bot.name} onClick={() => show({ type: "bot", bot })}><Settings/></IconButton>
        </article>)}
      </div>}
    </div>
  );
}
