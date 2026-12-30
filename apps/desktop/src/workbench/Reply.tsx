import { Children, isValidElement, lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import {
  BRANCH_SLUG_MAX_LENGTH, DEFAULT_FORMAL_TICKET_KIND, isAgentId, sanitizeBranchSlug, validateBranchSlug,
} from "@flow/shared";
import type {
  AgentProviderId, SessionVisualArtifact, TicketAgentSpec, TicketKind, TicketPriority, TicketSplitDraftItem, TicketSplitProposal,
  TicketUiVerifySlot, WorktreeRecord,
} from "@flow/shared";
import remarkGfm from "remark-gfm";
import { ArrowRight, Check, Copy, GitBranch, Globe, LoaderCircle, MessageSquareCode, RefreshCw, SlidersHorizontal, Tickets, Zap } from "lucide-react";
import { useFlowStore, useTicketScope } from "../store/useFlowStore";
import {
  normalizeTicketKindAlias, parseTagsInput, resolveTicketKind, TICKET_KIND_KEYS, TICKET_KIND_LABELS,
  TicketAgentBadge, TicketKindBadge,
} from "../components/teamwork/ticketShared";
import { IconButton } from "./ui";
import { copyText, flow, notice, openChat, openFileAt, show } from "./actions";
import { fileLocation } from "./fileSearch";
import { fileLink } from "./fileLink";
import { inlineHtmlMedia, resolveMedia, sessionScratchMedia, type MediaItem } from "./media";
import { ChatMedia } from "./ChatMedia";
import { MediaViewer } from "./MediaViewer";
import { openDispatchDraft } from "../components/teamwork/dispatchDesk";
import { splitDispatch } from "../components/teamwork/dispatchPlan";

const HtmlVisualViewer = lazy(() => import("./viewers/HtmlVisualViewer"));

export type ReplySegment =
  | { kind: "markdown"; text: string }
  | { kind: "visual"; file: string; title?: string; raw: string };

const FLOW_VISUAL_LINE_RE = /^::flow-visual\{([^}\r\n]+)\}$/;
const FLOW_VISUAL_ATTR_RE = /([a-zA-Z_][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\s"'=<>`]+))/g;

function unescapeAttrValue(raw: string): string {
  return raw.replace(/\\(["'\\])/g, "$1");
}

export function parseFlowVisualDirective(line: string): { file: string; title?: string } | null {
  const match = FLOW_VISUAL_LINE_RE.exec(line.trim());
  if (!match) return null;
  const attrs: Record<string, string> = {};
  FLOW_VISUAL_ATTR_RE.lastIndex = 0;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = FLOW_VISUAL_ATTR_RE.exec(match[1])) !== null) {
    const key = attrMatch[1].toLowerCase();
    const rawVal = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
    attrs[key] = attrMatch[4] !== undefined ? rawVal : unescapeAttrValue(rawVal);
  }
  const file = attrs.file?.trim();
  if (!file) return null;
  const title = attrs.title?.trim() || undefined;
  return { file, ...(title ? { title } : {}) };
}

export function splitFlowVisualSegments(content: string): ReplySegment[] {
  if (!content.includes("::flow-visual{")) {
    return [{ kind: "markdown", text: content }];
  }
  const lines = content.split("\n");
  const segments: ReplySegment[] = [];
  let buffer: string[] = [];
  let fence: { char: string; length: number } | null = null;

  const flushMarkdown = () => {
    if (!buffer.length) return;
    segments.push({ kind: "markdown", text: buffer.join("\n") });
    buffer = [];
  };

  for (const line of lines) {
    const trimmed = line.trimEnd();
    if (fence) {
      buffer.push(line);
      const closeMatch = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(trimmed);
      if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }
    const openMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(trimmed);
    if (openMatch) {
      const marker = openMatch[1];
      // Backtick info strings cannot contain backticks.
      if (marker[0] !== "`" || !trimmed.slice(openMatch[0].length).includes("`")) {
        fence = { char: marker[0], length: marker.length };
      }
      buffer.push(line);
      continue;
    }
    const directive = parseFlowVisualDirective(trimmed);
    if (directive) {
      flushMarkdown();
      segments.push({ kind: "visual", file: directive.file, title: directive.title, raw: line });
    } else {
      buffer.push(line);
    }
  }
  flushMarkdown();
  return segments;
}

function extractHtmlTitle(html: string): string {
  const match = /<title[^>]*>([\s\S]{1,120}?)<\/title>/i.exec(html);
  const cleaned = match?.[1].replace(/\s+/g, " ").trim();
  return cleaned || "HTML 视觉预览";
}

function isRichMediaKind(kind: MediaItem["kind"]): boolean {
  return kind === "model3d" || kind === "texture" || kind === "html" || kind === "pdf";
}

function InlineHtmlBlock({ html, streaming }: { html: string; streaming?: boolean }) {
  const [modalOpen, setModalOpen] = useState(false);
  const title = useMemo(() => extractHtmlTitle(html), [html]);
  const item = useMemo(() => inlineHtmlMedia(html, title), [html, title]);

  if (streaming) {
    return <div className="chat-media-card" data-kind="html" data-expanded="true" aria-live="polite">
      <div className="chat-media-card-head">
        <span className="chat-media-card-icon" data-kind="html"><LoaderCircle size={15} className="animate-spin"/></span>
        <span className="chat-media-card-info">
          <span className="chat-media-card-title">
            <strong className="truncate">正在生成 HTML 视觉预览…</strong>
            <span className="chat-media-card-badge" data-kind="html">HTML</span>
          </span>
          <small>输出完成后将自动在安全沙箱中渲染</small>
        </span>
      </div>
      {html && <pre className="flow-html-source"><code>{html}</code></pre>}
    </div>;
  }

  return <>
    <div className="chat-media-card" data-kind="html" data-expanded="true">
      {!modalOpen && (
        <Suspense fallback={<div className="chat-media-inline-loading"><LoaderCircle size={16} className="animate-spin"/><span>正在加载 HTML 沙箱…</span></div>}>
          <HtmlVisualViewer item={item} mode="inline" onExpand={() => setModalOpen(true)}/>
        </Suspense>
      )}
    </div>
    {modalOpen && <MediaViewer items={[item]} close={() => setModalOpen(false)}/>}
  </>;
}

function SessionVisualBlock({
  file,
  title,
  sessionId,
  streaming,
}: {
  file: string;
  title?: string;
  sessionId?: string;
  streaming?: boolean;
}) {
  const server = useFlowStore(s => s.serverUrl);
  const [artifact, setArtifact] = useState<SessionVisualArtifact>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [reloadNonce, setReloadNonce] = useState(0);
  const [modalOpen, setModalOpen] = useState(false);

  const isSingleLayerHtml = !/[/\\]/.test(file) && /\.html?$/i.test(file);

  useEffect(() => {
    if (!sessionId || !isSingleLayerHtml) return;
    let active = true;
    setLoading(true);
    setError(undefined);
    flow()
      .dispatchCommand({ type: "session.visual.read", sessionId, file })
      .then(result => {
        if (!active) return;
        setArtifact(result);
        setLoading(false);
      })
      .catch(err => {
        if (!active) return;
        setLoading(false);
        setError(err instanceof Error ? err.message : "无法读取视觉预览文件");
      });
    return () => { active = false; };
  }, [sessionId, file, isSingleLayerHtml, streaming, reloadNonce]);

  const displayName = title || file;

  if (!sessionId) {
    return <div className="chat-media-card" data-kind="html" data-expanded="false">
      <div className="chat-media-card-head">
        <span className="chat-media-card-icon" data-kind="html"><Globe size={16}/></span>
        <span className="chat-media-card-info">
          <span className="chat-media-card-title">
            <strong className="truncate">{displayName}</strong>
            <span className="chat-media-card-badge" data-kind="html">HTML</span>
          </span>
          <small>当前视图缺少会话上下文，无法加载会话视觉文件 {file}</small>
        </span>
      </div>
    </div>;
  }

  if (!isSingleLayerHtml) {
    const scratchItem = sessionScratchMedia(server, sessionId, file, title);
    if (!scratchItem) {
      return <div className="chat-media-card" data-kind="html" data-expanded="false">
        <div className="chat-media-card-head">
          <span className="chat-media-card-icon" data-kind="html"><Globe size={16}/></span>
          <span className="chat-media-card-info">
            <span className="chat-media-card-title">
              <strong className="truncate">{displayName}</strong>
            </span>
            <small>视觉文件路径无效或暂不支持该格式：{file}</small>
          </span>
        </div>
      </div>;
    }
    if (scratchItem.kind === "html") {
      return <>
        <div className="chat-media-card" data-kind="html" data-expanded="true">
          {!modalOpen && (
            <Suspense fallback={<div className="chat-media-inline-loading"><LoaderCircle size={16} className="animate-spin"/><span>正在加载 HTML 沙箱…</span></div>}>
              <HtmlVisualViewer item={scratchItem} mode="inline" onExpand={() => setModalOpen(true)}/>
            </Suspense>
          )}
        </div>
        {modalOpen && <MediaViewer items={[scratchItem]} close={() => setModalOpen(false)}/>}
      </>;
    }
    return <ChatMedia item={scratchItem} defaultExpanded/>;
  }

  if (artifact) {
    const item: MediaItem = {
      ...inlineHtmlMedia(artifact.html, displayName),
      sessionId,
      workspacePath: artifact.file,
    };
    return <>
      <div className="chat-media-card" data-kind="html" data-expanded="true">
        {!modalOpen && (
          <Suspense fallback={<div className="chat-media-inline-loading"><LoaderCircle size={16} className="animate-spin"/><span>正在加载 HTML 沙箱…</span></div>}>
            <HtmlVisualViewer item={item} mode="inline" onExpand={() => setModalOpen(true)}/>
          </Suspense>
        )}
      </div>
      {modalOpen && <MediaViewer items={[item]} close={() => setModalOpen(false)}/>}
    </>;
  }

  return <div className="chat-media-card" data-kind="html" data-expanded="false">
    <div className="chat-media-card-head">
      <span className="chat-media-card-icon" data-kind="html">
        {loading || streaming ? <LoaderCircle size={16} className="animate-spin"/> : <Globe size={16}/>}
      </span>
      <span className="chat-media-card-info">
        <span className="chat-media-card-title">
          <strong className="truncate">{displayName}</strong>
          <span className="chat-media-card-badge" data-kind="html">HTML</span>
        </span>
        <small>
          {streaming
            ? `正在等待视觉产物 ${file} 写入完成…`
            : loading
              ? `正在加载 ${file}…`
              : error || `无法读取 ${file}`}
        </small>
      </span>
      {!loading && !streaming && (
        <div className="chat-media-card-actions">
          <button type="button" className="chat-media-card-btn" onClick={() => setReloadNonce(n => n + 1)}>
            <RefreshCw size={12}/><span>重试</span>
          </button>
        </div>
      )}
    </div>
  </div>;
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return "";
}

function normalizeProviderAlias(raw: unknown): AgentProviderId | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const key = raw.trim().toLowerCase();
  if (isAgentId(key)) return key;
  if (key === "openai" || key === "openai codex" || key === "openai-codex") return "codex";
  if (key === "agy" || key === "google antigravity") return "antigravity";
  if (key === "claude code" || key === "claude-code" || key === "anthropic") return "claude";
  if (key === "google gemini" || key === "gemini-cli") return "gemini";
  return undefined;
}

const KNOWN_EFFORT_TIERS = new Set([
  "off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent", "fast",
]);

function normalizeClientEffort(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (KNOWN_EFFORT_TIERS.has(lower)) return lower;
  if (/^(?:x|extra)[\s_-]+high$/.test(lower)) return "xhigh";
  const tokens = lower.split(/[\s_/-]+/).filter(Boolean);
  const matchedTier = tokens.find(t => KNOWN_EFFORT_TIERS.has(t));
  if (matchedTier) return matchedTier;
  if (/^[\w-]{1,48}$/.test(trimmed)) return trimmed;
  return tokens.find(t => /^[\w-]{1,48}$/.test(t));
}

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : text;
}

function parseClientAgentSpec(raw: unknown): TicketAgentSpec | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const providerId = normalizeProviderAlias(rec.providerId ?? rec.provider);
  if (!providerId) return undefined;
  const modelRaw = typeof rec.model === "string" ? rec.model.trim() : "";
  const model = modelRaw && modelRaw.length <= 256 && !/^-|[\x00-\x1f]/.test(modelRaw) ? modelRaw : undefined;
  const effortRaw = typeof rec.effort === "string" ? rec.effort.trim() : "";
  let effort: string | undefined;
  let fast = false;
  if (providerId === "codex") {
    const tierRaw = String(rec.serviceTier ?? rec.service_tier ?? "").trim().toLowerCase();
    const effortTokens = effortRaw ? effortRaw.toLowerCase().split(/[\s_/-]+/).filter(Boolean) : [];
    const effortHasFast = effortTokens.some(t => t === "fast" || t === "speed");
    fast =
      rec.fast === true ||
      rec.speed === true ||
      tierRaw === "fast" ||
      tierRaw === "priority" ||
      effortHasFast;
    if (effortHasFast) {
      const cleanedEffort = effortTokens.filter(t => t !== "fast" && t !== "speed" && t !== "2x").join(" ");
      effort = cleanedEffort ? normalizeClientEffort(cleanedEffort) : undefined;
    } else {
      effort = normalizeClientEffort(rec.effort);
    }
  } else {
    effort = normalizeClientEffort(rec.effort);
  }
  const botRaw = typeof rec.botId === "string" ? rec.botId.trim() : "";
  const botId = botRaw && /^[\w.-]{1,128}$/.test(botRaw) ? botRaw : undefined;
  return {
    providerId,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(fast ? { fast: true } : {}),
    ...(botId ? { botId } : {}),
  };
}

function parseClientUiVerify(raw: unknown): TicketUiVerifySlot | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const mode = rec.mode;
  if (mode !== "none" && mode !== "split_preview" && mode !== "diff_panel") return undefined;
  let targetUrl: string | undefined;
  if (typeof rec.targetUrl === "string" && /^https?:\/\//i.test(rec.targetUrl.trim())) {
    try {
      const parsedUrl = new URL(rec.targetUrl.trim());
      if ((parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") && !parsedUrl.username && !parsedUrl.password) {
        targetUrl = rec.targetUrl.trim();
      }
    } catch {
      targetUrl = undefined;
    }
  }
  const baselineNote = typeof rec.baselineNote === "string" && rec.baselineNote.trim()
    ? rec.baselineNote.trim()
    : undefined;
  return { mode, ...(targetUrl ? { targetUrl } : {}), ...(baselineNote ? { baselineNote } : {}) };
}

function parseJsonPayload(trimmed: string): unknown {
  const objStart = trimmed.indexOf("{");
  const arrStart = trimmed.indexOf("[");
  const pairs: [number, number][] = [];
  if (objStart >= 0 && (arrStart < 0 || objStart < arrStart)) {
    pairs.push([objStart, trimmed.lastIndexOf("}")]);
    if (arrStart >= 0) pairs.push([arrStart, trimmed.lastIndexOf("]")]);
  } else if (arrStart >= 0) {
    pairs.push([arrStart, trimmed.lastIndexOf("]")]);
    if (objStart >= 0) pairs.push([objStart, trimmed.lastIndexOf("}")]);
  }
  for (const [start, end] of pairs) {
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        // try fallback outer delimiter pair
      }
    }
  }
  return null;
}

export function parseFlowTicketsProposal(rawText: string): TicketSplitProposal | null {
  const parsed = parseJsonPayload(rawText.trim());
  if (!parsed || typeof parsed !== "object") return null;
  const isTopArray = Array.isArray(parsed);
  const obj = isTopArray ? null : (parsed as Record<string, unknown>);
  const rawList = isTopArray
    ? parsed
    : Array.isArray(obj?.tickets)
      ? obj.tickets
      : Array.isArray(obj?.items)
        ? obj.items
        : null;
  if (!rawList || !rawList.length) return null;
  const ticketEntries = rawList.filter(
    (entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry))
  );
  if (!ticketEntries.length) return null;

  const usedKeys = new Set<string>();
  const aliasToTempKey = new Map<string, string>();
  let hasFirstExplicitTitle = false;

  const draftItems: TicketSplitDraftItem[] = ticketEntries.map((rec, idx) => {
    const rawKeyVal = rec.tempKey ?? rec.id ?? rec.key;
    const rawKeyStr = typeof rawKeyVal === "string"
      ? rawKeyVal.trim()
      : typeof rawKeyVal === "number"
        ? String(rawKeyVal)
        : "";
    const candidateKey = /^T[1-9]\d*$/i.test(rawKeyStr)
      ? `T${rawKeyStr.slice(1)}`
      : /^[1-9]\d*$/.test(rawKeyStr)
        ? `T${rawKeyStr}`
        : "";
    const tempKey = candidateKey && !usedKeys.has(candidateKey)
      ? candidateKey
      : (() => {
          let n = idx + 1;
          while (usedKeys.has(`T${n}`)) n++;
          return `T${n}`;
        })();
    usedKeys.add(tempKey);
    if (rawKeyStr && !aliasToTempKey.has(rawKeyStr)) {
      aliasToTempKey.set(rawKeyStr, tempKey);
    }

    const explicitTitle = typeof rec.title === "string" ? rec.title.trim() : "";
    if (idx === 0 && explicitTitle) hasFirstExplicitTitle = true;
    const title = explicitTitle || `子单 ${tempKey}`;
    const kind: TicketKind =
      normalizeTicketKindAlias(rec.kind ?? rec.type ?? rec.category ?? rec.ticketKind)
      ?? DEFAULT_FORMAL_TICKET_KIND;
    const branchSlug = sanitizeBranchSlug(rec.branchSlug ?? rec.branch_slug ?? rec.slug);
    const prioUpper = typeof rec.priority === "string" ? rec.priority.trim().toUpperCase() : "";
    const priority: TicketPriority =
      prioUpper === "P0" || prioUpper === "P1" || prioUpper === "P2" || prioUpper === "P3"
        ? prioUpper
        : "P1";
    const pickPerson = (...vals: unknown[]) => {
      for (const v of vals) {
        if (typeof v === "string" && v.trim()) return v.trim();
      }
      return undefined;
    };
    const assignee = pickPerson(rec.assignee, rec.owner);
    const reporter = pickPerson(rec.reporter, rec.creator, rec.createdBy, rec.author);
    const reviewer = pickPerson(rec.reviewer, rec.verifier, rec.accepter, rec.qa);
    const useCaseVal = rec.useCase ?? rec.summary ?? rec.description;
    const rawUseCase = (typeof useCaseVal === "string" && useCaseVal.trim()) || title;
    const useCase = truncateChars(rawUseCase, 200);
    const description = typeof rec.description === "string" && rec.description.trim() && rec.description.trim() !== rawUseCase
      ? rec.description.trim()
      : undefined;
    const rawTags = Array.isArray(rec.tags)
      ? [...new Set(rec.tags.map(t => (typeof t === "string" ? t.trim() : "")).filter(Boolean))]
      : typeof rec.tags === "string" && rec.tags.trim()
        ? parseTagsInput(rec.tags)
        : undefined;
    const tags = rawTags?.length ? rawTags.slice(0, 20) : undefined;

    const accVal = rec.acceptance ?? rec.acceptanceCriteria ?? rec.criteria;
    const rawAcceptance = Array.isArray(accVal)
      ? [...new Set(accVal.map(a => {
          if (typeof a === "string") return a.trim();
          if (a && typeof a === "object" && typeof (a as Record<string, unknown>).text === "string") {
            return ((a as Record<string, unknown>).text as string).trim();
          }
          return "";
        }).filter(Boolean))]
      : typeof accVal === "string" && accVal.trim()
        ? [...new Set(accVal.split(/\r?\n/).map(s => s.replace(/^\s*(?:[-*+]|\d+\.)\s*(?:\[[ xX]\]\s*)?/, "").trim()).filter(Boolean))]
        : [];
    const acceptance = rawAcceptance.length ? rawAcceptance : ["完成功能实现并通过验收"];

    const rawDeps = Array.isArray(rec.dependsOn)
      ? [...new Set(rec.dependsOn.map(d => (typeof d === "string" || typeof d === "number" ? String(d).trim() : "")).filter(Boolean))]
      : [];
    const verifyCommand = typeof rec.verifyCommand === "string" && rec.verifyCommand.trim()
      ? rec.verifyCommand.trim()
      : undefined;
    const uiVerify = parseClientUiVerify(rec.uiVerify);
    const pathsVal = rec.targetPaths ?? rec.files ?? rec.paths;
    const targetPaths = Array.isArray(pathsVal)
      ? [...new Set(pathsVal.map(p => (typeof p === "string" ? p.trim() : "")).filter(Boolean))]
      : undefined;
    const agentSpec = parseClientAgentSpec(rec.agentSpec);

    return {
      tempKey,
      title,
      kind,
      ...(branchSlug ? { branchSlug } : {}),
      priority,
      ...(assignee ? { assignee } : {}),
      ...(reporter ? { reporter } : {}),
      ...(reviewer ? { reviewer } : {}),
      ...(agentSpec ? { agentSpec } : {}),
      useCase,
      ...(description ? { description } : {}),
      ...(tags ? { tags } : {}),
      dependsOn: rawDeps,
      acceptance,
      ...(verifyCommand ? { verifyCommand } : {}),
      ...(uiVerify ? { uiVerify } : {}),
      ...(targetPaths?.length ? { targetPaths } : {}),
    };
  });

  // Keep only valid in-epic prerequisites without self-references or cycles
  const byKey = new Map(draftItems.map(t => [t.tempKey, t]));
  for (const item of draftItems) {
    item.dependsOn = [...new Set(
      item.dependsOn
        .map(dep => aliasToTempKey.get(dep) ?? (/^t[1-9]\d*$/i.test(dep) ? `T${dep.slice(1)}` : dep))
        .filter(dep => dep !== item.tempKey && byKey.has(dep))
    )];
  }
  const canReach = (from: string, target: string, seen = new Set<string>()): boolean => {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (byKey.get(from)?.dependsOn ?? []).some(next => canReach(next, target, seen));
  };
  for (const item of draftItems) {
    item.dependsOn = item.dependsOn.filter(dep => !canReach(dep, item.tempKey));
  }

  const explicitEpicTitle = obj && typeof obj.epicTitle === "string" ? obj.epicTitle.trim() : "";
  const epicTitle = explicitEpicTitle || (
    draftItems.length === 1
      ? draftItems[0].title
      : hasFirstExplicitTitle
        ? draftItems[0].title
        : `拆单提案（${draftItems.length} 张子单）`
  );
  const explicitEpicSummary = obj && typeof obj.epicSummary === "string" ? obj.epicSummary.trim() : "";
  const epicSummary = explicitEpicSummary || truncateChars(
    draftItems.map(t => t.title).join("；"),
    160
  );
  const branchSlug = obj
    ? sanitizeBranchSlug(obj.branchSlug ?? obj.branch_slug ?? obj.epicBranchSlug ?? obj.slug)
    : undefined;

  return { epicTitle, epicSummary, ...(branchSlug ? { branchSlug } : {}), tickets: draftItems };
}

function FlowTicketProposalCard({
  proposal,
  wtId,
  sessionId,
}: {
  proposal: TicketSplitProposal;
  wtId?: string;
  sessionId?: string;
}) {
  const fullWt = useFlowStore(s => wtId ? s.snapshot.worktrees.find(w => w.id === wtId) : undefined);
  const selfName = useFlowStore(s => s.snapshot.teamHub.self?.name?.trim() ?? "");
  const members = useFlowStore(s => s.snapshot.teamHub.members);
  const existingEpic = useFlowStore(s =>
    fullWt
      ? s.snapshot.ticketEpics.find(
          e => e.projectId === fullWt.projectId &&
            e.title === proposal.epicTitle &&
            Boolean(sessionId && e.sourceSessionId === sessionId)
        )
      : undefined
  );

  const [epicSlugEdit, setEpicSlugEdit] = useState<string>();
  const [itemEdits, setItemEdits] = useState<Record<string, { kind?: TicketKind; reporter?: string; reviewer?: string }>>({});
  const [publishing, setPublishing] = useState(false);
  const [publishedId, setPublishedId] = useState<string>();
  const [error, setError] = useState("");

  const activeEpicId = publishedId ?? existingEpic?.id;
  const effectiveAutoRun = useFlowStore(s =>
    fullWt && activeEpicId
      ? s.snapshot.epicAutoRuns?.find(r => r.projectId === fullWt.projectId && r.epicId === activeEpicId)
      : undefined
  );

  const updateItemEdit = (tempKey: string, patch: { kind?: TicketKind; reporter?: string; reviewer?: string }) => {
    setItemEdits(prev => ({ ...prev, [tempKey]: { ...prev[tempKey], ...patch } }));
  };

  const effectiveTickets: TicketSplitDraftItem[] = proposal.tickets.map(t => {
    const edit = itemEdits[t.tempKey];
    const kind = edit?.kind ?? resolveTicketKind(t.kind);
    const reporter = (edit?.reporter !== undefined ? edit.reporter : (t.reporter ?? selfName)).trim() || undefined;
    const reviewer = (edit?.reviewer !== undefined ? edit.reviewer : (t.reviewer ?? t.reporter ?? selfName)).trim() || undefined;
    return {
      ...t,
      kind,
      ...(reporter ? { reporter } : {}),
      ...(reviewer ? { reviewer } : {}),
    };
  });

  const epicBranchSlugValue = epicSlugEdit !== undefined ? epicSlugEdit : (proposal.branchSlug ?? "");
  const cleanEpicBranchSlug = epicBranchSlugValue.trim() || undefined;
  const { branchSlug: _proposalBranchSlug, ...proposalRest } = proposal;
  const effectiveProposal: TicketSplitProposal = {
    ...proposalRest,
    ...(cleanEpicBranchSlug ? { branchSlug: cleanEpicBranchSlug } : {}),
    tickets: effectiveTickets,
  };

  const openBoard = () => {
    if (!fullWt) return;
    useTicketScope.getState().setScope("project");
    flow().selectWorktree(fullWt.id, false, true);
    flow().setActiveNav("teamwork");
  };

  const publishDirectly = async () => {
    if (!fullWt || publishing) return;
    setPublishing(true);
    setError("");
    try {
      const epicBranchSlug = validateBranchSlug(epicBranchSlugValue, "母单分支别名");
      const fallbackOwner = selfName || undefined;
      const tickets = effectiveTickets.map(t => {
        const { branchSlug: rawTicketSlug, ...ticketRest } = t;
        const ticketBranchSlug = validateBranchSlug(rawTicketSlug, `${t.tempKey} 分支别名`);
        return {
          ...ticketRest,
          ...(ticketBranchSlug ? { branchSlug: ticketBranchSlug } : {}),
          kind: resolveTicketKind(t.kind),
          assignee: t.assignee?.trim() || fallbackOwner,
          reporter: t.reporter?.trim() || fallbackOwner,
          reviewer: t.reviewer?.trim() || t.reporter?.trim() || fallbackOwner,
          acceptance: t.acceptance.map(line => line.trim()).filter(Boolean),
        };
      });
      const result = await flow().dispatchCommand({
        type: "ticket.split.publish",
        projectId: fullWt.projectId,
        sourceSessionId: sessionId,
        epicTitle: proposal.epicTitle,
        epicSummary: proposal.epicSummary,
        ...(epicBranchSlug ? { branchSlug: epicBranchSlug } : {}),
        tickets,
      });
      setPublishedId(result.epic.id);
      notice(`${result.epic.id} 已入池 · ${result.tickets.length} 张子单`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally {
      setPublishing(false);
    }
  };

  const renderInlinePersonControl = (
    tempKey: string,
    role: "reporter" | "reviewer",
    roleLabel: string,
    value: string,
  ) => {
    const onChange = (next: string) => updateItemEdit(tempKey, role === "reporter" ? { reporter: next } : { reviewer: next });
    if (activeEpicId || !fullWt) {
      return value ? <span className="flow-proposal-tag">{roleLabel} {value}</span> : null;
    }
    const memberValues = members.map(m => {
      const duplicate = members.some(n => n.id !== m.id && n.name === m.name);
      return { id: m.id, value: duplicate ? "@" + m.handle : m.name, label: duplicate ? `${m.name} · @${m.handle}` : m.name };
    });
    const hasCustom = Boolean(value) && !memberValues.some(m => m.value === value);
    return <label className="flow-proposal-person-chip">
      <span>{roleLabel}</span>
      {members.length > 0 ? (
        <select
          aria-label={`${tempKey} ${roleLabel}`}
          disabled={publishing}
          value={value}
          onChange={e => onChange(e.target.value)}
        >
          {!value && <option value="">{selfName || "默认本人"}</option>}
          {hasCustom && <option value={value}>{value}</option>}
          {memberValues.map(m => <option key={m.id} value={m.value}>{m.label}</option>)}
        </select>
      ) : (
        <input
          aria-label={`${tempKey} ${roleLabel}`}
          disabled={publishing}
          value={value}
          placeholder={selfName || "默认本人"}
          onChange={e => onChange(e.target.value)}
        />
      )}
    </label>;
  };

  return <section className="flow-proposal-card" aria-label={`拆单提案 ${proposal.epicTitle}`}>
    <header className="flow-proposal-head">
      <span className="flow-proposal-icon"><Tickets size={15}/></span>
      <span className="flow-proposal-kicker">母单提案</span>
      <strong className="flow-proposal-epic truncate" title={proposal.epicTitle}>{proposal.epicTitle}</strong>
      <span className="spacer"/>
      <span className="flow-proposal-count">{proposal.tickets.length} 张子单</span>
    </header>

    <p className="flow-proposal-summary">{proposal.epicSummary}</p>

    {(!activeEpicId && fullWt) ? (
      <div className="flow-proposal-meta-row">
        <label className="flow-proposal-person-chip flow-proposal-slug-chip" title="可选短英文小写连字符标识（如 login-auth，≤32 字符），留空由服务端自动推断">
          <GitBranch size={11}/>
          <span>分支别名</span>
          <input
            aria-label="母单分支别名"
            disabled={publishing}
            maxLength={BRANCH_SLUG_MAX_LENGTH}
            placeholder="留空自动推断（如 login-auth）"
            value={epicBranchSlugValue}
            onChange={e => setEpicSlugEdit(e.target.value)}
          />
        </label>
      </div>
    ) : cleanEpicBranchSlug ? (
      <div className="flow-proposal-meta-row">
        <span className="flow-proposal-tag is-slug" title={`母单分支别名：${cleanEpicBranchSlug}`}>
          <GitBranch size={10}/>{cleanEpicBranchSlug}
        </span>
      </div>
    ) : null}

    <div className="flow-proposal-list">
      {effectiveTickets.map(t => {
        const edit = itemEdits[t.tempKey];
        const resolvedKind = resolveTicketKind(t.kind);
        const reporterVal = edit?.reporter !== undefined ? edit.reporter : (t.reporter ?? selfName);
        const reviewerVal = edit?.reviewer !== undefined ? edit.reviewer : (t.reviewer ?? t.reporter ?? selfName);
        return <div key={t.tempKey} className="flow-proposal-item">
          <div className="flow-proposal-item-main">
            <code className="flow-proposal-key">{t.tempKey}</code>
            {!activeEpicId && fullWt ? (
              <span className="ticket-kind-picker" title={`切换 ${t.tempKey} 类别`}>
                <TicketKindBadge kind={resolvedKind} compact/>
                <select
                  aria-label={`${t.tempKey} 类别`}
                  disabled={publishing}
                  value={resolvedKind}
                  onChange={e => updateItemEdit(t.tempKey, { kind: e.target.value as TicketKind })}
                >
                  {TICKET_KIND_KEYS.map(k => <option key={k} value={k}>{TICKET_KIND_LABELS[k]}</option>)}
                </select>
              </span>
            ) : (
              <TicketKindBadge kind={resolvedKind} compact/>
            )}
            <span className="ticket-priority" data-priority={t.priority}>{t.priority}</span>
            <strong className="flow-proposal-title">{t.title}</strong>
            {t.branchSlug && (
              <span className="flow-proposal-tag is-slug" title={`子单分支别名：${t.branchSlug}`}>
                <GitBranch size={10}/>{t.branchSlug}
              </span>
            )}
            {t.agentSpec && <TicketAgentBadge spec={t.agentSpec}/>}
            {t.assignee && <span className="flow-proposal-tag is-owner">@{t.assignee}</span>}
            {t.tags?.map(tag => <span key={tag} className="ticket-tag-pill">#{tag}</span>)}
            {t.dependsOn.length > 0 && (
              <span className="flow-proposal-tag">前置 {t.dependsOn.join("、")}</span>
            )}
            <span className="flow-proposal-tag">验收 {t.acceptance.length} 项</span>
          </div>
          <p className="flow-proposal-usecase">{t.useCase}</p>
          <div className="flow-proposal-people">
            {renderInlinePersonControl(t.tempKey, "reporter", "提单", reporterVal)}
            {renderInlinePersonControl(t.tempKey, "reviewer", "验收", reviewerVal)}
          </div>
        </div>;
      })}
    </div>

    {error && <p className="flow-proposal-error" role="alert">{error}</p>}

    {fullWt && (
      <footer className="flow-proposal-foot">
        {activeEpicId ? (
          <>
            <span className="flow-proposal-published">
              <Check size={13}/>已发布至单子池（{activeEpicId}）
            </span>
            {effectiveAutoRun?.status === "running" && (
              <span className="flow-proposal-autorun-badge is-running">
                <Zap size={12}/>正在后台自动连跑{effectiveAutoRun.activeTicketId ? ` · ${effectiveAutoRun.activeTicketId}` : ""}
              </span>
            )}
            {effectiveAutoRun?.status === "completed" && (
              <span className="flow-proposal-autorun-badge is-completed">
                <Check size={12}/>自动连跑已完成 · 待总验收
              </span>
            )}
            {(effectiveAutoRun?.status === "paused" || effectiveAutoRun?.status === "failed") && (
              <span
                className={"flow-proposal-autorun-badge " + (effectiveAutoRun.status === "failed" ? "is-failed" : "is-paused")}
                title={effectiveAutoRun.lastError}
              >
                {effectiveAutoRun.lastError || "连跑已暂停"}
              </span>
            )}
            <span className="spacer"/>
            {effectiveAutoRun?.worktreeId && effectiveAutoRun.activeSessionId && (
              <button
                type="button"
                className="secondary"
                onClick={() => openChat(effectiveAutoRun.worktreeId!, effectiveAutoRun.activeSessionId!)}
              >
                <MessageSquareCode size={13}/>查看执行会话
              </button>
            )}
            <button
              type="button"
              className="secondary"
              onClick={() => show({
                type: "ticketSplit",
                wt: fullWt,
                sessionId,
                initialDraft: effectiveProposal,
              })}
            >
              <SlidersHorizontal size={13}/>调整并另存
            </button>
            <button type="button" className="primary" onClick={openBoard}>
              查看单子看板<ArrowRight size={13}/>
            </button>
          </>
        ) : (
          <>
            <span className="spacer"/>
            <button type="button" className="secondary" disabled={publishing}
              title="复制提案和依赖到分派草稿，不入池、不自动开工" onClick={() => {
                try {
                  openDispatchDraft(fullWt, splitDispatch(fullWt, effectiveProposal, flow().snapshot));
                } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
              }}>转为分派草稿</button>
            <button
              type="button"
              className="secondary"
              disabled={publishing}
              onClick={() => show({
                type: "ticketSplit",
                wt: fullWt,
                sessionId,
                initialDraft: effectiveProposal,
              })}
            >
              <SlidersHorizontal size={13}/>审阅并调整入池
            </button>
            <button
              type="button"
              className="primary"
              disabled={publishing}
              onClick={() => void publishDirectly()}
            >
              {publishing ? <><LoaderCircle size={13} className="animate-spin"/>入池中…</> : <><Tickets size={13}/>一键直接入池</>}
            </button>
          </>
        )}
      </footer>
    )}
  </section>;
}

export default function Reply({
  content,
  wt,
  path,
  sessionId,
  streaming,
}: {
  content: string;
  wt?: Pick<WorktreeRecord, "id" | "path">;
  path?: string;
  sessionId?: string;
  streaming?: boolean;
}) {
  const server = useFlowStore(s => s.serverUrl);
  const segments = useMemo(() => splitFlowVisualSegments(content), [content]);
  // Stable component identities avoid restarting media on every text delta.
  const components = useMemo<Components>(() => ({
      p: ({ node, children }) => {
        // A row of screenshot links often has " · " separators. Keep prose
        // intact, but let a pure media row wrap without orphaned separators.
        let count = 0;
        let hasRichBlock = false;
        const gallery = node?.children.every(child => {
          if (child.type === "text") return /^[\s·•|、]*$/.test(child.value);
          if (child.type !== "element" || !["a", "img"].includes(child.tagName)) return false;
          const url = child.properties.href ?? child.properties.src;
          const resolved = typeof url === "string" ? resolveMedia(url, server, wt, path, child.tagName === "img") : undefined;
          if (!resolved) return false;
          if (isRichMediaKind(resolved.kind)) hasRichBlock = true;
          count++;
          return true;
        });
        if (!hasRichBlock && node?.children) {
          for (const child of node.children) {
            if (child.type !== "element" || !["a", "img"].includes(child.tagName)) continue;
            const url = child.properties.href ?? child.properties.src;
            const resolved = typeof url === "string" ? resolveMedia(url, server, wt, path, child.tagName === "img") : undefined;
            if (resolved && isRichMediaKind(resolved.kind)) {
              hasRichBlock = true;
              break;
            }
          }
        }
        if (gallery && count > 1) {
          return <div className="chat-gallery">{Children.toArray(children).filter(isValidElement)}</div>;
        }
        return hasRichBlock ? <div className="chat-media-paragraph">{children}</div> : <p>{children}</p>;
      },
      a: ({ href, children, node }) => {
        if (node?.children.some(child => child.type === "element" && child.tagName === "img")) return <>{children}</>;
        const media = href && resolveMedia(href, server, wt, path);
        if (media) return <ChatMedia key={media.src} item={media} caption={extractText(children)}/>;
        if (href && /^https?:\/\//i.test(href)) return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
        const file = wt && href && fileLink(href, wt.path, path);
        return wt && file ? <button className="file-link" type="button" title={fileLocation(file.path, file.line, file.column)}
          onClick={() => openFileAt(wt.id, file.path, file.line, file.column)}>{children}</button> : <span>{children}</span>;
      },
      img: ({ src, alt }) => {
        const media = typeof src === "string" && resolveMedia(src, server, wt, path, true);
        if (!media) return <span title="仅能预览工作区内的媒体文件或有效的图片链接">{alt || "图片不可用"}</span>;
        return <ChatMedia key={media.src} item={alt ? { ...media, name: alt } : media}/>;
      },
      pre: ({ children }) => {
        if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
          const cls = children.props.className ?? "";
          if (/\blanguage-flow-tickets\b/i.test(cls)) {
            const raw = extractText(children.props.children);
            const proposal = parseFlowTicketsProposal(raw);
            if (proposal) {
              return <FlowTicketProposalCard proposal={proposal} wtId={wt?.id} sessionId={sessionId}/>;
            }
            if (streaming) {
              return <div className="flow-proposal-card is-streaming" aria-live="polite">
                <div className="flow-proposal-head">
                  <LoaderCircle size={15} className="animate-spin"/>
                  <strong>正在生成拆单提案…</strong>
                </div>
                <p className="flow-proposal-summary">正在整理母单目标、子单验收标准与执行智能体指派…</p>
              </div>;
            }
          }
          if (/\blanguage-(?:html-preview|flow-visual)\b/i.test(cls)) {
            const raw = extractText(children.props.children);
            return <InlineHtmlBlock html={raw} streaming={streaming}/>;
          }
        }
        return <div className="code-block">
          <IconButton label="复制代码" onClick={e => copyText(e.currentTarget.nextElementSibling?.textContent ?? "")}><Copy/></IconButton>
          <pre>{children}</pre>
        </div>;
      },
    }), [wt?.id, wt?.path, path, sessionId, streaming, server]);
  const urlTransform = (url: string, key: string) => (key === "src" || key === "href") &&
    (wt && fileLink(url, wt.path, path) || resolveMedia(url, server, wt, path, key === "src")) ? url : defaultUrlTransform(url);

  if (segments.length === 1 && segments[0].kind === "markdown") {
    return <Markdown remarkPlugins={[remarkGfm]} urlTransform={urlTransform} components={components}>{segments[0].text}</Markdown>;
  }

  return <>
    {segments.map((segment, index) =>
      segment.kind === "visual"
        ? <SessionVisualBlock
            key={`visual:${segment.file}:${index}`}
            file={segment.file}
            title={segment.title}
            sessionId={sessionId}
            streaming={streaming}
          />
        : <Markdown key={`md:${index}`} remarkPlugins={[remarkGfm]} urlTransform={urlTransform} components={components}>{segment.text}</Markdown>
    )}
  </>;
}
