import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { join, resolve } from "node:path";
import { cloneProgress, createLocalProject, gitSetup, planProject } from "./localProject.js";
import { editorCommand } from "./externalEditor.js";
import { registerProjectTools } from "./projectTools.js";

const { handle, showMessageBox } = vi.hoisted(() => ({ handle: vi.fn(), showMessageBox: vi.fn() }));
vi.mock("electron", () => ({ ipcMain: { handle }, dialog: { showMessageBox } }));
let parent: string;
beforeEach(() => {
  const output = resolve("output");
  mkdirSync(output, { recursive: true });
  parent = mkdtempSync(join(output, "flow-project-check-"));
});
afterEach(() => {
  if (parent.startsWith(resolve("output", "flow-project-check-"))) rmSync(parent, { recursive: true, force: true });
  vi.clearAllMocks();
});

it("rejects unsafe transports and options before starting Git and reserves clean target names", async () => {
  const request = { id: "job", kind: "clone" as const, parent, name: "repo" };
  for (const source of ["--upload-pack=calc", "ext::cmd", "file:///tmp/repo", "git@host:repo", "ssh://host/repo",
    "http://host/repo", "https://token@host/repo", "https://host/repo?auth=key", "https://host/repo\n--help",
    "//host/share", "git://example.test/unsafe"]) {
    await expect(planProject({ ...request, source })).rejects.toThrow();
  }
  for (const name of ["..", "../moved", ".git", "CON", "abc:stream", "-b", "a/b", "nested\\child"]) {
    await expect(planProject({ ...request, name })).rejects.toThrow();
  }
  const { args, env } = gitSetup(await planProject({ ...request, source: "https://example.test/repo.git" }));
  expect(args.slice(-3)).toEqual(["--", "https://example.test/repo.git", join(parent, "repo")]);
  expect(env).toMatchObject({ GIT_ALLOW_PROTOCOL: "https", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" });
});

it("keeps existing files even when the name was taken after preview and skips aborted creation", async () => {
  const request = { id: "job", kind: "git" as const, parent, name: "new directory" };
  const plan = await planProject(request);
  await expect(createLocalProject(plan, AbortSignal.abort())).rejects.toThrow();
  expect(existsSync(plan.target)).toBe(false);
  mkdirSync(plan.target);
  await expect(planProject(request)).rejects.toThrow("已存在");
  const file = join(plan.target, "keep");
  writeFileSync(file, "unchanged");
  await expect(createLocalProject(plan, new AbortController().signal)).rejects.toThrow();
  expect(readFileSync(file, "utf8")).toBe("unchanged");
});

it("makes an empty folder and keeps local clone paths in single arguments", async () => {
  const folder = join(parent, "source & project");
  await createLocalProject({ kind: "folder", target: folder }, new AbortController().signal);
  mkdirSync(join(folder, ".git"));
  const plan = await planProject({ id: "job", kind: "clone", name: "copy & data", parent, source: folder });
  const { args, env } = gitSetup(plan);
  expect(args.slice(-3)).toEqual(["--", folder, join(parent, "copy & data")]);
  expect(env.GIT_ALLOW_PROTOCOL).toBe("file");
  await expect(planProject({ id: "job", kind: "folder", parent: folder, name: "nested" })).rejects.toThrow("仓库之外");
});

it("verifies exact registered root and child paths before editor launch", () => {
  const child = join(parent, "child & echo test");
  mkdirSync(child);
  const snapshot = { projects: [{ id: "p", repoPath: parent }],
    worktrees: [{ id: "w", projectId: "p", path: child, status: "ready" }] };
  const root = { projectId: "p", path: parent };
  const tree = { ...root, worktreeId: "w", path: child };
  expect(editorCommand("code", root, snapshot, () => true).args.at(-1)).toBe(parent);
  expect(editorCommand("cursor", tree, snapshot, () => true).args.at(-1)).toBe(child);
  expect(() => editorCommand("zed", tree, snapshot, () => false)).toThrow("未找到");
  expect(() => editorCommand("code", { ...tree, path: parent }, snapshot)).toThrow("已变更");
  expect(() => editorCommand("code", { ...tree, projectId: "other" }, snapshot)).toThrow("已变更");
  expect(() => editorCommand("cmd.exe" as "code", tree, snapshot)).toThrow("支持的编辑器");
});

it("restricts IPC to the main frame and requires native confirmation before changes", async () => {
  const sender = Object.assign(new EventEmitter(), { mainFrame: {} });
  const owner = { webContents: sender, isDestroyed: () => false };
  registerProjectTools(() => owner as never, () => "http://127.0.0.1:12345");
  const handler = (name: string) => handle.mock.calls.find(([channel]) => channel === "flow:" + name)![1];
  const request = { id: "job", kind: "git", name: "new", parent };
  await expect(handler("setup-project")({ sender, senderFrame: {} }, request)).rejects.toThrow("主窗口");
  await expect(handler("open-editor")({ sender: {}, senderFrame: {} })).rejects.toThrow("主窗口");
  expect(showMessageBox).not.toHaveBeenCalled();
  showMessageBox.mockResolvedValueOnce({ response: 0 });
  await expect(handler("setup-project")({ sender, senderFrame: sender.mainFrame }, request)).resolves.toBeNull();
  expect(showMessageBox).toHaveBeenCalledOnce();
  expect(existsSync(join(parent, "new"))).toBe(false);
});

it("reports numeric clone progress without disclosing Git output", () => {
  expect(cloneProgress("Receiving objects:  40% (4/10) token")).toBe("接收对象 40%");
  expect(cloneProgress("remote: a private message")).toBeUndefined();
  expect(cloneProgress("Updating files: 120%")).toBeUndefined();
});
