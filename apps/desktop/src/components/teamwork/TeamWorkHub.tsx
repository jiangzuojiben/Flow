import { useEffect, useMemo, useState } from "react";
import {
  Users,
  ShieldCheck,
  ShieldAlert,
  MessageSquare,
  Bot,
  GitBranch,
  Play,
  Send,
  Plus,
  Save,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Layers,
  Inbox,
  Sparkles,
} from "lucide-react";
import type {
  AgentCliHealth,
  AgentProviderId,
  BotRoleType,
  PermissionPolicy,
  RoleBotRecord,
  TeamDeliverableKind,
  TeamReviewPipelineRecord,
  TeamRoomRecord,
  WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";

interface TeamWorkHubProps {
  worktree: WorktreeRecord;
  roleBots: RoleBotRecord[];
  teamPipelines: TeamReviewPipelineRecord[];
  teamRooms: TeamRoomRecord[];
  installedAgents: AgentCliHealth[];
}

export function TeamWorkHub({
  worktree,
  roleBots,
  teamPipelines,
  teamRooms,
  installedAgents,
}: TeamWorkHubProps) {
  const {
    roomMessagesByRoom,
    dispatchCommand,
    fetchRoomMessages,
    selectWorktree,
    setActiveNav,
  } = useFlowStore();

  const [subTab, setSubTab] = useState<"pipeline" | "rooms" | "bots">("pipeline");

  // --- Topology A: Supervisor + Writer + Read-Only Reviewer Pipeline State ---
  const defaultCoord = roleBots.find((b) => b.role === "coordinator")?.id ?? roleBots[0]?.id ?? "";
  const defaultWriter = roleBots.find((b) => b.role === "implementer")?.id ?? roleBots[0]?.id ?? "";
  const defaultReviewer = roleBots.find((b) => b.role === "reviewer")?.id ?? roleBots[0]?.id ?? "";

  const [pipeTitle, setPipeTitle] = useState("修复 CSV 导出并交叉评审");
  const [pipeObjective, setPipeObjective] = useState(
    "修复 src/csvExporter.ts 空列表抛错并补齐 RFC-4180 转义 [REQUEST_ONE_REWORK]"
  );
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

  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(projectRooms[0]?.id ?? null);
  const [roomName, setRoomName] = useState("架构与评审圆桌");
  const [roomTopic, setRoomTopic] = useState(
    "讨论 FlowSandbox 空 CSV 导出策略（仅导出表头 vs 提示无数据）及回归测试范围，收敛唯一执行方案。"
  );
  const [roomModeratorId, setRoomModeratorId] = useState(defaultCoord);
  const [roomMemberIds, setRoomMemberIds] = useState<string[]>(
    roleBots
      .filter((b) => ["architect", "implementer", "reviewer"].includes(b.role))
      .map((b) => b.id)
  );
  const [roomMaxRounds, setRoomMaxRounds] = useState(2);
  const [roomDeliverable, setRoomDeliverable] = useState<TeamDeliverableKind>("plan");
  const [roomInput, setRoomInput] = useState("");
  const [sendingRoom, setSendingRoom] = useState(false);

  // --- Role Bots Editor State ---
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const [botName, setBotName] = useState("");
  const [botRole, setBotRole] = useState<BotRoleType>("custom");
  const [botProvider, setBotProvider] = useState<AgentProviderId>("mock");
  const [botPolicy, setBotPolicy] = useState<PermissionPolicy>("plan_readonly");
  const [botPrompt, setBotPrompt] = useState("");
  const [botRulesText, setBotRulesText] = useState("");

  useEffect(() => {
    if (!coordBotId && defaultCoord) setCoordBotId(defaultCoord);
    if (!writerBotId && defaultWriter) setWriterBotId(defaultWriter);
    if (!reviewerBotId && defaultReviewer) setReviewerBotId(defaultReviewer);
    if (!roomModeratorId && defaultCoord) setRoomModeratorId(defaultCoord);
  }, [defaultCoord, defaultWriter, defaultReviewer, coordBotId, writerBotId, reviewerBotId, roomModeratorId]);

  const activeRoom =
    projectRooms.find((r) => r.id === selectedRoomId) ?? projectRooms[0] ?? null;

  useEffect(() => {
    if (activeRoom) {
      void fetchRoomMessages(activeRoom.id);
    }
  }, [activeRoom?.id, fetchRoomMessages]);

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

  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roomName.trim() || !roomTopic.trim()) return;
    const res = await dispatchCommand({
      type: "team.room.create",
      projectId: worktree.projectId,
      worktreeId: worktree.id,
      name: roomName.trim(),
      topic: roomTopic.trim(),
      moderatorBotId: roomModeratorId || defaultCoord,
      memberBotIds: roomMemberIds,
      maxRounds: roomMaxRounds,
      deliverableKind: roomDeliverable,
    });
    setSelectedRoomId(res.room.id);
    void fetchRoomMessages(res.room.id);
  };

  const handleSendRoomMessage = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!activeRoom || !roomInput.trim() || sendingRoom) return;
    const text = roomInput.trim();
    setRoomInput("");
    setSendingRoom(true);
    try {
      await dispatchCommand({
        type: "team.room.send",
        roomId: activeRoom.id,
        message: text,
        triggerRounds: true,
      });
    } finally {
      setSendingRoom(false);
    }
  };

  const openBotEditor = (bot?: RoleBotRecord) => {
    if (bot) {
      setEditingBotId(bot.id);
      setBotName(bot.name);
      setBotRole(bot.role);
      setBotProvider(bot.providerId);
      setBotPolicy(bot.policy);
      setBotPrompt(bot.systemPrompt);
      setBotRulesText(bot.memoryRules.join("\n"));
    } else {
      setEditingBotId("NEW");
      setBotName("安全审计专家");
      setBotRole("custom");
      setBotProvider("mock");
      setBotPolicy("plan_readonly");
      setBotPrompt("负责检查权限边界、命令注入与依赖安全风险，只读评审不改代码。");
      setBotRulesText("禁止硬编码密钥\n外部输入必须做参数化校验");
    }
  };

  const handleSaveBot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!botName.trim() || !botPrompt.trim()) return;
    await dispatchCommand({
      type: "bot.save",
      id: editingBotId && editingBotId !== "NEW" ? editingBotId : undefined,
      name: botName.trim(),
      role: botRole,
      providerId: botProvider,
      policy: botPolicy,
      systemPrompt: botPrompt.trim(),
      memoryRules: botRulesText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
    });
    setEditingBotId(null);
  };

  const botById = (id: string) => roleBots.find((b) => b.id === id);

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-[#070b12]">
      {/* Sub-navigation Bar */}
      <div className="flex items-center justify-between border-b border-slate-800/90 bg-slate-950/90 px-5 py-2.5">
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-cyan-400" />
          <h2 className="text-sm font-bold text-slate-100">TeamWork · 多角色协同与护栏治理</h2>
        </div>

        <div className="flex items-center gap-1 rounded-xl border border-slate-800 bg-slate-900 p-1 text-xs">
          <button
            type="button"
            onClick={() => setSubTab("pipeline")}
            className={`flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
              subTab === "pipeline"
                ? "bg-cyan-500 text-slate-950 font-semibold"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            <span>写审闭环流水线 ({projectPipelines.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab("rooms")}
            className={`flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
              subTab === "rooms"
                ? "bg-cyan-500 text-slate-950 font-semibold"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            <span>受控群组圆桌 ({projectRooms.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab("bots")}
            className={`flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
              subTab === "bots"
                ? "bg-cyan-500 text-slate-950 font-semibold"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            <Bot className="h-3.5 w-3.5" />
            <span>常驻角色库 ({roleBots.length})</span>
          </button>
        </div>
      </div>

      {/* TAB 1: Supervisor + Isolated Writer + Cross-Model Read-Only Reviewer */}
      {subTab === "pipeline" && (
        <div className="flex flex-1 overflow-hidden">
          {/* Launcher Column */}
          <form
            onSubmit={(e) => void handleStartPipeline(e)}
            className="w-96 shrink-0 overflow-y-auto border-r border-slate-800/80 bg-slate-950/70 p-4 space-y-3.5 text-xs"
          >
            <div>
              <h3 className="font-bold text-slate-100">启动「一人写，一人找反例」闭环</h3>
              <p className="mt-1 text-[11px] text-slate-400">
                自动派生独立隔离 Worktree：实现 Bot 改码跑测试 → 只读评审 Bot 审查真实 Git Diff（内置文件指纹防篡改校验）→ 超过返工上限自动熔断进{" "}
                <strong>Needs You</strong>。
              </p>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-300">任务标题 (Item)</label>
              <input
                type="text"
                required
                value={pipeTitle}
                onChange={(e) => setPipeTitle(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-100"
              />
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-300">任务目标与约束</label>
              <textarea
                rows={3}
                required
                value={pipeObjective}
                onChange={(e) => setPipeObjective(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 p-2.5 text-xs text-slate-100"
              />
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
              </div>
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
                <label className="block text-[11px] font-medium text-slate-300">返工熔断上限</label>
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
              <div className="text-[11px] font-semibold text-slate-300">三权分立角色指派</div>
              <div>
                <label className="block text-[10px] text-slate-400">协调主管 (Coordinator)</label>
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
                <label className="block text-[10px] text-emerald-400">实现写手 (Isolated Writer)</label>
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
                <label className="block text-[10px] text-amber-400">独立只读评审 (Read-Only Reviewer)</label>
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
              disabled={startingPipeline}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
            >
              {startingPipeline ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5 fill-current" />
              )}
              <span>启动独立 Worktree 写审闭环</span>
            </button>
          </form>

          {/* Pipelines Timeline List */}
          <div className="flex-1 overflow-y-auto p-5 space-y-4">
            {projectPipelines.length === 0 ? (
              <div className="mx-auto mt-14 max-w-md rounded-2xl border border-dashed border-slate-800 p-8 text-center">
                <ShieldCheck className="mx-auto h-9 w-9 text-cyan-400" />
                <h3 className="mt-3 text-sm font-semibold text-slate-100">暂无运行中的写审闭环</h3>
                <p className="mt-1.5 text-xs text-slate-400">
                  在左侧点击「启动独立 Worktree 写审闭环」，立即体验自动隔离改码、跨角色只读审 Diff 与超限返工熔断。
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
                          setActiveNav("workspace");
                        }}
                        className="flex items-center gap-1 rounded-lg bg-cyan-500/15 px-3 py-1.5 text-xs font-medium text-cyan-300 hover:bg-cyan-500/25"
                      >
                        <GitBranch className="h-3.5 w-3.5" />
                        <span>查看隔离 Worktree Diff</span>
                      </button>

                      {pipe.gateId && (
                        <button
                          type="button"
                          onClick={() => setActiveNav("inbox")}
                          className="flex items-center gap-1 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
                        >
                          <Inbox className="h-3.5 w-3.5" />
                          <span>去 Needs You 拍板</span>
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
                          <span className="font-bold text-slate-200">Round #{r.roundNumber}</span>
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

      {/* TAB 2: Moderated Group Rooms */}
      {subTab === "rooms" && (
        <div className="flex flex-1 overflow-hidden">
          {/* Left Room List + Creator */}
          <aside className="flex w-80 shrink-0 flex-col border-r border-slate-800/80 bg-slate-950/75 overflow-y-auto p-3.5 space-y-4">
            <form
              onSubmit={(e) => void handleCreateRoom(e)}
              className="rounded-xl border border-slate-800 bg-slate-900/60 p-3 space-y-2.5 text-xs"
            >
              <div className="flex items-center gap-1.5 font-bold text-slate-100">
                <Plus className="h-3.5 w-3.5 text-cyan-400" />
                <span>新建受控群组圆桌</span>
              </div>
              <input
                type="text"
                value={roomName}
                onChange={(e) => setRoomName(e.target.value)}
                placeholder="群组名称"
                className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs"
              />
              <textarea
                rows={2}
                value={roomTopic}
                onChange={(e) => setRoomTopic(e.target.value)}
                placeholder="议题与唯一交付要求..."
                className="w-full rounded border border-slate-700 bg-slate-950 p-2 text-xs"
              />
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[10px] text-slate-400">主持者 (Moderator)</label>
                  <select
                    value={roomModeratorId}
                    onChange={(e) => setRoomModeratorId(e.target.value)}
                    className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px]"
                  >
                    {roleBots.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-[10px] text-slate-400">最大回合 / 交付物</label>
                  <div className="mt-0.5 flex gap-1">
                    <select
                      value={roomMaxRounds}
                      onChange={(e) => setRoomMaxRounds(Number(e.target.value))}
                      className="w-16 rounded border border-slate-700 bg-slate-950 px-1 py-1 text-[11px]"
                    >
                      <option value={1}>1轮</option>
                      <option value={2}>2轮</option>
                      <option value={3}>3轮</option>
                    </select>
                    <select
                      value={roomDeliverable}
                      onChange={(e) => setRoomDeliverable(e.target.value as TeamDeliverableKind)}
                      className="flex-1 rounded border border-slate-700 bg-slate-950 px-1 py-1 text-[11px]"
                    >
                      <option value="plan">输出 Plan</option>
                      <option value="decision_gate">输出决策门</option>
                      <option value="report">输出报告</option>
                    </select>
                  </div>
                </div>
              </div>

              <div>
                <div className="text-[10px] text-slate-400 mb-1">参会专家角色：</div>
                <div className="flex flex-wrap gap-1">
                  {roleBots.map((b) => {
                    const checked = roomMemberIds.includes(b.id);
                    return (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() =>
                          setRoomMemberIds((prev) =>
                            prev.includes(b.id) ? prev.filter((id) => id !== b.id) : [...prev, b.id]
                          )
                        }
                        className={`rounded px-2 py-0.5 text-[10px] transition ${
                          checked
                            ? "bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-500/40"
                            : "bg-slate-800 text-slate-400"
                        }`}
                      >
                        {b.name}
                      </button>
                    );
                  })}
                </div>
              </div>

              <button
                type="submit"
                className="w-full rounded-lg bg-cyan-500 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
              >
                创建讨论室
              </button>
            </form>

            {/* Existing Rooms */}
            <div className="space-y-1.5">
              {projectRooms.map((r) => (
                <div
                  key={r.id}
                  onClick={() => setSelectedRoomId(r.id)}
                  className={`group flex cursor-pointer items-center justify-between rounded-xl border px-3 py-2 text-xs transition ${
                    activeRoom?.id === r.id
                      ? "border-cyan-500/50 bg-slate-900 text-cyan-100"
                      : "border-slate-800 bg-slate-950/60 text-slate-400 hover:border-slate-700"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate font-semibold">{r.name}</div>
                    <div className="text-[10px] text-slate-500">
                      Round {r.currentRound}/{r.maxRounds} · {r.status}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void dispatchCommand({ type: "team.room.delete", roomId: r.id });
                    }}
                    className="hidden rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300 group-hover:block"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          </aside>

          {/* Active Group Room Conversation */}
          <div className="flex flex-1 flex-col overflow-hidden">
            {activeRoom ? (
              <>
                <div className="flex items-center justify-between border-b border-slate-800/80 bg-slate-950/80 px-5 py-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-bold text-slate-100">{activeRoom.name}</h3>
                      <span className="rounded bg-cyan-500/15 px-2 py-0.5 font-mono text-[10px] text-cyan-300">
                        Round {activeRoom.currentRound}/{activeRoom.maxRounds}
                      </span>
                      <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] uppercase text-slate-300">
                        Deliverable: {activeRoom.deliverableKind}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-400">{activeRoom.topic}</p>
                  </div>

                  {activeRoom.deliverablePlanId && (
                    <button
                      type="button"
                      onClick={() => setActiveNav("plans")}
                      className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                    >
                      <Layers className="h-3.5 w-3.5" />
                      <span>已收敛为候选 Plan · 去 Arena 查看</span>
                    </button>
                  )}

                  {activeRoom.deliverableGateId && (
                    <button
                      type="button"
                      onClick={() => setActiveNav("inbox")}
                      className="flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
                    >
                      <Inbox className="h-3.5 w-3.5" />
                      <span>已推送 Needs You 裁决</span>
                    </button>
                  )}
                </div>

                <div className="flex-1 overflow-y-auto p-5 space-y-3">
                  {(roomMessagesByRoom[activeRoom.id] ?? []).map((msg) => (
                    <div
                      key={msg.id}
                      className={`rounded-2xl border p-3.5 text-xs ${
                        msg.senderType === "system"
                          ? "border-slate-800/60 bg-slate-950/70 text-center text-[11px] text-slate-400"
                          : msg.senderType === "human"
                            ? "ml-auto max-w-[80%] border-cyan-500/35 bg-cyan-500/15 text-cyan-50"
                            : "max-w-[85%] border-slate-800 bg-slate-900/80 text-slate-200"
                      }`}
                    >
                      {msg.senderType !== "system" && (
                        <div className="mb-1 flex items-center gap-2 text-[10px]">
                          <span className="font-bold text-cyan-300">{msg.senderName}</span>
                          {msg.senderRole && (
                            <span className="rounded bg-slate-800 px-1.5 py-0.2 uppercase text-slate-400">
                              {msg.senderRole}
                            </span>
                          )}
                          <span className="text-slate-500">Round {msg.round}</span>
                        </div>
                      )}
                      <div className="whitespace-pre-wrap leading-relaxed">{msg.content}</div>
                    </div>
                  ))}
                </div>

                {/* Room Composer + @mention quick chips */}
                <form
                  onSubmit={(e) => void handleSendRoomMessage(e)}
                  className="border-t border-slate-800/80 bg-slate-950/90 p-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                    <span className="text-slate-500">定向点名：</span>
                    {activeRoom.memberBotIds.map((id) => {
                      const b = botById(id);
                      if (!b) return null;
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setRoomInput((prev) => `${prev}@${b.role} `)}
                          className="rounded bg-slate-800 px-2 py-0.5 text-cyan-300 hover:bg-slate-700"
                        >
                          @{b.role} ({b.name})
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={roomInput}
                      onChange={(e) => setRoomInput(e.target.value)}
                      disabled={sendingRoom}
                      placeholder="输入议题指令（支持 @architect / @reviewer 定向点名，或直接发议题自动推进至收敛）..."
                      className="flex-1 rounded-xl border border-slate-800 bg-slate-900 px-3.5 py-2 text-xs text-slate-100 focus:border-cyan-500 focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={sendingRoom || !roomInput.trim()}
                      className="flex items-center gap-1.5 rounded-xl bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-45"
                    >
                      {sendingRoom ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Send className="h-3.5 w-3.5" />
                      )}
                      <span>发起讨论</span>
                    </button>
                  </div>
                </form>
              </>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
                <MessageSquare className="h-9 w-9 text-cyan-400" />
                <h3 className="mt-3 text-sm font-semibold text-slate-100">创建你的第一个受控群组圆桌</h3>
                <p className="mt-1.5 max-w-md text-xs text-slate-400">
                  强制指定主持者、回合上限与唯一交付物，防止多 Agent 群聊失控烧 Token，自动收敛输出 Plan 或 Needs You 裁决项。
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: Persistent Role Bots & Memory Rules */}
      {subTab === "bots" && (
        <div className="flex-1 overflow-y-auto p-5">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-100">常驻角色库 (Role Bots &amp; 持久规则记忆)</h3>
              <p className="mt-0.5 text-xs text-slate-400">
                可为每个角色独立绑定不同底层 CLI（例如实现工程师用 Claude，只读评审员用 Codex 实现跨模型对抗评审）。
              </p>
            </div>
            <button
              type="button"
              onClick={() => openBotEditor()}
              className="flex items-center gap-1.5 rounded-lg bg-cyan-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建自定义角色 Bot</span>
            </button>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {roleBots.map((bot) => (
              <div
                key={bot.id}
                className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-slate-900/70 p-4 text-xs"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Sparkles className="h-4 w-4 text-cyan-400" />
                      <span className="font-bold text-slate-100">{bot.name}</span>
                    </div>
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                        bot.policy === "plan_readonly"
                          ? "bg-amber-500/15 text-amber-300"
                          : "bg-emerald-500/15 text-emerald-300"
                      }`}
                    >
                      {bot.policy === "plan_readonly" ? "READ-ONLY" : "WRITE"}
                    </span>
                  </div>

                  <div className="mt-1.5 flex items-center gap-1.5 font-mono text-[10px]">
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 uppercase text-cyan-300">
                      {bot.providerId}
                    </span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 uppercase text-slate-400">
                      role: {bot.role}
                    </span>
                  </div>

                  <p className="mt-2.5 leading-relaxed text-slate-300">{bot.systemPrompt}</p>

                  {bot.memoryRules.length > 0 && (
                    <div className="mt-3 rounded-lg bg-slate-950/70 p-2.5">
                      <div className="text-[10px] font-semibold text-slate-400">长期规则记忆 (Memory Rules)</div>
                      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-slate-400">
                        {bot.memoryRules.map((rule, idx) => (
                          <li key={idx}>{rule}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-slate-800/80 pt-2.5">
                  <button
                    type="button"
                    onClick={() => openBotEditor(bot)}
                    className="rounded-lg border border-slate-700 px-3 py-1 text-[11px] text-cyan-300 hover:bg-slate-800"
                  >
                    编辑角色 / 切换 CLI
                  </button>
                  {!bot.isBuiltin && (
                    <button
                      type="button"
                      onClick={() => void dispatchCommand({ type: "bot.delete", botId: bot.id })}
                      className="rounded p-1 text-rose-400 hover:bg-rose-500/20"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Bot Editor Modal */}
      {editingBotId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs">
          <form
            onSubmit={(e) => void handleSaveBot(e)}
            className="w-full max-w-lg rounded-xl border border-slate-800 bg-slate-900 p-5 shadow-2xl space-y-3.5 text-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
              <h3 className="text-sm font-bold text-slate-100">
                {editingBotId === "NEW" ? "新建角色 Bot" : `编辑角色 · ${botName}`}
              </h3>
              <button
                type="button"
                onClick={() => setEditingBotId(null)}
                className="text-slate-400 hover:text-slate-200"
              >
                关闭
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-[11px] text-slate-300">角色名称</label>
                <input
                  type="text"
                  required
                  value={botName}
                  onChange={(e) => setBotName(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5"
                />
              </div>
              <div>
                <label className="text-[11px] text-slate-300">绑定 Agent Harness</label>
                <select
                  value={botProvider}
                  onChange={(e) => setBotProvider(e.target.value as AgentProviderId)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5"
                >
                  {installedAgents.map((a) => (
                    <option key={a.providerId} value={a.providerId}>
                      {a.displayName} {a.installed ? "" : "(未安装)"}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-[11px] text-slate-300">角色类型</label>
                <select
                  value={botRole}
                  onChange={(e) => setBotRole(e.target.value as BotRoleType)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5"
                >
                  <option value="coordinator">Coordinator (主管)</option>
                  <option value="architect">Architect (架构)</option>
                  <option value="implementer">Implementer (写手)</option>
                  <option value="reviewer">Reviewer (只读评审)</option>
                  <option value="qa">QA (测试)</option>
                  <option value="custom">Custom (自定义)</option>
                </select>
              </div>
              <div>
                <label className="text-[11px] text-slate-300">权限硬边界</label>
                <select
                  value={botPolicy}
                  onChange={(e) => setBotPolicy(e.target.value as PermissionPolicy)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5"
                >
                  <option value="plan_readonly">只读 (plan_readonly)</option>
                  <option value="worktree_write">隔离工作区可写 (worktree_write)</option>
                </select>
              </div>
            </div>

            <div>
              <label className="text-[11px] text-slate-300">职责提示词 (Who it is and what it does)</label>
              <textarea
                rows={3}
                required
                value={botPrompt}
                onChange={(e) => setBotPrompt(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 p-2"
              />
            </div>

            <div>
              <label className="text-[11px] text-slate-300">长期规则记忆（每行一条）</label>
              <textarea
                rows={3}
                value={botRulesText}
                onChange={(e) => setBotRulesText(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 p-2 font-mono text-[11px]"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingBotId(null)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-slate-300"
              >
                取消
              </button>
              <button
                type="submit"
                className="flex items-center gap-1 rounded-lg bg-cyan-500 px-4 py-1.5 font-semibold text-slate-950"
              >
                <Save className="h-3.5 w-3.5" />
                <span>保存角色配置</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
