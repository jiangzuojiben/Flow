import { useEffect, useMemo, useRef, useState } from "react";
import {
  Camera, Check, Circle, CircleCheck, CircleX, Copy, ExternalLink, FileCode, FileDiff,
  FolderSearch, GalleryHorizontal, GitBranch, Globe, ImageOff, Images, LoaderCircle,
  MessageSquareText, Play, Plus, RefreshCw, RotateCcw, Square, Terminal,
} from "lucide-react";
import {
  UI_REVIEW_DECISIONS,
  type ChatImage,
  type TeamTicketRecord,
  type TicketVerificationRecord,
  type UiReviewArtifactCandidate,
  type UiReviewCaptureSource,
  type UiReviewDecision,
  type UiReviewItemRecord,
  type WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { copyText, desk, fail, flow, notice, openDiff, openFile, report } from "../../workbench/actions";
import { preparePreview } from "../../workbench/BrowserTab";
import { HistoryFiles } from "../../workbench/HistoryFiles";
import {
  findProjectPreview, previewRestoreTargetLabel, previewSourceInfo, refreshMainPreview,
  resolveTicketPreviewWorktree, startMainPreview, stopMainPreview,
} from "../../workbench/mainPreview";
import { sectionFor } from "../../workbench/patchRows";
import { splitTab, worktreeName } from "../../workbench/tabs";
import { UiReviewFormDialog } from "../ui-review/UiReviewFormDialog";
import { resolveVisualImageSrc, UiVisualReviewStage, useReviewFrames } from "../ui-review/UiVisualReviewStage";
import {
  cancelTicketVerify, findTicketVerification, resolveTicketVerifyReadiness, runTicketVerify,
  TICKET_VERIFY_STATUS_LABELS,
} from "./ticketVerify";

const DECISION_META: Record<UiReviewDecision, { label: string; icon: typeof Circle; cls: string }> = {
  pending: { label: "待评审", icon: Circle, cls: "is-pending" },
  approved: { label: "通过", icon: CircleCheck, cls: "is-approved" },
  changes_requested: { label: "需修改", icon: MessageSquareText, cls: "is-changes" },
  rejected: { label: "拒绝", icon: CircleX, cls: "is-rejected" },
};

const ARTIFACT_SOURCE_LABELS: Record<UiReviewArtifactCandidate["source"], string> = {
  session_file: "会话提及",
  session_image: "会话图片",
  workspace: "工作区",
};

function formatDurationMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const sec = ms / 1000;
  return sec < 60 ? `${sec.toFixed(1)} s` : `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

function formatSizeKb(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatVisualVerifyFailure(result: {
  exitCode: number;
  timedOut?: boolean;
  stderr: string;
  stdout: string;
}): string {
  const headline = result.timedOut
    ? "视觉采集命令执行超时"
    : `视觉采集命令执行失败（退出码 ${result.exitCode}）`;
  const rawDetail = (result.stderr || result.stdout || "").trim();
  if (!rawDetail) return headline;
  const firstLine = rawDetail
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  if (!firstLine) return headline;
  const clipped = firstLine.length > 180 ? `${firstLine.slice(0, 180)}…` : firstLine;
  return `${headline}：${clipped}`;
}

function defaultFrameLabel(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  return base.replace(/\.(?:png|jpe?g|webp)$/i, "").trim() || base;
}

function isTicketVisualArtifact(candidate: UiReviewArtifactCandidate): boolean {
  return candidate.source === "session_file" ||
    candidate.source === "session_image" ||
    Boolean(candidate.changedInWorktree);
}

function artifactToSource(candidate: UiReviewArtifactCandidate): UiReviewCaptureSource | undefined {
  if (candidate.relativePath) {
    return { relativePath: candidate.relativePath, label: defaultFrameLabel(candidate.name) };
  }
  if (candidate.sessionId && candidate.messageId && candidate.imageIndex !== undefined) {
    return {
      sessionImage: {
        sessionId: candidate.sessionId,
        messageId: candidate.messageId,
        imageIndex: candidate.imageIndex,
      },
      label: defaultFrameLabel(candidate.name),
    };
  }
  return undefined;
}

export function openTicketSplitPreview(wtId: string, ticket: TeamTicketRecord): boolean {
  const rawUrl = ticket.uiVerify?.targetUrl?.trim();
  if (!rawUrl) return false;
  const id = `browser:ticket:${wtId}:${ticket.id}`;
  try {
    preparePreview(id, rawUrl);
  } catch (err) {
    notice((err as Error).message);
    return false;
  }
  desk().configure({ rightOpen: false });
  desk().update(wtId, layout => splitTab(layout, { kind: "browser", id }, "right"));
  return true;
}

export function TicketChecks({ ticket, onRemove }: { ticket: TeamTicketRecord; onRemove?: (id: string) => void }) {
  const [pending, setPending] = useState<{ id: string; checked: boolean }>();
  const toggle = async (id: string, checked: boolean) => {
    const toggleAcceptance = { id, checked };
    setPending(toggleAcceptance);
    try {
      await flow().dispatchCommand({
        type: "ticket.update", projectId: ticket.projectId, ticketId: ticket.id, toggleAcceptance,
      });
    } finally { setPending(undefined); }
  };
  return <div className="ticket-checks">
    {ticket.acceptance.map(i => <div key={i.id} className="ticket-check-item">
      <label>
        <input type="checkbox" checked={pending?.id === i.id ? pending.checked : i.checked}
          disabled={!!pending} onChange={() => report(toggle(i.id, !i.checked))}/>
        <span>{i.text}</span>
      </label>
      {onRemove && <button type="button" className="ticket-check-remove" title="删除此验收项"
        aria-label={`删除验收项 ${i.text}`} onClick={() => onRemove(i.id)}>×</button>}
    </div>)}
  </div>;
}

export function VisualAcceptanceStage({
  wt,
  ticket,
  linkedReviews,
  activeReview,
  onSelectReview,
  onOpenUiReviewHub,
  busy,
  missingWt,
  feedback,
}: {
  wt: WorktreeRecord;
  ticket: TeamTicketRecord;
  linkedReviews: UiReviewItemRecord[];
  activeReview?: UiReviewItemRecord;
  onSelectReview: (id: string) => void;
  onOpenUiReviewHub: () => void;
  busy: boolean;
  missingWt: boolean;
  feedback: string;
}) {
  const snap = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => s.connected);
  const dispatch = useFlowStore(s => s.dispatchCommand);

  const previewWt = resolveTicketPreviewWorktree(ticket, snap, wt);
  const project = snap.projects.find(p => p.id === wt.projectId);
  const isGitWorktree = wt.baseCommit !== "NONE" && project?.isGitRepo !== false;
  const activePreview = previewWt ? findProjectPreview(snap, previewWt.projectId) : undefined;
  const isPreviewingThis = Boolean(previewWt && activePreview?.sourceWorktreeId === previewWt.id);
  const isPreviewingOther = Boolean(previewWt && activePreview && activePreview.sourceWorktreeId !== previewWt.id);
  const otherSource = isPreviewingOther && activePreview ? previewSourceInfo(snap, activePreview) : undefined;
  const targetUrl = ticket.uiVerify?.targetUrl?.trim();
  const visualVerifyCommand = project?.visualVerifyCommand?.trim() || "";
  const hasVisualVerify = Boolean(visualVerifyCommand);
  const showHubButton = linkedReviews.length > 0 || Boolean(ticket.uiVerify && ticket.uiVerify.mode !== "none");

  const [previewBusy, setPreviewBusy] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [visualCapturing, setVisualCapturing] = useState(false);
  const [visualCaptureError, setVisualCaptureError] = useState("");
  const activeContextRef = useRef(`${ticket.projectId}:${ticket.id}:${wt.id}`);
  activeContextRef.current = `${ticket.projectId}:${ticket.id}:${wt.id}`;

  // Workspace screenshot candidate scan & one-click import state
  const [candidatesOpen, setCandidatesOpen] = useState(false);
  const [browseAllWorkspace, setBrowseAllWorkspace] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState("");
  const [candidates, setCandidates] = useState<UiReviewArtifactCandidate[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [thumbs, setThumbs] = useState<Record<string, ChatImage>>({});
  const [importing, setImporting] = useState(false);

  const { frames, before, after, loading: mediaLoading, failed, retry } = useReviewFrames(activeReview);
  const mediaReady = Boolean(frames?.length);

  // Reset candidate tray and capture error when switching ticket/worktree
  useEffect(() => {
    setCandidatesOpen(false);
    setBrowseAllWorkspace(false);
    setCandidates([]);
    setSelectedIds(new Set());
    setScanError("");
    setVisualCaptureError("");
  }, [ticket.projectId, ticket.id, wt.id]);

  const projectTickets = useMemo(
    () => snap.teamTickets.filter(t => t.projectId === ticket.projectId),
    [snap.teamTickets, ticket.projectId]
  );

  const runPreview = async (fn: () => Promise<unknown>) => {
    if (previewBusy) return;
    setPreviewBusy(true);
    try { await fn(); }
    finally { setPreviewBusy(false); }
  };

  async function scanCandidates(includeAll = false) {
    if (scanning) return;
    setScanning(true);
    setScanError("");
    setBrowseAllWorkspace(includeAll);
    try {
      const result = await dispatch({
        type: "uiReview.artifacts.scan",
        projectId: ticket.projectId,
        worktreeId: wt.id,
        ticketId: ticket.id,
        sessionId: ticket.sessionId,
        ...(includeAll ? { includeAllWorkspace: true } : {}),
      });
      setCandidates(result.artifacts);
      if (includeAll) {
        setSelectedIds(new Set());
      } else {
        const autoSelectable = result.artifacts
          .filter(c => !c.tooLarge && isTicketVisualArtifact(c))
          .slice(0, 12);
        setSelectedIds(new Set(autoSelectable.map(c => c.id)));
      }
      const previewTargets = result.artifacts.filter(c => !c.tooLarge).slice(0, 8);
      void Promise.all(previewTargets.map(async candidate => {
        const source = artifactToSource(candidate);
        if (!source) return;
        try {
          const { image } = await dispatch({
            type: "uiReview.artifact.read",
            projectId: ticket.projectId,
            worktreeId: result.worktreeId,
            source,
          });
          setThumbs(prev => prev[candidate.id] ? prev : { ...prev, [candidate.id]: image });
        } catch {
          // Thumbnail failure does not block importing.
        }
      }));
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }

  function openCandidateTray() {
    setCandidatesOpen(true);
    if (!scanning) void scanCandidates(false);
  }

  function toggleCandidate(id: string) {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function importSelectedCandidates() {
    const picked = candidates.filter(c => selectedIds.has(c.id) && !c.tooLarge);
    const sources = picked.map(artifactToSource).filter((s): s is UiReviewCaptureSource => Boolean(s));
    if (!sources.length || importing || !connected) return;
    setImporting(true);
    setScanError("");
    try {
      const targetGalleryId = activeReview?.kind === "gallery" ? activeReview.id : undefined;
      const result = await dispatch({
        type: "uiReview.capture",
        projectId: ticket.projectId,
        worktreeId: wt.id,
        ticketId: ticket.id,
        ...(targetGalleryId ? { itemId: targetGalleryId } : { kind: "gallery" }),
        sources,
      });
      onSelectReview(result.item.id);
      setCandidatesOpen(false);
      notice(`已导入 ${result.capturedCount} 张工作区截图到视觉验收`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setScanError(msg);
      fail(err);
    } finally {
      setImporting(false);
    }
  }

  async function decideActiveReview(decision: UiReviewDecision) {
    if (!activeReview || deciding || !connected) return;
    setDeciding(true);
    try {
      await dispatch({
        type: "uiReview.decide",
        projectId: ticket.projectId,
        itemId: activeReview.id,
        decision,
        note: feedback.trim() || activeReview.decisionNote,
      });
      notice(`视觉评审已标记为「${DECISION_META[decision].label}」`);
    } catch (err) {
      fail(err);
    } finally {
      setDeciding(false);
    }
  }

  async function runVisualCapture() {
    if (!hasVisualVerify || visualCapturing || busy || !connected || missingWt) return;
    const contextKey = activeContextRef.current;
    setVisualCapturing(true);
    setVisualCaptureError("");
    try {
      const result = await dispatch({
        type: "uiReview.visualVerify.run",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        worktreeId: wt.id,
      });
      if (activeContextRef.current !== contextKey) return;

      const generatedItem = result.createdItems[0] ?? result.updatedItems[0];
      if (generatedItem) {
        onSelectReview(generatedItem.id);
        if (generatedItem.id === activeReview?.id) {
          retry();
        }
        setCandidatesOpen(false);
      }

      if (!result.ok) {
        setVisualCaptureError(formatVisualVerifyFailure(result));
        return;
      }

      if (result.capturedCount > 0 && generatedItem) {
        const kindLabel = generatedItem.kind === "compare" ? "对比项" : "画廊";
        const durationLabel = result.durationMs ? ` · ${formatDurationMs(result.durationMs)}` : "";
        notice(`视觉采集完成：已更新${kindLabel}（${result.capturedCount} 张截图${durationLabel}）`);
      } else if (result.skippedCount > 0) {
        const fallbackItem = generatedItem ?? linkedReviews[0];
        if (fallbackItem) {
          onSelectReview(fallbackItem.id);
          if (fallbackItem.id === activeReview?.id) retry();
        }
        notice("视觉采集完成，现有截图内容未变化");
      } else {
        setVisualCaptureError(
          `视觉采集命令已执行，但未在 ${result.visualDir} 中发现新截图，请检查采集脚本输出目录。`,
        );
      }
    } catch (err) {
      if (activeContextRef.current !== contextKey) return;
      setVisualCaptureError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeContextRef.current === contextKey) {
        setVisualCapturing(false);
      }
    }
  }

  const validSelectedCount = candidates.filter(c => selectedIds.has(c.id) && !c.tooLarge).length;

  return <div className="tr-stage tr-visual-stage" data-stage="visual">
    <div className="tr-visual-toolbar" role="toolbar" aria-label="视觉验收工具栏">
      {previewWt && (
        isPreviewingThis && activePreview ? <>
          <span className="main-preview-inline-pill" title={`快照：${activePreview.snapshotCommit}`}>
            主工程试玩中 · {activePreview.snapshotCommit.slice(0, 7)}
          </span>
          <button
            type="button"
            disabled={busy || previewBusy || missingWt}
            className="secondary main-preview-action-btn"
            onClick={() => report(runPreview(() => refreshMainPreview(previewWt.projectId)))}
          >
            <RefreshCw size={13} className={previewBusy ? "animate-spin" : ""}/>刷新试玩
          </button>
          <button
            type="button"
            disabled={busy || previewBusy}
            className="secondary main-preview-stop-btn"
            onClick={() => report(runPreview(() => stopMainPreview(previewWt.projectId)))}
          >
            <RotateCcw size={13}/>结束试玩 · 还原 {previewRestoreTargetLabel(activePreview)}
          </button>
        </> : (
          <button
            type="button"
            disabled={busy || previewBusy || missingWt}
            className="secondary main-preview-action-btn"
            title={
              isPreviewingOther && otherSource
                ? `当前主工程正在试玩「${otherSource.label}」，点击直接切换试玩本单工作树`
                : `将隔离工作树「${worktreeName(previewWt)}」快照检出到主工程试玩`
            }
            onClick={() => report(runPreview(() => startMainPreview(previewWt)))}
          >
            <Play size={13}/>{isPreviewingOther ? "在主工程试玩（切换）" : "在主工程试玩"}
          </button>
        )
      )}

      {targetUrl && (
        <button
          type="button"
          className="secondary tr-preview-url-btn"
          title={`在左侧工作区分屏预览：${targetUrl}`}
          onClick={() => openTicketSplitPreview(wt.id, ticket)}
        >
          <Globe size={13}/>分屏预览
        </button>
      )}

      {hasVisualVerify && (
        <button
          type="button"
          className={activeReview ? "secondary tr-visual-capture-btn" : "primary tr-visual-capture-btn"}
          disabled={busy || visualCapturing || !connected || missingWt}
          aria-busy={visualCapturing}
          title={`运行项目视觉采集命令：${visualVerifyCommand}`}
          onClick={() => void runVisualCapture()}
        >
          {visualCapturing ? <LoaderCircle size={13} className="animate-spin"/> : <Camera size={13}/>}
          {visualCapturing ? "视觉采集中…" : "运行视觉采集"}
        </button>
      )}

      <button
        type="button"
        className="secondary"
        disabled={busy || visualCapturing || !connected || missingWt}
        aria-expanded={candidatesOpen}
        onClick={() => candidatesOpen ? setCandidatesOpen(false) : openCandidateTray()}
      >
        <FolderSearch size={13}/>导入工作区截图
      </button>

      <button
        type="button"
        className="secondary"
        disabled={busy || visualCapturing || !connected}
        onClick={() => setCreateOpen(true)}
      >
        <Plus size={13}/>上传 / 新建画廊
      </button>

      {showHubButton && (
        <button
          type="button"
          className="secondary"
          disabled={busy || !linkedReviews.length}
          title={linkedReviews.length ? "在完整 UI 评审中心查看本单评审项" : "暂无关联评审项"}
          onClick={onOpenUiReviewHub}
        >
          <GalleryHorizontal size={13}/>UI 评审 ({linkedReviews.length})
        </button>
      )}
    </div>

    {ticket.uiVerify?.baselineNote && (
      <div className="tr-baseline-note" role="note">
        <strong>对比重点</strong>
        <span>{ticket.uiVerify.baselineNote}</span>
      </div>
    )}

    {visualCapturing && (
      <div className="tr-visual-capture-banner is-running" role="status" aria-live="polite">
        <LoaderCircle size={13} className="animate-spin"/>
        <span>正在运行视觉采集命令</span>
        <code className="truncate" title={visualVerifyCommand}>{visualVerifyCommand}</code>
      </div>
    )}

    {!visualCapturing && visualCaptureError && (
      <div className="tr-visual-capture-banner is-error" role="alert">
        <CircleX size={13}/>
        <span>{visualCaptureError}</span>
      </div>
    )}

    {candidatesOpen && (
      <section className="tr-candidate-tray" aria-label="工作区截图候选导入">
        <div className="tr-candidate-head">
          <div className="tr-candidate-title">
            <Images size={14}/>
            <strong>{browseAllWorkspace ? "仓库全部图片" : "工作区截图候选"}</strong>
            {candidates.length > 0 && (
              <span className="tr-pill">{candidates.length} 张{browseAllWorkspace ? "图片" : "候选"}</span>
            )}
            {browseAllWorkspace && <span className="tr-candidate-hint">默认不勾选，请手动选择</span>}
          </div>
          <div className="tr-candidate-actions">
            {isGitWorktree && !browseAllWorkspace && candidates.length > 0 && (
              <button
                type="button"
                className="secondary"
                disabled={scanning || importing}
                onClick={() => void scanCandidates(true)}
              >
                <FolderSearch size={12}/>浏览仓库全部图片
              </button>
            )}
            {isGitWorktree && browseAllWorkspace && (
              <button
                type="button"
                className="secondary"
                disabled={scanning || importing}
                onClick={() => void scanCandidates(false)}
              >
                仅看本单产物
              </button>
            )}
            <button type="button" className="secondary" disabled={scanning} onClick={() => void scanCandidates(browseAllWorkspace)}>
              <RefreshCw size={12} className={scanning ? "animate-spin" : ""}/>重新扫描
            </button>
            <button
              type="button"
              className="primary"
              disabled={importing || !validSelectedCount || !connected}
              onClick={() => void importSelectedCandidates()}
            >
              {importing ? <LoaderCircle size={12} className="animate-spin"/> : <Check size={12}/>}
              一键导入 ({validSelectedCount})
            </button>
            <button type="button" className="secondary" onClick={() => setCandidatesOpen(false)}>收起</button>
          </div>
        </div>
        {scanError && <p className="danger" role="alert">{scanError}</p>}
        {scanning ? (
          <div className="tr-candidate-empty">
            <LoaderCircle size={14} className="animate-spin"/>
            {browseAllWorkspace ? "正在扫描仓库全部图片…" : "正在扫描本单会话与分支改动中的截图候选…"}
          </div>
        ) : !candidates.length ? (
          <div className="tr-candidate-empty is-guided">
            <div className="tr-candidate-empty-copy">
              <strong>{isGitWorktree && !browseAllWorkspace ? "本单暂未发现新增或修改的截图候选" : "当前工作区和会话中暂未发现可用截图"}</strong>
              <p>
                {isGitWorktree && !browseAllWorkspace
                  ? "已自动过滤仓库未改动的历史静态图。你可以直接粘贴 / 拖拽截图上传，或在主工程试玩、浏览器预览后截图补充视觉证据。"
                  : "支持 PNG / JPEG / WebP，可直接粘贴或拖拽截图上传创建画廊。"}
              </p>
            </div>
            <div className="tr-candidate-empty-actions">
              <button
                type="button"
                className="primary"
                disabled={busy || !connected}
                onClick={() => setCreateOpen(true)}
              >
                <Plus size={12}/>粘贴 / 拖拽上传截图
              </button>
              {previewWt && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy || previewBusy || missingWt}
                  onClick={() => report(runPreview(() => isPreviewingThis ? refreshMainPreview(previewWt.projectId) : startMainPreview(previewWt)))}
                >
                  <Play size={12}/>{isPreviewingThis ? "刷新主工程试玩" : "主工程试玩"}
                </button>
              )}
              {targetUrl && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => openTicketSplitPreview(wt.id, ticket)}
                >
                  <Globe size={12}/>浏览器预览
                </button>
              )}
              {isGitWorktree && !browseAllWorkspace && (
                <button
                  type="button"
                  className="secondary"
                  disabled={scanning || importing || !connected}
                  onClick={() => void scanCandidates(true)}
                >
                  <FolderSearch size={12}/>浏览仓库全部图片
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="tr-candidate-grid" role="list" aria-label="截图候选列表">
            {candidates.map(candidate => {
              const checked = selectedIds.has(candidate.id);
              const thumbSrc = resolveVisualImageSrc(thumbs[candidate.id]);
              const label = candidate.relativePath ?? candidate.name;
              const sourceLabel = candidate.source === "workspace" && !candidate.changedInWorktree && isGitWorktree
                ? "历史静态图"
                : ARTIFACT_SOURCE_LABELS[candidate.source];
              return <label key={candidate.id} role="listitem" className="tr-candidate-item" data-selected={checked} data-disabled={candidate.tooLarge}>
                <input
                  type="checkbox"
                  aria-label={`选择工作区截图 ${label}`}
                  checked={checked}
                  disabled={candidate.tooLarge || importing}
                  onChange={() => toggleCandidate(candidate.id)}
                />
                <span className="tr-candidate-thumb">
                  {thumbSrc ? <img src={thumbSrc} alt={candidate.name} draggable={false}/> : <ImageOff size={14}/>}
                </span>
                <span className="tr-candidate-meta">
                  <span className="truncate" title={label}>{label}</span>
                  <small>
                    <span>{sourceLabel}</span>
                    {candidate.changedInWorktree && <span className="tr-candidate-changed">已变更</span>}
                    <span>{formatSizeKb(candidate.sizeBytes)}</span>
                    {candidate.tooLarge && <span className="danger">超过 6 MB</span>}
                  </small>
                </span>
              </label>;
            })}
          </div>
        )}
      </section>
    )}

    {activeReview ? (
      <div className="tr-visual-canvas-wrap">
        {linkedReviews.length > 1 && (
          <div className="tr-review-switcher" role="tablist" aria-label="本单视觉评审项">
            {linkedReviews.map(item => {
              const meta = DECISION_META[item.decision];
              const Icon = meta.icon;
              return <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={item.id === activeReview.id}
                className="tr-review-chip"
                onClick={() => onSelectReview(item.id)}
              >
                <Icon size={12} className={meta.cls}/>
                <span className="truncate">{item.title}</span>
                <small>{item.kind === "gallery" ? `${item.frames.length} 帧` : "对比"}</small>
              </button>;
            })}
          </div>
        )}

        <div className="tr-visual-item-bar">
          <div className="tr-visual-item-info">
            <strong className="truncate" title={activeReview.title}>{activeReview.title}</strong>
            <span className="tr-pill">
              {activeReview.kind === "gallery" ? `多图画廊 · ${activeReview.frames.length} 帧` : "Before/After 对比"}
            </span>
            <span className={`tr-decision-pill ${DECISION_META[activeReview.decision].cls}`}>
              {DECISION_META[activeReview.decision].label}
            </span>
          </div>
          <div className="tr-visual-item-decisions" role="group" aria-label="当前视觉项评审结论">
            {UI_REVIEW_DECISIONS.slice(1).map(value => {
              const meta = DECISION_META[value];
              const Icon = meta.icon;
              return <button
                key={value}
                type="button"
                className="secondary tr-decision-btn"
                aria-pressed={activeReview.decision === value}
                disabled={busy || deciding || !connected || !mediaReady}
                onClick={() => void decideActiveReview(value)}
              >
                <Icon size={12} className={meta.cls}/>{meta.label}
              </button>;
            })}
          </div>
        </div>

        <UiVisualReviewStage
          kind={activeReview.kind}
          before={before}
          after={after}
          frames={frames}
          loading={mediaLoading}
          failed={failed}
          onRetry={retry}
          className="tr-embedded-stage"
        />
      </div>
    ) : (
      <div className="tr-visual-empty">
        <GalleryHorizontal size={28}/>
        <h3>暂无关联视觉截图</h3>
        <p>
          {hasVisualVerify
            ? "当前项目已配置视觉采集命令，点击「运行视觉采集」即可自动截屏并挂载到本单视觉验收。"
            : "直接从当前工作区一键导入渲染截图，或上传多图画廊 / Before-After 对比图进行视觉验收。"}
        </p>
        {hasVisualVerify && (
          <code className="tr-visual-empty-cmd" title={visualVerifyCommand}>{visualVerifyCommand}</code>
        )}
        <div className="tr-visual-empty-actions">
          {hasVisualVerify && (
            <button
              type="button"
              className="primary tr-visual-capture-btn"
              disabled={busy || visualCapturing || !connected || missingWt}
              aria-busy={visualCapturing}
              title={`运行项目视觉采集命令：${visualVerifyCommand}`}
              onClick={() => void runVisualCapture()}
            >
              {visualCapturing ? <LoaderCircle size={14} className="animate-spin"/> : <Camera size={14}/>}
              {visualCapturing ? "视觉采集中…" : "运行视觉采集"}
            </button>
          )}
          <button
            type="button"
            className={hasVisualVerify ? "secondary" : "primary"}
            disabled={busy || visualCapturing || !connected || missingWt}
            onClick={openCandidateTray}
          >
            <FolderSearch size={14}/>扫描并一键导入工作区截图
          </button>
          <button
            type="button"
            className="secondary"
            disabled={busy || visualCapturing || !connected}
            onClick={() => setCreateOpen(true)}
          >
            <Plus size={14}/>上传截图 / 新建画廊
          </button>
          {targetUrl && (
            <button type="button" className="secondary" onClick={() => openTicketSplitPreview(wt.id, ticket)}>
              <Globe size={14}/>打开分屏预览
            </button>
          )}
        </div>
      </div>
    )}

    {createOpen && (
      <UiReviewFormDialog
        projectId={ticket.projectId}
        worktreeId={wt.id}
        tickets={projectTickets}
        initialTicket={ticket}
        initialKind="gallery"
        close={() => setCreateOpen(false)}
        onSaved={item => {
          setCreateOpen(false);
          onSelectReview(item.id);
        }}
      />
    )}
  </div>;
}

export function UnitAcceptanceStage({
  wt,
  ticket,
  missingWt,
  onUseFailureNote,
}: {
  wt: WorktreeRecord;
  ticket: TeamTicketRecord;
  missingWt: boolean;
  onUseFailureNote: (note: string) => void;
}) {
  const snap = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => s.connected);
  const [submitting, setSubmitting] = useState(false);

  const verification = findTicketVerification(snap, ticket.projectId, ticket.id);
  const readiness = resolveTicketVerifyReadiness(ticket, snap, {
    worktree: wt,
    missingWorktree: missingWt,
  });
  const isRunning = verification?.status === "running";
  const checkedCount = ticket.acceptance.filter(item => item.checked).length;

  async function handleRun() {
    if (submitting || isRunning || !readiness.ready || !connected) return;
    setSubmitting(true);
    try {
      const res = await runTicketVerify({
        projectId: ticket.projectId,
        ticketId: ticket.id,
        worktreeId: readiness.worktree?.id ?? wt.id,
      });
      if (res.verification) {
        notice(`${ticket.id} 验收命令${TICKET_VERIFY_STATUS_LABELS[res.verification.status]}`);
      }
    } catch (err) {
      fail(err);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCancel() {
    if (!connected) return;
    try {
      await cancelTicketVerify(ticket.projectId, ticket.id);
      notice(`已请求取消 ${ticket.id} 的验收运行`);
    } catch (err) {
      fail(err);
    }
  }

  function sendFailureToFeedback(record: TicketVerificationRecord) {
    const parts = [
      `验收命令（${record.command}）${TICKET_VERIFY_STATUS_LABELS[record.status]}`,
      record.exitCode !== undefined ? `退出码：${record.exitCode}` : undefined,
      record.summary ? `摘要：${record.summary}` : undefined,
    ].filter(Boolean);
    onUseFailureNote(parts.join("；"));
  }

  return <div className="tr-stage tr-unit-stage" data-stage="tests">
    <section className="tr-card" aria-label="验收标准清单">
      <div className="tr-card-head">
        <strong>验收标准清单</strong>
        <span className="tr-pill" data-complete={checkedCount === ticket.acceptance.length && ticket.acceptance.length > 0}>
          {checkedCount} / {ticket.acceptance.length} 已勾选
        </span>
      </div>
      {ticket.useCase && <p className="tr-usecase">{ticket.useCase}</p>}
      <TicketChecks ticket={ticket}/>
    </section>

    <section className="tr-card tr-verify-card" aria-label="单子验证运行器">
      <div className="tr-card-head">
        <div className="tr-verify-title">
          <Terminal size={14}/>
          <strong>单元用例 / 验收命令运行器</strong>
        </div>
        <div className="tr-verify-actions">
          {isRunning ? (
            <button type="button" className="secondary" disabled={!connected} onClick={() => void handleCancel()}>
              <Square size={12}/>取消运行
            </button>
          ) : (
            <button
              type="button"
              className="primary"
              disabled={!connected || !readiness.ready || submitting}
              onClick={() => void handleRun()}
            >
              {submitting ? <LoaderCircle size={13} className="animate-spin"/> : <Play size={13}/>}
              {verification ? "重新运行" : "一键运行"}
            </button>
          )}
        </div>
      </div>

      <div className="tr-verify-cmd-row">
        <span className="tr-verify-cmd-label">验收命令</span>
        {readiness.command
          ? <code className="tr-verify-cmd">{readiness.command}</code>
          : <span className="tr-muted">未配置 verifyCommand</span>}
      </div>

      {!readiness.ready && readiness.reason && (
        <p className="tr-verify-hint" role="status">{readiness.reason}</p>
      )}

      {verification ? (
        <div className="tr-verify-result" data-status={verification.status}>
          <div className="tr-verify-status-row">
            <span className="tr-verify-badge" data-status={verification.status}>
              {isRunning && <LoaderCircle size={12} className="animate-spin"/>}
              {TICKET_VERIFY_STATUS_LABELS[verification.status]}
            </span>
            <span className="tr-pill">{verification.source === "autorun" ? "自动连跑" : "手动触发"}</span>
            {verification.exitCode !== undefined && <span className="tr-muted">退出码 {verification.exitCode}</span>}
            {verification.durationMs !== undefined && <span className="tr-muted">{formatDurationMs(verification.durationMs)}</span>}
            {(verification.finishedAt || verification.startedAt) && (
              <time className="tr-muted">
                {new Date(verification.finishedAt ?? verification.startedAt).toLocaleTimeString()}
              </time>
            )}
            <span className="spacer"/>
            {(verification.status === "failed" || verification.status === "timeout") && (
              <button
                type="button"
                className="secondary"
                onClick={() => sendFailureToFeedback(verification)}
              >
                填入失败摘要到评审意见
              </button>
            )}
          </div>

          {verification.summary && <p className="tr-verify-summary">{verification.summary}</p>}

          <details className="tr-verify-log">
            <summary>
              <span>展开运行日志{verification.truncated ? "（已截断）" : ""}</span>
              <small>{verification.outputLog ? `${verification.outputLog.split(/\r?\n/).length} 行` : "无输出"}</small>
            </summary>
            <div className="tr-verify-log-body">
              {verification.outputLog && (
                <button
                  type="button"
                  className="secondary tr-copy-log-btn"
                  aria-label="复制运行日志"
                  onClick={() => copyText(verification.outputLog)}
                >
                  <Copy size={12}/>复制日志
                </button>
              )}
              <pre>{verification.outputLog || "（无输出日志）"}</pre>
            </div>
          </details>
        </div>
      ) : (
        <p className="tr-muted">尚未运行验收命令。点击「一键运行」将在当前单子隔离工作树中执行并持久化验证结果。</p>
      )}
    </section>
  </div>;
}

export function CodeAcceptanceStage({ wt }: { wt: WorktreeRecord }) {
  const diff = useFlowStore(s => s.activeDiff?.worktreeId === wt.id ? s.activeDiff : null);
  const loading = useFlowStore(s => s.diffLoading);
  const [scope, setScope] = useState<"uncommitted" | "branch">("uncommitted");
  const [selectedPath, setSelectedPath] = useState("");

  useEffect(() => {
    setSelectedPath("");
    setScope("uncommitted");
    if (wt.baseCommit !== "NONE") {
      void flow().refreshDiff(wt.id);
    }
  }, [wt.id, wt.baseCommit]);

  if (wt.baseCommit === "NONE") {
    return <div className="tr-stage tr-code-stage" data-stage="code">
      <div className="empty-note">当前工作区为非 Git 文件夹，暂无代码 Diff。</div>
    </div>;
  }

  const changedFiles = diff?.changedFiles ?? [];
  const selectedFile = changedFiles.find(f => f.path === selectedPath);
  const output = selectedFile ? sectionFor(diff?.unifiedDiff ?? "", selectedFile.path) : diff?.unifiedDiff;
  const lines = output ? output.split("\n", 2001) : [];
  const totalAdd = changedFiles.reduce((sum, f) => sum + f.additions, 0);
  const totalDel = changedFiles.reduce((sum, f) => sum + f.deletions, 0);

  return <div className="tr-stage tr-code-stage" data-stage="code">
    <div className="tr-code-toolbar">
      <div className="tr-code-meta">
        <GitBranch size={13}/>
        <code>{wt.branch}</code>
        {diff && diff.headCommit !== "MISSING" && (
          <span className="tr-muted">
            {diff.headCommit === "UNBORN" ? "首次提交前" : diff.headCommit.slice(0, 7)}
          </span>
        )}
        {scope === "uncommitted" && changedFiles.length > 0 && (
          <span className="tr-code-stats">
            {changedFiles.length} 个文件 · <span className="plus">+{totalAdd}</span> <span className="minus">−{totalDel}</span>
          </span>
        )}
      </div>

      <div className="tr-code-actions">
        {!wt.isMainCheckout && (
          <div className="tr-code-scope" role="group" aria-label="代码差异范围">
            <button type="button" className="secondary" aria-pressed={scope === "uncommitted"} onClick={() => setScope("uncommitted")}>
              未提交改动
            </button>
            <button type="button" className="secondary" aria-pressed={scope === "branch"} onClick={() => setScope("branch")}>
              分支已提交差异
            </button>
          </div>
        )}
        {scope === "uncommitted" && (
          <>
            <button type="button" className="secondary" disabled={loading} onClick={() => void flow().refreshDiff(wt.id)}>
              <RefreshCw size={12} className={loading ? "animate-spin" : ""}/>刷新差异
            </button>
            {changedFiles.length > 0 && (
              <button
                type="button"
                className="secondary"
                onClick={() => openDiff(wt.id, (selectedFile ?? changedFiles[0]).path)}
              >
                <FileDiff size={12}/>在对照标签页打开
              </button>
            )}
            {selectedFile && selectedFile.status !== "D" && (
              <button type="button" className="secondary" onClick={() => openFile(wt.id, selectedFile.path)}>
                <FileCode size={12}/>打开文件
              </button>
            )}
          </>
        )}
      </div>
    </div>

    {scope === "branch" && !wt.isMainCheckout ? (
      <div className="tr-code-branch-wrap">
        <HistoryFiles worktreeId={wt.id} scope={{ kind: "branch", baseRef: null }}/>
      </div>
    ) : changedFiles.length > 0 ? (
      <div className="tr-code-split">
        <div className="change-list tr-code-files" role="group" aria-label="变更文件列表">
          <button
            type="button"
            className="file-row"
            aria-pressed={!selectedFile}
            onClick={() => setSelectedPath("")}
          >
            全部更改 ({changedFiles.length})
          </button>
          {changedFiles.map(file => (
            <button
              key={file.path}
              type="button"
              className="file-row"
              aria-pressed={selectedFile?.path === file.path}
              title={file.path}
              onClick={() => setSelectedPath(file.path)}
              onDoubleClick={() => openDiff(wt.id, file.path)}
            >
              <code className={file.status === "D" ? "minus" : "plus"}>{file.status}</code>
              <span className="truncate">{file.path}</span>
              <small className="plus">+{file.additions}</small>
              <small className="minus">−{file.deletions}</small>
            </button>
          ))}
        </div>

        <div className="diff-output tr-diff-output" role="region" aria-label="真实 Git Diff" tabIndex={0}>
          {output ? (
            <>
              {lines.slice(0, 2000).map((line, i) => (
                <div
                  key={i}
                  className={
                    line.startsWith("+") ? "added"
                      : line.startsWith("-") ? "removed"
                        : line.startsWith("@@") ? "chunk"
                          : line.startsWith("diff --git") ? "diff-file" : ""
                  }
                >
                  {line || " "}
                </div>
              ))}
              {(diff?.truncated || lines.length > 2000) && (
                <div className="empty-note">差异内容较长，仅显示前 2000 行；可点击「在对照标签页打开」查看完整对照。</div>
              )}
            </>
          ) : (
            <div className="empty-note">没有可显示的文本差异（可能为二进制文件）。</div>
          )}
        </div>
      </div>
    ) : (
      <div className="tr-code-empty">
        <p className="empty-note">
          {loading && !diff ? "正在加载代码变更…" : !diff ? "暂时无法读取 Git 变更，请点击「刷新差异」。" :
            diff.error || (diff.headCommit === "MISSING" ? "工作区目录不存在" :
              diff.headCommit === "UNBORN" ? "仓库尚未提交" : "当前工作区没有未提交的代码改动")}
        </p>
        {diff?.isClean && !wt.isMainCheckout && diff.headCommit !== wt.baseCommit && (
          <button type="button" className="secondary" onClick={() => setScope("branch")}>
            <ExternalLink size={12}/>查看分支已提交差异
          </button>
        )}
      </div>
    )}
  </div>;
}
