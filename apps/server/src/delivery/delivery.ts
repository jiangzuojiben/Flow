import type { DeliveryCommand, DeliveryResults } from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { fingerprint } from "../git/integrationStatus.js";
import { changed, DeliveryWorkspace } from "./context.js";
import { githubApi, type GithubApi } from "./githubApi.js";
import { checkDetails, githubStatus } from "./githubRead.js";
import { publish } from "./publish.js";
import { VerificationQueue } from "./verification.js";

interface Host {
  busy(id: string): string | undefined;
  refresh(id: string): void;
}

export class DeliveryService {
  private workspace: DeliveryWorkspace;
  private queue: VerificationQueue;
  private leases = new Set<string>();
  private submitted = new Map<string, number>();
  private closing = false;

  constructor(store: FlowSqliteStore, private host: Host, private api: GithubApi = githubApi) {
    this.workspace = new DeliveryWorkspace(store, id => this.leases.has(id) ? undefined : host.busy(id));
    this.queue = new VerificationQueue(store, this.workspace);
  }

  busy(id: string) { return this.leases.has(id); }

  private acquire(id: string) {
    const blocked = this.host.busy(id);
    if (blocked || this.busy(id)) throw new Error("工作树" + (blocked || "正在测试或提交 GitHub 操作") + "。");
    this.leases.add(id);
    return () => { this.leases.delete(id); this.host.refresh(id); };
  }

  async execute(cmd: DeliveryCommand): Promise<DeliveryResults[keyof DeliveryResults]> {
    if (this.closing) throw new Error("运行时正在退出。");
    if (cmd.type === "delivery.activity") return this.queue.activity();
    const id = cmd.worktreeId;
    if (cmd.type === "delivery.context") return this.workspace.inspect(id);
    if (cmd.type === "delivery.tests") return this.queue.records(id);
    if (cmd.type === "delivery.stop") return this.queue.stop(id, cmd.runId);
    if (!cmd.revision || typeof cmd.revision !== "string") throw new Error(changed);
    // Take the lease synchronously: a concurrent local merge, removal or
    // second test must not start in the gap before the first Git read.
    const release = cmd.type === "delivery.start" || cmd.type === "delivery.publish" ? this.acquire(id) : undefined;
    let transferred = false;
    try {
      const ctx = await this.workspace.inspect(id, cmd.revision);
      if (this.closing) throw new Error("运行时正在退出。");
      if (cmd.type === "delivery.start") {
        const record = this.queue.start(ctx, cmd.plan, release!);
        transferred = true;
        return record;
      }
      const wt = this.workspace.get(id);
      const test = this.queue.latest(id);
      const remote = await githubStatus(this.api, wt, ctx, cmd.base, test);
      if (cmd.type === "delivery.github") return remote;
      if (cmd.type === "delivery.check") return await checkDetails(this.api, remote, cmd.pr, cmd.head, cmd.checkId);
      if (remote.revision !== cmd.githubRevision) throw new Error("GitHub 状态或测试记录已变化，请刷新后重新确认。");
      const latest = await this.workspace.inspect(id, cmd.revision);
      if (this.closing) throw new Error("运行时正在退出。");
      const key = fingerprint(id, remote.revision, cmd.action);
      const now = Date.now();
      for (const [k, at] of this.submitted) if (now - at > 60000) this.submitted.delete(k);
      if (this.submitted.has(key)) throw new Error("刚刚已提交同一操作，请先在 GitHub 核对。");
      const result = await publish(this.api, wt, latest, remote, cmd.action, test);
      this.submitted.set(key, Date.now());
      return result;
    } finally {
      if (!transferred) release?.();
    }
  }

  async close() {
    this.closing = true;
    await this.queue.close();
  }
}
