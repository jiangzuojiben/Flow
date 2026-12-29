import type { ProjectRecord, TicketAttachmentPayload } from "@flow/shared";
import type { HubConfig } from "../db/sqliteStore.js";
import { runGit } from "../git/runGit.js";
import { validateTicketData } from "../tickets/ticketData.js";
import type { TicketAttachmentDeletion, TicketData, TicketRepository, TicketUpload } from "../tickets/ticketRepository.js";

export function normalizeProjectKey(origin: string) {
  const remote = origin.trim();
  const scp = /^(?:[^@/]+@)?([^/:]+):(.+)$/.exec(remote);
  const url = URL.parse(remote.includes("://") ? remote :
    scp && !/^[a-z]:[\\/]/i.test(remote) ? `ssh://${scp[1]}/${scp[2]}` : "");
  if (!url?.hostname || url.protocol === "file:") return;
  const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  const defaultPort = ({ "http:": "80", "https:": "443", "ssh:": "22", "git:": "9418" } as Record<string, string>)[url.protocol];
  const host = !url.port || url.port === defaultPort ? url.hostname : url.host;
  if (path) return (host + "/" + path).toLowerCase();
}

export async function projectKey(project: ProjectRecord) {
  const local = "local/" + project.id;
  if (!project.isGitRepo) return local;
  const remote = await runGit(project.repoPath, ["config", "--get", "remote.origin.url"]).catch(err => {
    if (err.code !== 1) throw new Error("无法读取项目的 Git 远程地址");
    return undefined;
  });
  const key = normalizeProjectKey(remote?.stdout ?? "");
  if (key) return key;
  const roots = await runGit(project.repoPath, ["rev-list", "--max-parents=0", "HEAD"]).catch(err => {
    if (err.code !== 128) throw new Error("无法读取项目的 Git 根提交");
    return undefined;
  });
  const rootSha12 = roots?.stdout.trim().slice(0, 12);
  return rootSha12 ? `git/${rootSha12}/${project.name.trim().toLowerCase()}` : local;
}

export async function requestHub<T>(serverUrl: string, path: string, token?: string, body?: unknown): Promise<T> {
  const response = await fetch(serverUrl + "/api/hub" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000), redirect: "error",
  });
  const result = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = result && typeof result === "object" && "error" in result ? result.error : undefined;
    throw new Error(typeof error === "string" ? error : `团队服务器请求失败 (${response.status})`);
  }
  if (result === undefined) throw new Error("团队服务器响应格式无效");
  return result as T;
}

export class HttpTicketRepository implements TicketRepository {
  readonly keys = new Map<string, string>();
  private cache = new Map<string, TicketData>();

  constructor(private readonly config: HubConfig) {}

  private request<T>(key: string, path: string, body?: unknown) {
    return requestHub<T>(this.config.serverUrl, `/projects/${encodeURIComponent(key)}/${path}`, this.config.token, body);
  }

  invalidate(projectId?: string) {
    if (projectId !== undefined) this.cache.delete(projectId);
    else this.cache.clear();
  }

  peekCached(projectId: string): TicketData | undefined {
    const cached = this.cache.get(projectId);
    return cached ? structuredClone(cached) : undefined;
  }

  private async fetchRemote(project: ProjectRecord): Promise<TicketData> {
    const key = await projectKey(project);
    this.keys.set(project.id, key);
    const data = await this.request<TicketData>(key, "tickets");
    const validated: TicketData = { ...validateTicketData(data, project.id), projectKey: key };
    this.cache.set(project.id, structuredClone(validated));
    return validated;
  }

  async load(project: ProjectRecord): Promise<TicketData> {
    const cached = this.cache.get(project.id);
    if (cached) {
      if (cached.projectKey) this.keys.set(project.id, cached.projectKey);
      return structuredClone(cached);
    }
    return this.fetchRemote(project);
  }

  async save(
    project: ProjectRecord,
    before: TicketData,
    after: TicketData,
    uploads: TicketUpload[] = [],
    deletions: TicketAttachmentDeletion[] = [],
  ) {
    const key = before.projectKey;
    if (!key || key !== this.keys.get(project.id)) {
      this.cache.delete(project.id);
      throw new Error("请重新同步项目");
    }
    try {
      const res = await this.request<{ ok?: boolean; revision?: string | number }>(key, "tickets", {
        revision: before.revision,
        epics: after.epics,
        tickets: after.tickets,
        attachments: uploads,
        ...(deletions.length ? { deletedAttachments: deletions } : {}),
      });
      const revision = String(res?.revision ?? Number(before.revision ?? 0) + 1);
      const next: TicketData = {
        ...validateTicketData(after, project.id),
        revision,
        projectKey: key,
      };
      this.cache.set(project.id, structuredClone(next));
    } catch (err) {
      if (err instanceof Error && (err.message.includes("团队单子已更新") || err.message.includes("409"))) {
        this.cache.delete(project.id);
      }
      throw err;
    }
  }

  async sync(project: ProjectRecord) {
    this.invalidate(project.id);
    return { data: await this.fetchRemote(project), remoteSynced: true, note: "已同步团队服务器" };
  }

  async readAttachment(project: ProjectRecord, ticketId: string, attachmentId: string) {
    return this.request<TicketAttachmentPayload>(this.keys.get(project.id) ?? await projectKey(project),
      `attachments/${encodeURIComponent(ticketId)}/${encodeURIComponent(attachmentId)}`);
  }
}
