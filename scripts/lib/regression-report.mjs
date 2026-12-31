const WORKERS = ["desktop_core", "desktop_editor_git", "desktop_collab_workspaces", "agents"];
const VALID_STATES = new Set(["success", "flaky", "failure", "skipped"]);

export const REGRESSION_LABELS = {
  install: "依赖安装",
  build: "构建",
  startup: "Electron 启动",
  desktop: "桌面交互",
  agents: "智能体交互",
  runner: "回归运行环境",
};

const SUITE_MARKER_RE = /^<!--\s*flow-regression:suite:([a-z0-9_-]+)\s*-->/i;
const PR_MARKER_RE = /^<!--\s*flow-regression:pr:([1-9]\d*):([a-z0-9_-]+)\s*-->/i;
const LEGACY_SHA_MARKER_RE = /^<!--\s*flow-regression:([0-9a-f]{7,40}):([a-z0-9_-]+)\s*-->/i;

function normalizeState(value) {
  return VALID_STATES.has(value) ? value : "unknown";
}

function combineStates(values) {
  if (values.includes("failure")) return "failure";
  if (values.includes("flaky")) return "flaky";
  if (values.length > 0 && values.every((v) => v === "success")) return "success";
  if (values.length > 0 && values.every((v) => v === "skipped")) return "skipped";
  return "unknown";
}

export function renderStateLabel(state) {
  return state === "flaky" ? "⚠️ flaky (passed on retry)" : state;
}

export function evaluateRegressionRun(needs) {
  const desktopSuites = [
    ["core", normalizeState(needs?.desktop_core?.outputs?.suite)],
    ["editor-git", normalizeState(needs?.desktop_editor_git?.outputs?.suite)],
    ["collab-workspaces", normalizeState(needs?.desktop_collab_workspaces?.outputs?.suite)],
  ];

  const results = {
    install: combineStates(WORKERS.map((w) => normalizeState(needs?.[w]?.outputs?.install))),
    build: combineStates(WORKERS.map((w) => normalizeState(needs?.[w]?.outputs?.build))),
    startup: normalizeState(needs?.desktop_core?.outputs?.startup),
    desktop: combineStates(desktopSuites.map(([, s]) => s)),
    agents: normalizeState(needs?.agents?.outputs?.suite),
  };

  const trackedKeys = ["install", "build", "startup", "desktop", "agents"];
  const anyJobFailed = WORKERS.some((w) => needs?.[w]?.result === "failure");
  const anyTrackedFailure = trackedKeys.some((k) => results[k] === "failure");

  if (anyJobFailed && !anyTrackedFailure) {
    results.runner = "failure";
  } else if (!anyJobFailed) {
    results.runner = "success";
  } else {
    results.runner = "unknown";
  }

  const summaryRows = [
    ["依赖安装", renderStateLabel(results.install)],
    ["构建", renderStateLabel(results.build)],
    ["Electron 启动", renderStateLabel(results.startup)],
    ["桌面交互 · core", renderStateLabel(desktopSuites[0][1])],
    ["桌面交互 · editor-git", renderStateLabel(desktopSuites[1][1])],
    ["桌面交互 · collab-workspaces", renderStateLabel(desktopSuites[2][1])],
    ["智能体交互", renderStateLabel(results.agents)],
  ];
  if (results.runner === "failure") {
    summaryRows.push(["回归运行环境", renderStateLabel(results.runner)]);
  }

  const flakyItems = [
    ...desktopSuites.filter(([, s]) => s === "flaky").map(([name]) => `desktop (${name})`),
    ...(results.agents === "flaky" ? ["agents"] : []),
  ];
  const failedDesktopNames = desktopSuites.filter(([, s]) => s === "failure").map(([name]) => name);

  return {
    desktopSuites,
    results,
    anyJobFailed,
    anyTrackedFailure,
    summaryRows,
    flakyItems,
    failedDesktopNames,
  };
}

export function parseRegressionMarker(body) {
  const firstLine = String(body ?? "").trimStart().split(/\r?\n/, 1)[0] ?? "";
  let match = SUITE_MARKER_RE.exec(firstLine);
  if (match) {
    return { scope: "suite", key: match[1] };
  }
  match = PR_MARKER_RE.exec(firstLine);
  if (match) {
    return { scope: "pr", pr: match[1], key: match[2] };
  }
  match = LEGACY_SHA_MARKER_RE.exec(firstLine);
  if (match) {
    return { scope: "sha", sha: match[1], key: match[2] };
  }
  return null;
}

function isLegacyManualPrIssue(issue) {
  const title = String(issue?.title ?? "");
  if (title.includes("手动 PR")) return true;
  const lines = String(issue?.body ?? "").split(/\r?\n/);
  const contentLine = lines.find((line) => line.trim() && !line.trim().startsWith("<!--")) ?? "";
  return contentLine.trim().startsWith("手动 PR");
}

export function findMatchingOpenIssues(issues, { key, isPr, pr, sha }) {
  return (issues ?? [])
    .filter((issue) => {
      if (!issue || issue.pull_request) return false;
      if (issue.state !== "open") return false;
      if (issue.user?.login !== "github-actions[bot]") return false;
      const marker = parseRegressionMarker(issue.body);
      if (!marker || marker.key !== key) return false;
      if (isPr) {
        if (marker.scope === "pr") {
          return String(marker.pr) === String(pr);
        }
        return marker.scope === "sha" && marker.sha === sha && isLegacyManualPrIssue(issue);
      }
      if (marker.scope === "suite") return true;
      return marker.scope === "sha" && !isLegacyManualPrIssue(issue);
    })
    .sort((a, b) => a.number - b.number);
}

async function listIssueComments(github, repo, issueNumber) {
  return github.paginate(github.rest.issues.listComments, {
    ...repo,
    issue_number: issueNumber,
    per_page: 100,
  });
}

async function ensureAssigned({ github, repo, issue, author, core }) {
  if (issue.assignees?.length) return true;
  let assigned = false;
  if (author) {
    try {
      const { data } = await github.rest.issues.addAssignees({
        ...repo,
        issue_number: issue.number,
        assignees: [author],
      });
      assigned = Boolean(data?.assignees?.some((a) => a.login === author));
    } catch {
      core?.warning?.("Automatic assignment failed.");
    }
  }
  if (!assigned) {
    core?.warning?.(`Owner triage required for #${issue.number}`);
    core?.summary?.addRaw?.(`请负责人分派 #${issue.number}`, true);
  }
  return assigned;
}

export async function reconcileRegressionIssues({
  github,
  repo,
  serverUrl,
  repository,
  runId,
  runAttempt,
  sha,
  pr = "",
  author = "",
  isPr = false,
  needs,
  core,
}) {
  const base = `${serverUrl}/${repository}`;
  const runUrl = `${base}/actions/runs/${runId}/attempts/${runAttempt}`;
  const shortSha = String(sha).slice(0, 12);
  const revision = `[${shortSha}](${base}/commit/${sha})`;
  const ref = isPr ? "手动 PR" : "main";
  const origin = `${ref}${pr ? ` · #${pr}` : ""} · ${revision}`;

  const evaluation = evaluateRegressionRun(needs);
  const { results, summaryRows, flakyItems, failedDesktopNames } = evaluation;

  core?.summary?.addHeading?.("Windows 回归")?.addRaw?.(origin, true)?.addTable?.(summaryRows);

  if (flakyItems.length > 0) {
    core?.warning?.(`Flaky suites passed on retry: ${flakyItems.join(", ")}`);
    core?.summary?.addRaw?.(
      `⚠️ 首次失败但重试通过（未自动建单，也不自动关闭已有回归单，请查看首轮截图）：${flakyItems.join(", ")}`,
      true
    );
  }

  const api = github.rest.issues;
  const openIssues = await github.paginate(api.listForRepo, {
    ...repo,
    state: "open",
    creator: "github-actions[bot]",
    per_page: 100,
  });

  const actions = [];

  for (const [key, label] of Object.entries(REGRESSION_LABELS)) {
    const state = results[key];
    const matchingOpen = findMatchingOpenIssues(openIssues, { key, isPr, pr, sha });
    const detail =
      key === "desktop" && failedDesktopNames.length > 0
        ? `（切片: ${failedDesktopNames.join(", ")}）`
        : "";

    if (state === "failure") {
      const hitMarker = `<!-- flow-regression-hit:${sha}:${runAttempt}:${key} -->`;
      if (matchingOpen.length > 0) {
        const primary = matchingOpen[0];
        const comments = await listIssueComments(github, repo, primary.number);
        if (!comments.some((c) => c.body?.includes(hitMarker))) {
          await api.createComment({
            ...repo,
            issue_number: primary.number,
            body: `${hitMarker}\n${origin} · ${label}${detail}持续失败 · [运行记录](${runUrl})`,
          });
          actions.push({ key, action: "reused", issueNumber: primary.number, url: primary.html_url });
        } else {
          actions.push({ key, action: "deduped", issueNumber: primary.number, url: primary.html_url });
        }
        core?.summary?.addRaw?.(`复用已有回归单：[#${primary.number}](${primary.html_url})（${label}）`, true);
        await ensureAssigned({ github, repo, issue: primary, author, core });
      } else {
        const marker = isPr
          ? `<!-- flow-regression:pr:${pr}:${key} -->`
          : `<!-- flow-regression:suite:${key} -->`;
        const title = isPr
          ? `[回归失败] ${label} · 手动 PR #${pr}`
          : `[回归失败] ${label}（自 ${pr ? `PR #${pr}` : shortSha} 起）`;
        const body =
          `${marker}\n${hitMarker}\n${origin} · ${label}${detail}失败 · [运行记录](${runUrl})\n\n` +
          `请原作者排查并关联修复 PR；后续${isPr ? "该 PR " : "主干"}此项回归稳定通过（非 flaky）后将自动关闭此单。`;
        const created = (await api.create({ ...repo, title, body })).data;
        actions.push({ key, action: "created", issueNumber: created.number, url: created.html_url });
        core?.summary?.addRaw?.(`新建回归单：[#${created.number}](${created.html_url})（${label}）`, true);
        await ensureAssigned({ github, repo, issue: created, author, core });
      }
      continue;
    }

    if (state === "flaky" && matchingOpen.length > 0) {
      const primary = matchingOpen[0];
      const flakyMarker = `<!-- flow-regression-flaky:${sha}:${key} -->`;
      const comments = await listIssueComments(github, repo, primary.number);
      if (!comments.some((c) => c.body?.includes(flakyMarker))) {
        await api.createComment({
          ...repo,
          issue_number: primary.number,
          body: `${flakyMarker}\n⚠️ ${origin} · ${label}重试复测通过（存在抖动），暂不自动关闭，请排查稳定性 · [运行记录](${runUrl})`,
        });
        actions.push({ key, action: "flaky_noted", issueNumber: primary.number, url: primary.html_url });
      } else {
        actions.push({ key, action: "deduped", issueNumber: primary.number, url: primary.html_url });
      }
      core?.summary?.addRaw?.(`回归单 [#${primary.number}](${primary.html_url}) 存在重试抖动，保持打开`, true);
      continue;
    }

    if (state === "success" && matchingOpen.length > 0) {
      const closedMarker = `<!-- flow-regression-closed:${sha}:${key} -->`;
      for (const issue of matchingOpen) {
        const comments = await listIssueComments(github, repo, issue.number);
        if (!comments.some((c) => c.body?.includes(closedMarker))) {
          await api.createComment({
            ...repo,
            issue_number: issue.number,
            body: `${closedMarker}\n✅ ${origin} · ${label}已稳定通过 Windows 回归（无重试抖动），自动关闭此回归单 · [运行记录](${runUrl})`,
          });
        }
        await api.update({
          ...repo,
          issue_number: issue.number,
          state: "closed",
          state_reason: "completed",
        });
        actions.push({ key, action: "closed", issueNumber: issue.number, url: issue.html_url });
        core?.summary?.addRaw?.(`已自动关闭恢复回归单：[#${issue.number}](${issue.html_url})（${label}）`, true);
      }
    }
  }

  return { evaluation, actions };
}
