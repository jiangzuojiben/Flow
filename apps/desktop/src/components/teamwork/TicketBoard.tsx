import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, BookOpen, CheckSquare, ChevronDown, ChevronRight, Columns3, GitBranch, LoaderCircle,
  Paperclip, Pause, Play, Plus, RefreshCw, Search, Table2, Tickets, X,
} from "lucide-react";
import type {
  EpicAutoRunRecord, LocalTempTicketRecord, TeamTicketRecord, TicketEpicRecord, TicketPriority, TicketStatus, WorktreeRecord,
} from "@flow/shared";
import { useFlowStore, type TicketScope } from "../../store/useFlowStore";
import { flow, notice, openChat, report, show } from "../../workbench/actions";
import {
  findProjectPreview, previewSourceInfo, refreshMainPreview, resolveTicketPreviewWorktree, startMainPreview,
} from "../../workbench/mainPreview";
import { worktreeName } from "../../workbench/tabs";
import { AssigneeField, HubBadge, isAssignedTo } from "./TeamHubDialog";
import { TempCard, TempTicketDialog } from "./TempTickets";
import { QuickTicketDialog, type QuickTicketSeed } from "./QuickTicketDialog";
import { EpicDeliveryControls } from "./EpicLandDialog";
import { TicketDrawer } from "./TicketDrawer";
import { setTicketStatus } from "./TicketReview";
import {
  batchClaimTickets, enterTicket, getTicketClaimState, InlineAssigneeCell, isMineTicket, PRIORITIES, ProjectBadge,
  startTicket, STATUS_KEYS, STATUS_LABELS, TicketAgentBadge, ticketKey, worktreeForProject,
} from "./ticketShared";

function TriCheckbox({
  checked,
  indeterminate,
  disabled,
  ariaLabel,
  title,
  onChange,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  title?: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = Boolean(indeterminate && !checked);
  }, [checked, indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="bitable-checkbox"
      aria-label={ariaLabel}
      title={title}
      checked={checked}
      disabled={disabled}
      onClick={e => e.stopPropagation()}
      onChange={onChange}
    />
  );
}

type ViewMode = "table" | "kanban";
type ViewPreset = "all" | "mine" | "review" | "temp";

const VIEW_MODE_KEY = "flow.ticketViewMode";

function loadViewMode(): ViewMode {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === "kanban" ? "kanban" : "table";
  } catch {
    return "table";
  }
}

export function TicketBoard({
  wt,
  scope,
  epics,
  tickets,
  temps,
  initialTicketId,
}: {
  wt: WorktreeRecord;
  scope: TicketScope;
  epics: TicketEpicRecord[];
  tickets: TeamTicketRecord[];
  temps: LocalTempTicketRecord[];
  initialTicketId?: string;
}) {
  const snap = useFlowStore(s => s.snapshot);
  const hub = snap.teamHub;

  const [viewMode, setViewMode] = useState<ViewMode>(loadViewMode);
  const [preset, setPreset] = useState<ViewPreset>("all");
  const [query, setQuery] = useState("");
  const [priorityFilter, setPriorityFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");

  const [creatingTemp, setCreatingTemp] = useState(false);
  const [quickDialogSeed, setQuickDialogSeed] = useState<QuickTicketSeed | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [busyTicketKey, setBusyTicketKey] = useState<string | null>(null);
  const [busyEpicKey, setBusyEpicKey] = useState<string | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [batchClaiming, setBatchClaiming] = useState(false);

  // Collapsible states
  const [collapsedEpics, setCollapsedEpics] = useState<Record<string, boolean>>({});
  const [tempCollapsed, setTempCollapsed] = useState(false);

  // Drawer selection (projectId + ticketId avoids cross-project E-01-T1 collisions)
  const [selectedRef, setSelectedRef] = useState<{ projectId: string; ticketId: string } | null>(
    initialTicketId ? { projectId: wt.projectId, ticketId: initialTicketId } : null
  );
  const selectedTemp = selectedRef && temps.find(t => t.projectId === selectedRef.projectId && t.id === selectedRef.ticketId);

  // Inline quick-create row state
  const [inlineOpen, setInlineOpen] = useState(false);
  const [inlineProjectId, setInlineProjectId] = useState(wt.projectId);
  const [inlineEpicId, setInlineEpicId] = useState("");
  const [inlineTitle, setInlineTitle] = useState("");
  const [inlinePriority, setInlinePriority] = useState<TicketPriority>("P1");
  const [inlineAssignee, setInlineAssignee] = useState(hub.self?.name ?? "");
  const [inlineBusy, setInlineBusy] = useState(false);
  const inlineInputRef = useRef<HTMLInputElement>(null);

  // Kanban drag & drop state
  const draggingRef = useRef<{ projectId: string; ticketId: string } | null>(null);
  const [dropColumn, setDropColumn] = useState<TicketStatus | null>(null);

  const switchView = (mode: ViewMode) => {
    setViewMode(mode);
    try { localStorage.setItem(VIEW_MODE_KEY, mode); } catch { /* ignore */ }
  };

  const resetFilters = () => {
    setQuery("");
    setPriorityFilter("");
    setStatusFilter("");
  };

  const projectNames = useMemo(
    () => new Map(snap.projects.map(p => [p.id, p.name])),
    [snap.projects]
  );

  const sessionsById = useMemo(
    () => new Map(snap.agentSessions.map(s => [s.id, s])),
    [snap.agentSessions]
  );

  const getTicketSessionHealth = (ticket: TeamTicketRecord) => {
    if (ticket.status !== "in_progress" || !ticket.sessionId) return undefined;
    const session = sessionsById.get(ticket.sessionId);
    if (!session) return undefined;
    if (session.status === "running") return { kind: "running" as const, session };
    if (session.lastMessageStatus === "aborted") return { kind: "interrupted" as const, session };
    if (session.status === "error" || session.lastMessageStatus === "error") {
      return { kind: "error" as const, session };
    }
    return undefined;
  };

  const renderSessionHealthBadge = (ticket: TeamTicketRecord) => {
    const health = getTicketSessionHealth(ticket);
    if (!health) return null;
    if (health.kind === "running") {
      return <button
        type="button"
        className="ticket-session-badge is-running"
        title="智能体正在该单子会话中执行（点击查看）"
        onClick={e => {
          e.stopPropagation();
          openChat(health.session.worktreeId, health.session.id);
        }}
      >
        <LoaderCircle size={11} className="animate-spin"/>
        <span>执行中</span>
      </button>;
    }
    if (health.kind === "interrupted") {
      return <button
        type="button"
        className="ticket-session-badge is-interrupted"
        title="单子处于开发中，但后台对话已停止（点击打开会话，或点母单「继续连跑」自动续跑）"
        onClick={e => {
          e.stopPropagation();
          openChat(health.session.worktreeId, health.session.id);
        }}
      >
        <AlertTriangle size={11}/>
        <span>对话已停止</span>
      </button>;
    }
    return <button
      type="button"
      className="ticket-session-badge is-error"
      title={health.session.lastError || "单子会话执行出错（点击打开会话排障）"}
      onClick={e => {
        e.stopPropagation();
        openChat(health.session.worktreeId, health.session.id);
      }}
    >
      <AlertTriangle size={11}/>
      <span>对话异常</span>
    </button>;
  };

  // Preset counts (before text/dropdown filters)
  const mineCount = useMemo(
    () => tickets.filter(t => isAssignedTo(t.assignee, hub.self)).length,
    [tickets, hub.self]
  );
  const reviewCount = useMemo(
    () => tickets.filter(t => t.status === "in_review").length,
    [tickets]
  );
  const activeTempsCount = useMemo(
    () => temps.filter(t => t.status !== "done").length,
    [temps]
  );
  const pendingHandoffCount = useMemo(
    () => temps.filter(t => t.status === "pending_handoff").length,
    [temps]
  );

  const needle = query.trim().toLowerCase();

  const filteredTickets = useMemo(() => {
    if (preset === "temp") return [];
    return tickets.filter(t => {
      if (preset === "mine" && !isAssignedTo(t.assignee, hub.self)) return false;
      if (preset === "review" && t.status !== "in_review") return false;
      if (priorityFilter && t.priority !== priorityFilter) return false;
      if (statusFilter) {
        if (["pending_handoff", "local_fixing"].includes(statusFilter)) return false;
        if (t.status !== statusFilter) return false;
      }
      if (needle) {
        const projName = (projectNames.get(t.projectId) ?? "").toLowerCase();
        const hit =
          t.id.toLowerCase().includes(needle) ||
          t.title.toLowerCase().includes(needle) ||
          (t.assignee ?? "").toLowerCase().includes(needle) ||
          (t.agentSpec?.providerId ?? "").toLowerCase().includes(needle) ||
          (t.agentSpec?.model ?? "").toLowerCase().includes(needle) ||
          t.useCase.toLowerCase().includes(needle) ||
          projName.includes(needle);
        if (!hit) return false;
      }
      return true;
    });
  }, [tickets, preset, hub.self, priorityFilter, statusFilter, needle, projectNames]);

  const filteredTemps = useMemo(() => {
    if (preset === "mine" || preset === "review") return [];
    if (statusFilter && ["open", "in_progress", "in_review"].includes(statusFilter)) return [];
    return temps.filter(t => {
      if (priorityFilter && t.priority !== priorityFilter) return false;
      if (statusFilter) {
        if (t.status !== statusFilter) return false;
      } else if (t.status === "done") {
        return false;
      }
      if (needle) {
        const projName = (projectNames.get(t.projectId) ?? "").toLowerCase();
        const hit =
          t.id.toLowerCase().includes(needle) ||
          t.title.toLowerCase().includes(needle) ||
          t.summary.toLowerCase().includes(needle) ||
          projName.includes(needle);
        if (!hit) return false;
      }
      return true;
    });
  }, [temps, preset, priorityFilter, statusFilter, needle, projectNames]);

  // Siblings lookup by projectId:epicId for prerequisite checks
  const siblingsByEpic = useMemo(() => {
    const map = new Map<string, TeamTicketRecord[]>();
    for (const t of tickets) {
      const k = `${t.projectId}:${t.epicId}`;
      const arr = map.get(k);
      if (arr) arr.push(t);
      else map.set(k, [t]);
    }
    for (const arr of map.values()) {
      arr.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
    }
    return map;
  }, [tickets]);

  const claimStateByKey = useMemo(() => {
    const map = new Map<string, ReturnType<typeof getTicketClaimState>>();
    for (const t of filteredTickets) {
      const siblings = siblingsByEpic.get(`${t.projectId}:${t.epicId}`) ?? [t];
      map.set(ticketKey(t), getTicketClaimState(t, siblings, hub, snap.worktrees));
    }
    return map;
  }, [filteredTickets, siblingsByEpic, hub, snap.worktrees]);

  const visibleClaimableTickets = useMemo(
    () => filteredTickets.filter(t => claimStateByKey.get(ticketKey(t))?.canClaim),
    [filteredTickets, claimStateByKey]
  );

  const visibleClaimableKeySet = useMemo(
    () => new Set(visibleClaimableTickets.map(ticketKey)),
    [visibleClaimableTickets]
  );

  const selectedKeySet = useMemo(
    () => new Set(selectedKeys.filter(k => visibleClaimableKeySet.has(k))),
    [selectedKeys, visibleClaimableKeySet]
  );

  const selectedClaimableTickets = useMemo(
    () => visibleClaimableTickets.filter(t => selectedKeySet.has(ticketKey(t))),
    [visibleClaimableTickets, selectedKeySet]
  );

  const toggleSelectTicket = (key: string) => {
    if (!visibleClaimableKeySet.has(key)) return;
    setSelectedKeys(prev => {
      const cleaned = prev.filter(k => visibleClaimableKeySet.has(k));
      return cleaned.includes(key) ? cleaned.filter(k => k !== key) : [...cleaned, key];
    });
  };

  const toggleSelectTickets = (keys: string[]) => {
    const valid = keys.filter(k => visibleClaimableKeySet.has(k));
    if (!valid.length) return;
    setSelectedKeys(prev => {
      const cleaned = prev.filter(k => visibleClaimableKeySet.has(k));
      const allSelected = valid.every(k => cleaned.includes(k));
      if (allSelected) {
        const drop = new Set(valid);
        return cleaned.filter(k => !drop.has(k));
      }
      const merged = new Set(cleaned);
      for (const k of valid) merged.add(k);
      return [...merged];
    });
  };

  const selectAllVisibleClaimable = () => {
    setSelectedKeys(visibleClaimableTickets.map(ticketKey));
  };

  const clearBatchSelection = () => {
    setSelectedKeys([]);
  };

  const runBatchClaim = async () => {
    if (batchClaiming || !selectedClaimableTickets.length) return;
    setBatchClaiming(true);
    try {
      const targets = selectedClaimableTickets;
      const { claimed, failed } = await batchClaimTickets(targets, wt);
      if (claimed.length) {
        const claimedKeySet = new Set(claimed.map(c => ticketKey(c.ticket)));
        setSelectedKeys(prev => prev.filter(k => !claimedKeySet.has(k)));
      }
      if (claimed.length && !failed.length) {
        notice(`已批量认领 ${claimed.length} 张单子（${claimed.map(c => c.ticket.id).join("、")}），已分别准备隔离工作区与会话`);
      } else if (claimed.length && failed.length) {
        const firstFail = failed[0];
        notice(`已批量认领 ${claimed.length} 张单子，${failed.length} 张未能认领（${firstFail.ticketId}：${firstFail.reason}）`);
      } else if (failed.length) {
        const firstFail = failed[0];
        throw new Error(`批量认领失败（${firstFail.ticketId}：${firstFail.reason}）`);
      }
    } finally {
      setBatchClaiming(false);
    }
  };

  const sortedEpics = useMemo(() => {
    return epics.toSorted((a, b) => {
      if (scope === "all" && a.projectId !== b.projectId) {
        const pa = projectNames.get(a.projectId) ?? "";
        const pb = projectNames.get(b.projectId) ?? "";
        return pa.localeCompare(pb, "zh-CN");
      }
      return b.id.localeCompare(a.id, "en", { numeric: true });
    });
  }, [epics, scope, projectNames]);

  const activeTicket = useMemo(
    () => selectedRef
      ? tickets.find(t => t.projectId === selectedRef.projectId && t.id === selectedRef.ticketId)
      : undefined,
    [tickets, selectedRef]
  );
  const activeEpic = useMemo(
    () => activeTicket
      ? epics.find(e => e.projectId === activeTicket.projectId && e.id === activeTicket.epicId)
      : undefined,
    [epics, activeTicket]
  );
  const activeSiblings = useMemo(
    () => activeTicket ? (siblingsByEpic.get(`${activeTicket.projectId}:${activeTicket.epicId}`) ?? [activeTicket]) : [],
    [activeTicket, siblingsByEpic]
  );

  const syncTickets = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      if (scope === "all") {
        const targets = snap.projects;
        const results = await Promise.allSettled(
          targets.map(p => flow().dispatchCommand({ type: "ticket.sync", projectId: p.id }))
        );
        let total = 0;
        let okCount = 0;
        const errors: string[] = [];
        results.forEach((r, idx) => {
          if (r.status === "fulfilled") {
            okCount++;
            total += r.value.syncedTickets;
          } else {
            errors.push(`${targets[idx]?.name ?? "项目"}: ${(r.reason as Error)?.message ?? r.reason}`);
          }
        });
        if (errors.length && !okCount) throw new Error(errors[0]);
        notice(
          errors.length
            ? `已同步 ${okCount}/${targets.length} 个项目（${total} 张子单）· 部分失败：${errors[0]}`
            : `已同步全部 ${okCount} 个项目 · 共 ${total} 张子单`
        );
      } else {
        const { note, syncedTickets } = await flow().dispatchCommand({ type: "ticket.sync", projectId: wt.projectId });
        notice(`${note} · ${syncedTickets} 张子单`);
      }
    } finally {
      setSyncing(false);
    }
  };

  const openInlineCreate = (targetProjectId?: string, targetEpicId?: string) => {
    const validCurrent = snap.projects.some(p => p.id === inlineProjectId) ? inlineProjectId : wt.projectId;
    const pid = targetProjectId ?? (scope === "all" ? validCurrent : wt.projectId);
    const projEpics = epics
      .filter(e => e.projectId === pid)
      .toSorted((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }));
    const eid = targetEpicId !== undefined
      ? targetEpicId
      : (projEpics.some(e => e.id === inlineEpicId) ? inlineEpicId : (projEpics[0]?.id ?? ""));
    setInlineProjectId(pid);
    setInlineEpicId(eid);
    if (!inlineAssignee && hub.self?.name) setInlineAssignee(hub.self.name);
    setInlineOpen(true);
    if (targetEpicId) {
      setCollapsedEpics(prev => ({ ...prev, [`${pid}:${targetEpicId}`]: false }));
    }
    requestAnimationFrame(() => {
      inlineInputRef.current?.scrollIntoView({ block: "nearest" });
      inlineInputRef.current?.focus();
    });
  };

  const inlineTargetProjectId = scope === "all" && snap.projects.some(p => p.id === inlineProjectId)
    ? inlineProjectId
    : wt.projectId;

  const inlineProjectEpics = useMemo(() => {
    return epics
      .filter(e => e.projectId === inlineTargetProjectId)
      .toSorted((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }));
  }, [epics, inlineTargetProjectId]);

  const validInlineEpicId = inlineProjectEpics.some(e => e.id === inlineEpicId) ? inlineEpicId : "";

  const submitInlineCreate = async () => {
    const cleanTitle = inlineTitle.trim();
    if (!cleanTitle || inlineBusy) return;
    setInlineBusy(true);
    try {
      const { ticket } = await flow().dispatchCommand({
        type: "ticket.create",
        projectId: inlineTargetProjectId,
        epicId: validInlineEpicId || undefined,
        title: cleanTitle,
        priority: inlinePriority,
        useCase: cleanTitle.slice(0, 200),
        assignee: inlineAssignee.trim() || undefined,
        acceptance: ["完成功能实现并通过验收"],
      });
      setInlineTitle("");
      notice(`已快速创建 ${ticket.id}`);
      requestAnimationFrame(() => inlineInputRef.current?.focus());
    } finally {
      setInlineBusy(false);
    }
  };

  const runTicketAction = async (ticket: TeamTicketRecord, fn: () => Promise<unknown>) => {
    const key = ticketKey(ticket);
    if (busyTicketKey === key) return;
    setBusyTicketKey(key);
    try { await fn(); }
    finally { setBusyTicketKey(prev => (prev === key ? null : prev)); }
  };

  const revealFormalTicket = (formal?: TeamTicketRecord) => {
    if (!formal) return;
    setPreset("all");
    resetFilters();
    setSelectedRef({ projectId: formal.projectId, ticketId: formal.id });
    setCollapsedEpics(prev => ({ ...prev, [`${formal.projectId}:${formal.epicId}`]: false }));
    requestAnimationFrame(() => {
      document.getElementById(`formal-${formal.projectId}-${formal.id}`)?.scrollIntoView({ block: "nearest" });
    });
  };

  const hasFilters = Boolean(query || priorityFilter || statusFilter);
  const splitTargetWt = worktreeForProject(wt.projectId, wt) ?? wt;
  const currentProject = snap.projects.find(p => p.id === wt.projectId);
  const memoryCount = scope === "all"
    ? snap.projects.reduce((sum, p) => sum + (p.memoryRules?.length ?? 0), 0)
    : (currentProject?.memoryRules?.length ?? 0);

  const autoRunsByEpic = useMemo(() => {
    const map = new Map<string, EpicAutoRunRecord>();
    for (const run of snap.epicAutoRuns ?? []) {
      map.set(`${run.projectId}:${run.epicId}`, run);
    }
    return map;
  }, [snap.epicAutoRuns]);

  const runEpicAutoAction = async (epic: TicketEpicRecord, action: "start" | "stop") => {
    const eKey = ticketKey(epic);
    if (busyEpicKey === eKey) return;
    setBusyEpicKey(eKey);
    try {
      const baseWt = worktreeForProject(epic.projectId, wt);
      await flow().dispatchCommand({
        type: "ticket.epic.autorun",
        projectId: epic.projectId,
        epicId: epic.id,
        action,
        baseWorktreeId: baseWt?.id,
      });
      notice(action === "start" ? `${epic.id} 已启动自动连跑` : `${epic.id} 已暂停连跑`);
    } finally {
      setBusyEpicKey(prev => (prev === eKey ? null : prev));
    }
  };

  const renderEpicAutoRunControls = (epic: TicketEpicRecord, siblings: TeamTicketRecord[]) => {
    const eKey = ticketKey(epic);
    const autoRun = autoRunsByEpic.get(eKey);
    const busy = busyEpicKey === eKey;
    const unfinishedMine = siblings.filter(
      t => isMineTicket(t.assignee, hub.self) && (t.status === "open" || t.status === "in_progress")
    );
    const reviewTicket = [...siblings].reverse().find(t => t.status === "in_review");

    if (autoRun?.status === "running") {
      const canWatch = Boolean(autoRun.worktreeId && autoRun.activeSessionId);
      return <div className="epic-autorun-controls" onClick={e => e.stopPropagation()}>
        <button
          type="button"
          className="epic-autorun-pill is-running"
          disabled={!canWatch && !autoRun.worktreeId}
          title={canWatch ? "点击打开正在实时编码的执行会话" : "正在准备母单共享隔离工作树…"}
          onClick={() => {
            if (autoRun.worktreeId && autoRun.activeSessionId) {
              openChat(autoRun.worktreeId, autoRun.activeSessionId);
            } else if (autoRun.worktreeId) {
              flow().selectWorktree(autoRun.worktreeId);
            }
          }}
        >
          <LoaderCircle size={12} className="animate-spin"/>
          <span>自动连跑中 · {autoRun.activeTicketId ?? "准备中"}</span>
        </button>
        <button
          type="button"
          className="epic-autorun-btn is-stop"
          disabled={busy}
          onClick={() => report(runEpicAutoAction(epic, "stop"))}
        >
          <Pause size={11}/>暂停连跑
        </button>
      </div>;
    }

    const activeTicketObj = autoRun?.activeTicketId
      ? siblings.find(t => t.id === autoRun.activeTicketId)
      : undefined;
    const interruptedEntry = siblings
      .map(t => ({ ticket: t, health: getTicketSessionHealth(t) }))
      .find(entry => entry.health?.kind === "interrupted" || entry.health?.kind === "error");
    const sessionWtId = autoRun?.worktreeId ?? activeTicketObj?.worktreeId ?? interruptedEntry?.health?.session.worktreeId;
    const sessionTargetId = autoRun?.activeSessionId ?? activeTicketObj?.sessionId ?? interruptedEntry?.health?.session.id;
    const canJumpSession = Boolean(
      sessionWtId &&
      sessionTargetId &&
      snap.worktrees.some(w => w.id === sessionWtId && w.status !== "archived") &&
      snap.agentSessions.some(s => s.id === sessionTargetId)
    );
    const hasRunAlert = autoRun?.status === "paused" || autoRun?.status === "failed";
    const showInterruptedAlert = !hasRunAlert && Boolean(interruptedEntry);
    const shouldResumeLabel = hasRunAlert || showInterruptedAlert;

    return <div className="epic-autorun-controls" onClick={e => e.stopPropagation()}>
      {hasRunAlert && (
        canJumpSession ? (
          <button
            type="button"
            className={"epic-autorun-pill " + (autoRun.status === "failed" ? "is-failed" : "is-paused")}
            title={`${autoRun.lastError || "连跑已暂停"}（点击打开执行会话排障）`}
            onClick={() => openChat(sessionWtId!, sessionTargetId!)}
          >
            {(autoRun.status === "failed" || autoRun.lastError) && <AlertTriangle size={11}/>}
            <span className="truncate">{autoRun.lastError || "连跑已暂停"}</span>
          </button>
        ) : (
          <span
            className={"epic-autorun-pill " + (autoRun.status === "failed" ? "is-failed" : "is-paused")}
            title={autoRun.lastError || "连跑已暂停"}
          >
            {(autoRun.status === "failed" || autoRun.lastError) && <AlertTriangle size={11}/>}
            <span className="truncate">{autoRun.lastError || "连跑已暂停"}</span>
          </span>
        )
      )}

      {showInterruptedAlert && interruptedEntry && (
        <button
          type="button"
          className={"epic-autorun-pill " + (interruptedEntry.health?.kind === "error" ? "is-failed" : "is-paused")}
          title={`${interruptedEntry.ticket.id} 后台对话已停止（点击打开会话，或点「继续连跑」自动续跑）`}
          onClick={() => openChat(interruptedEntry.health!.session.worktreeId, interruptedEntry.health!.session.id)}
        >
          <AlertTriangle size={11}/>
          <span className="truncate">
            {interruptedEntry.ticket.id} {interruptedEntry.health?.kind === "error" ? "对话异常" : "对话已停止"}
          </span>
        </button>
      )}

      {unfinishedMine.length > 0 && (
        <button
          type="button"
          className="epic-autorun-btn is-start"
          disabled={busy}
          title={`在母单共享隔离工作树按拓扑依赖自动接力执行 ${unfinishedMine.length} 张本人子单`}
          onClick={() => report(runEpicAutoAction(epic, "start"))}
        >
          <Play size={11}/>
          <span>
            {busy
              ? "启动中…"
              : shouldResumeLabel
                ? "继续连跑"
                : "自动连跑我的单子"}
          </span>
        </button>
      )}

      {reviewTicket && (
        <button
          type="button"
          className="epic-autorun-btn is-review"
          title={`打开 ${reviewTicket.id} 所在隔离工作树进行整张母单累积变更面板对比总验收`}
          onClick={() => enterTicket(reviewTicket, wt, true)}
        >
          面板对比总验收
        </button>
      )}
    </div>;
  };

  const renderEpicControls = (epic: TicketEpicRecord, siblings: TeamTicketRecord[]) => <>
    {renderEpicAutoRunControls(epic, siblings)}
    <EpicDeliveryControls
      key={epic.createdAt}
      epic={epic}
      siblings={siblings}
      autoRun={autoRunsByEpic.get(ticketKey(epic))}
      syncing={syncing}
    />
  </>;

  const renderPrimaryAction = (ticket: TeamTicketRecord, siblings: TeamTicketRecord[]) => {
    const key = ticketKey(ticket);
    const busy = busyTicketKey === key;
    const localCheckout = snap.worktrees.some(w => w.id === ticket.worktreeId && w.status !== "archived");
    const previewWt = resolveTicketPreviewWorktree(ticket, snap);
    const activePreview = previewWt ? findProjectPreview(snap, previewWt.projectId) : undefined;
    const isPreviewingThis = Boolean(previewWt && activePreview?.sourceWorktreeId === previewWt.id);
    const isPreviewingOther = Boolean(previewWt && activePreview && activePreview.sourceWorktreeId !== previewWt.id);
    const otherSource = isPreviewingOther && activePreview ? previewSourceInfo(snap, activePreview) : undefined;
    const claimState = claimStateByKey.get(key) ?? getTicketClaimState(ticket, siblings, hub, snap.worktrees);
    const { canStart, waiting, otherOwner } = claimState;
    const canReview = ticket.status === "in_review" || (ticket.uiVerify && ticket.uiVerify.mode !== "none");

    return <div className="bitable-actions-cell" onClick={e => e.stopPropagation()}>
      {previewWt && (
        isPreviewingThis ? (
          <button
            type="button"
            className="bitable-action-btn is-preview-active"
            disabled={busy}
            title={`当前主工程正在试玩「${worktreeName(previewWt)}」，点击刷新试玩快照`}
            onClick={() => report(runTicketAction(ticket, () => refreshMainPreview(previewWt.projectId)))}
          >
            <RefreshCw size={11}/>试玩中 · 刷新
          </button>
        ) : (
          <button
            type="button"
            className="bitable-action-btn is-preview"
            disabled={busy}
            aria-label={isPreviewingOther ? "在主工程试玩（切换）" : "在主工程试玩"}
            title={
              isPreviewingOther && otherSource
                ? `当前主工程正在试玩「${otherSource.label}」，点击直接切换试玩本单工作树`
                : `将隔离工作树「${worktreeName(previewWt)}」检出到主工程试玩`
            }
            onClick={() => report(runTicketAction(ticket, () => startMainPreview(previewWt)))}
          >
            <Play size={11}/>在主工程试玩
          </button>
        )
      )}
      {canStart && (
        <button
          type="button"
          className="bitable-action-btn is-primary"
          disabled={busy || batchClaiming || !!waiting.length || otherOwner}
          title={otherOwner ? "请由指定负责人开工，或先改派" : waiting.length ? "请先完成前置单 " + waiting.join("、") : undefined}
          onClick={() => report(runTicketAction(ticket, () => startTicket(ticket, wt)))}
        >
          {busy ? "认领中…" : "认领开工"}
        </button>
      )}
      {ticket.status === "in_progress" && (
        <>
          {!canStart && (
            <button type="button" className="bitable-action-btn" disabled={busy}
              onClick={() => enterTicket(ticket, wt)}>
              进入工作区
            </button>
          )}
          <button type="button" className="bitable-action-btn is-primary" disabled={busy}
            onClick={() => report(runTicketAction(ticket, () => setTicketStatus(ticket, "in_review")))}>
            提交验收
          </button>
        </>
      )}
      {ticket.status === "in_review" && (
        <button type="button" className="bitable-action-btn is-review" disabled={busy}
          onClick={() => enterTicket(ticket, wt, true)}>
          对比验收
        </button>
      )}
      {ticket.status === "done" && (
        canReview ? (
          <button type="button" className="bitable-action-btn" disabled={busy}
            onClick={() => enterTicket(ticket, wt, true)}>
            对比验收
          </button>
        ) : localCheckout ? (
          <button type="button" className="bitable-action-btn" disabled={busy}
            onClick={() => enterTicket(ticket, wt)}>
            工作区
          </button>
        ) : (
          <span className="bitable-done-text">已结单</span>
        )
      )}
    </div>;
  };

  return <div className="ticket-board-shell">
    {/* Feishu-style Top View Presets + Actions Bar */}
    <div className="feishu-topbar">
      <div className="feishu-presets" role="tablist" aria-label="单子快捷视图">
        <button type="button" role="tab" aria-selected={preset === "all"}
          className="feishu-preset-tab" onClick={() => { setPreset("all"); if (["pending_handoff", "local_fixing"].includes(statusFilter)) setStatusFilter(""); }}>
          <span>全部单子</span>
          <span className="preset-count">{tickets.length}</span>
        </button>
        <button type="button" role="tab" aria-selected={preset === "mine"}
          className="feishu-preset-tab is-mine" onClick={() => { setPreset("mine"); if (["pending_handoff", "local_fixing"].includes(statusFilter)) setStatusFilter(""); }}>
          <span>指派给我</span>
          <span className="preset-count">{mineCount}</span>
        </button>
        <button type="button" role="tab" aria-selected={preset === "review"}
          className="feishu-preset-tab" onClick={() => { setPreset("review"); setStatusFilter(""); }}>
          <span>待验收</span>
          <span className="preset-count">{reviewCount}</span>
        </button>
        <button type="button" role="tab" aria-selected={preset === "temp"}
          className="feishu-preset-tab" onClick={() => { setPreset("temp"); if (["open", "in_progress", "in_review"].includes(statusFilter)) setStatusFilter(""); }}>
          <span>本地临时单</span>
          {pendingHandoffCount > 0 ? (
            <span className="preset-handoff-badge">待流转 · {pendingHandoffCount}</span>
          ) : (
            <span className="preset-count">{activeTempsCount}</span>
          )}
        </button>
      </div>

      <div className="feishu-actions">
        {preset !== "temp" && (
          <div className="feishu-view-switch" role="group" aria-label="视图模式">
            <button type="button" aria-pressed={viewMode === "table"} onClick={() => switchView("table")}>
              <Table2 size={13}/>表格
            </button>
            <button type="button" aria-pressed={viewMode === "kanban"} onClick={() => switchView("kanban")}>
              <Columns3 size={13}/>看板
            </button>
          </div>
        )}

        <button type="button" className="primary" onClick={() => setQuickDialogSeed({ projectId: wt.projectId })}>
          <Plus size={14}/>新建单子
        </button>
        <button type="button" className="secondary" onClick={() => setCreatingTemp(true)}>
          <Plus size={13}/>临时单
        </button>
        <button type="button" className="secondary" onClick={() => show({ type: "ticketSplit", wt: splitTargetWt })}>
          <Tickets size={13}/>AI 拆单
        </button>
        <button
          type="button"
          className="secondary"
          title="编辑项目级共享工程规则（自动注入该项目所有对话与子单会话）"
          onClick={() => show({ type: "projectMemory", projectId: wt.projectId })}
        >
          <BookOpen size={13}/>
          {memoryCount > 0 ? `项目记忆 · ${memoryCount}` : "项目记忆"}
        </button>
        <button type="button" className="secondary" disabled={syncing} onClick={() => report(syncTickets())}>
          <RefreshCw size={13} className={syncing ? "animate-spin" : ""}/>
          {scope === "all" ? "全部同步" : hub.paired ? "同步" : "Git 同步"}
        </button>
        <HubBadge hub={hub}/>
      </div>
    </div>

    {/* Feishu-style Lightweight Filter Bar */}
    <div className="feishu-filterbar">
      <div className="feishu-search">
        <Search size={13}/>
        <input
          aria-label="搜索单子"
          value={query}
          placeholder={scope === "all" ? "搜索单号、标题、负责人、项目…" : "搜索单号、标题、负责人…"}
          onChange={e => setQuery(e.target.value)}
        />
        {query && (
          <button type="button" aria-label="清除搜索" onClick={() => setQuery("")}>
            <X size={12}/>
          </button>
        )}
      </div>

      <select aria-label="优先级筛选" value={priorityFilter} onChange={e => setPriorityFilter(e.target.value)}>
        <option value="">全部优先级</option>
        {PRIORITIES.map(p => <option key={p} value={p}>{p}</option>)}
      </select>

      {preset !== "review" && (
        <select aria-label="状态筛选" value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
          <option value="">全部状态</option>
          {preset !== "temp" && STATUS_KEYS.map(k => <option key={k} value={k}>{STATUS_LABELS[k]}</option>)}
          {(preset === "temp" || preset === "all") && (
            <>
              <option value="pending_handoff">临时单 · 待流转</option>
              <option value="local_fixing">临时单 · 本地修复中</option>
              {preset === "temp" && <option value="done">临时单 · 已处理</option>}
            </>
          )}
        </select>
      )}

      {hasFilters && (
        <button type="button" className="feishu-filter-reset" onClick={resetFilters}>
          重置筛选
        </button>
      )}

      <span className="spacer"/>
      <span className="feishu-summary-count">
        {preset === "temp"
          ? `共 ${filteredTemps.length} 张临时单`
          : `显示 ${filteredTickets.length} / ${tickets.length} 张正式单${scope === "all" ? ` · 跨 ${snap.projects.length} 个项目` : ""}`}
      </span>
    </div>

    {preset !== "temp" && selectedClaimableTickets.length > 0 && (
      <div className="ticket-batch-bar" role="region" aria-label="批量认领操作栏">
        <span className="ticket-batch-count">
          已选 <strong>{selectedClaimableTickets.length}</strong> 张可认领单子
        </span>
        <button
          type="button"
          className="primary"
          disabled={batchClaiming || busyTicketKey !== null}
          onClick={() => report(runBatchClaim())}
        >
          {batchClaiming ? <LoaderCircle size={13} className="animate-spin"/> : <Play size={12}/>}
          <span>{batchClaiming ? "批量认领中…" : `批量认领开工 (${selectedClaimableTickets.length})`}</span>
        </button>
        {selectedClaimableTickets.length < visibleClaimableTickets.length && (
          <button
            type="button"
            className="secondary"
            disabled={batchClaiming}
            onClick={selectAllVisibleClaimable}
          >
            全选可认领 ({visibleClaimableTickets.length})
          </button>
        )}
        <button
          type="button"
          className="feishu-filter-reset"
          disabled={batchClaiming}
          onClick={clearBatchSelection}
        >
          取消选择
        </button>
      </div>
    )}

    {creatingTemp && <TempTicketDialog wt={wt} close={() => setCreatingTemp(false)}/>}
    {selectedTemp && <TempTicketDialog wt={wt} temp={selectedTemp} close={() => setSelectedRef(null)}/>}
    {quickDialogSeed && (
      <QuickTicketDialog
        wt={wt}
        scope={scope}
        seed={quickDialogSeed}
        close={() => setQuickDialogSeed(null)}
        onCreated={created => setSelectedRef({ projectId: created.projectId, ticketId: created.id })}
      />
    )}

    {/* Main Workspace Split: Left Table/Kanban + Right Details Drawer */}
    <div className="ticket-board-body">
      <div className="ticket-board-main">
        {/* Local Temp Tickets View or Collapsible Section */}
        {preset === "temp" ? (
          <div className="temp-tickets-pane">
            {filteredTemps.length > 0 ? (
              <div className="temp-cards-list">
                {filteredTemps.map(temp => {
                  const formal = tickets.find(t =>
                    t.projectId === temp.projectId &&
                    t.id === temp.linkedFormalTicketId &&
                    t.linkedTempRef?.tempId === temp.id &&
                    (!temp.linkedFormalCreatedAt || temp.linkedFormalCreatedAt === t.createdAt)
                  );
                  const tempWt = worktreeForProject(temp.projectId, wt) ?? wt;
                  return <TempCard
                    key={ticketKey(temp)}
                    temp={temp}
                    wt={tempWt}
                    epics={epics}
                    formal={formal}
                    formalStatus={formal && STATUS_LABELS[formal.status]}
                    showProject={scope === "all"}
                    reveal={() => revealFormalTicket(formal)}
                  />;
                })}
              </div>
            ) : (
              <div className="chat-empty">
                <div className="empty-icon"><Tickets/></div>
                <h2>{temps.length ? "没有符合筛选的本地临时单" : "暂无本地临时单"}</h2>
                <p>在开发过程中随手记录问题或拉出本地隔离修复会话，稍后再一键关联派发正式单。</p>
                <div className="ticket-row">
                  <button type="button" className="primary" onClick={() => setCreatingTemp(true)}>
                    <Plus size={14}/>新建临时单
                  </button>
                  {temps.some(t => t.status === "done") && statusFilter !== "done" && (
                    <button type="button" className="secondary" onClick={() => setStatusFilter("done")}>
                      查看已处理的临时单
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <>
            {preset === "all" && filteredTemps.length > 0 && (
              <section className="temp-banner-section">
                <div className="temp-banner-head">
                  <button type="button" className="temp-banner-toggle" aria-expanded={!tempCollapsed}
                    onClick={() => setTempCollapsed(v => !v)}>
                    {tempCollapsed ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}
                    <strong>本地临时单（平行开发 · 待流转）</strong>
                    <span className="preset-handoff-badge">{filteredTemps.length} 张未关闭</span>
                  </button>
                  <span className="spacer"/>
                  <button type="button" className="feishu-link-btn" onClick={() => setPreset("temp")}>
                    进入临时单视图
                  </button>
                </div>
                {!tempCollapsed && (
                  <div className="temp-cards-list compact">
                    {filteredTemps.map(temp => {
                      const formal = tickets.find(t =>
                        t.projectId === temp.projectId &&
                        t.id === temp.linkedFormalTicketId &&
                        t.linkedTempRef?.tempId === temp.id &&
                        (!temp.linkedFormalCreatedAt || temp.linkedFormalCreatedAt === t.createdAt)
                      );
                      const tempWt = worktreeForProject(temp.projectId, wt) ?? wt;
                      return <TempCard
                        key={ticketKey(temp)}
                        temp={temp}
                        wt={tempWt}
                        epics={epics}
                        formal={formal}
                        formalStatus={formal && STATUS_LABELS[formal.status]}
                        showProject={scope === "all"}
                        reveal={() => revealFormalTicket(formal)}
                      />;
                    })}
                  </div>
                )}
              </section>
            )}

            {/* VIEW A: Feishu Multi-dimensional Table View */}
            {viewMode === "table" && (
              <div className="bitable-container">
                <table className="bitable-table">
                  <thead>
                    <tr>
                      <th className="col-select">
                        <TriCheckbox
                          ariaLabel="全选当前可认领单子"
                          title={visibleClaimableTickets.length
                            ? `全选当前可见的 ${visibleClaimableTickets.length} 张可认领单子`
                            : "当前没有可认领的单子"}
                          checked={visibleClaimableTickets.length > 0 && selectedClaimableTickets.length === visibleClaimableTickets.length}
                          indeterminate={selectedClaimableTickets.length > 0 && selectedClaimableTickets.length < visibleClaimableTickets.length}
                          disabled={batchClaiming || visibleClaimableTickets.length === 0}
                          onChange={() => toggleSelectTickets(visibleClaimableTickets.map(ticketKey))}
                        />
                      </th>
                      <th className="col-id">单号</th>
                      <th className="col-title">标题</th>
                      {scope === "all" && <th className="col-project">项目</th>}
                      <th className="col-priority">优先级</th>
                      <th className="col-status">状态</th>
                      <th className="col-assignee">负责人</th>
                      <th className="col-checks">验收进度</th>
                      <th className="col-actions">操作</th>
                    </tr>
                  </thead>
                  {sortedEpics.map(epic => {
                    const eKey = ticketKey(epic);
                    const siblings = siblingsByEpic.get(eKey) ?? [];
                    const shown = filteredTickets.filter(t => t.projectId === epic.projectId && t.epicId === epic.id)
                      .sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
                    if (!shown.length) return null;
                    const collapsed = !!collapsedEpics[eKey];
                    const doneCount = siblings.filter(t => t.status === "done").length;
                    const pct = siblings.length ? Math.round((doneCount / siblings.length) * 100) : 0;
                    const colSpan = scope === "all" ? 9 : 8;
                    const epicClaimableKeys = shown
                      .filter(t => claimStateByKey.get(ticketKey(t))?.canClaim)
                      .map(ticketKey);
                    const epicSelectedCount = epicClaimableKeys.filter(k => selectedKeySet.has(k)).length;

                    return <tbody key={eKey} className="bitable-epic-group">
                      <tr className="bitable-group-row">
                        <td colSpan={colSpan}>
                          <div className="bitable-group-bar">
                            {epicClaimableKeys.length > 0 && (
                              <TriCheckbox
                                ariaLabel={`全选 ${epic.id} 可认领单子`}
                                title={`选择 ${epic.id} 下 ${epicClaimableKeys.length} 张可认领单子`}
                                checked={epicSelectedCount === epicClaimableKeys.length}
                                indeterminate={epicSelectedCount > 0 && epicSelectedCount < epicClaimableKeys.length}
                                disabled={batchClaiming}
                                onChange={() => toggleSelectTickets(epicClaimableKeys)}
                              />
                            )}
                            <button
                              type="button"
                              className="bitable-group-toggle"
                              aria-expanded={!collapsed}
                              onClick={() => setCollapsedEpics(prev => ({ ...prev, [eKey]: !collapsed }))}
                            >
                              {collapsed ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}
                              {scope === "all" && <ProjectBadge projectId={epic.projectId}/>}
                              <span className="bitable-epic-title">{epic.id} · {epic.title}</span>
                            </button>
                            <span className="bitable-epic-progress" title={`子单已完成 ${doneCount}/${siblings.length}`}>
                              <span className="bitable-progress-track">
                                <span className="bitable-progress-fill" style={{ width: `${pct}%` }}/>
                              </span>
                              <span>子单 {doneCount}/{siblings.length}</span>
                            </span>
                            <span className="bitable-epic-desc truncate" title={epic.summary}>{epic.summary}</span>
                            {renderEpicControls(epic, siblings)}
                            <button
                              type="button"
                              className="bitable-group-add"
                              onClick={() => openInlineCreate(epic.projectId, epic.id)}
                            >
                              <Plus size={12}/>添加子单
                            </button>
                          </div>
                        </td>
                      </tr>
                      {!collapsed && shown.map(ticket => {
                        const tKey = ticketKey(ticket);
                        const claimState = claimStateByKey.get(tKey) ?? getTicketClaimState(ticket, siblings, hub, snap.worktrees);
                        const waiting = claimState.waiting;
                        const checkedCount = ticket.acceptance.filter(i => i.checked).length;
                        const isSelected = activeTicket?.projectId === ticket.projectId && activeTicket?.id === ticket.id;
                        const isBatchChecked = selectedKeySet.has(tKey);

                        return <tr
                          key={tKey}
                          id={`formal-${ticket.projectId}-${ticket.id}`}
                          tabIndex={0}
                          className={"bitable-row" + (isSelected ? " is-selected" : "") + (isBatchChecked ? " is-batch-checked" : "")}
                          onClick={() => setSelectedRef({ projectId: ticket.projectId, ticketId: ticket.id })}
                          onKeyDown={e => {
                            if (e.key === "Enter" && e.target === e.currentTarget) {
                              setSelectedRef({ projectId: ticket.projectId, ticketId: ticket.id });
                            }
                          }}
                        >
                          <td className="col-select" onClick={e => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              className="bitable-checkbox"
                              aria-label={`选择认领 ${ticket.id}`}
                              title={claimState.canClaim ? `勾选以批量认领 ${ticket.id}` : claimState.reason}
                              checked={isBatchChecked}
                              disabled={!claimState.canClaim || batchClaiming}
                              onChange={() => toggleSelectTicket(tKey)}
                            />
                          </td>
                          <td className="col-id">
                            <div className="bitable-id-cell">
                              <code>{ticket.id}</code>
                              {waiting.length > 0 && (
                                <span className="ticket-block" title={`等待前置单 ${waiting.join("、")} 完成`}>
                                  阻塞
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="col-title">
                            <div className="bitable-title-cell">
                              <span className="bitable-title-text truncate" title={ticket.title}>{ticket.title}</span>
                              {renderSessionHealthBadge(ticket)}
                              {ticket.agentSpec && <TicketAgentBadge spec={ticket.agentSpec}/>}
                              {!!ticket.attachments?.length && (
                                <span className="bitable-meta-tag" title={`${ticket.attachments.length} 个附件`}>
                                  <Paperclip size={11}/>{ticket.attachments.length}
                                </span>
                              )}
                              {ticket.linkedTempRef && (
                                <span className="bitable-meta-tag is-temp"
                                  title={`源自 ${ticket.linkedTempRef.reporter} 临时单 ${ticket.linkedTempRef.tempId}`}>
                                  {ticket.linkedTempRef.tempId}
                                </span>
                              )}
                              {ticket.branch && (
                                <span className="bitable-meta-tag" title={`关联分支：${ticket.branch}`}>
                                  <GitBranch size={11}/>
                                </span>
                              )}
                            </div>
                          </td>
                          {scope === "all" && (
                            <td className="col-project">
                              <ProjectBadge projectId={ticket.projectId}/>
                            </td>
                          )}
                          <td className="col-priority" onClick={e => e.stopPropagation()}>
                            <select
                              aria-label={`${ticket.id} 优先级`}
                              className="bitable-priority-select"
                              data-priority={ticket.priority}
                              value={ticket.priority}
                              onChange={e => report(flow().dispatchCommand({
                                type: "ticket.update",
                                projectId: ticket.projectId,
                                ticketId: ticket.id,
                                priority: e.target.value as TicketPriority,
                              }))}
                            >
                              {PRIORITIES.map(p => <option key={p} value={p}>{p}</option>)}
                            </select>
                          </td>
                          <td className="col-status" onClick={e => e.stopPropagation()}>
                            <select
                              aria-label={`${ticket.id} 状态`}
                              className="bitable-status-select"
                              data-status={ticket.status}
                              value={ticket.status}
                              onChange={e => report(setTicketStatus(ticket, e.target.value as TicketStatus))}
                            >
                              {STATUS_KEYS.map(k => <option key={k} value={k}>{STATUS_LABELS[k]}</option>)}
                            </select>
                          </td>
                          <td className="col-assignee" onClick={e => e.stopPropagation()}>
                            <InlineAssigneeCell ticket={ticket}/>
                          </td>
                          <td className="col-checks">
                            <button
                              type="button"
                              className="bitable-check-pill"
                              data-complete={checkedCount === ticket.acceptance.length && ticket.acceptance.length > 0}
                              title="打开右侧详情抽屉查看与勾选验收项"
                              onClick={e => {
                                e.stopPropagation();
                                setSelectedRef({ projectId: ticket.projectId, ticketId: ticket.id });
                              }}
                            >
                              <CheckSquare size={11}/>
                              <span>{checkedCount}/{ticket.acceptance.length}</span>
                            </button>
                          </td>
                          <td className="col-actions">
                            {renderPrimaryAction(ticket, siblings)}
                          </td>
                        </tr>;
                      })}
                    </tbody>;
                  })}

                  {/* Quick inline create footer row */}
                  <tfoot>
                    <tr className="bitable-quick-row">
                      <td colSpan={scope === "all" ? 9 : 8}>
                        {!inlineOpen ? (
                          <button type="button" className="bitable-quick-trigger" onClick={() => openInlineCreate()}>
                            <Plus size={14}/>
                            <span>快速新建单子（点击在行内直接输入标题回车建单）</span>
                          </button>
                        ) : (
                          <form className="bitable-quick-form" onSubmit={e => { e.preventDefault(); report(submitInlineCreate()); }}>
                            {scope === "all" && (
                              <select
                                aria-label="快速建单所属项目"
                                value={inlineTargetProjectId}
                                disabled={inlineBusy}
                                onChange={e => {
                                  const nextPid = e.target.value;
                                  setInlineProjectId(nextPid);
                                  const nextEpics = epics
                                    .filter(ep => ep.projectId === nextPid)
                                    .toSorted((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }));
                                  setInlineEpicId(nextEpics[0]?.id ?? "");
                                }}
                              >
                                {snap.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                              </select>
                            )}
                            <select
                              aria-label="快速建单归属母单"
                              value={validInlineEpicId}
                              disabled={inlineBusy}
                              onChange={e => setInlineEpicId(e.target.value)}
                            >
                              <option value="">+ 自动新建母单</option>
                              {inlineProjectEpics.map(e => (
                                <option key={e.id} value={e.id}>{e.id} · {e.title.slice(0, 18)}</option>
                              ))}
                            </select>
                            <select
                              aria-label="快速建单优先级"
                              className="bitable-priority-select"
                              data-priority={inlinePriority}
                              value={inlinePriority}
                              disabled={inlineBusy}
                              onChange={e => setInlinePriority(e.target.value as TicketPriority)}
                            >
                              {PRIORITIES.map(p => <option key={p} value={p}>{p}</option>)}
                            </select>
                            <input
                              ref={inlineInputRef}
                              aria-label="快速新建单子标题"
                              className="bitable-quick-input"
                              value={inlineTitle}
                              disabled={inlineBusy}
                              placeholder="输入单子标题，按 Enter 一键创建正式单…"
                              onChange={e => setInlineTitle(e.target.value)}
                              onKeyDown={e => {
                                if (e.key === "Escape") {
                                  e.preventDefault();
                                  setInlineOpen(false);
                                }
                              }}
                            />
                            <div className="bitable-quick-assignee">
                              <AssigneeField required={false} value={inlineAssignee} onChange={setInlineAssignee}/>
                            </div>
                            <button type="submit" className="primary" disabled={inlineBusy || !inlineTitle.trim()}>
                              {inlineBusy ? "创建中…" : "回车创建"}
                            </button>
                            <button
                              type="button"
                              className="secondary"
                              disabled={inlineBusy}
                              onClick={() => {
                                setQuickDialogSeed({
                                  projectId: inlineTargetProjectId,
                                  epicId: validInlineEpicId || undefined,
                                  title: inlineTitle,
                                  priority: inlinePriority,
                                  assignee: inlineAssignee,
                                });
                                setInlineOpen(false);
                              }}
                            >
                              完整填写…
                            </button>
                            <button type="button" className="feishu-filter-reset" disabled={inlineBusy}
                              onClick={() => setInlineOpen(false)}>
                              取消
                            </button>
                          </form>
                        )}
                      </td>
                    </tr>
                  </tfoot>
                </table>

                {!filteredTickets.length && (
                  <div className="bitable-empty-state">
                    <Tickets size={24}/>
                    <h3>{tickets.length ? "没有符合当前筛选的单子" : "当前单池暂无正式单"}</h3>
                    <p>可点击上方表格底部的「+ 快速新建单子」一行秒建单，或使用右上角「新建单子 / AI 拆单」。</p>
                  </div>
                )}
              </div>
            )}

            {/* VIEW B: Feishu 4-Column Kanban Swimlane View */}
            {viewMode === "kanban" && (
              <>
                {sortedEpics.some(epic => (siblingsByEpic.get(ticketKey(epic)) ?? []).length > 0) && (
                  <div className="kanban-epic-strip" aria-label="母单自动连跑与进度控制栏">
                    {sortedEpics.map(epic => {
                      const eKey = ticketKey(epic);
                      const siblings = siblingsByEpic.get(eKey) ?? [];
                      if (!siblings.length) return null;
                      const doneCount = siblings.filter(t => t.status === "done").length;
                      return <div key={eKey} className="kanban-epic-chip">
                        {scope === "all" && <ProjectBadge projectId={epic.projectId}/>}
                        <strong className="kanban-epic-name truncate" title={`${epic.id} · ${epic.title}`}>
                          {epic.id} · {epic.title}
                        </strong>
                        <span className="kanban-epic-count">子单 {doneCount}/{siblings.length}</span>
                        {renderEpicControls(epic, siblings)}
                      </div>;
                    })}
                  </div>
                )}
              <div className="kanban-board">
                {STATUS_KEYS.map(colStatus => {
                  const colTickets = filteredTickets
                    .filter(t => t.status === colStatus)
                    .toSorted((a, b) => {
                      const pa = PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority);
                      return pa !== 0 ? pa : b.updatedAt.localeCompare(a.updatedAt);
                    });
                  const colClaimableKeys = colTickets
                    .filter(t => claimStateByKey.get(ticketKey(t))?.canClaim)
                    .map(ticketKey);
                  const colSelectedCount = colClaimableKeys.filter(k => selectedKeySet.has(k)).length;
                  const isDropTarget = dropColumn === colStatus;

                  return <section
                    key={colStatus}
                    className={"kanban-column" + (isDropTarget ? " is-drop-target" : "")}
                    aria-label={STATUS_LABELS[colStatus]}
                    onDragOver={e => {
                      if (!draggingRef.current && !e.dataTransfer.types.includes("application/x-flow-ticket")) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      if (dropColumn !== colStatus) setDropColumn(colStatus);
                    }}
                    onDragLeave={e => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setDropColumn(prev => (prev === colStatus ? null : prev));
                      }
                    }}
                    onDrop={e => {
                      e.preventDefault();
                      setDropColumn(null);
                      let payload = draggingRef.current;
                      draggingRef.current = null;
                      if (!payload) {
                        try {
                          payload = JSON.parse(e.dataTransfer.getData("application/x-flow-ticket"));
                        } catch { /* ignore */ }
                      }
                      if (!payload) return;
                      const dragged = tickets.find(
                        t => t.projectId === payload!.projectId && t.id === payload!.ticketId
                      );
                      if (dragged && dragged.status !== colStatus) {
                        report(setTicketStatus(dragged, colStatus));
                      }
                    }}
                  >
                    <header className="kanban-col-header">
                      {colClaimableKeys.length > 0 && (
                        <TriCheckbox
                          ariaLabel={`全选${STATUS_LABELS[colStatus]}列可认领单子`}
                          title={`选择${STATUS_LABELS[colStatus]}列全部 ${colClaimableKeys.length} 张可认领单子`}
                          checked={colSelectedCount === colClaimableKeys.length}
                          indeterminate={colSelectedCount > 0 && colSelectedCount < colClaimableKeys.length}
                          disabled={batchClaiming}
                          onChange={() => toggleSelectTickets(colClaimableKeys)}
                        />
                      )}
                      <span className="kanban-status-dot" data-status={colStatus}/>
                      <strong>{STATUS_LABELS[colStatus]}</strong>
                      <span className="kanban-col-count">{colTickets.length}</span>
                      <span className="spacer"/>
                      <button
                        type="button"
                        className="kanban-col-add"
                        title="快速新建正式单"
                        aria-label={`在${STATUS_LABELS[colStatus]}列新建单子`}
                        onClick={() => setQuickDialogSeed({ projectId: wt.projectId })}
                      >
                        <Plus size={14}/>
                      </button>
                    </header>

                    <div className="kanban-col-cards">
                      {colTickets.map(ticket => {
                        const tKey = ticketKey(ticket);
                        const siblings = siblingsByEpic.get(`${ticket.projectId}:${ticket.epicId}`) ?? [];
                        const claimState = claimStateByKey.get(tKey) ?? getTicketClaimState(ticket, siblings, hub, snap.worktrees);
                        const waiting = claimState.waiting;
                        const checkedCount = ticket.acceptance.filter(i => i.checked).length;
                        const mine = isAssignedTo(ticket.assignee, hub.self);
                        const isSelected =
                          activeTicket?.projectId === ticket.projectId && activeTicket?.id === ticket.id;
                        const isBatchChecked = selectedKeySet.has(tKey);

                        return <article
                          key={tKey}
                          id={`formal-${ticket.projectId}-${ticket.id}`}
                          draggable
                          tabIndex={0}
                          className={"kanban-card" + (isSelected ? " is-selected" : "") + (isBatchChecked ? " is-batch-checked" : "")}
                          onDragStart={e => {
                            const ref = { projectId: ticket.projectId, ticketId: ticket.id };
                            draggingRef.current = ref;
                            e.dataTransfer.setData("application/x-flow-ticket", JSON.stringify(ref));
                            e.dataTransfer.effectAllowed = "move";
                          }}
                          onDragEnd={() => {
                            draggingRef.current = null;
                            setDropColumn(null);
                          }}
                          onClick={() => setSelectedRef({ projectId: ticket.projectId, ticketId: ticket.id })}
                          onKeyDown={e => {
                            if (e.key === "Enter" && e.target === e.currentTarget) {
                              setSelectedRef({ projectId: ticket.projectId, ticketId: ticket.id });
                            }
                          }}
                        >
                          <div className="kanban-card-top">
                            {claimState.canClaim && (
                              <input
                                type="checkbox"
                                className="bitable-checkbox"
                                aria-label={`选择认领 ${ticket.id}`}
                                title={`勾选以批量认领 ${ticket.id}`}
                                checked={isBatchChecked}
                                disabled={batchClaiming}
                                onClick={e => e.stopPropagation()}
                                onChange={() => toggleSelectTicket(tKey)}
                              />
                            )}
                            <span className="ticket-priority" data-priority={ticket.priority}>{ticket.priority}</span>
                            <code>{ticket.id}</code>
                            {scope === "all" && <ProjectBadge projectId={ticket.projectId}/>}
                            {waiting.length > 0 && (
                              <span className="ticket-block" title={`等待前置单 ${waiting.join("、")}`}>
                                阻塞
                              </span>
                            )}
                            {renderSessionHealthBadge(ticket)}
                          </div>

                          <strong className="kanban-card-title">{ticket.title}</strong>
                          <p className="kanban-card-desc">{ticket.useCase}</p>
                          {ticket.agentSpec && (
                            <div className="kanban-card-agent">
                              <TicketAgentBadge spec={ticket.agentSpec}/>
                            </div>
                          )}

                          <div className="kanban-card-foot">
                            <span className="kanban-assignee" data-mine={mine} title={`负责人：${ticket.assignee || "未指派"}`}>
                              <span className="person-avatar">{(ticket.assignee || "?").slice(0, 1).toUpperCase()}</span>
                              <span className="truncate">{ticket.assignee || "未指派"}</span>
                            </span>
                            <span
                              className="bitable-check-pill"
                              data-complete={checkedCount === ticket.acceptance.length && ticket.acceptance.length > 0}
                            >
                              <CheckSquare size={11}/>{checkedCount}/{ticket.acceptance.length}
                            </span>
                            {!!ticket.attachments?.length && (
                              <span className="bitable-meta-tag"><Paperclip size={11}/>{ticket.attachments.length}</span>
                            )}
                            <span className="spacer"/>
                            {renderPrimaryAction(ticket, siblings)}
                          </div>
                        </article>;
                      })}

                      {!colTickets.length && (
                        <div className="kanban-col-empty">
                          拖拽卡片至此流转状态
                        </div>
                      )}
                    </div>
                  </section>;
                })}
              </div>
              </>
            )}
          </>
        )}
      </div>

      {/* Feishu-style Right Details Side Drawer */}
      {activeTicket && (
        <TicketDrawer
          ticket={activeTicket}
          epic={activeEpic}
          siblings={activeSiblings}
          wt={wt}
          onClose={() => setSelectedRef(null)}
        />
      )}
    </div>
  </div>;
}
