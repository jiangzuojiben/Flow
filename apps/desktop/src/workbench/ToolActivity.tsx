import { useEffect, useMemo, useState, type ToggleEvent } from "react";
import {
  Check, CircleAlert, ExternalLink, FileCode, GitCompare, ImageOff, Images,
  ListChecks, LoaderCircle, Plus, Terminal, Wrench,
} from "lucide-react";
import { meshyActions, type ChatImage, type SessionToolEvent, type UiReviewItemRecord, type WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { useTicketReview } from "../components/teamwork/TicketReview";
import { UiGalleryLightbox, type UiVisualFrame } from "../components/ui-review/UiVisualReviewStage";
import { imageSource } from "./attachments";
import { fail, flow, notice, openFileAt, showChange } from "./actions";
import { fileLocation } from "./fileSearch";
import { fileLink } from "./fileLink";
import { IconButton } from "./ui";

const actionNames = { read: "读取", update: "修改", add: "新增", delete: "删除" };
const names: Record<string, string> = {
  shell: "运行命令", file_change: "更改文件", write_file: "写入文件", list_workspace: "浏览工作区",
  todo_list: "任务进度", web_search: "网页搜索", mcp_tool_call: "MCP 工具",
  webSearch: "网页搜索", mcpToolCall: "MCP 工具", dynamicToolCall: "调用工具", collabAgentToolCall: "智能体协作",
  read: "读取文件", edit: "编辑文件", execute: "运行命令", search: "搜索", fetch: "获取内容",
  Read: "读取", Write: "写入", Edit: "编辑", MultiEdit: "编辑", Bash: "运行命令",
};
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const QUOTED_IMAGE_PATH_RE = /(["'`])((?:[A-Za-z]:[\\/]|\/|\.[\\/])?[^\s"'`\r\n&|;<>][^"'`\r\n&|;<>]*\.(?:png|jpe?g|webp))\1/gi;
const IMAGE_PATH_RE = /(?:^|[\s"'`(,=:[{])((?:[A-Za-z]:[\\/]|\/|\.[\\/])?[A-Za-z0-9_.\u4e00-\u9fff-]+(?:[\\/][A-Za-z0-9_.\u4e00-\u9fff-]+)*\.(?:png|jpe?g|webp))(?=$|[\s"'`),:;\]}!?])/gi;
const VIEW_TOOL_NAMES = new Set(["Read", "read_file", "view_file", "inspect_image"]);
const IGNORED_TEXT_TOOLS = new Set(["list_workspace", "search", "todo_list", "web_search", "webSearch", "fetch"]);

type Checkout = Pick<WorktreeRecord, "id" | "path"> & { projectId?: string };

export interface DetectedToolImage {
  path: string;
  name: string;
  label: string;
  viewed: boolean;
  produced: boolean;
  explicit: boolean;
  status: SessionToolEvent["status"];
}

function defaultImageLabel(path: string) {
  const name = path.split("/").pop() ?? path;
  return name.replace(IMAGE_EXT_RE, "").trim() || name;
}

export function extractToolImages(tools: SessionToolEvent[], rootPath?: string): DetectedToolImage[] {
  if (!rootPath || !tools.length) return [];
  const byPath = new Map<string, DetectedToolImage>();

  const upsert = (rawPath: string, kind: "viewed" | "produced", explicit: boolean, status: SessionToolEvent["status"]) => {
    if (!IMAGE_EXT_RE.test(rawPath.trim())) return;
    const link = fileLink(rawPath, rootPath);
    if (!link || !IMAGE_EXT_RE.test(link.path)) return;
    const existing = byPath.get(link.path);
    if (existing) {
      if (kind === "viewed") existing.viewed = true;
      else existing.produced = true;
      if (explicit) existing.explicit = true;
      existing.status = status;
      return;
    }
    const name = link.path.split("/").pop() ?? link.path;
    byPath.set(link.path, {
      path: link.path,
      name,
      label: defaultImageLabel(link.path),
      viewed: kind === "viewed",
      produced: kind === "produced",
      explicit,
      status,
    });
  };

  for (const tool of tools) {
    for (const file of tool.files ?? []) {
      if (file.action === "delete") continue;
      upsert(file.path, file.action === "read" ? "viewed" : "produced", true, tool.status);
    }
    if (IGNORED_TEXT_TOOLS.has(tool.name)) continue;
    const textKind = VIEW_TOOL_NAMES.has(tool.name) ? "viewed" : "produced";
    for (const text of [tool.summary, tool.outputPreview]) {
      if (!text) continue;
      const masked = text.replace(QUOTED_IMAGE_PATH_RE, (full, _quote, candidate: string) => {
        upsert(candidate, textKind, false, tool.status);
        return " ".repeat(full.length);
      });
      IMAGE_PATH_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = IMAGE_PATH_RE.exec(masked)) !== null) {
        upsert(match[1], textKind, false, tool.status);
      }
    }
  }

  return Array.from(byPath.values());
}

// Native details keep their own state while mounted. Restore it by message and
// tool ID after a window change, even if a tool moved into the earlier group.
export function activityState(expanded: Set<string>, messageId: string) {
  return (name: string) => {
    const key = JSON.stringify([messageId, name]);
    return {
      open: expanded.has(key),
      onToggle(event: ToggleEvent<HTMLDetailsElement>) {
        if (event.target !== event.currentTarget) return;
        if (event.currentTarget.open) expanded.add(key);
        else expanded.delete(key);
      },
    };
  };
}
export type Details = ReturnType<typeof activityState>;

export function toolLabel(tool: SessionToolEvent) {
  const action = tool.name.startsWith("mcp__flow_plugins__meshy__") ? tool.name.slice("mcp__flow_plugins__meshy__".length)
    : ["mcp_tool_call", "mcpToolCall"].includes(tool.name) && tool.summary.startsWith("flow_plugins · meshy__")
      ? tool.summary.slice("flow_plugins · meshy__".length) : undefined;
  if (action && Object.hasOwn(meshyActions, action)) return "Meshy 3D · " + meshyActions[action as keyof typeof meshyActions];
  return Object.hasOwn(names, tool.name) ? names[tool.name] : tool.name;
}

function Tool({ tool, wt, details }: { tool: SessionToolEvent; wt?: Checkout; details: Details }) {
  const label = toolLabel(tool);
  const Icon = tool.name === "todo_list" ? ListChecks : ["shell", "Bash", "execute"].includes(tool.name) ? Terminal :
    tool.files?.length || ["read", "Read", "edit", "Edit"].includes(tool.name) ? FileCode : Wrench;
  return <details className="activity-detail" data-tool-state={tool.status} {...details("tool:" + tool.id)}>
    <summary>
      <Icon size={13}/><span className="truncate" title={tool.summary}>{label}{tool.summary && label !== tool.summary &&
        !label.startsWith("Meshy 3D · ") && " · " + tool.summary}</span>
      {tool.status === "running" ? <span className="tool-running" role="img" aria-label="进行中"/> :
        tool.status === "error" ? <CircleAlert className="danger" size={13}/> : <Check size={13}/>}
    </summary>
    {wt && tool.files?.map(({ path, action }, index) => {
      const file = fileLink(path, wt.path);
      if (!file) return null;
      return <div className="tool-file" key={index}>
        <FileCode size={13}/><span>{actionNames[action]}</span>
        <button className="truncate" title={fileLocation(file.path, file.line, file.column)} disabled={action === "delete"}
          onClick={() => openFileAt(wt.id, file.path, file.line, file.column)}>{file.path}</button>
        {action !== "read" && <IconButton label={"查看变更 · " + file.path}
          onClick={() => showChange(wt.id, file.path)}><GitCompare/></IconButton>}
      </div>;
    })}
    {(tool.outputPreview || !tool.files?.length || !wt) && <pre>{tool.outputPreview || tool.summary}</pre>}
  </details>;
}

function ToolImageFilmstrip({
  entries,
  wt,
  sessionId,
}: {
  entries: DetectedToolImage[];
  wt: Checkout;
  sessionId?: string;
}) {
  const dispatchCommand = useFlowStore(s => s.dispatchCommand);
  const connected = useFlowStore(s => s.connected);
  const snapshot = useFlowStore(s => s.snapshot);
  const reviewTarget = useTicketReview(s => s.target);

  const projectId = wt.projectId ?? snapshot.worktrees.find(w => w.id === wt.id)?.projectId;
  const linkedTicket = useMemo(() => {
    if (!projectId) return undefined;
    if (reviewTarget?.wtId === wt.id) {
      const active = snapshot.teamTickets.find(t => t.projectId === projectId && t.id === reviewTarget.ticketId);
      if (active) return active;
    }
    const sortByRecency = <T extends { status: string; updatedAt: string }>(list: T[]) =>
      list.toSorted((a, b) => {
        const activeDiff = Number(a.status === "done") - Number(b.status === "done");
        return activeDiff || b.updatedAt.localeCompare(a.updatedAt);
      });
    const matchedFormal = sortByRecency(snapshot.teamTickets.filter(t =>
      t.projectId === projectId && ((sessionId && t.sessionId === sessionId) || t.worktreeId === wt.id)
    ))[0];
    if (matchedFormal) return matchedFormal;
    return sortByRecency(snapshot.localTempTickets.filter(t =>
      t.projectId === projectId && ((sessionId && t.sessionId === sessionId) || t.worktreeId === wt.id)
    ))[0];
  }, [projectId, wt.id, sessionId, reviewTarget, snapshot.teamTickets, snapshot.localTempTickets]);

  const [media, setMedia] = useState<Record<string, { status: "loading" | "ready" | "error"; image?: ChatImage }>>({});
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [capturedItem, setCapturedItem] = useState<UiReviewItemRecord>();

  const loadKey = entries.map(e => `${e.path}:${e.status}`).join("|");
  useEffect(() => {
    if (!projectId || !entries.length) return;
    let active = true;
    for (const entry of entries) {
      setMedia(prev => prev[entry.path]?.status === "ready" ? prev : {
        ...prev,
        [entry.path]: { status: "loading", image: prev[entry.path]?.image },
      });
      void dispatchCommand({
        type: "uiReview.artifact.read",
        projectId,
        worktreeId: wt.id,
        source: { relativePath: entry.path },
      }).then(
        res => {
          if (active) setMedia(prev => ({ ...prev, [entry.path]: { status: "ready", image: res.image } }));
        },
        () => {
          if (active) setMedia(prev => ({ ...prev, [entry.path]: { status: "error" } }));
        }
      );
    }
    return () => { active = false; };
  }, [projectId, wt.id, loadKey, dispatchCommand]);

  const visibleEntries = useMemo(
    () => entries.filter(entry => entry.explicit || media[entry.path]?.status !== "error"),
    [entries, media]
  );

  const lightboxFrames = useMemo<UiVisualFrame[]>(
    () => visibleEntries.map(entry => ({
      id: entry.path,
      label: entry.label,
      name: entry.name,
      sourcePath: entry.path,
      badge: entry.viewed && entry.produced ? "查看/产出" : entry.produced ? "产出" : "查看",
      image: media[entry.path]?.image ?? null,
    })),
    [visibleEntries, media]
  );

  if (!visibleEntries.length || !projectId) return null;

  const hasViewed = visibleEntries.some(e => e.viewed);
  const hasProduced = visibleEntries.some(e => e.produced);
  const summaryVerb = hasViewed && hasProduced ? "已查看/产出" : hasProduced ? "已产出" : "已查看";
  const readyEntries = visibleEntries.filter(e => media[e.path]?.status !== "error");

  async function captureToVisualReview(targets: DetectedToolImage[]) {
    if (!projectId || !targets.length || capturing || !connected) return;
    setCapturing(true);
    try {
      const result = await dispatchCommand({
        type: "uiReview.capture",
        projectId,
        worktreeId: wt.id,
        ticketId: linkedTicket?.id,
        kind: "gallery",
        sources: targets.map(t => ({ relativePath: t.path, label: t.label })),
      });
      setCapturedItem(result.item);
      notice(linkedTicket
        ? `已将 ${result.capturedCount} 张图像加入 ${linkedTicket.id} 视觉验收`
        : `已将 ${result.capturedCount} 张图像加入视觉验收`);
    } catch (err) {
      fail(err);
    } finally {
      setCapturing(false);
    }
  }

  function openCapturedItem() {
    if (!capturedItem || !projectId) return;
    useTicketReview.setState({
      uiTarget: { projectId, ticketId: capturedItem.ticketId, itemId: capturedItem.id, create: false },
    });
    flow().setActiveNav("teamwork");
  }

  return <section className="tool-visual-strip" aria-label="本轮图像证据胶片条">
    <div className="tool-visual-header">
      <span className="tool-visual-title">
        <Images size={13}/>
        <strong>{summaryVerb} {visibleEntries.length} 张图像</strong>
        {linkedTicket && <span className="tool-visual-ticket" title={linkedTicket.title}>{linkedTicket.id}</span>}
      </span>
      <div className="tool-visual-actions">
        {capturedItem ? <>
          <span className="tool-visual-done"><Check size={12}/>已加入视觉验收</span>
          <button type="button" className="tool-visual-link" onClick={openCapturedItem}>
            <ExternalLink size={12}/>查看评审
          </button>
        </> : <button type="button" className="tool-visual-add"
          disabled={capturing || !connected || !readyEntries.length}
          onClick={() => void captureToVisualReview(readyEntries)}>
          {capturing ? <LoaderCircle size={12} className="animate-spin"/> : <Plus size={12}/>}
          {capturing ? "加入中…" : "加入视觉验收"}
        </button>}
      </div>
    </div>

    <div className="tool-visual-rail" role="list" aria-label="本轮工作区图像缩略图">
      {visibleEntries.map((entry, index) => {
        const state = media[entry.path];
        const badge = entry.viewed && entry.produced ? "查看/产出" : entry.produced ? "产出" : "查看";
        return <button key={entry.path} type="button" role="listitem" className="tool-visual-thumb"
          aria-label={`预览图像 ${entry.name}`} title={`${entry.path} (${badge})`}
          onClick={() => setLightboxIndex(index)}>
          <span className="tool-visual-thumb-box">
            {state?.image ? <img src={imageSource(state.image)} alt={entry.label} draggable={false}/>
              : state?.status === "error" ? <ImageOff size={14}/>
                : <LoaderCircle size={14} className="animate-spin"/>}
            <span className="tool-visual-badge">{badge}</span>
          </span>
          <span className="tool-visual-caption">{entry.name}</span>
        </button>;
      })}
    </div>

    {lightboxIndex !== null && <UiGalleryLightbox
      frames={lightboxFrames}
      activeIndex={lightboxIndex}
      onIndexChange={setLightboxIndex}
      onClose={() => setLightboxIndex(null)}
      title={`图像预览 · ${lightboxFrames[lightboxIndex]?.label ?? ""}`}
      extraActions={(frame) => {
        const entry = visibleEntries.find(e => e.path === frame.id);
        if (!entry) return null;
        return <button type="button" className="primary"
          disabled={capturing || !connected || media[entry.path]?.status === "error"}
          onClick={() => void captureToVisualReview([entry])}>
          <Plus size={13}/>{capturing ? "加入中…" : "加入视觉验收"}
        </button>;
      }}
    />}
  </section>;
}

export function ToolActivity({
  tools,
  wt,
  details,
  sessionId,
}: {
  tools: SessionToolEvent[];
  wt?: Checkout;
  details: Details;
  sessionId?: string;
}) {
  const detectedImages = useMemo(() => extractToolImages(tools, wt?.path), [tools, wt?.path]);
  if (!tools.length) return null;
  // A long-lived plan or command stays visible as newer tools finish.
  const recent: SessionToolEvent[] = [], earlier: SessionToolEvent[] = [];
  tools.forEach((tool, i) => {
    (tools.length <= 4 || i >= tools.length - 2 || tool.status === "running" ? recent : earlier).push(tool);
  });
  const errors = earlier.filter(t => t.status === "error").length;
  return <>
    {recent.length < tools.length && <details className="activity-detail earlier-tools" {...details("earlier")}>
      <summary>此前的 {tools.length - recent.length} 个操作{errors > 0 && <span className="danger"> · {errors} 个失败</span>}</summary>
      {earlier.map(t => <Tool key={t.id} tool={t} wt={wt} details={details}/>)}
    </details>}
    {recent.map(t => <Tool key={t.id} tool={t} wt={wt} details={details}/>)}
    {wt && detectedImages.length > 0 && <ToolImageFilmstrip entries={detectedImages} wt={wt} sessionId={sessionId}/>}
  </>;
}
