import { isAbsolute, relative, resolve, sep } from "node:path";
import type { AppStateSnapshot, WorktreeRecord } from "@flow/shared";
import type { Args } from "./args.js";
import { check, CliError } from "./errors.js";

function only<T extends { id: string }>(items: T[], kind: string, value: string) {
  if (items.length === 1) return items[0];
  if (!items.length) throw new CliError("not_found", "找不到" + kind + " " + value);
  throw new CliError("ambiguous_selector", kind + "选择不唯一，请使用 id:<ID>。", items.map(item => item.id));
}

function samePath(a: string, b: string) {
  return !!b.trim() && relative(resolve(a), resolve(b)) === "";
}
function contains(root: string, path: string) {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + sep);
}

export function optionalCurrent(state: AppStateSnapshot, cwd = process.cwd(), inherited = process.env.FLOW_WORKTREE_ID) {
  const matches = state.worktrees.filter(w => contains(w.path, cwd)).sort((a, b) => b.path.length - a.path.length);
  if (matches.length) return only(matches.filter(w => w.path.length === matches[0].path.length), "工作区", cwd);
  return state.worktrees.find(w => w.id === inherited);
}

export function current(state: AppStateSnapshot, cwd = process.cwd(), inherited = process.env.FLOW_WORKTREE_ID) {
  const tree = optionalCurrent(state, cwd, inherited);
  if (tree) return tree;
  throw new CliError("no_current_workspace", "当前目录不属于 Flow 工作区。请指定 --worktree、--project 或先运行 flow repo add .");
}

type LocalState = AppStateSnapshot & { activeWorktreeId?: string };

function contextual(state: LocalState, selector?: string) {
  if (selector === "active" && state.activeWorktreeId)
    return only(state.worktrees.filter(w => w.id === state.activeWorktreeId), "工作区", state.activeWorktreeId);
  return current(state);
}

export function project(state: LocalState, value?: string) {
  const selector = value ?? "current";
  check(selector.trim(), "--project 不能为空。");
  if (selector === "active" || selector === "current") {
    const tree = contextual(state, selector);
    return only(state.projects.filter(p => p.id === tree.projectId), "项目", tree.projectId);
  }
  const matches = state.projects.filter(item => {
    if (selector.startsWith("id:")) return item.id === selector.slice(3);
    if (selector.startsWith("name:")) return item.name === selector.slice(5);
    if (selector.startsWith("path:")) return samePath(item.repoPath, selector.slice(5));
    return item.id === selector || item.name === selector || samePath(item.repoPath, selector);
  });
  return only(matches, "项目", selector);
}

export function worktree(state: LocalState, value?: string, projectSelector?: string): WorktreeRecord {
  const projectId = projectSelector && project(state, projectSelector).id;
  const scope = state.worktrees.filter(w => !projectId || w.projectId === projectId);
  if (value === undefined && projectId) return only(scope.filter(w => w.isMainCheckout), "主工作区", projectId);
  if (value === undefined || value === "active" || value === "current") {
    const tree = contextual(state, value);
    check(!projectId || tree.projectId === projectId, "所选工作区不属于指定项目。");
    return tree;
  }
  check(value.trim(), "--worktree 不能为空。");
  return only(scope.filter(w => {
    if (value.startsWith("branch:")) return w.branch === value.slice(7);
    if (value.startsWith("path:")) return samePath(w.path, value.slice(5));
    if (value.startsWith("name:")) return w.name === value.slice(5);
    if (value.startsWith("id:")) return w.id === value.slice(3);
    return w.id === value || w.name === value || w.branch === value || samePath(w.path, value);
  }), "工作区", value);
}

export function session(state: AppStateSnapshot, value = process.env.FLOW_SESSION_ID) {
  check(value?.trim(), "请提供会话 ID。");
  const id = value!.replace(/^(?:flow_session_id:|id:)/, "");
  return only(state.agentSessions.filter(s => s.id === id || value!.startsWith("name:") && s.title === value!.slice(5)), "会话", id);
}

export function terminal(state: AppStateSnapshot, value = process.env.FLOW_TERMINAL_ID) {
  check(value?.trim(), "请提供 --terminal <ID>。");
  const id = value!.replace(/^(?:terminal:|id:)/, "");
  return only(state.terminals.filter(t => t.id === id), "终端", id);
}

export function selectedProject(args: Args) { return args.optional("project", "repo"); }
export function selectedTree(args: Args, state: AppStateSnapshot) {
  return worktree(state, args.optional("worktree"), selectedProject(args));
}

export function scopeFilter(args: Args, state: AppStateSnapshot) {
  const target = args.has("worktree") ? selectedTree(args, state) : undefined;
  const repo = selectedProject(args);
  const projectId = target?.projectId ?? (repo ? project(state, repo).id : undefined);
  const trees = state.worktrees.filter(w => !projectId || w.projectId === projectId);
  return (item: { projectId?: string; worktreeId?: string }) => {
    if (target) return item.worktreeId === target.id;
    if (!projectId) return true;
    return item.projectId === projectId || trees.some(w => w.id === item.worktreeId);
  };
}
