import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { GitBranch, GitMerge, Inbox, Loader2, Play, Plus, Settings, ShieldCheck, Trash2, Users } from "lucide-react";
import type { RoleBotRecord, TeamReviewPipelineRecord, TeamRoomRecord, WorktreeRecord } from "@flow/shared";
import { botsForProject, dispatchActive } from "@flow/shared";
import { useFlowStore, useTicketScope } from "../../store/useFlowStore";
import { botChat, createRoom, deleteRoom, desk, newTerminal, notice, openIntegration, openRoom, removeWorktree, report, show } from "../../workbench/actions";
import { Avatar, IconButton, relativeTime } from "../../workbench/ui";
import { providerNames } from "../../workbench/tabs";
import { TicketBoard } from "./TicketBoard";
import { HubVersionBanner } from "./TeamHubDialog";
import { useNoticeEditor } from "../../workbench/notifications";
import { useTicketReview } from "./TicketReview";
import { ProjectBadge, useProjectVerifyCommand, worktreeForProject } from "./ticketShared";
import { UiReviewHub } from "../ui-review/UiReviewHub";
import { DispatchHub } from "./DispatchHub";
import { useDispatchDesk } from "./dispatchDesk";

interface TeamWorkHubProps {
  worktree: WorktreeRecord;
  roleBots: RoleBotRecord[];
  teamPipelines: TeamReviewPipelineRecord[];
  teamRooms: TeamRoomRecord[];
}

const pipelineLabels: Record<TeamReviewPipelineRecord["status"], string> = {
  running: "评审中", approved: "已通过", escalated_gate: "等待决定",
  handed_off: "人工接管", canceled: "已放弃", failed: "未完成",
};

function usePipelineBot(bots: RoleBotRecord[], role: RoleBotRecord["role"]) {
  const [choice, setChoice] = useState<string>();
  const selected = bots.find(b => b.id === choice);
  useEffect(() => {
    if (choice && !selected) setChoice(undefined);
  }, [choice, selected]);
  const bot = selected ?? bots.find(b => b.role === role) ?? bots[0];
  return [bot?.id ?? "", setChoice] as const;
}

export function TeamWorkHub({
  worktree,
  roleBots: allBots,
  teamPipelines,
  teamRooms,
}: TeamWorkHubProps) {
  const {
    dispatchCommand,
    selectWorktree,
    setActiveNav,
    snapshot,
  } = useFlowStore();
  const { projects, worktrees, decisionGates } = snapshot;
  const roleBots = botsForProject(allBots, worktree.projectId);

  const [activeTab, setActiveTab] = useState<"tickets" | "dispatch" | "ui-review" | "pipeline" | "rooms" | "bots">("tickets");
  const [ticketId, setTicketId] = useState<string>();
  function setSubTab(tab: typeof activeTab, id?: string) {
    setTicketId(id);
    setActiveTab(tab);
  }
  // A jump can come from the workspace or from a different project in the all-tickets view.
  // Consume it once the correct project's review hub has mounted with its initial filter.
  const target = useTicketReview(s => s.uiTarget);
  const reviewTarget = target?.projectId === worktree.projectId ? target : undefined;
  const dispatchTarget = useDispatchDesk(s => s.targetProject) === worktree.projectId;
  const subTab = reviewTarget ? "ui-review" : dispatchTarget ? "dispatch" : activeTab;
  const running = snapshot.dispatches?.filter(r => r.projectId === worktree.projectId && dispatchActive(r.state)).length;
  useLayoutEffect(() => {
    if (!dispatchTarget) return;
    setSubTab("dispatch");
    useDispatchDesk.setState({ targetProject: undefined });
  }, [dispatchTarget]);
  useLayoutEffect(() => {
    if (!target) return;
    if (!reviewTarget) {
      const wt = worktreeForProject(target.projectId);
      if (wt) return selectWorktree(wt.id, false, true);
      notice("找不到该单子所属项目的工作区");
    } else {
      setSubTab("ui-review");
    }
    useTicketReview.setState({ uiTarget: undefined });
  }, [target, reviewTarget, selectWorktree]);
  const reviews = (snapshot.uiReviewItems ?? []).filter(item => item.projectId === worktree.projectId);
  const ticketScope = useTicketScope(s => s.scope);
  const projectIds = useMemo(() => new Set(projects.map(p => p.id)), [projects]);
  const scopedTickets = useMemo(
    () => ticketScope === "all"
      ? snapshot.teamTickets.filter(t => projectIds.has(t.projectId))
      : snapshot.teamTickets.filter(t => t.projectId === worktree.projectId),
    [snapshot.teamTickets, ticketScope, projectIds, worktree.projectId]
  );
  const scopedTemps = useMemo(
    () => ticketScope === "all"
      ? snapshot.localTempTickets.filter(t => projectIds.has(t.projectId))
      : snapshot.localTempTickets.filter(t => t.projectId === worktree.projectId),
    [snapshot.localTempTickets, ticketScope, projectIds, worktree.projectId]
  );
  const scopedEpics = useMemo(
    () => ticketScope === "all"
      ? snapshot.ticketEpics.filter(e => projectIds.has(e.projectId))
      : snapshot.ticketEpics.filter(e => e.projectId === worktree.projectId),
    [snapshot.ticketEpics, ticketScope, projectIds, worktree.projectId]
  );

  // --- Topology A: Supervisor + Writer + Read-Only Reviewer Pipeline State ---
  const defaultCoord = roleBots.find((b) => b.role === "coordinator")?.id ?? roleBots[0]?.id ?? "";
  const canIsolate = projects.find(p => p.id === worktree.projectId)?.isGitRepo;
  const writers = roleBots.filter(b => b.policy === "worktree_write");
  const defaultWriter = writers.find(b => b.role === "implementer")?.id ?? writers[0]?.id ?? "";
  const defaultReviewer = roleBots.find((b) => b.role === "reviewer")?.id ?? roleBots[0]?.id ?? "";
  const [coordBotId, setCoordBotId] = usePipelineBot(roleBots, "coordinator");
  const [writerBotId, setWriterBotId] = usePipelineBot(writers, "implementer");
  const [reviewerBotId, setReviewerBotId] = usePipelineBot(roleBots, "reviewer");

  const [pipeTitle, setPipeTitle] = useState("");
  const [pipeObjective, setPipeObjective] = useState("");
  const defaultVerifyCommand = useProjectVerifyCommand(worktree.projectId) ?? "npm test";
  const [pipeVerify, setPipeVerify] = useState<string>();
  const [maxReworkRounds, setMaxReworkRounds] = useState(2);
  const [startingPipeline, setStartingPipeline] = useState(false);
  const writerAvailable = Boolean(writerBotId);
  const edited = pipeTitle || pipeObjective || (pipeVerify !== undefined && pipeVerify !== defaultVerifyCommand) || maxReworkRounds !== 2 ||
    coordBotId !== defaultCoord || writerBotId !== defaultWriter || reviewerBotId !== defaultReviewer;
  useNoticeEditor(edited ? "团队协作" : undefined, startingPipeline);

  // --- Topology B: Moderated Group Room State ---
  const projectRooms = useMemo(
    () => teamRooms.filter((r) => r.projectId === worktree.projectId),
    [teamRooms, worktree.projectId]
  );
  const projectPipelines = useMemo(
    () => teamPipelines.filter(p => p.projectId === worktree.projectId).map(pipe => ({
      pipe,
      checkout: worktrees.find(wt => wt.id === pipe.worktreeId),
      gate: decisionGates.find(g => g.id === pipe.gateId),
    })),
    [teamPipelines, worktree.projectId, worktrees, decisionGates]
  );

  const handleStartPipeline = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canIsolate || !writerAvailable || !pipeTitle.trim() || !pipeObjective.trim() || startingPipeline) return;
    setStartingPipeline(true);
    try {
      const { pipeline } = await dispatchCommand({
        type: "team.pipeline.start",
        projectId: worktree.projectId,
        worktreeId: worktree.id,
        title: pipeTitle.trim(),
        objective: pipeObjective.trim(),
        verifyCommand: pipeVerify?.trim() || defaultVerifyCommand,
        coordinatorBotId: coordBotId,
        writerBotId,
        reviewerBotId,
        maxReworkRounds,
      });
      if (pipeline.warning) notice(pipeline.warning);
    } finally {
      setStartingPipeline(false);
    }
  };

  const botById = (id: string) => roleBots.find((b) => b.id === id);

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-[var(--canvas)]">
      <div className="scope-tabs team-navigation">
        <button onClick={() => setSubTab("tickets")} aria-pressed={subTab === "tickets"}>
          单子 ({scopedTickets.length + scopedTemps.filter(t => t.status !== "done").length})
        </button>
        <button onClick={() => { useTicketScope.getState().setScope("project"); setSubTab("dispatch"); }}
          aria-pressed={subTab === "dispatch"}>任务分派{running ? " (" + running + ")" : ""}</button>
        <button onClick={() => setSubTab("ui-review")} aria-pressed={subTab === "ui-review"}>
          UI 评审 ({reviews.length})
        </button>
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

      <HubVersionBanner hub={snapshot.teamHub} variant="topbar"/>

      {subTab === "dispatch" && <DispatchHub key={worktree.projectId} worktree={worktree}/>}
      {subTab === "tickets" && <TicketBoard wt={worktree} scope={ticketScope} tickets={scopedTickets}
        temps={scopedTemps} epics={scopedEpics} initialTicketId={ticketId}/>}
      {subTab === "ui-review" && <UiReviewHub key={worktree.projectId} projectId={worktree.projectId} worktreeId={worktree.id} items={reviews}
        initialTarget={reviewTarget} openTicket={id => setSubTab("tickets", id)}/>}

      {/* Supervisor + Isolated Writer + Cross-Model Read-Only Reviewer */}
      {subTab === "pipeline" && (
        <div className="flex flex-1 overflow-hidden pipeline">
          {/* Launcher Column */}
          <form
            onSubmit={(e) => report(handleStartPipeline(e))}
            className="w-96 shrink-0 overflow-y-auto border-r border-slate-800/80 bg-slate-950/70 p-4 space-y-3.5 text-xs"
          >
            <div>
              <h3 className="flex items-center gap-2 font-bold text-slate-100">
                新建实现与评审任务
                {ticketScope === "all" && <ProjectBadge projectId={worktree.projectId}/>}
              </h3>
              {canIsolate ? (
                <p className="mt-1 text-[11px] text-slate-400">
                  Flow 会创建独立工作树，由实现者修改代码，评审员只读检查差异。超过返工次数后，任务将出现在「活动」中。
                </p>
              ) : (
                <p role="status" className="mt-1 text-amber-300">
                  无法创建独立工作树。请切换到已有提交的 Git 仓库后再开始评审。当前文件夹不会被修改。
                </p>
              )}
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
                <textarea
                  aria-label="验收命令"
                  rows={1}
                  spellCheck={false}
                  value={pipeVerify ?? defaultVerifyCommand}
                  placeholder={`留空使用 ${defaultVerifyCommand}`}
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
                  aria-label="协调人"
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
                  aria-label="实现者"
                  value={writerAvailable ? writerBotId : ""}
                  onChange={(e) => setWriterBotId(e.target.value)}
                  className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs"
                >
                  {!writerAvailable && <option value="" disabled>请选择可写的 Bot</option>}
                  {roleBots.map((b) => (
                    <option key={b.id} value={b.id} disabled={b.policy !== "worktree_write"}>
                      {b.name} ({b.providerId}){b.policy !== "worktree_write" && " · 只读"}
                    </option>
                  ))}
                </select>
                {!writerAvailable && <p role="status" className="mt-1 text-amber-300">实现者需要工作区可写权限。请在 Bots 中配置或选择可写的 Bot。</p>}
              </div>
              <div>
                <label className="block text-[10px] text-amber-400">评审员（只读）</label>
                <select
                  aria-label="评审员（只读）"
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
              disabled={!canIsolate || !writerAvailable || startingPipeline || !pipeTitle.trim() || !pipeObjective.trim()}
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
              projectPipelines.map(({ pipe, checkout, gate }) => (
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
                            pipe.status === "approved" && !gate
                              ? "bg-emerald-500/20 text-emerald-300"
                              : pipe.status === "escalated_gate" || pipe.status === "approved"
                                ? "bg-amber-500/20 text-amber-300"
                                : pipe.status === "running" || pipe.status === "handed_off"
                                  ? "bg-cyan-500/20 text-cyan-300"
                                  : "bg-rose-500/20 text-rose-300"
                          }`}
                        >
                          {pipe.status === "approved" && gate?.resolution?.optionId === "accept_with_risk"
                            ? "已接受风险" : pipelineLabels[pipe.status]}
                          {" · "}第 {pipe.currentRound}/{pipe.maxReworkRounds} 轮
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

                      {checkout && !checkout.isMainCheckout && (pipe.status === "approved" || pipe.status === "handed_off") && (
                        <button type="button" className="secondary text-xs" onClick={() => openIntegration(checkout)}>
                          <GitMerge size={14}/>评审与合并
                        </button>
                      )}
                      {pipe.status === "handed_off" && checkout && (
                        <button type="button" className="secondary text-xs" onClick={() => {
                          selectWorktree(checkout.id);
                          report(newTerminal());
                        }}>
                          在此工作树打开终端
                        </button>
                      )}
                      {pipe.status === "canceled" && checkout && !checkout.isMainCheckout && (
                        <button type="button" className="secondary text-xs" onClick={() => removeWorktree(checkout)}>
                          移除工作树
                        </button>
                      )}
                      {pipe.status === "escalated_gate" && gate?.status === "needs_you" && (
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

                  {pipe.error && <p role="status" className="text-xs text-rose-300">{pipe.error}</p>}
                  {pipe.finalReport && (
                    <pre className="rounded-xl border border-slate-700 p-3 text-xs text-slate-300 whitespace-pre-wrap">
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
        <div className="row"><h2>我的 Bots</h2>
          {ticketScope === "all" && <ProjectBadge projectId={worktree.projectId}/>}
          <div className="spacer"/>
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
