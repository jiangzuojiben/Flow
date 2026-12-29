import { lstat, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { whitespaceCheck, type DeliveryContext, type WorktreeRecord } from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { fingerprint, inspectTree, localGit, rootInfo } from "../git/integrationStatus.js";
import { verifyCheckoutPaths } from "../git/mergePreview.js";

export const changed = "工作树、提交或远端配置已变化。请刷新后重新核对。";

export function githubRepo(value: string): string | undefined {
  // Only same-repository GitHub.com projects. Never send a host taken from
  // an untrusted checkout to an authenticated command or echo an origin URL.
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,104})\/?$/i.exec(value);
  if (!match) return;
  const name = match[2].replace(/\.git$/i, "");
  if (!name || name === "." || name === ".." || name.length > 100) return;
  return match[1] + "/" + name;
}

export async function remoteInfo(wt: WorktreeRecord) {
  // A single NUL-delimited read preserves repeated URLs and embedded
  // newlines. Only ask Git to expand URLs when rewrite rules are configured.
  const config = await localGit(wt, ["config", "-z", "--get-regexp",
    "^remote\\.origin\\.(url|pushurl|receivepack|vcs|mirror)$|^push\\.pushoption$|^url\\..*\\.(insteadof|pushinsteadof)$"], true);
  const pairs = config.split("\0").filter(Boolean).map(row => {
    const i = row.indexOf("\n");
    return i < 0 ? [row, ""] : [row.slice(0, i), row.slice(i + 1)];
  });
  const origins = pairs.filter(([key]) => key === "remote.origin.url");
  const origin = origins.length === 1 ? origins[0][1] : "";
  const repo = githubRepo(origin);
  if (!repo) return { repo: undefined, pushable: false, remoteReason: !origins.length ? "没有配置 origin。可先用本地测试。" :
    "仅支持 GitHub.com 的单一 origin。请检查地址，避免嵌入凭据。" };
  let pushable = pairs.every(([key, value]) => key === "remote.origin.url" || key.startsWith("url.") ||
    key === "remote.origin.mirror" && /^(?:false|off|0|no)$/i.test(value));
  if (pairs.some(([key]) => key.startsWith("url."))) {
    const [fetch, push] = await Promise.all([
      localGit(wt, ["remote", "get-url", "--all", "origin"]),
      localGit(wt, ["remote", "get-url", "--push", "--all", "origin"]),
    ]);
    if (fetch.trimEnd() !== origin)
      return { pushable: false, remoteReason: "origin 存在地址重写，请在终端核对。" };
    if (push.trimEnd() !== origin) pushable = false;
  }
  return { repo, pushable, remoteReason: pushable ? undefined : "推送地址或额外推送选项需要在终端核对。" };
}

async function smallText(root: string, file: string, limit: number) {
  const path = join(root, file);
  try {
    const stat = await lstat(path);
    if (stat.isFile() && stat.size <= limit && await realpath(path) === resolve(root, file))
      return (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
  } catch { /* optional project file */ }
}

export function testSuggestions(manifest?: string, runner = "npm"): DeliveryContext["suggestions"] {
  const list: DeliveryContext["suggestions"] = [];
  if (manifest) {
    try {
      const scripts = JSON.parse(manifest).scripts;
      for (const name of ["version:check", "lint", "typecheck", "typecheck:electron", "check", "test", "test:unit",
        "test:integration", "build", "test:e2e", "test:desktop", "test:startup"]) {
        if (typeof scripts?.[name] !== "string" || !scripts[name].trim() || scripts[name].includes("no test specified")) continue;
        list.push({ command: runner + " run " + name, script: scripts[name].slice(0, 800),
          selected: ["typecheck", "test"].includes(name) || name === "test:unit" && !scripts.test });
      }
    } catch { /* Invalid JSON must not turn into an executable command. */ }
  }
  list.push({ command: whitespaceCheck, selected: !list.some(i => i.selected) });
  return list;
}

export class DeliveryWorkspace {
  constructor(private store: FlowSqliteStore, private busy: (id: string) => string | undefined) {}

  get(id: string) {
    const wt = this.store.getWorktree(id);
    if (!wt || wt.status === "archived" || !this.store.getProject(wt.projectId)?.isGitRepo)
      throw new Error("请选择可用的 Git 工作树。");
    return wt;
  }

  async inspect(id: string, revision?: string): Promise<DeliveryContext> {
    const wt = this.get(id);
    const main = this.store.listWorktreesForProject(wt.projectId).find(t => t.isMainCheckout);
    if (!main) throw new Error(changed);
    const [status, root] = await Promise.all([inspectTree(wt), wt.id === main.id ? undefined : rootInfo(main)]);
    if (root && status.common !== root.common) throw new Error(changed);
    const tree = status.info;
    if (tree.error) throw new Error(tree.error);
    // Hidden index entries cannot substantiate a test on the displayed commit.
    const hidden = tree.operation ? undefined : verifyCheckoutPaths(wt, []).catch((error: unknown) => {
      tree.error = error instanceof Error ? error.message : changed;
    });
    const path = await realpath(wt.path);
    const [remote, refs, subject, manifest, templates, locks] = await Promise.all([
      remoteInfo(wt),
      revision ? "" : localGit(wt, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin"]),
      revision ? "" : localGit(wt, ["log", "-1", "--no-show-signature", "--format=%s", tree.head, "--"]),
      smallText(path, "package.json", 512_000),
      revision ? [] : Promise.all([".github/pull_request_template.md", ".github/PULL_REQUEST_TEMPLATE.md", "PULL_REQUEST_TEMPLATE.md",
        "docs/pull_request_template.md"].map(f => smallText(path, f, 24000))),
      Promise.all(["pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"].map(f =>
        lstat(join(path, f)).then(s => s.isFile(), () => false))),
    ]);
    await hidden;
    const branches = [...new Set(refs.split(/\r?\n/).map(r => r.replace(/^refs\/(heads|remotes\/origin)\//, ""))
      .filter(b => b && !["HEAD", "flow-tickets", tree.branch].includes(b)))];
    const runner = locks[0] ? "pnpm" : locks[1] ? "yarn" : locks[2] || locks[3] ? "bun" : "npm";
    const key = fingerprint(id, path, status.common, tree.head, tree.branch, tree.operation, status.raw, tree.error, remote, manifest, runner);
    if (revision !== undefined && revision !== key) throw new Error(changed);
    tree.busy = this.busy(id);
    return { tree, revision: key, ...remote, branches, subject: subject.trim().slice(0, 256),
      suggestions: testSuggestions(manifest, runner), template: templates.find(Boolean)?.trim() };
  }
}
