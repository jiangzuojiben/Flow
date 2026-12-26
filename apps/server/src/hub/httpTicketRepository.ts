import type { ProjectRecord, TicketAttachmentPayload } from "@flow/shared";
import type { HubConfig } from "../db/sqliteStore.js";
import { runGit } from "../git/runGit.js";
import { validateTicketData } from "../tickets/ticketData.js";
import type { TicketData, TicketRepository, TicketUpload } from "../tickets/ticketRepository.js";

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
    body: JSON.stringify(body), signal: AbortSignal.timeout(10_000), redirect: "error",
  });
  const result = await response.json();
  if (!response.ok) {
    const error = result && typeof result === "object" && "error" in result ? result.error : undefined;
    throw new Error(typeof error === "string" ? error : "团队服务器请求失败");
  }
  return result as T;
}

export class HttpTicketRepository implements TicketRepository {
  readonly keys = new Map<string, string>();

  constructor(private readonly config: HubConfig) {}

  private request<T>(key: string, path: string, body?: unknown) {
    return requestHub<T>(this.config.serverUrl, `/projects/${encodeURIComponent(key)}/${path}`, this.config.token, body);
  }

  async load(project: ProjectRecord) {
    const key = await projectKey(project);
    this.keys.set(project.id, key);
    const data = await this.request<TicketData>(key, "tickets");
    return { ...validateTicketData(data, project.id), projectKey: key };
  }

  async save(project: ProjectRecord, before: TicketData, after: TicketData, uploads: TicketUpload[] = []) {
    const key = before.projectKey;
    if (!key || key !== this.keys.get(project.id)) throw new Error("请重新同步项目");
    await this.request(key, "tickets", {
      revision: before.revision, epics: after.epics, tickets: after.tickets, attachments: uploads,
    });
  }

  async sync(project: ProjectRecord) {
    return { data: await this.load(project), remoteSynced: true, note: "已同步团队服务器" };
  }

  async readAttachment(project: ProjectRecord, ticketId: string, attachmentId: string) {
    return this.request<TicketAttachmentPayload>(this.keys.get(project.id) ?? await projectKey(project),
      `attachments/${encodeURIComponent(ticketId)}/${encodeURIComponent(attachmentId)}`);
  }
}
