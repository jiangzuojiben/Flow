/// <reference lib="dom.asynciterable" />
// @vitest-environment happy-dom
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorktreeDiffSnapshot } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../../../../server/src/server";
import { useFlowStore } from "../../store/useFlowStore";
import { useBuffers, useDesk } from "../../workbench/desk";
import { usePreviews } from "../../workbench/previews";
import { emptyLayout } from "../../workbench/tabs";
import { resolveDefaultTicketReviewStage, TicketReview, useTicketReview } from "./TicketReview";
import { enterTicket } from "./ticketShared";

const pngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=";
const pngBytes = Uint8Array.from(Buffer.from(pngBase64, "base64"));

let root: string;
let server: FlowServerHandle;

beforeEach(async () => {
  localStorage.clear();
  root = mkdtempSync(join(tmpdir(), "flow-ticket-review-"));
  server = await createFlowServer({ dataDir: join(root, "data"), port: 0 });
  useDesk.setState(useDesk.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
  usePreviews.setState({}, true);
  useTicketReview.setState({}, true);
});

afterEach(async () => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
  usePreviews.setState({}, true);
  useTicketReview.setState({}, true);
  await server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});

function runGitSync(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Flow Test",
      GIT_AUTHOR_EMAIL: "test@flow.local",
      GIT_COMMITTER_NAME: "Flow Test",
      GIT_COMMITTER_EMAIL: "test@flow.local",
    },
  });
}

async function seedGitProjectTicket(options?: {
  title?: string;
  uiVerify?: { mode: "none" | "split_preview" | "diff_panel"; targetUrl?: string; baselineNote?: string };
  isolated?: boolean;
}) {
  const repoPath = mkdtempSync(join(root, "git-project-"));
  runGitSync(repoPath, "init", "-b", "main");
  mkdirSync(join(repoPath, "assets"), { recursive: true });
  writeFileSync(join(repoPath, "assets", "bot-avatar.png"), pngBytes);
  runGitSync(repoPath, "add", ".");
  runGitSync(repoPath, "commit", "-m", "initial static asset");

  const imported = await server.executeCommand({
    type: "project.import",
    repoPath,
  });
  const projectId = imported.project.id;
  let wt = imported.mainWorktree;
  if (options?.isolated) {
    const created = await server.executeCommand({
      type: "worktree.create",
      projectId,
      name: "ticket-visual-iso",
      baseRef: "main",
    });
    wt = created.worktree;
  }
  const { ticket } = await server.executeCommand({
    type: "ticket.create",
    projectId,
    title: options?.title ?? "Git 视觉候选验收",
    priority: "P0",
    useCase: "仅扫描并预选本单真实截图",
    acceptance: ["不误扫历史静态图"],
    uiVerify: options?.uiVerify,
  });
  await server.executeCommand({
    type: "ticket.update",
    projectId,
    ticketId: ticket.id,
    status: "in_review",
  });
  return { wt, mainWorktree: imported.mainWorktree, projectId, ticketId: ticket.id };
}

async function seedProjectTicket(options?: {
  title?: string;
  verifyCommand?: string;
  uiVerify?: { mode: "none" | "split_preview" | "diff_panel"; targetUrl?: string; baselineNote?: string };
  withSession?: boolean;
}) {
  const repoPath = mkdtempSync(join(root, "project-"));
  const { mainWorktree: wt } = await server.executeCommand({
    type: "project.import",
    repoPath,
  });
  const projectId = wt.projectId;
  const { ticket } = await server.executeCommand({
    type: "ticket.create",
    projectId,
    title: options?.title ?? "三段式验收功能",
    priority: "P0",
    useCase: "默认视觉优先，按需查看测试与代码 Diff",
    acceptance: ["视觉渲染达标", "单元用例通过"],
    verifyCommand: options?.verifyCommand,
    uiVerify: options?.uiVerify,
  });
  await server.executeCommand({
    type: "ticket.update",
    projectId,
    ticketId: ticket.id,
    status: "in_review",
  });

  let sessionId: string | undefined;
  if (options?.withSession) {
    const { session } = await server.executeCommand({
      type: "session.create",
      worktreeId: wt.id,
      providerId: "mock",
      title: "单子执行会话",
    });
    sessionId = session.id;
    // Link sessionId & worktreeId onto the ticket record via sqlite store snapshot update
    const updated = server.store.getSnapshot().teamTickets.find(t => t.id === ticket.id)!;
    updated.sessionId = session.id;
    updated.worktreeId = wt.id;
  }

  return {
    wt,
    projectId,
    ticketId: ticket.id,
    sessionId,
    getTicket: () =>
      useFlowStore.getState().snapshot.teamTickets.find(
        t => t.projectId === projectId && t.id === ticket.id
      )!,
  };
}

function connectStore(wtId: string, refreshDiff = vi.fn(async () => {})) {
  const dispatchCommand = vi.fn(server.executeCommand);
  useFlowStore.setState({
    ...useFlowStore.getInitialState(),
    ready: true,
    connected: true,
    serverUrl: "http://127.0.0.1:4173",
    activeNav: "workspace",
    selectedWorktreeId: wtId,
    snapshot: server.store.getSnapshot(),
    dispatchCommand,
    refreshDiff,
  });
  server.store.subscribe((_, snapshot) => {
    useFlowStore.setState({ snapshot });
  });
  return { dispatchCommand, refreshDiff };
}

describe("TicketReview three-stage effect-first workbench", () => {
  it("defaults to Visual Acceptance tab first and never force-opens code Diff inspector or tab", () => {
    return (async () => {
      const { wt, ticketId } = await seedProjectTicket({
        uiVerify: { mode: "diff_panel", baselineNote: "先看视觉效果再看代码" },
      });
      const { refreshDiff } = connectStore(wt.id);
      // Pre-open right diff inspector to verify enterTicket closes it rather than forcing diff
      useDesk.getState().configure({ rightOpen: true, panel: "diff" });

      const ticket = useFlowStore.getState().snapshot.teamTickets.find(t => t.id === ticketId)!;
      enterTicket(ticket, wt, true);

      // Right inspector must be closed; no diff tab or browser tab auto-opened
      expect(useDesk.getState().prefs.rightOpen).toBe(false);
      const layoutTabs = (useDesk.getState().layouts[wt.id]?.groups ?? []).flatMap(g => g.tabs);
      expect(layoutTabs.some(t => t.kind === "diff")).toBe(false);
      expect(layoutTabs.some(t => t.kind === "browser")).toBe(false);
      expect(useTicketReview.getState().target).toEqual({
        wtId: wt.id,
        ticketId,
        stage: "visual",
      });

      render(createElement(TicketReview, { wt }));

      const tablist = screen.getByRole("tablist", { name: "对比验收阶段" });
      const tabs = within(tablist).getAllByRole("tab");
      expect(tabs.map(t => t.textContent)).toEqual([
        expect.stringContaining("① 视觉验收"),
        expect.stringContaining("② 单元用例验收"),
        expect.stringContaining("③ 代码验收"),
      ]);
      expect(tabs[0].getAttribute("aria-selected")).toBe("true");
      expect(tabs[1].getAttribute("aria-selected")).toBe("false");
      expect(tabs[2].getAttribute("aria-selected")).toBe("false");

      // Staying on Visual stage does not trigger refreshDiff eagerly
      expect(refreshDiff).not.toHaveBeenCalled();
    })();
  });

  it("does not pop open a blank browser when targetUrl is missing, and integrates split preview when targetUrl exists", async () => {
    const noUrl = await seedProjectTicket({
      title: "无 URL 视觉单",
      uiVerify: { mode: "split_preview", targetUrl: "   ", baselineNote: "仅使用静态画廊截图" },
    });
    connectStore(noUrl.wt.id);
    const ticketNoUrl = noUrl.getTicket();

    enterTicket(ticketNoUrl, noUrl.wt, true);
    const tabsNoUrl = (useDesk.getState().layouts[noUrl.wt.id]?.groups ?? []).flatMap(g => g.tabs);
    expect(tabsNoUrl.some(t => t.kind === "browser")).toBe(false);

    const { unmount } = render(createElement(TicketReview, { wt: noUrl.wt }));
    expect(screen.queryByRole("button", { name: /分屏预览/ })).toBeNull();
    expect(screen.getByText("仅使用静态画廊截图")).toBeTruthy();
    unmount();

    const withUrl = await seedProjectTicket({
      title: "带 URL 预览单",
      uiVerify: { mode: "split_preview", targetUrl: "http://127.0.0.1:5174/preview" },
    });
    connectStore(withUrl.wt.id);
    const ticketWithUrl = withUrl.getTicket();

    enterTicket(ticketWithUrl, withUrl.wt, true);
    const browserId = `browser:ticket:${withUrl.wt.id}:${withUrl.ticketId}`;
    const tabsWithUrl = (useDesk.getState().layouts[withUrl.wt.id]?.groups ?? []).flatMap(g => g.tabs);
    expect(tabsWithUrl.some(t => t.kind === "browser" && t.id === browserId)).toBe(true);
    expect(usePreviews.getState()[browserId]?.url).toBe("http://127.0.0.1:5174/preview");

    render(createElement(TicketReview, { wt: withUrl.wt }));
    const splitBtn = screen.getByRole("button", { name: "分屏预览" });
    expect(splitBtn).toBeTruthy();

    // Closing the browser tab and clicking "分屏预览" in Visual stage reopens it cleanly
    useDesk.setState(state => ({
      ...state,
      layouts: { ...state.layouts, [withUrl.wt.id]: emptyLayout() },
    }));
    fireEvent.click(splitBtn);
    const reopenedTabs = (useDesk.getState().layouts[withUrl.wt.id]?.groups ?? []).flatMap(g => g.tabs);
    expect(reopenedTabs.some(t => t.kind === "browser" && t.id === browserId)).toBe(true);
  });

  it("embeds multi-image gallery directly inside Visual stage and imports workspace screenshot candidates in one click without leaving workspace", async () => {
    const { wt, ticketId } = await seedGitProjectTicket({ title: "工作区多图内嵌验收" });
    mkdirSync(join(wt.path, "shots"), { recursive: true });
    writeFileSync(join(wt.path, "shots", "01-hero.png"), pngBytes);
    writeFileSync(join(wt.path, "shots", "02-modal.png"), pngBytes);

    connectStore(wt.id);
    useTicketReview.setState({ target: { wtId: wt.id, ticketId, stage: "visual" } });
    render(createElement(TicketReview, { wt }));

    // Empty state -> click workspace candidate import
    fireEvent.click(screen.getByRole("button", { name: "导入工作区截图" }));
    const tray = await screen.findByLabelText("工作区截图候选导入");
    await waitFor(() => {
      expect(within(tray).getByLabelText("选择工作区截图 shots/01-hero.png")).toBeTruthy();
      expect(within(tray).getByLabelText("选择工作区截图 shots/02-modal.png")).toBeTruthy();
    });
    // Historical unchanged static asset must NOT be included or pre-selected
    expect(within(tray).queryByLabelText("选择工作区截图 assets/bot-avatar.png")).toBeNull();

    // Only real ticket artifacts are pre-selected for one-click import
    fireEvent.click(within(tray).getByRole("button", { name: "一键导入 (2)" }));

    // Embedded multi-image gallery mounts directly inside workspace (no jump to teamwork)
    await waitFor(() => {
      expect(screen.getByText("1 / 2")).toBeTruthy();
    });
    expect(useFlowStore.getState().activeNav).toBe("workspace");
    const filmstrip = within(screen.getByRole("list", { name: "横向缩略图胶片条" }));
    const thumbs = filmstrip.getAllByRole("listitem");
    expect(thumbs).toHaveLength(2);
    const secondThumbLabel = thumbs[1].querySelector(".ui-filmstrip-label")?.textContent?.trim() ?? "";
    expect(["01-hero", "02-modal"]).toContain(secondThumbLabel);

    // Filmstrip switches frames inline
    fireEvent.click(thumbs[1]);
    expect(screen.getByRole("region", { name: `当前帧 ${secondThumbLabel}` })).toBeTruthy();

    // Inline visual review decision works directly inside TicketReview
    const decisionGroup = within(screen.getByRole("group", { name: "当前视觉项评审结论" }));
    await waitFor(() => {
      expect(decisionGroup.getByRole("button", { name: "通过" }).hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(decisionGroup.getByRole("button", { name: "通过" }));
    await waitFor(() => {
      expect(useFlowStore.getState().snapshot.uiReviewItems[0]?.decision).toBe("approved");
    });
  });

  it("shows empty guidance on clean Git worktree without static images, keeps browse-all unchecked, and detects committed branch screenshots", async () => {
    const { wt, ticketId } = await seedGitProjectTicket({
      title: "隔离分支视觉扫描回归",
      isolated: true,
      uiVerify: { mode: "split_preview", targetUrl: "http://127.0.0.1:5174/preview" },
    });
    connectStore(wt.id);
    useTicketReview.setState({ target: { wtId: wt.id, ticketId, stage: "visual" } });
    const { unmount } = render(createElement(TicketReview, { wt }));

    // 1. Clean isolated worktree: default scan shows empty guidance instead of assets/bot-avatar.png
    fireEvent.click(screen.getByRole("button", { name: "导入工作区截图" }));
    const tray = await screen.findByLabelText("工作区截图候选导入");
    await waitFor(() => {
      expect(within(tray).getByText("本单暂未发现新增或修改的截图候选")).toBeTruthy();
    });
    expect(within(tray).queryByLabelText("选择工作区截图 assets/bot-avatar.png")).toBeNull();
    expect(within(tray).getByRole("button", { name: "粘贴 / 拖拽上传截图" })).toBeTruthy();
    expect(within(tray).getByRole("button", { name: "主工程试玩" })).toBeTruthy();
    expect(within(tray).getByRole("button", { name: "浏览器预览" })).toBeTruthy();
    expect(within(tray).getByRole("button", { name: "一键导入 (0)" }).hasAttribute("disabled")).toBe(true);

    // 2. Manual "浏览仓库全部图片" expands historical assets but leaves them UNCHECKED by default
    fireEvent.click(within(tray).getByRole("button", { name: "浏览仓库全部图片" }));
    const staticCheckbox = await within(tray).findByLabelText("选择工作区截图 assets/bot-avatar.png") as HTMLInputElement;
    expect(staticCheckbox.checked).toBe(false);
    expect(within(tray).getByRole("button", { name: "一键导入 (0)" }).hasAttribute("disabled")).toBe(true);

    // Manual selection enables import
    fireEvent.click(staticCheckbox);
    expect(staticCheckbox.checked).toBe(true);
    expect(within(tray).getByRole("button", { name: "一键导入 (1)" }).hasAttribute("disabled")).toBe(false);
    unmount();

    // 3. Commit a real screenshot on the isolated branch (clean working tree) -> default scan hits & pre-selects ONLY it
    mkdirSync(join(wt.path, "shots"), { recursive: true });
    writeFileSync(join(wt.path, "shots", "committed-ui.png"), pngBytes);
    runGitSync(wt.path, "add", "shots/committed-ui.png");
    runGitSync(wt.path, "commit", "-m", "commit real ticket screenshot");

    render(createElement(TicketReview, { wt }));
    fireEvent.click(screen.getByRole("button", { name: "导入工作区截图" }));
    const nextTray = await screen.findByLabelText("工作区截图候选导入");
    const realCheckbox = await within(nextTray).findByLabelText("选择工作区截图 shots/committed-ui.png") as HTMLInputElement;
    expect(realCheckbox.checked).toBe(true);
    expect(within(nextTray).queryByLabelText("选择工作区截图 assets/bot-avatar.png")).toBeNull();
    expect(within(nextTray).getByRole("button", { name: "一键导入 (1)" }).hasAttribute("disabled")).toBe(false);
  });

  it("integrates checklist toggling and T3 verification runner with pass status and collapsible output log in Unit Acceptance stage", async () => {
    const verifyCmd = `node -e "console.log('Tests 3 passed (3)')"`;
    const { wt, projectId, ticketId } = await seedProjectTicket({
      title: "单元用例验证集成",
      verifyCommand: verifyCmd,
    });
    const { dispatchCommand } = connectStore(wt.id);
    useTicketReview.setState({ target: { wtId: wt.id, ticketId, stage: "visual" } });
    render(createElement(TicketReview, { wt }));

    // Switch to stage 2: Unit Acceptance
    fireEvent.click(screen.getByRole("tab", { name: /② 单元用例验收/ }));
    expect(screen.getByRole("tab", { name: /② 单元用例验收/ }).getAttribute("aria-selected")).toBe("true");

    // Toggle acceptance checklist item
    const firstCheck = screen.getByLabelText("视觉渲染达标") as HTMLInputElement;
    expect(firstCheck.checked).toBe(false);
    fireEvent.click(firstCheck);
    await waitFor(() => {
      expect(screen.getByText("1 / 2 已勾选")).toBeTruthy();
    });
    expect((screen.getByLabelText("视觉渲染达标") as HTMLInputElement).checked).toBe(true);

    // Trigger T3 verification runner
    fireEvent.click(screen.getByRole("button", { name: "一键运行" }));
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ticket.verify.run",
        projectId,
        ticketId,
        worktreeId: wt.id,
        action: "run",
      }),
      undefined
    );

    // Wait for passed status, exit code, summary, and collapsible log
    const runner = screen.getByLabelText("单子验证运行器");
    await waitFor(() => {
      expect(within(runner).getByText("已通过")).toBeTruthy();
    });
    expect(within(runner).getByText("退出码 0")).toBeTruthy();
    expect(within(runner).getByRole("button", { name: "重新运行" })).toBeTruthy();

    const details = runner.querySelector("details") as HTMLDetailsElement;
    expect(details).toBeTruthy();
    expect(details.open).toBe(false);
    fireEvent.click(details.querySelector("summary")!);
    expect(details.open).toBe(true);
    expect(within(details).getByText(/Tests 3 passed \(3\)/)).toBeTruthy();
  });

  it("loads changed files and real Git Diff on demand when switching to Code Acceptance stage", async () => {
    const { wt, ticketId } = await seedProjectTicket({ title: "代码按需验收" });
    const gitWt = { ...wt, baseCommit: "1234567890abcdef", branch: "flow/epic-e-15" };
    const sampleDiff: WorktreeDiffSnapshot = {
      worktreeId: gitWt.id,
      branch: gitWt.branch,
      baseCommit: gitWt.baseCommit,
      headCommit: "1234567890abcdef",
      capturedAt: new Date().toISOString(),
      isClean: false,
      changedFiles: [
        { path: "src/App.tsx", status: "M", additions: 2, deletions: 1 },
        { path: "src/theme.css", status: "M", additions: 1, deletions: 0 },
      ],
      unifiedDiff: [
        "diff --git a/src/App.tsx b/src/App.tsx",
        "--- a/src/App.tsx",
        "+++ b/src/App.tsx",
        "@@ -1,2 +1,3 @@",
        "-const title = 'Old';",
        "+const title = 'New Workbench';",
        "+const stage = 'visual';",
        "diff --git a/src/theme.css b/src/theme.css",
        "--- a/src/theme.css",
        "+++ b/src/theme.css",
        "@@ -1,1 +1,2 @@",
        "+.ticket-review { background: #181a1d; }",
      ].join("\n"),
    };
    const refreshDiff = vi.fn(async () => {
      useFlowStore.setState({ activeDiff: sampleDiff });
    });
    connectStore(gitWt.id, refreshDiff);
    useTicketReview.setState({ target: { wtId: gitWt.id, ticketId, stage: "visual" } });
    render(createElement(TicketReview, { wt: gitWt }));

    // Before visiting Code stage, refreshDiff is not called
    expect(refreshDiff).not.toHaveBeenCalled();

    // Switch to stage 3: Code Acceptance -> loads diff on demand
    fireEvent.click(screen.getByRole("tab", { name: /③ 代码验收/ }));
    await waitFor(() => {
      expect(refreshDiff).toHaveBeenCalledWith(gitWt.id);
    });

    const fileList = within(screen.getByRole("group", { name: "变更文件列表" }));
    expect(fileList.getByRole("button", { name: /src\/App\.tsx/ })).toBeTruthy();
    expect(fileList.getByRole("button", { name: /src\/theme\.css/ })).toBeTruthy();

    const diffView = screen.getByRole("region", { name: "真实 Git Diff" });
    expect(diffView.textContent).toContain("+const title = 'New Workbench';");

    // Clicking a specific file isolates its diff section
    fireEvent.click(fileList.getByRole("button", { name: /src\/theme\.css/ }));
    expect(diffView.textContent).toContain("+.ticket-review { background: #181a1d; }");
    expect(diffView.textContent).not.toContain("+const title = 'New Workbench';");
  });

  it("injects review feedback into the left chat composer and transitions ticket back to in_progress on reject", async () => {
    const { wt, projectId, ticketId } = await seedProjectTicket({
      title: "视觉打回闭环",
    });
    // Create a linked session & linked UI review item
    const { session } = await server.executeCommand({
      type: "session.create",
      worktreeId: wt.id,
      providerId: "mock",
      title: "修复会话",
    });
    const { item: reviewItem } = await server.executeCommand({
      type: "uiReview.create",
      projectId,
      ticketId,
      kind: "gallery",
      title: "按钮对比画廊",
      frames: [{ image: { mime: "image/png", name: "btn.png", base64: pngBase64 }, label: "主按钮" }],
    });

    connectStore(wt.id);
    // Attach sessionId to the ticket in snapshot so left-chat routing targets it directly
    useFlowStore.setState(state => ({
      snapshot: {
        ...state.snapshot,
        teamTickets: state.snapshot.teamTickets.map(t =>
          t.id === ticketId ? { ...t, sessionId: session.id, worktreeId: wt.id } : t
        ),
      },
    }));
    useTicketReview.setState({ target: { wtId: wt.id, ticketId, stage: "visual" } });
    render(createElement(TicketReview, { wt }));

    const input = screen.getByLabelText("验收评审意见") as HTMLInputElement;
    const rejectBtn = screen.getByRole("button", { name: "带意见打回迭代" });
    const sendOnlyBtn = screen.getByRole("button", { name: "带入左侧对话" });
    expect(rejectBtn.hasAttribute("disabled")).toBe(true);
    expect(sendOnlyBtn.hasAttribute("disabled")).toBe(true);

    // 1. Send feedback only -> injects into left chat without changing status
    fireEvent.change(input, { target: { value: "先确认一下按钮圆角规格" } });
    fireEvent.click(sendOnlyBtn);
    expect(useBuffers.getState().prompts[session.id]?.text).toContain("先确认一下按钮圆角规格");
    expect(useFlowStore.getState().snapshot.teamTickets.find(t => t.id === ticketId)?.status).toBe("in_review");

    // 2. Reject with feedback -> injects into left chat, marks visual item changes_requested, and moves ticket to in_progress
    fireEvent.change(input, { target: { value: "主按钮对比度不足，请提亮背景并补充 hover 态" } });
    fireEvent.click(rejectBtn);

    await waitFor(() => {
      expect(useFlowStore.getState().snapshot.teamTickets.find(t => t.id === ticketId)?.status).toBe("in_progress");
    });

    const updatedReview = useFlowStore.getState().snapshot.uiReviewItems.find(i => i.id === reviewItem.id);
    expect(updatedReview?.decision).toBe("changes_requested");
    expect(updatedReview?.decisionNote).toBe("主按钮对比度不足，请提亮背景并补充 hover 态");

    const promptText = useBuffers.getState().prompts[session.id]?.text ?? "";
    expect(promptText).toContain(`[${ticketId}] 视觉打回闭环`);
    expect(promptText).toContain("按钮对比画廊");
    expect(promptText).toContain("主按钮对比度不足，请提亮背景并补充 hover 态");

    // Left chat session tab is opened/active in desk layout
    const activeTabs = (useDesk.getState().layouts[wt.id]?.groups ?? []).flatMap(g => g.tabs);
    expect(activeTabs.some(t => t.kind === "session" && t.id === session.id)).toBe(true);
  });

  it("smartly defaults pure backend tickets with verifyCommand to Unit Acceptance while keeping Visual first, and defaults visual-configured tickets to Visual Acceptance", async () => {
    // Pure helper truth table
    expect(resolveDefaultTicketReviewStage({
      ticket: { verifyCommand: "npm test" },
      linkedReviewCount: 0,
    })).toBe("tests");
    expect(resolveDefaultTicketReviewStage({
      ticket: { verifyCommand: "npm test", uiVerify: { mode: "none" } },
      linkedReviewCount: 0,
    })).toBe("tests");
    expect(resolveDefaultTicketReviewStage({
      ticket: { verifyCommand: "npm test" },
      linkedReviewCount: 1,
    })).toBe("visual");
    expect(resolveDefaultTicketReviewStage({
      ticket: { verifyCommand: "npm test" },
      linkedReviewCount: 0,
      projectVisualVerifyCommand: "node scripts/visual-capture.mjs",
    })).toBe("visual");
    expect(resolveDefaultTicketReviewStage({
      ticket: { verifyCommand: "npm test", uiVerify: { mode: "split_preview" } },
      linkedReviewCount: 0,
    })).toBe("visual");
    expect(resolveDefaultTicketReviewStage({
      ticket: {},
      linkedReviewCount: 0,
    })).toBe("visual");

    // 1. Pure backend ticket (no visual items, no visualVerifyCommand, no split_preview, has verifyCommand)
    const backend = await seedProjectTicket({
      title: "后端队列调度优化",
      verifyCommand: `node -e "console.log('ok')"`,
    });
    connectStore(backend.wt.id);
    enterTicket(backend.getTicket(), backend.wt, true);

    expect(useTicketReview.getState().target).toEqual({
      wtId: backend.wt.id,
      ticketId: backend.ticketId,
      stage: "tests",
    });

    const { unmount } = render(createElement(TicketReview, { wt: backend.wt }));
    const tablist = screen.getByRole("tablist", { name: "对比验收阶段" });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs.map(t => t.textContent)).toEqual([
      expect.stringContaining("① 视觉验收"),
      expect.stringContaining("② 单元用例验收"),
      expect.stringContaining("③ 代码验收"),
    ]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("false");
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");

    // Visual tab stays #1 and remains manually switchable at any time
    fireEvent.click(tabs[0]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(tabs[1].getAttribute("aria-selected")).toBe("false");
    unmount();

    // Even when target omits explicit stage, TicketReview resolves smart default -> tests
    useTicketReview.setState({ target: { wtId: backend.wt.id, ticketId: backend.ticketId } });
    const secondMount = render(createElement(TicketReview, { wt: backend.wt }));
    expect(screen.getByRole("tab", { name: /② 单元用例验收/ }).getAttribute("aria-selected")).toBe("true");
    secondMount.unmount();

    // 2. Adding a linked visual review item switches default back to Visual Acceptance
    await server.executeCommand({
      type: "uiReview.create",
      projectId: backend.projectId,
      ticketId: backend.ticketId,
      kind: "gallery",
      title: "补录视觉快照",
      frames: [{ image: { mime: "image/png", name: "snap.png", base64: pngBase64 }, label: "首页" }],
    });
    enterTicket(backend.getTicket(), backend.wt, true);
    expect(useTicketReview.getState().target?.stage).toBe("visual");
    const withVisualMount = render(createElement(TicketReview, { wt: backend.wt }));
    expect(screen.getByRole("tab", { name: /① 视觉验收/ }).getAttribute("aria-selected")).toBe("true");
    withVisualMount.unmount();

    // 3. Project with visualVerifyCommand configured defaults to Visual Acceptance even with verifyCommand and 0 reviews
    const configured = await seedProjectTicket({
      title: "配置视觉采集的项目单",
      verifyCommand: `node -e "console.log('ok')"`,
    });
    await server.executeCommand({
      type: "project.update",
      projectId: configured.projectId,
      visualVerifyCommand: "node scripts/visual-capture.mjs",
    });
    connectStore(configured.wt.id);
    enterTicket(configured.getTicket(), configured.wt, true);
    expect(useTicketReview.getState().target?.stage).toBe("visual");
    render(createElement(TicketReview, { wt: configured.wt }));
    expect(screen.getByRole("tab", { name: /① 视觉验收/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("exposes one-click visual capture in toolbar & empty state when visualVerifyCommand is configured, shows running/error states, and auto-selects newly generated items", async () => {
    const { wt, projectId, ticketId } = await seedProjectTicket({
      title: "视觉采集闭环验证",
      verifyCommand: `node -e "console.log('ok')"`,
    });

    // Without visualVerifyCommand, button is hidden
    connectStore(wt.id);
    useTicketReview.setState({ target: { wtId: wt.id, ticketId, stage: "visual" } });
    const initialRender = render(createElement(TicketReview, { wt }));
    expect(screen.queryByRole("button", { name: "运行视觉采集" })).toBeNull();
    initialRender.unmount();

    // Configure visualVerifyCommand that writes a before/after compare pair into FLOW_VISUAL_DIR
    const captureScript = [
      `const fs = require('node:fs');`,
      `const path = require('node:path');`,
      `const buf = Buffer.from('${pngBase64}', 'base64');`,
      `fs.writeFileSync(path.join(process.env.FLOW_VISUAL_DIR, 'panel-before.png'), buf);`,
      `fs.writeFileSync(path.join(process.env.FLOW_VISUAL_DIR, 'panel-after.png'), buf);`,
    ].join(" ");
    await server.executeCommand({
      type: "project.update",
      projectId,
      visualVerifyCommand: `node -e "${captureScript}"`,
    });

    // Wrap dispatchCommand so we can assert running state before resolving
    let releaseRun!: () => void;
    const gate = new Promise<void>(resolve => { releaseRun = resolve; });
    const realExec = server.executeCommand;
    const dispatchSpy = vi.fn(async (cmd: Parameters<typeof realExec>[0]) => {
      if (cmd.type === "uiReview.visualVerify.run") {
        await gate;
      }
      return realExec(cmd);
    });
    connectStore(wt.id);
    useFlowStore.setState({ dispatchCommand: dispatchSpy as typeof server.executeCommand });
    useTicketReview.setState({ target: { wtId: wt.id, ticketId } });

    render(createElement(TicketReview, { wt }));

    // Defaults to Visual tab and shows one-click capture button in BOTH toolbar and empty state
    expect(screen.getByRole("tab", { name: /① 视觉验收/ }).getAttribute("aria-selected")).toBe("true");
    const toolbar = screen.getByRole("toolbar", { name: "视觉验收工具栏" });
    const toolbarBtn = within(toolbar).getByRole("button", { name: "运行视觉采集" });
    const allCaptureBtns = screen.getAllByRole("button", { name: "运行视觉采集" });
    expect(allCaptureBtns).toHaveLength(2);

    // Click empty-state button -> enters running state
    fireEvent.click(allCaptureBtns[1]);
    await waitFor(() => {
      expect(toolbarBtn.getAttribute("aria-busy")).toBe("true");
      expect(toolbarBtn.hasAttribute("disabled")).toBe(true);
      expect(screen.getByRole("status").textContent).toContain("正在运行视觉采集命令");
    });

    // Release capture -> server executes command, auto-captures before/after pair, and UI selects it
    releaseRun();
    await waitFor(() => {
      expect(screen.getByText("Before/After 对比")).toBeTruthy();
    });
    expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({
      type: "uiReview.visualVerify.run",
      projectId,
      ticketId,
      worktreeId: wt.id,
    }));
    expect(useFlowStore.getState().snapshot.uiReviewItems.some(
      item => item.projectId === projectId && item.ticketId === ticketId && item.kind === "compare"
    )).toBe(true);

    // Failing visualVerifyCommand shows an inline error alert and re-enables retry
    await server.executeCommand({
      type: "project.update",
      projectId,
      visualVerifyCommand: `node -e "console.error('capture script boom'); process.exit(2)"`,
    });
    useFlowStore.setState({ dispatchCommand: vi.fn(realExec) as typeof server.executeCommand });
    const retryBtn = within(screen.getByRole("toolbar", { name: "视觉验收工具栏" }))
      .getByRole("button", { name: "运行视觉采集" });
    fireEvent.click(retryBtn);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("退出码 2");
    expect(alert.textContent).toContain("capture script boom");
    expect(retryBtn.hasAttribute("disabled")).toBe(false);
  });

  it("keeps ticket ID and status badge single-line (nowrap, flex: none) while ellipsizing long titles in narrow header", async () => {
    const { wt, ticketId } = await seedProjectTicket({
      title: "超长单子标题在窄对比验收顶栏中应当自动省略而不是把单号和状态标签挤成多行",
    });
    connectStore(wt.id);
    useTicketReview.setState({ target: { wtId: wt.id, ticketId, stage: "visual" } });

    const css = readFileSync(join(process.cwd(), "apps/desktop/src/components/teamwork/tickets.css"), "utf8");
    const styleEl = document.createElement("style");
    styleEl.textContent = css;
    document.head.appendChild(styleEl);

    try {
      const { container } = render(createElement(TicketReview, { wt }));
      const headerTitle = container.querySelector(".tr-header-title") as HTMLElement;
      const idEl = container.querySelector(".tr-header-title > code") as HTMLElement;
      const titleEl = container.querySelector(".tr-header-title > strong") as HTMLElement;
      const statusEl = container.querySelector(".tr-header-title > .ticket-status") as HTMLElement;

      expect(headerTitle).toBeTruthy();
      expect(idEl.textContent).toBe(ticketId);
      expect(idEl.classList.contains("tr-ticket-id")).toBe(true);
      expect(titleEl.classList.contains("tr-ticket-title")).toBe(true);
      expect(titleEl.classList.contains("truncate")).toBe(true);
      expect(statusEl.textContent).toBe("待验收");

      const idStyle = getComputedStyle(idEl);
      const statusStyle = getComputedStyle(statusEl);
      const titleStyle = getComputedStyle(titleEl);
      const headerTitleStyle = getComputedStyle(headerTitle);

      expect(headerTitleStyle.minWidth).toMatch(/^0(?:px)?$/);
      expect(idStyle.whiteSpace).toBe("nowrap");
      expect(idStyle.flexGrow).toBe("0");
      expect(idStyle.flexShrink).toBe("0");
      expect(statusStyle.whiteSpace).toBe("nowrap");
      expect(statusStyle.flexGrow).toBe("0");
      expect(statusStyle.flexShrink).toBe("0");
      expect(titleStyle.minWidth).toMatch(/^0(?:px)?$/);
      expect(titleStyle.overflow).toBe("hidden");
      expect(titleStyle.textOverflow).toBe("ellipsis");
      expect(titleStyle.whiteSpace).toBe("nowrap");
    } finally {
      styleEl.remove();
    }
  });
});
