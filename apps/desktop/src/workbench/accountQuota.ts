import { quotaProviders, type AgentCliHealth, type AgentQuota } from "@flow/shared";

export type QuotaDisplay = "used" | "remaining";
export type QuotaLevel = "normal" | "warning" | "critical";

export function supportsQuota(agent: AgentCliHealth) {
  return agent.installed && agent.enabled !== false && quotaProviders.some(id => id === agent.providerId);
}

export function quotaFor(agent: AgentCliHealth | undefined, quotas?: AgentQuota[]) {
  if (agent && supportsQuota(agent)) return quotas?.find(q => q.providerId === agent.providerId);
}

export function displayedPercent(usedPercent: number, display: QuotaDisplay) {
  if (!Number.isFinite(usedPercent)) return 0;
  const bounded = Math.max(0, Math.min(100, Math.round(usedPercent)));
  return display === "remaining" ? 100 - bounded : bounded;
}

/** Health level follows Orca's thresholds: >=90% (<=10% left) critical, >=80% warning, <80% healthy. */
export function quotaLevel(usedPercent?: number | null): QuotaLevel | undefined {
  if (usedPercent == null || !Number.isFinite(usedPercent)) return;
  return usedPercent >= 90 ? "critical" : usedPercent >= 80 ? "warning" : "normal";
}

export function countdown(at: string, now: number) {
  const seconds = Math.ceil((Date.parse(at) - now) / 1000);
  if (!(seconds > 0)) return "等待更新";
  if (seconds < 60) return seconds + " 秒";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + " 分";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + " 小时 " + minutes % 60 + " 分";
  return Math.floor(hours / 24) + " 天 " + hours % 24 + " 小时";
}

export function formatRelativeFetched(at: string, now: number) {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return "";
  const seconds = Math.max(0, Math.floor((now - ms) / 1000));
  if (seconds < 45) return "刚刚";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + " 分钟前";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + " 小时前";
  return Math.floor(hours / 24) + " 天前";
}

export function formatBalance({ currency, amount }: { currency: string; amount: number }) {
  if (amount > 0 && amount < 0.000001) return currency + " <0.000001";
  return currency + " " + amount.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
}

export function accountSummary(quota: AgentQuota) {
  if (quota.status !== "ok") return;
  const balances = quota.balances ?? [];
  // A zero in one currency doesn't exhaust an account with another usable balance.
  const depleted = balances.length > 0 && balances.every(b => Number.isFinite(b.amount) && b.amount <= 0);
  const used = quota.usedPercent;
  if (!depleted && used != null && used >= 0 && used <= 100) {
    const bucket = quota.buckets.find(b => b.usedPercent === used);
    const remaining = 100 - used;
    return {
      bucket,
      usedPercent: used,
      remaining,
      level: quotaLevel(used) ?? "normal",
      value: "剩余 " + remaining + "%",
      warning: remaining === 0 ? "额度用尽" : remaining <= 10 ? "额度剩余 " + remaining + "%" : undefined,
      exhausted: remaining === 0,
    };
  }
  const value = balances.filter(b => Number.isFinite(b.amount)).map(formatBalance).join(" · ");
  if (value) {
    return {
      usedPercent: undefined,
      remaining: undefined,
      level: (depleted ? "critical" : "normal") as QuotaLevel,
      value,
      warning: depleted ? "余额耗尽" : undefined,
      exhausted: depleted,
    };
  }
}
