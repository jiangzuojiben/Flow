import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { isWorkspaceStage, sectionFor, type WorktreeDiffSnapshot } from "@flow/shared";
import { launch, prepareLaunch } from "./agent.js";
import type { Runtime } from "./client.js";
import { check, CliError, usage } from "./errors.js";
import { current, project, scopeFilter, selectedProject, selectedTree, worktree } from "./selectors.js";

function stage(value?: string) {
  if (value === undefined) return;
  if (!isWorkspaceStage(value)) return usage("进度可选 todo、in-progress、in-review 或 completed。");
  return value;
}

export async function workspaces(runtime: Runtime): Promise<unknown> {
  const args = runtime.args;
  if (args.path === "project add") return runtime.command({ type: "project.import",
    repoPath: resolve(args.optional("path") ?? "."), name: args.optional("name") });
  const state = await runtime.state();
  const repo = selectedProject(args);
  const progress = stage(args.optional("stage", "workspace-status"));
  switch (args.path) {
    case "project list": return { projects: state.projects };
    case "project show": {
      const target = project(state, repo);
      return { project: target, worktrees: state.worktrees.filter(w => w.projectId === target.id) };
    }
    case "project set": return runtime.command({ type: "project.update", projectId: project(state, repo).id, name: args.require("name") });
    case "project search-refs": {
      const query = args.require("query").toLowerCase();
      const root = worktree(state, undefined, repo ?? "current");
      const { branches, current } = await runtime.command({ type: "worktree.branches", worktreeId: root.id });
      return { refs: branches.filter(name => name.toLowerCase().includes(query)).slice(0, args.int("limit", 50, 1, 1000))
        .map(name => ({ name, current: name === current })) };
    }
    case "project rm": {
      check(repo && !["current", "active"].includes(repo), "移除项目需要明确指定项目 ID 或路径。");
      return runtime.command({ type: "project.remove", projectId: project(state, repo).id });
    }
    case "worktree current": return { worktree: current(state) };
    case "worktree list": case "worktree ps": {
      const projectId = repo && project(state, repo).id;
      const trees = state.worktrees.filter(w => (!projectId || w.projectId === projectId) && (!progress || w.stage === progress))
        .slice(0, args.has("limit") ? args.int("limit", 50, 1, 10000) : undefined);
      if (args.path === "worktree list") return { worktrees: trees };
      return { worktrees: trees.map(w => {
        const chats = state.agentSessions.filter(s => s.worktreeId === w.id);
        return { id: w.id, name: w.name, branch: w.branch, path: w.path, stage: w.stage,
          sessions: chats.length, running: chats.filter(s => s.status === "running").length,
          approvals: state.agentApprovals?.filter(a => chats.some(s => s.id === a.sessionId)).length ?? 0,
          terminals: state.terminals.filter(t => t.worktreeId === w.id && t.status === "running").length };
      }) };
    }
    case "worktree create": {
      check(!args.has("parent-worktree") || !args.bool("no-parent"), "请只指定一种父工作区选项。");
      const parent = args.has("parent-worktree") ? worktree(state, args.require("parent-worktree"), repo) : undefined;
      const projectId = parent?.projectId ?? project(state, repo).id;
      const wantsAgent = args.has("agent") || args.has("bot") || args.has("prompt") || args.has("prompt-file") || args.bool("stdin");
      check(wantsAgent || !["surface", "model", "effort", "policy", "title", "image", "images", "stream", "wait", "fast", "no-fast",
        "confirm-full-access", "sample-suggestion", "native-questions"].some(k => args.has(k)), "请指定 --agent 或 --prompt。");
      const options = wantsAgent ? prepareLaunch(args, state) : undefined;
      const created = await runtime.command({ type: "worktree.create", name: args.require("name"), projectId, stage: progress,
        baseRef: args.optional("base-branch", "base-ref"), parentWorktreeId: parent?.id, comment: args.optional("comment") });
      const tree = created.worktree;
      try {
        if (options) return { ...created, launch: await launch(runtime, tree, options) };
        if (args.bool("activate")) return { ...created,
          ...await runtime.command({ type: "desktop.request", worktreeId: tree.id, request: { action: "activate" } }) };
        return created;
      } catch (error) {
        throw new CliError("worktree_created", "工作树已创建 " + tree.id + "。后续步骤失败 · " +
          (error instanceof Error ? error.message : error), { ...created, detail: error instanceof CliError ? error.details : undefined });
      }
    }
    case "ports": {
      const { services, unassignedPorts } = await runtime.command({ type: "services.list", fresh: args.bool("fresh") });
      return { services: services.filter(scopeFilter(args, state)), unassignedPorts };
    }
  }
  const tree = selectedTree(args, state);
  const worktreeId = tree.id;
  switch (args.path) {
    case "worktree show": return { worktree: tree, project: state.projects.find(p => p.id === tree.projectId),
      sessions: state.agentSessions.filter(s => s.worktreeId === worktreeId), terminals: state.terminals.filter(t => t.worktreeId === worktreeId) };
    case "worktree activate": return runtime.command({ type: "desktop.request", worktreeId, request: { action: "activate" } });
    case "worktree set":
      check(args.has("comment") || args.has("name") || progress, "请提供 --comment、--name 或 --stage。");
      return runtime.command({ type: "worktree.update", worktreeId, stage: progress, expectedStage: stage(args.optional("expected-stage")),
        name: args.optional("name"), comment: args.optional("comment") });
    case "worktree rm":
      check(!["current", "active"].includes(args.require("worktree")), "移除工作树需要指定确切的工作区。");
      return runtime.command({ type: "worktree.remove", worktreeId, force: args.bool("force") });
    case "worktree diff": case "file diff": {
      const path = args.path === "file diff" ? args.require("path").replaceAll("\\", "/") : undefined;
      if (path && args.bool("focus")) {
        check(!args.bool("staged") && !args.has("scope"), "--focus 仅用于本地改动视图，不能与 --staged 或 --scope 组合。");
        return runtime.command({ type: "desktop.request", worktreeId,
          request: { action: "files.changed", path, mode: "diff", focus: true } });
      }
      if (path && args.bool("staged")) {
        check(!args.has("scope"), "--staged 不能与 --scope 同时使用。");
        const index = await runtime.command({ type: "worktree.index", worktreeId });
        return { path, revision: index.revision, patch: sectionFor(index.stagedDiff, path), staged: true };
      }
      const scope = args.optional("scope") ?? (path ? "uncommitted" : "workspace");
      check(scope === "workspace" || scope === "uncommitted", "请选择 workspace 或 uncommitted。");
      const response = await runtime.get<{ diff: WorktreeDiffSnapshot }>("/api/worktrees/" + encodeURIComponent(worktreeId) + "/diff?scope=" + scope);
      if (path) {
        const { unifiedDiff, truncated, error } = response.diff;
        if (error) throw new CliError("diff_failed", error);
        return { path, scope, patch: sectionFor(unifiedDiff, path), truncated: !!truncated, staged: false };
      }
      return { diff: response.diff };
    }
    case "file list": return runtime.command({ type: "files.list", worktreeId, includeDirectories: args.bool("include-directories") });
    case "file read": return runtime.command({ type: "files.read", worktreeId, path: args.require("path") });
    case "file open": {
      check(!args.has("column") || args.has("line"), "--column 需要同时指定 --line。");
      return runtime.command({ type: "desktop.request", worktreeId,
        request: { action: "file", path: args.require("path").replaceAll("\\", "/"), focus: args.bool("focus"),
          line: args.has("line") ? args.int("line", 1, 1, 10000000) : undefined,
          column: args.has("column") ? args.int("column", 1, 1, 10000000) : undefined } });
    }
    case "file open-changed": {
      const mode = args.optional("mode") ?? "edit";
      check(mode === "edit" || mode === "diff" || mode === "both", "--mode 需要 edit、diff 或 both。");
      return runtime.command({ type: "desktop.request", worktreeId,
        request: { action: "files.changed", mode, limit: args.int("limit", 50, 1, 200), focus: args.bool("focus") } });
    }
    case "file search": return runtime.command({ type: "files.search", worktreeId, query: args.require("query"),
      caseSensitive: args.bool("case-sensitive"), wholeWord: args.bool("whole-word"), useRegex: args.bool("regex"),
      includePattern: args.optional("include"), excludePattern: args.optional("exclude"), includePositions: true });
    case "file write": {
      const path = args.require("path");
      const text = args.text("text");
      check(text !== undefined, "请提供 --text、--text-file 或 --stdin。");
      return runtime.command({ type: "files.save", worktreeId, file: { path, text, version: args.require("file-version") } });
    }
    case "review list": return runtime.command({ type: "review.notes", worktreeId, operation: { action: "list" } });
    case "review add": {
      const text = args.text("text")?.trim();
      check(text, "请填写评审意见。");
      check(!args.has("line") || !args.has("from"), "--line 和 --from 只能选一个。");
      const from = args.int("from", args.int("line", 1, 1, 10000000), 1, 10000000);
      const to = args.int("to", from, from, 10000000);
      const { file } = await runtime.command({ type: "files.read", worktreeId, path: args.require("path") });
      const lines = file.text.split(/\r?\n/);
      check(to <= lines.length, "评审位置超出文件行数。");
      const source = { path: file.path, from, to, excerpt: lines.slice(from - 1, to).join("\n") };
      const id = args.optional("id") ?? randomUUID();
      return { id, ...await runtime.command({ type: "review.notes", worktreeId, operation: { action: "add", id, source, text } }) };
    }
    case "review edit": case "review rm": {
      const id = args.require("id");
      const revision = args.int("revision", 0, 1, Number.MAX_SAFE_INTEGER);
      if (args.path === "review rm")
        return runtime.command({ type: "review.notes", worktreeId, operation: { action: "remove", id, revision } });
      const text = args.text("text")?.trim();
      check(text, "请填写评审意见。");
      return runtime.command({ type: "review.notes", worktreeId, operation: { action: "edit", id, revision, text } });
    }
    default: return usage("未知的工作区命令。");
  }
}
