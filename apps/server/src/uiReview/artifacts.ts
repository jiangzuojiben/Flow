import { execFile } from "node:child_process";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { promisify } from "node:util";
import type {
  ChatImage,
  FlowCommand,
  FlowCommandResultMap,
  UiReviewArtifactCandidate,
  UiReviewCaptureSource,
  UiReviewFrameInput,
  UiReviewItemRecord,
  UiReviewKind,
  WorktreeRecord,
} from "@flow/shared";
import {
  FlowSqliteStore,
  UI_REVIEW_MAX_GALLERY_BYTES,
  UI_REVIEW_MAX_GALLERY_FRAMES,
  UI_REVIEW_MAX_IMAGE_BYTES,
} from "../db/sqliteStore.js";
import { workspacePath } from "../git/workspacePath.js";
import { mimeFromImageExtension, validateImageMagic } from "../sessions/chatImages.js";

const exec = promisify(execFile);

export const VISUAL_REVIEW_ROOT_DIR = ".flow/visual-review";
const SAFE_TICKET_DIR_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BEFORE_AFTER_FILE_RE = /^(.+)-(before|after)\.(?:png|jpe?g|webp)$/i;
const BARE_BEFORE_AFTER_FILE_RE = /^(before|after)\.(?:png|jpe?g|webp)$/i;

export function visualReviewDirForTicket(ticketId: string): string {
  const trimmed = ticketId.trim();
  if (!SAFE_TICKET_DIR_SEGMENT_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`无效的单号目录名称：${ticketId}`);
  }
  return `${VISUAL_REVIEW_ROOT_DIR}/${trimmed}`;
}

function safeVisualReviewDirForTicket(ticketId?: string): string | undefined {
  if (!ticketId) return undefined;
  try {
    return visualReviewDirForTicket(ticketId);
  } catch {
    return undefined;
  }
}

const SKIPPED_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  ".next",
  ".turbo",
  "dist",
  "target",
  "__pycache__",
  ".cache",
  "coverage",
  ".pnpm-store",
]);

const MAX_WALK_DEPTH = 8;
const MAX_WALK_ENTRIES = 8_000;
const DEFAULT_SCAN_LIMIT = 60;
const MAX_SCAN_LIMIT = 200;
const COMMIT_OID_RE = /^[a-f0-9]{40,64}$/i;

// Match plausible relative image paths in session text or tool output previews.
const IMAGE_PATH_PATTERN = /(?:^|[\s"'`(,=:[{])((?:\.[\\/])?[A-Za-z0-9_.\u4e00-\u9fff-]+(?:[\\/][A-Za-z0-9_.\u4e00-\u9fff-]+)*\.(?:png|jpe?g|webp))(?=$|[\s"'`),:;\]}!?])/gi;

type ScanCommand = Extract<FlowCommand, { type: "uiReview.artifacts.scan" }>;
type ReadArtifactCommand = Extract<FlowCommand, { type: "uiReview.artifact.read" }>;
type CaptureCommand = Extract<FlowCommand, { type: "uiReview.capture" }>;

function normalizeRelativePath(raw: string): string {
  return raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

function defaultLabelFromPath(relativePath: string): string {
  const name = basename(relativePath);
  return name.replace(/\.(?:png|jpe?g|webp)$/i, "").trim() || name;
}

function resolveWorktree(
  store: FlowSqliteStore,
  projectId: string,
  worktreeId?: string,
  ticketWorktreeId?: string,
  sessionWorktreeId?: string
): WorktreeRecord {
  if (worktreeId) {
    const wt = store.getWorktree(worktreeId);
    if (!wt || wt.projectId !== projectId) throw new Error("当前项目中找不到该工作区");
    return wt;
  }
  const preferredId = ticketWorktreeId ?? sessionWorktreeId;
  if (preferredId) {
    const wt = store.getWorktree(preferredId);
    if (wt && wt.projectId === projectId) return wt;
  }
  const worktrees = store.listWorktreesForProject(projectId);
  const main = worktrees.find(w => w.isMainCheckout) ?? worktrees[0];
  if (!main) throw new Error("当前项目没有可用的工作区");
  return main;
}

function isSafeGitBaseRef(ref: string, currentBranch: string): boolean {
  if (!ref || ref === "HEAD" || ref === "folder" || ref === currentBranch) return false;
  if (ref.startsWith("-") || ref.includes("..") || /[\s~^:?*[\]\\]/.test(ref)) return false;
  return true;
}

async function listChangedPaths(wt: WorktreeRecord): Promise<Set<string>> {
  const changed = new Set<string>();
  if (wt.baseCommit === "NONE") return changed;

  // 1. Uncommitted working-tree & index changes (staged, unstaged, untracked).
  try {
    const { stdout } = await exec(
      "git",
      ["-c", "core.quotePath=false", "--no-optional-locks", "status", "--porcelain", "-z", "-uall"],
      {
        cwd: wt.path,
        windowsHide: true,
        timeout: 4000,
        maxBuffer: 8 * 1024 * 1024,
      }
    );
    const tokens = stdout.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const path = normalizeRelativePath(entry.slice(3));
      const isDeleted = status === "D " || status === " D" || status === "DD";
      if (path && !isDeleted) changed.add(path);
      // Renames/copies emit an extra original path token in -z mode.
      if (status[0] === "R" || status[0] === "C") i++;
    }
  } catch {
    // Non-git or unavailable git status: treat as no git status metadata.
  }

  // 2. Committed additions/modifications/renames/copies on an isolated branch relative to baseRef / baseCommit.
  if (!wt.isMainCheckout) {
    const baseCandidates: string[] = [];
    const trimmedBaseRef = wt.baseRef?.trim();
    if (trimmedBaseRef && isSafeGitBaseRef(trimmedBaseRef, wt.branch)) {
      baseCandidates.push(trimmedBaseRef);
    }
    const trimmedBaseCommit = wt.baseCommit?.trim();
    if (trimmedBaseCommit && COMMIT_OID_RE.test(trimmedBaseCommit) && !baseCandidates.includes(trimmedBaseCommit)) {
      baseCandidates.push(trimmedBaseCommit);
    }

    for (const base of baseCandidates) {
      try {
        const { stdout } = await exec(
          "git",
          [
            "-c",
            "core.quotePath=false",
            "--no-optional-locks",
            "diff",
            "--name-only",
            "-z",
            "--diff-filter=ACMR",
            `${base}...HEAD`,
            "--",
          ],
          {
            cwd: wt.path,
            windowsHide: true,
            timeout: 4000,
            maxBuffer: 8 * 1024 * 1024,
          }
        );
        for (const raw of stdout.split("\0")) {
          const path = normalizeRelativePath(raw);
          if (path) changed.add(path);
        }
        break;
      } catch {
        // Base ref unavailable or HEAD unborn: try next fallback candidate.
      }
    }
  }

  return changed;
}

function extractImagePathsFromText(text: string | undefined, out: Set<string>): void {
  if (!text) return;
  IMAGE_PATH_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IMAGE_PATH_PATTERN.exec(text)) !== null) {
    const candidate = normalizeRelativePath(match[1]);
    if (candidate && !candidate.startsWith("/") && !candidate.includes("..")) {
      out.add(candidate);
    }
  }
}

export async function readSafeWorkspaceImage(root: string, rawPath: string): Promise<{
  image: ChatImage;
  normalizedPath: string;
}> {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("文件路径必须在当前工作区内，且不能包含保留名称。");
  }
  const trimmed = rawPath.trim();
  const mime = mimeFromImageExtension(trimmed);
  if (!mime) {
    throw new Error("仅支持导入 PNG、JPEG、WebP 图片文件");
  }
  const full = await workspacePath(root, trimmed).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") throw new Error(`工作区中找不到图片文件：${trimmed}`);
    throw err;
  });
  const initialStat = await lstat(full).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") throw new Error(`工作区中找不到图片文件：${trimmed}`);
    throw err;
  });
  if (!initialStat.isFile() || initialStat.nlink > 1) {
    throw new Error("只能导入工作区内的常规图片文件");
  }
  if (initialStat.size === 0) {
    throw new Error(`图片文件为空：${trimmed}`);
  }
  if (initialStat.size > UI_REVIEW_MAX_IMAGE_BYTES) {
    throw new Error("单张图片不能超过 6 MB。");
  }

  const handle = await open(full, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink > 1) {
      throw new Error("只能导入工作区内的常规图片文件");
    }
    if (stat.size === 0) {
      throw new Error(`图片文件为空：${trimmed}`);
    }
    if (stat.size > UI_REVIEW_MAX_IMAGE_BYTES) {
      throw new Error("单张图片不能超过 6 MB。");
    }
    const data = await handle.readFile();
    if (data.length === 0) {
      throw new Error(`图片文件为空：${trimmed}`);
    }
    if (data.length > UI_REVIEW_MAX_IMAGE_BYTES) {
      throw new Error("单张图片不能超过 6 MB。");
    }
    validateImageMagic(data, mime);
    const normalizedPath = trimmed.replaceAll("\\", "/");
    return {
      normalizedPath,
      image: {
        name: basename(normalizedPath),
        mime,
        base64: data.toString("base64"),
      },
    };
  } finally {
    await handle.close();
  }
}

export async function scanUiReviewArtifacts(
  store: FlowSqliteStore,
  cmd: ScanCommand
): Promise<FlowCommandResultMap["uiReview.artifacts.scan"]> {
  const { projectId } = cmd;
  const project = store.getProject(projectId);
  if (!project) throw new Error("找不到该项目");
  const ticket = cmd.ticketId ? store.getTicketSummary(projectId, cmd.ticketId) : undefined;
  if (cmd.ticketId && !ticket) throw new Error("当前项目中找不到该单子");

  const resolvedSessionId = cmd.sessionId ?? ticket?.sessionId;
  const session = resolvedSessionId ? store.getAgentSession(resolvedSessionId) : undefined;
  if (cmd.sessionId && (!session || session.projectId !== projectId)) {
    throw new Error("当前项目中找不到该会话");
  }
  const activeSession = session && session.projectId === projectId ? session : undefined;

  const wt = resolveWorktree(store, projectId, cmd.worktreeId, ticket?.worktreeId, activeSession?.worktreeId);
  const limit = Math.max(1, Math.min(MAX_SCAN_LIMIT, Math.floor(cmd.limit ?? DEFAULT_SCAN_LIMIT)));

  const isGitWorktree = Boolean(project.isGitRepo && wt.baseCommit !== "NONE");
  const includeAllWorkspace = Boolean(cmd.includeAllWorkspace);
  const scanFullWorkspace = includeAllWorkspace || !isGitWorktree;

  const changedPaths = isGitWorktree ? await listChangedPaths(wt) : new Set<string>();
  const byRelPath = new Map<string, UiReviewArtifactCandidate>();
  const sessionImages: UiReviewArtifactCandidate[] = [];
  let visited = 0;
  let walkTruncated = false;

  async function addWorkspaceCandidate(relPath: string, changedInWorktree: boolean): Promise<void> {
    const norm = normalizeRelativePath(relPath);
    if (!norm || norm.startsWith("/") || norm.includes("..")) return;
    if (byRelPath.has(norm)) return;
    const segments = norm.split("/");
    if (segments.slice(0, -1).some(seg => SKIPPED_DIRS.has(seg) || /^\.git$/i.test(seg))) return;
    const mime = mimeFromImageExtension(norm);
    if (!mime) return;
    try {
      const full = await workspacePath(wt.path, norm);
      const stat = await lstat(full);
      if (!stat.isFile() || stat.nlink > 1 || stat.size <= 0) return;
      byRelPath.set(norm, {
        id: `file:${norm}`,
        source: "workspace",
        relativePath: norm,
        name: basename(norm),
        mime,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        changedInWorktree,
        tooLarge: stat.size > UI_REVIEW_MAX_IMAGE_BYTES,
      });
    } catch {
      // Ignore transient, deleted, symlinked, or unreadable files during scan.
    }
  }

  async function walk(relDir: string, depth: number, forceChanged = false): Promise<void> {
    if (depth > MAX_WALK_DEPTH || visited >= MAX_WALK_ENTRIES) {
      walkTruncated = true;
      return;
    }
    const fullDir = relDir ? join(wt.path, relDir) : wt.path;
    let entries;
    try {
      entries = await readdir(fullDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      visited++;
      if (visited > MAX_WALK_ENTRIES) {
        walkTruncated = true;
        return;
      }
      if (entry.isSymbolicLink() || /^\.git$/i.test(entry.name)) continue;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        await walk(nextRel, depth + 1, forceChanged);
        continue;
      }
      if (!entry.isFile()) continue;
      const mime = mimeFromImageExtension(entry.name);
      if (!mime) continue;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      try {
        const stat = await lstat(join(wt.path, relPath));
        if (!stat.isFile() || stat.nlink > 1 || stat.size <= 0) continue;
        byRelPath.set(relPath, {
          id: `file:${relPath}`,
          source: "workspace",
          relativePath: relPath,
          name: entry.name,
          mime,
          sizeBytes: stat.size,
          modifiedAt: stat.mtime.toISOString(),
          changedInWorktree: forceChanged || changedPaths.has(relPath),
          tooLarge: stat.size > UI_REVIEW_MAX_IMAGE_BYTES,
        });
      } catch {
        // Ignore transient/unreadable files during scan
      }
    }
  }

  if (scanFullWorkspace) {
    await walk("", 0);
  } else {
    const visualReviewScanDir = cmd.ticketId
      ? safeVisualReviewDirForTicket(cmd.ticketId)
      : VISUAL_REVIEW_ROOT_DIR;
    if (visualReviewScanDir) {
      await walk(visualReviewScanDir, 0, true);
    }
  }
  for (const relPath of changedPaths) {
    await addWorkspaceCandidate(relPath, true);
  }

  if (activeSession) {
    const messages = store.listSessionMessages(activeSession.id);
    const mentioned = new Map<string, string>();
    for (const msg of messages) {
      const refs = new Set<string>();
      for (const tool of msg.toolEvents ?? []) {
        for (const file of tool.files ?? []) {
          if (mimeFromImageExtension(file.path)) {
            const norm = normalizeRelativePath(file.path);
            if (norm) refs.add(norm);
          }
        }
        extractImagePathsFromText(tool.outputPreview, refs);
      }
      extractImagePathsFromText(msg.content, refs);
      for (const rel of refs) {
        mentioned.set(rel, msg.id);
      }
    }

    for (const [relPath, messageId] of mentioned) {
      const existing = byRelPath.get(relPath);
      if (existing) {
        byRelPath.set(relPath, {
          ...existing,
          source: "session_file",
          sessionId: activeSession.id,
          messageId,
        });
        continue;
      }
      // File may reside in a deeper or skipped folder, or still be a valid workspace path.
      const mime = mimeFromImageExtension(relPath);
      if (!mime) continue;
      try {
        const full = await workspacePath(wt.path, relPath);
        const stat = await lstat(full);
        if (!stat.isFile() || stat.nlink > 1 || stat.size <= 0) continue;
        byRelPath.set(relPath, {
          id: `file:${relPath}`,
          source: "session_file",
          relativePath: relPath,
          sessionId: activeSession.id,
          messageId,
          name: basename(relPath),
          mime,
          sizeBytes: stat.size,
          modifiedAt: stat.mtime.toISOString(),
          changedInWorktree: changedPaths.has(relPath),
          tooLarge: stat.size > UI_REVIEW_MAX_IMAGE_BYTES,
        });
      } catch {
        // Ignore out-of-workspace, symlink, or nonexistent paths mentioned in session text.
      }
    }

    for (const img of store.listSessionImageMeta(activeSession.id)) {
      sessionImages.push({
        id: `session:${img.sessionId}:${img.messageId}:${img.imageIndex}`,
        source: "session_image",
        sessionId: img.sessionId,
        messageId: img.messageId,
        imageIndex: img.imageIndex,
        name: img.name,
        mime: img.mime,
        sizeBytes: img.sizeBytes,
        modifiedAt: img.createdAt,
        tooLarge: img.sizeBytes > UI_REVIEW_MAX_IMAGE_BYTES,
      });
    }
  }

  const all: UiReviewArtifactCandidate[] = [...byRelPath.values(), ...sessionImages];
  const tier = (item: UiReviewArtifactCandidate): number => {
    if (item.source === "session_file" || item.source === "session_image") return 0;
    if (item.changedInWorktree) return 1;
    return 2;
  };
  all.sort((a, b) => {
    const td = tier(a) - tier(b);
    if (td !== 0) return td;
    const md = b.modifiedAt.localeCompare(a.modifiedAt);
    if (md !== 0) return md;
    return a.id.localeCompare(b.id);
  });

  const truncated = walkTruncated || all.length > limit;
  return {
    worktreeId: wt.id,
    artifacts: all.slice(0, limit),
    truncated,
  };
}

export async function readUiReviewArtifact(
  store: FlowSqliteStore,
  cmd: ReadArtifactCommand
): Promise<FlowCommandResultMap["uiReview.artifact.read"]> {
  const { projectId, source } = cmd;
  if (!store.getProject(projectId)) throw new Error("找不到该项目");
  const hasPath = source?.relativePath !== undefined;
  const hasSessionImage = source?.sessionImage !== undefined;
  if (!source || hasPath === hasSessionImage) {
    throw new Error("必须且只能指定工作区相对路径或会话图片");
  }
  if (hasPath) {
    const wt = resolveWorktree(store, projectId, cmd.worktreeId);
    const { image, normalizedPath } = await readSafeWorkspaceImage(wt.path, source.relativePath!);
    return { image, sourcePath: normalizedPath };
  }
  const ref = source.sessionImage!;
  if (typeof ref.sessionId !== "string" || typeof ref.messageId !== "string" ||
      !Number.isInteger(ref.imageIndex) || ref.imageIndex < 0) {
    throw new Error("会话图片引用无效");
  }
  const image = store.readSessionImage(projectId, ref.sessionId, ref.messageId, ref.imageIndex);
  return {
    image,
    sourcePath: `session://${ref.sessionId}/${ref.messageId}#${ref.imageIndex}`,
  };
}

export async function captureUiReviewArtifacts(
  store: FlowSqliteStore,
  cmd: CaptureCommand
): Promise<FlowCommandResultMap["uiReview.capture"]> {
  const { projectId, sources } = cmd;
  if (!store.getProject(projectId)) throw new Error("找不到该项目");
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new Error("请至少选择 1 张工作区或会话截图");
  }
  if (sources.length > UI_REVIEW_MAX_GALLERY_FRAMES) {
    throw new Error(`单次最多采集 ${UI_REVIEW_MAX_GALLERY_FRAMES} 张图片`);
  }

  const ticket = cmd.ticketId ? store.getTicketSummary(projectId, cmd.ticketId) : undefined;
  if (cmd.ticketId && !ticket) throw new Error("当前项目中找不到该单子");

  const existingItem = cmd.itemId ? store.getUiReview(projectId, cmd.itemId) : undefined;
  if (existingItem) {
    if (existingItem.kind !== "gallery") {
      throw new Error("只能向画廊类型评审项追加截图");
    }
    if (cmd.ticketId !== undefined && existingItem.ticketId !== cmd.ticketId) {
      throw new Error("评审项与目标单子不匹配");
    }
  }

  const needsWorkspace = sources.some(s => s?.relativePath !== undefined);
  const wt = needsWorkspace
    ? resolveWorktree(store, projectId, cmd.worktreeId, ticket?.worktreeId)
    : undefined;

  const capturedFrames: UiReviewFrameInput[] = [];
  for (const source of sources) {
    const hasPath = source?.relativePath !== undefined;
    const hasSessionImage = source?.sessionImage !== undefined;
    if (!source || hasPath === hasSessionImage) {
      throw new Error("每个采集来源必须且只能指定工作区相对路径或会话图片");
    }
    if (hasPath) {
      const { image, normalizedPath } = await readSafeWorkspaceImage(wt!.path, source.relativePath!);
      capturedFrames.push({
        image,
        label: source.label?.trim() || defaultLabelFromPath(normalizedPath),
        sourcePath: normalizedPath,
      });
    } else {
      const ref = source.sessionImage!;
      if (typeof ref.sessionId !== "string" || typeof ref.messageId !== "string" ||
          !Number.isInteger(ref.imageIndex) || ref.imageIndex < 0) {
        throw new Error("会话图片引用无效");
      }
      const image = store.readSessionImage(projectId, ref.sessionId, ref.messageId, ref.imageIndex);
      capturedFrames.push({
        image,
        label: source.label?.trim() || defaultLabelFromPath(image.name),
        sourcePath: `session://${ref.sessionId}/${ref.messageId}#${ref.imageIndex}`,
      });
    }
  }

  if (existingItem) {
    const item = store.updateUiReview({
      type: "uiReview.update",
      projectId,
      itemId: existingItem.id,
      addFrames: capturedFrames,
    });
    return { item, capturedCount: capturedFrames.length };
  }

  const kind: UiReviewKind = cmd.kind ?? "gallery";
  const fallbackTitle = ticket?.title
    ? `${ticket.title} · 视觉证据`.slice(0, 200)
    : `视觉采集 · ${capturedFrames[0].label ?? capturedFrames[0].image.name}`.slice(0, 200);
  const title = cmd.title !== undefined ? cmd.title : fallbackTitle;
  const description = cmd.description ?? "";

  if (kind === "compare") {
    if (capturedFrames.length !== 2) {
      throw new Error("对比模式需要恰好 2 张图片（Before 与 After）");
    }
    const [first, second] = capturedFrames;
    const item = store.createUiReview({
      type: "uiReview.create",
      projectId,
      ticketId: cmd.ticketId,
      kind: "compare",
      title,
      description,
      before: first.image,
      after: second.image,
      beforeLabel: first.label,
      afterLabel: second.label,
      beforeSourcePath: first.sourcePath,
      afterSourcePath: second.sourcePath,
    });
    return { item, capturedCount: capturedFrames.length };
  }

  const item = store.createUiReview({
    type: "uiReview.create",
    projectId,
    ticketId: cmd.ticketId,
    kind: "gallery",
    title,
    description,
    frames: capturedFrames,
  });
  return { item, capturedCount: capturedFrames.length };
}

function parseBeforeAfterFilename(relativePath: string): {
  dir: string;
  stem: string;
  side: "before" | "after";
} | undefined {
  const norm = normalizeRelativePath(relativePath);
  const name = basename(norm);
  const dir = posix.dirname(norm);
  const normalizedDir = dir === "." ? "" : dir;
  const matched = BEFORE_AFTER_FILE_RE.exec(name);
  if (matched) {
    const stem = matched[1].trim();
    if (stem) {
      return {
        dir: normalizedDir,
        stem,
        side: matched[2].toLowerCase() as "before" | "after",
      };
    }
  }
  const bare = BARE_BEFORE_AFTER_FILE_RE.exec(name);
  if (bare) {
    return {
      dir: normalizedDir,
      stem: "",
      side: bare[1].toLowerCase() as "before" | "after",
    };
  }
  return undefined;
}

export interface AutoCaptureTicketVisualReviewParams {
  projectId: string;
  ticketId: string;
  worktreeId?: string;
  sessionId?: string;
  /** Optional message IDs already present before the current turn started. */
  priorMessageIds?: ReadonlySet<string>;
}

export interface AutoCaptureTicketVisualReviewResult {
  worktreeId: string;
  createdItems: UiReviewItemRecord[];
  updatedItems: UiReviewItemRecord[];
  capturedCount: number;
  skippedCount: number;
}

interface VerifiedWorkspaceArtifact {
  relativePath: string;
  sizeBytes: number;
}

interface VerifiedGalleryCandidate {
  sourcePath: string;
  sizeBytes: number;
  captureSource: UiReviewCaptureSource;
}

export async function autoCaptureTicketVisualReview(
  store: FlowSqliteStore,
  params: AutoCaptureTicketVisualReviewParams
): Promise<AutoCaptureTicketVisualReviewResult> {
  const { projectId, ticketId } = params;
  const project = store.getProject(projectId);
  if (!project) throw new Error("找不到该项目");
  const ticket = store.getTicketSummary(projectId, ticketId);
  if (!ticket) throw new Error("当前项目中找不到该单子");

  const resolvedSessionId = params.sessionId ?? ticket.sessionId;
  const session = resolvedSessionId ? store.getAgentSession(resolvedSessionId) : undefined;
  const activeSession = session && session.projectId === projectId ? session : undefined;
  const wt = resolveWorktree(store, projectId, params.worktreeId, ticket.worktreeId, activeSession?.worktreeId);

  const ticketVisualDir = safeVisualReviewDirForTicket(ticketId);
  const ticketVisualPrefix = ticketVisualDir ? `${ticketVisualDir}/` : undefined;
  const rootVisualPrefix = `${VISUAL_REVIEW_ROOT_DIR}/`;

  const workspaceRelPaths = new Set<string>();
  let visited = 0;

  async function walkVisualDir(relDir: string, depth: number): Promise<void> {
    if (depth > MAX_WALK_DEPTH || visited >= MAX_WALK_ENTRIES) return;
    let entries;
    try {
      entries = await readdir(join(wt.path, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      visited++;
      if (visited > MAX_WALK_ENTRIES) return;
      if (entry.isSymbolicLink() || /^\.git$/i.test(entry.name)) continue;
      const nextRel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        await walkVisualDir(nextRel, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!mimeFromImageExtension(entry.name)) continue;
      workspaceRelPaths.add(normalizeRelativePath(nextRel));
    }
  }

  if (ticketVisualDir) {
    await walkVisualDir(ticketVisualDir, 0);
  }

  const sessionImages: VerifiedGalleryCandidate[] = [];
  if (activeSession) {
    const messages = store.listSessionMessages(activeSession.id);
    const currentMessages = params.priorMessageIds
      ? messages.filter(m => !params.priorMessageIds!.has(m.id))
      : messages;
    const currentMessageIds = new Set(currentMessages.map(m => m.id));

    for (const msg of currentMessages) {
      const refs = new Set<string>();
      for (const tool of msg.toolEvents ?? []) {
        for (const file of tool.files ?? []) {
          if (mimeFromImageExtension(file.path)) {
            const norm = normalizeRelativePath(file.path);
            if (norm) refs.add(norm);
          }
        }
        extractImagePathsFromText(tool.outputPreview, refs);
      }
      extractImagePathsFromText(msg.content, refs);
      for (const rel of refs) {
        if (!rel || rel.startsWith("/") || rel.includes("..")) continue;
        // Isolate .flow/visual-review/<otherTicketId>/ from this ticket
        if (rel.startsWith(rootVisualPrefix) && (!ticketVisualPrefix || !rel.startsWith(ticketVisualPrefix))) {
          continue;
        }
        workspaceRelPaths.add(rel);
      }
    }

    for (const img of store.listSessionImageMeta(activeSession.id)) {
      if (params.priorMessageIds && !currentMessageIds.has(img.messageId)) continue;
      if (img.sizeBytes <= 0 || img.sizeBytes > UI_REVIEW_MAX_IMAGE_BYTES) continue;
      const sourcePath = `session://${img.sessionId}/${img.messageId}#${img.imageIndex}`;
      sessionImages.push({
        sourcePath,
        sizeBytes: img.sizeBytes,
        captureSource: {
          sessionImage: {
            sessionId: img.sessionId,
            messageId: img.messageId,
            imageIndex: img.imageIndex,
          },
        },
      });
    }
  }

  // Validate workspace files up front so a single corrupt or oversized image never blocks valid ones.
  const verifiedWorkspace: VerifiedWorkspaceArtifact[] = [];
  for (const relPath of [...workspaceRelPaths].sort((a, b) => a.localeCompare(b))) {
    try {
      const { image, normalizedPath } = await readSafeWorkspaceImage(wt.path, relPath);
      verifiedWorkspace.push({
        relativePath: normalizedPath,
        sizeBytes: Buffer.from(image.base64, "base64").length,
      });
    } catch {
      // Skip invalid, missing, symlinked, or oversized files gracefully
    }
  }

  if (verifiedWorkspace.length === 0 && sessionImages.length === 0) {
    return {
      worktreeId: wt.id,
      createdItems: [],
      updatedItems: [],
      capturedCount: 0,
      skippedCount: 0,
    };
  }

  const existingTicketReviews = store
    .getSnapshot()
    .uiReviewItems.filter(item => item.projectId === projectId && item.ticketId === ticketId && !item.isDemo);
  const existingSourcePaths = new Set<string>();
  const existingComparePairs = new Set<string>();
  for (const item of existingTicketReviews) {
    for (const frame of item.frames) {
      if (frame.sourcePath) {
        existingSourcePaths.add(normalizeRelativePath(frame.sourcePath));
      }
    }
    if (item.kind === "compare" && item.frames.length >= 2) {
      const b = item.frames[0]?.sourcePath ? normalizeRelativePath(item.frames[0].sourcePath) : "";
      const a = item.frames[1]?.sourcePath ? normalizeRelativePath(item.frames[1].sourcePath) : "";
      if (b && a) existingComparePairs.add(`${b}\0${a}`);
    }
  }

  // Pair matching *-before.* and *-after.* files within the same directory.
  const pairGroups = new Map<
    string,
    { stem: string; before: VerifiedWorkspaceArtifact[]; after: VerifiedWorkspaceArtifact[] }
  >();
  for (const file of verifiedWorkspace) {
    const parsed = parseBeforeAfterFilename(file.relativePath);
    if (!parsed) continue;
    const key = `${parsed.dir.toLowerCase()}::${parsed.stem.toLowerCase()}`;
    let group = pairGroups.get(key);
    if (!group) {
      group = { stem: parsed.stem, before: [], after: [] };
      pairGroups.set(key, group);
    }
    group[parsed.side].push(file);
  }

  const pairedPaths = new Set<string>();
  const pairs: Array<{ stem: string; before: VerifiedWorkspaceArtifact; after: VerifiedWorkspaceArtifact }> = [];
  for (const group of pairGroups.values()) {
    if (group.before.length > 0 && group.after.length > 0) {
      const before = group.before[0];
      const after = group.after[0];
      pairedPaths.add(before.relativePath);
      pairedPaths.add(after.relativePath);
      pairs.push({ stem: group.stem, before, after });
    }
  }

  const createdItems: UiReviewItemRecord[] = [];
  const updatedItems: UiReviewItemRecord[] = [];
  let capturedCount = 0;
  let skippedCount = 0;

  for (const pair of pairs) {
    const pairKey = `${pair.before.relativePath}\0${pair.after.relativePath}`;
    if (
      existingComparePairs.has(pairKey) ||
      (existingSourcePaths.has(pair.before.relativePath) && existingSourcePaths.has(pair.after.relativePath))
    ) {
      skippedCount += 2;
      continue;
    }
    const compareTitle = pair.stem
      ? `${ticket.title} · ${pair.stem} 对比`.slice(0, 200)
      : `${ticket.title} · Before/After 对比`.slice(0, 200);
    const result = await captureUiReviewArtifacts(store, {
      type: "uiReview.capture",
      projectId,
      worktreeId: wt.id,
      ticketId,
      kind: "compare",
      title: compareTitle,
      sources: [
        { relativePath: pair.before.relativePath, label: "Before" },
        { relativePath: pair.after.relativePath, label: "After" },
      ],
    });
    createdItems.push(result.item);
    capturedCount += result.capturedCount;
    existingComparePairs.add(pairKey);
    existingSourcePaths.add(pair.before.relativePath);
    existingSourcePaths.add(pair.after.relativePath);
  }

  // Remaining workspace files (unpaired) + session embedded images go into gallery items.
  const galleryCandidates: VerifiedGalleryCandidate[] = [];
  for (const file of verifiedWorkspace) {
    if (pairedPaths.has(file.relativePath)) continue;
    galleryCandidates.push({
      sourcePath: file.relativePath,
      sizeBytes: file.sizeBytes,
      captureSource: { relativePath: file.relativePath },
    });
  }
  galleryCandidates.push(...sessionImages);

  const pendingGallery: VerifiedGalleryCandidate[] = [];
  for (const candidate of galleryCandidates) {
    const key = normalizeRelativePath(candidate.sourcePath);
    if (existingSourcePaths.has(key)) {
      skippedCount += 1;
      continue;
    }
    existingSourcePaths.add(key);
    pendingGallery.push(candidate);
  }

  if (pendingGallery.length > 0) {
    const existingGallery = existingTicketReviews.find(item => item.kind === "gallery");
    let offset = 0;

    if (existingGallery) {
      let remainingFrames = UI_REVIEW_MAX_GALLERY_FRAMES - existingGallery.frames.length;
      let remainingBytes =
        UI_REVIEW_MAX_GALLERY_BYTES - existingGallery.frames.reduce((sum, f) => sum + f.sizeBytes, 0);
      const appendBatch: UiReviewCaptureSource[] = [];
      while (offset < pendingGallery.length && remainingFrames > 0) {
        const next = pendingGallery[offset];
        if (next.sizeBytes > remainingBytes) break;
        appendBatch.push(next.captureSource);
        remainingFrames -= 1;
        remainingBytes -= next.sizeBytes;
        offset += 1;
      }
      if (appendBatch.length > 0) {
        const result = await captureUiReviewArtifacts(store, {
          type: "uiReview.capture",
          projectId,
          worktreeId: wt.id,
          ticketId,
          itemId: existingGallery.id,
          sources: appendBatch,
        });
        updatedItems.push(result.item);
        capturedCount += result.capturedCount;
      }
    }

    let galleryBatchIndex = 0;
    while (offset < pendingGallery.length) {
      const batch: UiReviewCaptureSource[] = [];
      let batchBytes = 0;
      while (offset < pendingGallery.length && batch.length < UI_REVIEW_MAX_GALLERY_FRAMES) {
        const next = pendingGallery[offset];
        if (batch.length > 0 && batchBytes + next.sizeBytes > UI_REVIEW_MAX_GALLERY_BYTES) break;
        batch.push(next.captureSource);
        batchBytes += next.sizeBytes;
        offset += 1;
      }
      galleryBatchIndex += 1;
      const suffix = galleryBatchIndex > 1 ? ` (${galleryBatchIndex})` : "";
      const galleryTitle = `${ticket.title} · 视觉验收${suffix}`.slice(0, 200);
      const result = await captureUiReviewArtifacts(store, {
        type: "uiReview.capture",
        projectId,
        worktreeId: wt.id,
        ticketId,
        kind: "gallery",
        title: galleryTitle,
        sources: batch,
      });
      createdItems.push(result.item);
      capturedCount += result.capturedCount;
    }
  }

  return {
    worktreeId: wt.id,
    createdItems,
    updatedItems,
    capturedCount,
    skippedCount,
  };
}
