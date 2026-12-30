/// <reference lib="dom.asynciterable" />
// @vitest-environment happy-dom
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowCommand, FlowCommandResultMap } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../../../../server/src/server";
import { useFlowStore, useTicketScope } from "../../store/useFlowStore";
import { useBuffers } from "../../workbench/desk";
import { TicketBoard } from "./TicketBoard";
import { TicketReview, useTicketReview } from "./TicketReview";

configure({ asyncUtilTimeout: 8000 });

let root: string;
let server: FlowServerHandle;

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createRepoWithRemote(name: string) {
  const remoteDir = join(root, `${name}-remote.git`);
  const repoDir = join(root, `${name}-repo`);
  execFileSync("git", ["init", "--bare", remoteDir], { encoding: "utf8" });
  execFileSync("git", ["init", "-b", "main", repoDir], { encoding: "utf8" });
  git(repoDir, ["config", "user.name", "Test Dev"]);
  git(repoDir, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(repoDir, "README.md"), "# Demo\n", "utf8");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", "init"]);
  git(repoDir, ["remote", "add", "origin", remoteDir]);
  git(repoDir, ["push", "-u", "origin", "main"]);
  return { repoDir, remoteDir };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "flow-ticket-git-ui-"));
  server = await createFlowServer({ dataDir: join(root, "data"), port: 0 });
  localStorage.clear();
});

afterEach(async () => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useTicketReview.setState({}, true);
  useTicketScope.setState({ scope: "project" });
  useBuffers.setState({ prompts: {}, files: {} });
  await server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});

function bindStoreDispatch(
  interceptor?: (
    cmd: FlowCommand,
    next: <C extends FlowCommand>(c: C) => Promise<FlowCommandResultMap[C["type"]]>
  ) => Promise<unknown>
) {
  const execute = async <C extends FlowCommand>(cmd: C): Promise<FlowCommandResultMap[C["type"]]> => {
    const result = await server.executeCommand(cmd);
    useFlowStore.setState({ snapshot: server.store.getSnapshot() });
    return result;
  };
  const dispatchCommand = vi.fn(async (cmd: FlowCommand) => {
    if (interceptor) {
      return (await interceptor(cmd, execute)) as FlowCommandResultMap[typeof cmd.type];
    }
    return execute(cmd);
  });
  useFlowStore.setState({
    connected: true,
    snapshot: server.store.getSnapshot(),
    dispatchCommand: dispatchCommand as typeof useFlowStore.getState extends () => infer S
      ? S extends { dispatchCommand: infer D } ? D : never
      : never,
    refreshDiff: vi.fn(async () => {}),
    selectWorktree: vi.fn(),
  });
  server.store.subscribe((_, snapshot) => useFlowStore.setState({ snapshot }));
  return dispatchCommand;
}

describe("TicketGitUploadDialog & E-10-T2 UI flows", () => {
  it("keeps TicketReview open after marking done, checks unsaved drafts, switches policy to direct_main, and commits & pushes", async () => {
    const { repoDir } = createRepoWithRemote("direct");
    const { mainWorktree: wt, project } = await server.executeCommand({
      type: "project.import",
      repoPath: repoDir,
    });
    const { ticket } = await server.executeCommand({
      type: "ticket.create",
      projectId: project.id,
      title: "支持直推主干与草稿检查",
      priority: "P1",
      useCase: "结单后可在验收栏一键上传 Git",
      acceptance: ["弹窗正常展示"],
    });
    await server.executeCommand({
      type: "ticket.update",
      projectId: project.id,
      ticketId: ticket.id,
      status: "in_review",
    });

    // Add an uncommitted modification on disk and an unsaved buffer in editor
    writeFileSync(join(repoDir, "feature.ts"), "export const v = 1;\n", "utf8");
    const readRes = await server.executeCommand({
      type: "files.read",
      worktreeId: wt.id,
      path: "feature.ts",
    });
    useBuffers.getState().setFile(`${wt.id}:file:feature.ts`, {
      ...readRes.file,
      text: "export const v = 2;\n",
    });

    bindStoreDispatch();
    useTicketReview.setState({ target: { wtId: wt.id, ticketId: ticket.id } });

    render(createElement(TicketReview, { wt }));

    // 1. Mark ticket done from review bar -> bar stays open with post-done upload button
    fireEvent.click(screen.getByRole("button", { name: "对比通过 · 结单" }));
    const uploadBtn = await screen.findByRole("button", { name: "上传 Git" });
    expect(screen.getByText(/已通过对比验收结单/)).toBeTruthy();

    // 2. Open upload dialog
    fireEvent.click(uploadBtn);
    const dialog = await screen.findByRole("dialog", { name: `上传 Git · ${ticket.id}` });

    // Default policy is branch_pr -> blocks direct push to main & shows unsaved editor draft alert
    await waitFor(() => {
      expect(within(dialog).getByText(/检测到 1 个未保存的编辑器草稿/)).toBeTruthy();
      expect(within(dialog).getByText(/禁止直接推送默认主分支/)).toBeTruthy();
    });

    // Uncommitted file preview & prefilled commit message with ticket id
    expect(within(within(dialog).getByLabelText("未提交文件列表")).getByText("feature.ts")).toBeTruthy();
    const commitInput = within(dialog).getByLabelText("提交说明") as HTMLTextAreaElement;
    expect(commitInput.value).toContain(`[${ticket.id}]`);

    // Push button must be disabled while blocked & unsaved drafts exist
    const submitBtn = within(dialog).getByRole("button", { name: /提交并直推|提交并推送|确认推送/ });
    expect((submitBtn as HTMLButtonElement).disabled).toBe(true);

    // 3. Save all unsaved drafts inside dialog
    fireEvent.click(within(dialog).getByRole("button", { name: "全部保存并刷新预检" }));
    const directMainRadio = within(dialog).getByRole("radio", { name: /直推默认分支/ }) as HTMLButtonElement;
    await waitFor(() => {
      expect(within(dialog).queryByText(/未保存的编辑器草稿/)).toBeNull();
      expect(directMainRadio.disabled).toBe(false);
    });

    // 4. Switch project delivery policy to direct_main
    fireEvent.click(directMainRadio);
    await waitFor(() => {
      expect(within(dialog).getByText(/即将直接推送到默认主分支 main/)).toBeTruthy();
    });

    // 5. Commit & push directly to main
    const directPushBtn = within(dialog).getByRole("button", { name: "提交并直推 main" });
    expect((directPushBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(directPushBtn);

    await waitFor(() => {
      expect(within(dialog).getByText("已成功上传至 Git")).toBeTruthy();
      expect(within(dialog).getByText("origin/main")).toBeTruthy();
    });

    const headSha = git(repoDir, ["rev-parse", "HEAD"]);
    expect(within(dialog).getByText(headSha.slice(0, 7))).toBeTruthy();

    // Close dialog -> TicketReview now displays 已上传 Git badge and 再次上传 Git button
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => {
      expect(screen.getByText("已上传 Git")).toBeTruthy();
      expect(screen.getByRole("button", { name: "再次上传 Git" })).toBeTruthy();
    });
  });

  it("shows PR CTA in branch_pr mode, displays receipt badges on table/kanban/drawer, and supports failure retry & re-upload", async () => {
    const { repoDir } = createRepoWithRemote("branchpr");
    const { mainWorktree: wt, project } = await server.executeCommand({
      type: "project.import",
      repoPath: repoDir,
    });
    const { ticket } = await server.executeCommand({
      type: "ticket.create",
      projectId: project.id,
      title: "看板与抽屉回执展示",
      priority: "P0",
      useCase: "推送特性分支后突出展示 PR 入口与回执徽标",
      acceptance: ["展示回执"],
    });
    await server.executeCommand({
      type: "ticket.update",
      projectId: project.id,
      ticketId: ticket.id,
      status: "done",
    });

    // Create a local commit on main so branch is clean and ahead
    writeFileSync(join(repoDir, "clean.txt"), "hello\n", "utf8");
    git(repoDir, ["add", "clean.txt"]);
    git(repoDir, ["commit", "-m", "local work"]);

    let failOnce = true;
    bindStoreDispatch(async (cmd, next) => {
      if (cmd.type === "ticket.git.push") {
        if (failOnce) {
          failOnce = false;
          throw new Error("Git 推送失败，请检查远端权限与网络连接。\nAuthentication failed for remote");
        }
        const res = await next(cmd);
        // Enrich compareUrl like a GitHub remote would to verify PR CTA rendering
        const withCompare = {
          ...res,
          delivery: {
            ...res.delivery,
            compareUrl: `https://github.com/acme/demo/compare/main...${res.delivery.branch}?expand=1`,
          },
          ticket: {
            ...res.ticket,
            gitDelivery: {
              ...res.delivery,
              compareUrl: `https://github.com/acme/demo/compare/main...${res.delivery.branch}?expand=1`,
            },
          },
        };
        const snap = useFlowStore.getState().snapshot;
        useFlowStore.setState({
          snapshot: {
            ...snap,
            teamTickets: snap.teamTickets.map(t => (t.id === ticket.id ? withCompare.ticket : t)),
          },
        });
        return withCompare;
      }
      return next(cmd);
    });

    function BoardHarness() {
      const snap = useFlowStore(s => s.snapshot);
      return createElement(TicketBoard, {
        wt,
        scope: "project",
        epics: snap.ticketEpics,
        tickets: snap.teamTickets,
        temps: snap.localTempTickets,
        initialTicketId: ticket.id,
      });
    }

    render(createElement(BoardHarness));

    // Default status filter hides completed (done) tickets; clear it to reveal the done row in table view
    fireEvent.click(screen.getByRole("button", { name: "清除状态筛选" }));

    // Table actions column & Drawer footer both provide 上传 Git button
    const uploadButtons = screen.getAllByRole("button", { name: "上传 Git" });
    expect(uploadButtons.length).toBeGreaterThanOrEqual(2);

    // Click upload button from table row
    fireEvent.click(uploadButtons[0]);
    const dialog = await screen.findByRole("dialog", { name: `上传 Git · ${ticket.id}` });

    // In branch_pr mode on main, click one-click switch to suggested feature branch
    const switchBranchBtn = await within(dialog).findByRole("button", {
      name: new RegExp(`改推特性分支 flow/${ticket.id.toLowerCase()}`),
    });
    fireEvent.click(switchBranchBtn);

    await waitFor(() => {
      expect(within(dialog).getByText(/工作区干净，没有未提交改动/)).toBeTruthy();
      expect((within(dialog).getByRole("button", { name: "确认推送" }) as HTMLButtonElement).disabled).toBe(false);
    });

    // First push fails with auth error -> error reason & retry button shown
    fireEvent.click(within(dialog).getByRole("button", { name: "确认推送" }));
    let retryBtn!: HTMLButtonElement;
    await waitFor(() => {
      expect(within(dialog).getByText("远端鉴权或权限失败")).toBeTruthy();
      expect(within(dialog).getByText(/Authentication failed/)).toBeTruthy();
      retryBtn = within(dialog).getByRole("button", { name: "重试推送" }) as HTMLButtonElement;
      expect(retryBtn.disabled).toBe(false);
    });

    // Click retry push -> succeeds and prominently shows PR CTA
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(within(dialog).getByText("已成功上传至 Git")).toBeTruthy();
      const prLink = within(dialog).getByRole("link", { name: /一键创建 PR/ }) as HTMLAnchorElement;
      expect(prLink.href).toContain(`compare/main...flow/${ticket.id.toLowerCase()}`);
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));

    // Verify table badge, drawer receipt card, and re-upload buttons
    const sha1 = git(repoDir, ["rev-parse", "HEAD"]).slice(0, 7);
    await waitFor(() => {
      expect(screen.getAllByText(sha1).length).toBeGreaterThanOrEqual(2);
      expect(screen.getByLabelText("Git 上传回执")).toBeTruthy();
      expect(screen.getByRole("button", { name: "再次上传" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "再次上传 Git" })).toBeTruthy();
    });

    // Switch to Kanban view -> expand collapsed '已完成' column, card also shows 已上传 Git badge & 再次上传 button
    fireEvent.click(screen.getByRole("button", { name: "看板" }));
    fireEvent.click(screen.getByRole("button", { name: /展开已完成列/ }));
    await waitFor(() => {
      expect(screen.getAllByText("已上传 Git").length).toBeGreaterThanOrEqual(2);
      expect(screen.getByRole("button", { name: "再次上传" })).toBeTruthy();
    });

    // Add a new local commit and reopen dialog -> detects new local commit for re-upload
    writeFileSync(join(repoDir, "clean.txt"), "hello v2\n", "utf8");
    git(repoDir, ["add", "clean.txt"]);
    git(repoDir, ["commit", "-m", "follow-up commit"]);

    fireEvent.click(screen.getByRole("button", { name: "再次上传 Git" }));
    const dialog2 = await screen.findByRole("dialog", { name: `上传 Git · ${ticket.id}` });
    await waitFor(() => {
      expect(within(dialog2).getByText(/检测到新的本地改动\/提交，可再次上传更新/)).toBeTruthy();
    });
  });

  it("hides Git upload buttons for non-Git folder projects", async () => {
    const folderDir = mkdtempSync(join(root, "plain-folder-"));
    const { mainWorktree: wt, project } = await server.executeCommand({
      type: "project.import",
      repoPath: folderDir,
    });
    const { ticket } = await server.executeCommand({
      type: "ticket.create",
      projectId: project.id,
      title: "普通文件夹单子",
      priority: "P2",
      useCase: "不应展示上传 Git 按钮",
      acceptance: ["无上传入口"],
    });
    await server.executeCommand({
      type: "ticket.update",
      projectId: project.id,
      ticketId: ticket.id,
      status: "done",
    });

    bindStoreDispatch();
    const snap = useFlowStore.getState().snapshot;
    render(
      createElement(TicketBoard, {
        wt,
        scope: "project",
        epics: snap.ticketEpics,
        tickets: snap.teamTickets,
        temps: snap.localTempTickets,
        initialTicketId: ticket.id,
      })
    );

    expect(screen.queryByRole("button", { name: /上传 Git/ })).toBeNull();
  });
});
