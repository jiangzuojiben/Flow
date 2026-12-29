import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectRecord, TeamTicketRecord, TicketEpicRecord, TicketAttachmentPayload } from "@flow/shared";
import { runGit } from "../git/runGit.js";
import { validateTicketData } from "./ticketData.js";

export interface TicketData {
  epics: TicketEpicRecord[];
  tickets: TeamTicketRecord[];
  revision?: string;
  projectKey?: string;
}

export type TicketUpload = TicketAttachmentPayload & { ticketId: string };
export type TicketAttachmentDeletion = { ticketId: string; attachmentId: string };

export interface TicketRepository {
  load(project: ProjectRecord): Promise<TicketData>;
  save(
    project: ProjectRecord,
    before: TicketData,
    after: TicketData,
    uploads?: TicketUpload[],
    deletions?: TicketAttachmentDeletion[],
  ): Promise<void>;
  readAttachment?(project: ProjectRecord, ticketId: string, attachmentId: string): Promise<TicketAttachmentPayload>;
  sync(project: ProjectRecord): Promise<{ data: TicketData; remoteSynced: boolean; note: string }>;
  invalidate?(projectId?: string): void;
  peekCached?(projectId: string): TicketData | undefined;
}

const ref = "refs/heads/flow-tickets";
const remoteRef = "refs/remotes/origin/flow-tickets";
const epicPath = /^epics\/(E-\d+)\.json$/;
const ticketPath = /^tickets\/(E-\d+-T\d+)\.json$/;

function files(data: TicketData) {
  const entries = new Map<string, TicketEpicRecord | TeamTicketRecord>();
  for (const e of data.epics) entries.set(`epics/${e.id}.json`, e);
  for (const t of data.tickets) entries.set(`tickets/${t.id}.json`, t);
  return entries;
}

export class GitTicketRepository implements TicketRepository {
  private cache = new Map<string, TicketData>();

  constructor(private readonly dataDir: string) {}

  invalidate(projectId?: string) {
    if (projectId !== undefined) this.cache.delete(projectId);
    else this.cache.clear();
  }

  peekCached(projectId: string): TicketData | undefined {
    const cached = this.cache.get(projectId);
    return cached ? structuredClone(cached) : undefined;
  }

  private folderFile(project: ProjectRecord) {
    return join(this.dataDir, "tickets", project.id, "tickets.json");
  }

  private async head(project: ProjectRecord) {
    if (project.defaultBranch === "flow-tickets") throw new Error("请先切出单子数据分支");
    const result = await runGit(project.repoPath, ["for-each-ref", "--format=%(refname) %(objectname) %(symref) %(worktreepath)", ref]);
    const line = result.stdout.split(/\r?\n/).find(line => line.startsWith(ref + " "));
    if (!line) return;
    const [, sha, symbolic, checkout] = line.split(" ");
    if (symbolic) throw new Error("flow-tickets 必须为独立分支");
    if (checkout) throw new Error("flow-tickets 正在工作树中使用，请先切出该分支");
    return sha;
  }

  private async readTree(project: ProjectRecord, revision: string) {
    const cached = this.cache.get(project.id);
    if (cached?.revision === revision) return cached;
    const data: TicketData = { epics: [], tickets: [], revision };
    // Pin reads to the resolved SHA so a concurrent ref update cannot mix revisions.
    const tree = await runGit(project.repoPath, ["ls-tree", "-r", "-z", "--name-only", revision]);
    for (const path of tree.stdout.split("\0").filter(Boolean)) {
      const id = (epicPath.exec(path) || ticketPath.exec(path))?.[1];
      if (!id) throw new Error(`flow-tickets 包含未知文件 · ${path}`);
      const { stdout } = await runGit(project.repoPath, ["show", `${revision}:${path}`]);
      const value = JSON.parse(stdout);
      if (value.id !== id) throw new Error(`单号与文件名不一致 · ${path}`);
      if (epicPath.test(path)) data.epics.push(value);
      else data.tickets.push(value);
    }
    const validated = validateTicketData(data, project.id);
    this.cache.set(project.id, validated);
    return validated;
  }

  async load(project: ProjectRecord): Promise<TicketData> {
    if (project.isGitRepo) {
      const sha = await this.head(project);
      if (sha) return this.readTree(project, sha);
    } else {
      try {
        return validateTicketData(JSON.parse(await readFile(this.folderFile(project), "utf8")), project.id);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return { epics: [], tickets: [] };
  }

  private async advance(project: ProjectRecord, sha: string, previous?: string) {
    // Compare-and-swap also protects the first write against a concurrent publisher.
    await runGit(project.repoPath, ["update-ref", "--no-deref", ref, sha, previous || "0".repeat(sha.length)]);
  }

  async save(project: ProjectRecord, before: TicketData, after: TicketData) {
    if (!project.isGitRepo) {
      // One atomic rename publishes the whole split in folder projects.
      const path = this.folderFile(project);
      const temp = path + "." + randomUUID();
      await mkdir(join(this.dataDir, "tickets", project.id), { recursive: true });
      try {
        await writeFile(temp, JSON.stringify(after, null, 2));
        await rename(temp, path);
      } finally {
        await rm(temp, { force: true });
      }
      return;
    }
    const index = join(tmpdir(), `flow-tickets-${randomUUID()}`);
    const git = async (args: string[], input?: string) => (await runGit(project.repoPath, args, {
      GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: "Flow", GIT_AUTHOR_EMAIL: "flow@localhost",
      GIT_COMMITTER_NAME: "Flow", GIT_COMMITTER_EMAIL: "flow@localhost",
    }, { input })).stdout.trim();
    try {
      const parent = before.revision;
      if (parent) await git(["read-tree", parent]);
      const old = files(before);
      const next = files(after);
      for (const [path, value] of next) {
        if (old.get(path) === value) continue;
        const hash = await git(["hash-object", "-w", "--stdin"], JSON.stringify(value, null, 2) + "\n");
        await git(["update-index", "--add", "--cacheinfo", "100644", hash, path]);
      }
      for (const path of old.keys()) {
        if (!next.has(path)) await git(["update-index", "--force-remove", "--", path]);
      }
      const tree = await git(["write-tree"]);
      const revision = await git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "Flow tickets"]);
      await this.advance(project, revision, parent);
      this.cache.set(project.id, { ...structuredClone(after), revision });
    } finally {
      await rm(index, { force: true });
    }
  }

  async sync(project: ProjectRecord) {
    this.cache.delete(project.id);
    const data = await this.load(project);
    const local = (note: string) => ({ data, remoteSynced: false, note });
    if (!project.isGitRepo) return local("普通文件夹，已从本地 JSON 重新加载");
    const cwd = project.repoPath;
    const { stdout } = await runGit(cwd, ["remote"]);
    if (!stdout.split(/\r?\n/).includes("origin")) return local("未配置 origin，已加载本地单子");
    try {
      await runGit(cwd, ["fetch", "--no-tags", "--no-prune", "--no-write-fetch-head", "--no-recurse-submodules",
        "--refmap=", "origin", `${ref}:${remoteRef}`], { LC_ALL: "C", GCM_INTERACTIVE: "never" }, { timeout: 15000 });
      const remote = (await runGit(cwd, ["rev-parse", "--verify", remoteRef])).stdout.trim();
      if (remote === data.revision) return { data, remoteSynced: true, note: "单子已是最新" };
      if (data.revision) {
        const base = await runGit(cwd, ["merge-base", data.revision, remote]).catch(() => undefined);
        if (base?.stdout.trim() === remote) return local("本地单子领先远端，已保留本地版本");
        if (base?.stdout.trim() !== data.revision) return local("单子分支已分叉，无法快进，已保留本地版本");
      }
      const incoming = await this.readTree(project, remote);
      await this.advance(project, remote, data.revision);
      return { data: incoming, remoteSynced: true, note: "已从 origin 快进同步单子" };
    } catch (error) {
      if (/couldn't find remote ref/i.test(String(error))) return local("origin 尚无 flow-tickets 分支，已加载本地单子");
      return local("远端同步失败，已保留本地单子。请检查网络、权限或远端单子格式");
    }
  }
}
