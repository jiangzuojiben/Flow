import { quotaProviders, type AgentQuota, type QuotaBucket } from "@flow/shared";

export { quotaProviders };
export type QuotaProvider = typeof quotaProviders[number];

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function rows(value: unknown) {
  return Array.isArray(value) ? value.map(record) : [];
}

export function text(value: unknown) {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function label(value: unknown) {
  return text(value)?.replace(/[\x00-\x1f]/g, " ").slice(0, 80);
}

function numeric(value: unknown) {
  const n = typeof value === "number" ? value : Number(text(value));
  return Number.isFinite(n) ? n : undefined;
}

function reset(value: unknown) {
  const n = numeric(value);
  const date = new Date(n === undefined ? Date.parse(text(value) ?? "") : n < 1e12 ? n * 1000 : n);
  // agy reports the Unix epoch for a window that has not started.
  return date.getTime() > 0 ? date.toISOString() : undefined;
}

function duration(seconds: number, fallback: string) {
  if (!(seconds > 0)) return fallback;
  if (seconds % 86400 === 0) return seconds / 86400 + " 天";
  if (seconds % 3600 === 0) return seconds / 3600 + " 小时";
  return Math.ceil(seconds / 60) + " 分钟";
}

function utilization(limit: unknown, remaining: unknown, used?: unknown) {
  const total = numeric(limit), left = numeric(remaining), count = numeric(used);
  if (!total || total < 0) return;
  if (left !== undefined) return (total - left) / total * 100;
  if (count !== undefined) return count / total * 100;
}

/** Each protocol explicitly identifies its unit and direction. Never infer a fraction from a small percentage. */
export function parseQuota(providerId: QuotaProvider, input: unknown, hint?: string, now = Date.now()): AgentQuota {
  const data = record(input);
  let plan = label(data.plan_type) ?? label(data.planType) ?? label(hint);
  const buckets: QuotaBucket[] = [];
  const balances: NonNullable<AgentQuota["balances"]> = [];
  function add(name: string, used: unknown, at: unknown, afterSeconds?: unknown) {
    const value = numeric(used);
    if (value === undefined) return;
    const usedPercent = Math.round(Math.min(100, Math.max(0, value)));
    const after = numeric(afterSeconds);
    const resetAt = reset(at) ?? (after && after > 0 ? reset(now + after * 1000) : undefined);
    buckets.push({ label: name, usedPercent, ...(resetAt && { resetAt }) });
  }
  switch (providerId) {
    case "codex": {
      function windows(raw: unknown, group?: string) {
        const limits = record(raw);
        for (const key of ["primary_window", "secondary_window"]) {
          const win = record(limits[key]);
          const name = duration(numeric(win.limit_window_seconds) ?? 0, key === "primary_window" ? "主窗口" : "次窗口");
          add(group ? group + " · " + name : name, win.used_percent, win.reset_at, win.reset_after_seconds);
        }
      }
      function rpcWindows(raw: unknown, group?: string) {
        const limits = record(raw);
        for (const key of ["primary", "secondary"]) {
          const win = record(limits[key]);
          const mins = numeric(win.windowDurationMins ?? win.window_duration_mins);
          const secs = numeric(win.limit_window_seconds) ?? (mins && mins > 0 ? mins * 60 : 0);
          const name = duration(secs, key === "primary" ? "主窗口" : "次窗口");
          add(group ? group + " · " + name : name, win.usedPercent ?? win.used_percent,
            win.resetsAt ?? win.reset_at, win.reset_after_seconds);
        }
      }
      const rpc = record(data.rateLimits);
      plan = label(rpc.planType) ?? label(rpc.plan_type) ?? plan;
      if (Object.keys(rpc).length) {
        rpcWindows(rpc);
        const primaryLimitId = text(rpc.limitId);
        const byLimit = record(data.rateLimitsByLimitId);
        for (const [key, item] of Object.entries(byLimit)) {
          const entry = record(item);
          const entryId = text(entry.limitId) ?? key;
          if (primaryLimitId && entryId === primaryLimitId) continue;
          rpcWindows(entry, label(entry.limitName) ?? label(entry.limitId) ?? label(key));
        }
      }
      windows(data.rate_limit);
      windows(data.code_review_rate_limit, "代码审查");
      for (const extra of rows(data.additional_rate_limits)) {
        windows(extra.rate_limit, label(extra.limit_name) ?? label(extra.metered_feature) ?? "附加额度");
      }
      if (!buckets.length) {
        const individual = record(record(data.spend_control).individual_limit ?? rpc.individualLimit);
        const remaining = numeric(individual.remaining_percent ?? individual.remainingPercent);
        if (remaining !== undefined) {
          add("月度额度", 100 - remaining, individual.reset_at ?? individual.resetsAt);
        }
      }
      break;
    }
    case "claude": {
      const names: Record<string, string> = {
        five_hour: "5 小时", seven_day: "7 天", seven_day_opus: "Opus · 7 天",
        seven_day_sonnet: "Sonnet · 7 天", seven_day_oauth_apps: "OAuth 应用 · 7 天",
        seven_day_cowork: "Cowork · 7 天", extra_usage: "额外用量",
      };
      for (const [key, item] of Object.entries(data)) {
        if (!Object.hasOwn(names, key) && !key.startsWith("seven_day_")) continue;
        const win = record(item);
        if (win.is_enabled !== false) add(names[key] ?? key.slice(10) + " · 7 天", win.utilization, win.resets_at);
      }
      break;
    }
    case "antigravity": {
      const usage = record(record(data.command).data ?? data);
      plan = label(usage.plan_tier) ?? label(usage.plan_type) ?? label(data.plan_tier) ?? plan;
      function bucket(win: Record<string, unknown>, name: string) {
        const fraction = numeric(win.remaining_fraction ?? win.remainingFraction);
        if (fraction !== undefined) add(name, 100 * (1 - fraction), win.reset_time ?? win.resetTime, win.reset_in_seconds);
      }
      for (const group of rows(usage.groups)) {
        const model = label(group.name)?.replace(/ models$/i, "").replace(/^Claude and GPT$/i, "Claude / GPT");
        for (const win of rows(group.buckets)) {
          // The CLI names these "Limit Remaining", while our bars show used quota.
          const name = win.window === "5h" ? "5 小时" : win.window === "weekly" ? "7 天" :
            label(win.window) ?? label(win.name)?.replace(/ (?:limit )?remaining$/i, "") ?? label(win.id) ?? "额度";
          bucket(win, [model, name].filter(Boolean).join(" · "));
        }
      }
      if (!buckets.length) {
        for (const [key, item] of Object.entries(record(usage.quota))) bucket(record(item), key.slice(0, 80));
      }
      break;
    }
    case "gemini": {
      plan = label(record(data.paidTier).name) ?? label(record(data.currentTier).name) ?? plan;
      for (const win of rows(data.buckets)) {
        const fraction = numeric(win.remainingFraction);
        const used = fraction !== undefined ? 100 * (1 - fraction) : numeric(win.remainingAmount) === 0 ? 100 : undefined;
        add(label(win.modelId) ?? label(win.tokenType) ?? "全部模型", used, win.resetTime);
      }
      break;
    }
    case "copilot": {
      plan = label(data.copilot_plan) ?? label(data.access_type_sku) ?? plan;
      const snapshots = record(data.quota_snapshots);
      const names = { premium_interactions: "高级请求", chat: "聊天", completions: "代码补全" };
      for (const [key, name] of Object.entries(names)) {
        const win = record(snapshots[key]);
        if (win.unlimited === true) continue;
        const percent = numeric(win.percent_remaining);
        const used = percent !== undefined ? 100 - percent :
          utilization(win.entitlement ?? record(data.monthly_quotas)[key],
            win.remaining ?? win.quota_remaining ?? record(data.limited_user_quotas)[key]);
        add(name, used, win.reset_at ?? data.quota_reset_date_utc ?? data.quota_reset_date ?? data.limited_user_reset_date);
      }
      break;
    }
    case "kimi": {
      const membership = record(record(data.user).membership);
      plan = label(membership.name) ?? label(membership.level)?.replace(/^LEVEL_/, "") ?? plan;
      function windowUsage(name: string, raw: unknown) {
        const win = record(raw);
        add(name, utilization(win.limit, win.remaining, win.used), win.resetTime ?? win.reset_time);
      }
      windowUsage("总额度", data.usage);
      for (const limit of rows(data.limits)) {
        const win = record(limit.window);
        const unit = text(win.timeUnit ?? win.time_unit)?.replace(/^TIME_UNIT_/, "");
        const factor = unit === "MINUTE" ? 60 : unit === "HOUR" ? 3600 : unit === "DAY" ? 86400 : unit === "SECOND" ? 1 : 0;
        windowUsage(duration((numeric(win.duration) ?? 0) * factor, label(limit.name) ?? "滚动窗口"), limit.detail ?? limit);
      }
      for (const [key, win] of Object.entries(record(data.usages))) {
        if (key.startsWith("limit_")) windowUsage(key.slice(6, 46), win);
      }
      break;
    }
    case "dsh":
      for (const balance of rows(data.balance_infos)) {
        const amount = numeric(balance.total_balance), currency = text(balance.currency);
        if (amount !== undefined && currency && /^[A-Z]{3}$/.test(currency)) balances.push({ amount, currency });
      }
      if (balances.length) plan ??= "按量付费";
      break;
  }
  return {
    providerId, status: buckets.length || balances.length ? "ok" : "unavailable",
    planType: plan ?? null, buckets, usedPercent: buckets.length ? Math.max(...buckets.map(b => b.usedPercent)) : null,
    ...(balances.length && { balances }), fetchedAt: new Date(now).toISOString(),
  };
}
