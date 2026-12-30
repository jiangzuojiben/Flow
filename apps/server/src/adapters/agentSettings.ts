import type { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import {
  AGENT_CATALOG, AGENT_IDS, DEFAULT_AGENTS, agentPermissions, agentSurface, canLaunch, isAgentId, permissionLabels, splitAgentArgs, supportsEffort,
  type AgentCliHealth, type AgentMutation, type AgentPermission, type AgentProfile, type AgentProviderId,
  type AgentSettings, type SessionSurfaceMode, type AgentModelCatalog, type ComposerEntry,
} from "@flow/shared";
import { commandParts, detectInstalledAgentClis, readAntigravityModels } from "./cliHealth.js";
import { probeAcpCatalog } from "./acpCatalog.js";
import { probeVersion, supportsCodexIsolation } from "./cliProbe.js";
import { CliUpdates } from "./cliUpdates.js";
import type { ProxySettingsService } from "../system/proxySettings.js";

type PrivateEnvironment = Partial<Record<AgentProviderId, Record<string, string>>>;

function check(condition: unknown, message = "无效的智能体设置"): asserts condition {
  if (!condition) throw new Error(message);
}

function permission(value: unknown, confirmed: boolean): asserts value is AgentPermission {
  check(typeof value === "string" && Object.hasOwn(permissionLabels, value), "无效的权限");
  if (value === "full-access") check(confirmed, "完全访问需要单独确认");
}

function checkedText(input: unknown, max = 4096) {
  check(typeof input === "string" && input.length <= max && !/[\x00-\x1F]/.test(input), "请输入有效的单行文本");
  return input.trim();
}

function validateCommand(value: string) {
  const parts = commandParts(value);
  const bin = parts[0];
  check(parts.length === 1 && (isAbsolute(bin) || /^[\w@.-]+$/.test(bin)) && !bin.startsWith("-"),
    "命令请填写程序名或完整路径，启动参数请在下方单独填写");
}

// Flow owns the approval policy and the framing of non-interactive replies.
// Match complete option names, including the --flag=value form.
const policyFlags = new Set([
  "-a", "-s", "-y", "--allow-all", "--allow-all-tools", "--auto", "--auto-review", "--auto-approve", "--yolo",
  "--approve-for-me", "--always-approve", "--yes-always", "--permission", "--permissions", "--permission-mode",
  "--permission-prompt-tool", "--approval-mode", "--approval-policy", "--ask-for-approval", "--sandbox", "--mode",
  "--full-auto", "--unrestricted", "--allow", "--allowedtools", "--allowed-tools", "--danger-full-access",
  "--respect-workspace-trust",
]);
const providerFlags: Partial<Record<AgentProviderId, string[]>> = {
  pi: ["-t", "--tools", "--no-tools", "-nt", "--no-builtin-tools", "-nbt", "--exclude-tools", "-xt", "--no-mcp"],
  antigravity: ["-mode", "-dangerously-skip-permissions", "-model", "-effort"],
  copilot: ["--allow-all-paths", "--allow-all-urls", "--allow-tool", "--allow-url", "--assisted-approval"],
  claude: ["--allow-dangerously-skip-permissions", "--permission-prompts", "--disallowedtools", "--disallowed-tools"],
  cursor: ["-f", "--force"], kimi: ["--yes"], codex: ["--profile", "--permissions-profile"], "mistral-vibe": ["--agent"],
};
const transportFlags = new Set([
  "--", "-p", "-o", "-r", "--resume", "--resume-id", "--continue", "--session", "--session-id", "--no-session",
  "--conversation", "--fork", "--json", "--output-format", "--input-format", "--acp", "--experimental-acp", "--print",
  "--prompt", "--api-key", "--api_key", "--apikey", "--token", "--access-token", "--password", "--auth-token",
]);

function validateArgs(id: AgentProviderId, value: string) {
  for (const arg of splitAgentArgs(value)) {
    const flag = arg.split("=", 1)[0].toLowerCase();
    const conflict = policyFlags.has(flag) || /^--(?:dangerously-|trust(?:-|$))/.test(flag) || providerFlags[id]?.includes(flag)
      || (id === "codex" && /^-[as]./.test(arg))
      || /^(?:(?:-c|--config)=?)?\s*["']?(?:approval_policy|sandbox_mode|approvals_reviewer|permissions|sandbox_workspace_write)\b/i.test(arg);
    check(!conflict, "请在“权限”里选择审批方式，移除参数中的权限或沙箱选项");
    check(!transportFlags.has(flag) && !(id === "pi" && flag === "-c"),
      "请移除会话、输出格式或凭据参数。密钥请通过环境变量设置");
    if (AGENT_CATALOG[id].chat) check(!["--model", "-m", "--effort", "--thinking"].includes(flag), "请在模型设置中选择模型和推理强度");
  }
}

function updateProfile(settings: AgentSettings, change: Extract<AgentMutation, { kind: "profile" }>, confirmed: boolean) {
  const { id, patch } = change;
  const profile = settings.profiles[id] ??= {} as AgentProfile;
  for (const [field, value] of Object.entries(patch)) {
    check(["enabled","surface","permission","command","args","model","effort"].includes(field));
    if (value === null) {
      delete profile[field as keyof AgentProfile];
      continue;
    }
    switch (field) {
      case "enabled":
        check(typeof value === "boolean");
        if (value) delete profile.enabled;
        else profile.enabled = false;
        break;
      case "surface":
        check(value === "cli" || value === "chat" && AGENT_CATALOG[id].chat, "此智能体只支持终端");
        profile.surface = value;
        break;
      case "permission":
        permission(value, confirmed);
        check([...agentPermissions(id, "cli"), ...agentPermissions(id, "chat")].includes(value), "此智能体不支持该权限");
        profile.permission = value;
        break;
      case "command": case "args": case "model": case "effort": {
        const text = checkedText(value, field === "model" ? 256 : 4096);
        if (!text || field === "command" && text === AGENT_CATALOG[id].command) {
          delete profile[field];
          break;
        }
        if (field === "command") validateCommand(text);
        if (field === "args") validateArgs(id, text);
        if (field === "model") check(!text.startsWith("-") && !!AGENT_CATALOG[id].chat, "无效的模型名称");
        if (field === "effort") check(supportsEffort(id) && /^[a-zA-Z0-9_-]{1,48}$/.test(text), "无效的推理强度");
        profile[field] = text;
        break;
      }
    }
  }
}

function mutate(settings: AgentSettings, env: PrivateEnvironment, change: AgentMutation, confirmed: boolean) {
  check(change && typeof change === "object");
  if (change.kind === "follow") {
    check(change.field === "permission" || change.field === "surface");
    check(settings.revision === change.revision, "设置已更改，请重新确认要跟随默认值的智能体");
    if (change.field === "permission") {
      permission(settings.permission, confirmed);
      if (settings.permission === "auto") permission(settings.withoutAuto, confirmed);
    }
    for (const id of AGENT_IDS) {
      const profile = settings.profiles[id];
      if (!profile) continue;
      delete profile[change.field];
      if (!Object.keys(profile).length) delete settings.profiles[id];
    }
    return;
  }
  if (change.kind === "defaults") {
    for (const [key, value] of Object.entries(change.patch)) {
      switch (key) {
        case "preferred":
          check(value === "auto" || value === "blank" || isAgentId(value));
          settings.preferred = value;
          break;
        case "codexTerminalIsolation": case "codexSharedServerWarning": case "checkCliUpdates":
          check(typeof value === "boolean");
          settings[key] = value;
          break;
        case "isolatedAutoFullAccess":
          check(typeof value === "boolean");
          if (value) check(confirmed, "完全访问需要单独确认");
          settings.isolatedAutoFullAccess = value;
          break;
        case "surface":
          check(value === "cli" || value === "chat");
          settings.surface = value;
          break;
        case "permission":
          permission(value, confirmed);
          settings.permission = value;
          break;
        case "withoutAuto":
          permission(value, confirmed);
          check(value === "ask" || value === "own" || value === "full-access");
          settings.withoutAuto = value;
          break;
        default: throw new Error("未知的默认设置");
      }
    }
    return;
  }
  const id = change.id;
  check(isAgentId(id) && id !== "mock", "无法配置这个智能体");
  switch (change.kind) {
    case "profile": updateProfile(settings, change, confirmed); break;
    case "environment": {
      const name = checkedText(change.name, 128);
      check(/^[A-Za-z_][A-Za-z_0-9]*$/.test(name) && !Object.hasOwn(Object.prototype, name),
        "环境变量名只能使用字母、数字和下划线，且不能以数字开头");
      check(!/^(?:FLOW_.*|ELECTRON_.*|NODE_OPTIONS|DSH_PERMISSION_MODE|GOOSE_MODE|COPILOT_ALLOW_ALL|COPILOT_ASSISTED_APPROVAL|CLAUDE_CODE_BYPASS_PERMISSIONS)$/i.test(name),
        "此变量由 Flow 管理，请使用智能体权限设置");
      const vars = env[id] ??= {};
      const old = Object.keys(vars).find(key => process.platform === "win32" ? key.toUpperCase() === name.toUpperCase() : key === name);
      if (old) delete vars[old];
      if (change.value !== null) {
        check(typeof change.value === "string" && change.value.length <= 16384 && !change.value.includes("\0"), "环境变量值无效");
        check(Object.keys(vars).length < 64, "单个智能体至多设置 64 个环境变量");
        vars[name] = change.value;
      }
      const profile = settings.profiles[id] ??= {} as AgentProfile;
      if (Object.keys(vars).length) profile.envNames = Object.keys(vars).sort();
      else { delete profile.envNames; delete env[id]; }
      break;
    }
    case "reset": delete settings.profiles[id]; delete env[id]; break;
    default: throw new Error("未知的智能体操作");
  }
  if (!Object.keys(settings.profiles[id] ?? {}).length) delete settings.profiles[id];
}

export class AgentSettingsService {
  cliEnvironment?: (env: NodeJS.ProcessEnv, sessionId: string) => NodeJS.ProcessEnv;
  private current = DEFAULT_AGENTS;
  private environment: PrivateEnvironment = {};
  private inventory: AgentCliHealth[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private probes = new Map<string, Promise<string>>();
  private catalogProbes = new Map<AgentProviderId, Promise<void>>();
  private lastProbe = new Map<AgentProviderId, number>();
  private codexProbe?: { file: string; time: number; pending: Promise<boolean> };
  private lifetime = new AbortController();
  private releases: CliUpdates;

  constructor(private db: DatabaseSync, private notify: () => void, readonly proxySettings?: ProxySettingsService) {
    this.releases = new CliUpdates(proxySettings);
    this.load();
  }

  private load() {
    const row = this.db.prepare("SELECT prefs, environment FROM agent_settings WHERE id = 1").get();
    if (row) {
      this.current = { ...DEFAULT_AGENTS, ...JSON.parse(String(row.prefs)) };
      this.environment = JSON.parse(String(row.environment));
    }
  }

  get settings() { return this.current; }
  get agents() { return this.inventory; }
  getAgent(id: AgentProviderId) {
    const agent = this.inventory.find(a => a.providerId === id);
    check(agent, "未知的智能体");
    return agent;
  }
  getEnv(id: AgentProviderId) { return launchEnv(this.environment[id]); }

  // Resolve cleared overrides only for the outgoing turn. The stored session
  // must keep following CLI defaults when the user changes them later.
  resumeModel(id: AgentProviderId, model?: string, effort?: string) {
    const agent = this.getAgent(id);
    model ??= agent.defaultModel;
    if (model === agent.defaultModel) effort ??= agent.defaultEffort;
    effort ??= agent.models?.find(m => m.id === model)?.defaultEffort;
    return { model, effort };
  }

  async checkUpdates(manual: boolean) {
    await this.queue;
    if (this.lifetime.signal.aborted || (!manual && !this.current.checkCliUpdates)) return { releases: [] };
    const releases = await this.releases.check(this.inventory, manual);
    return { releases: releases.filter(r => {
      const agent = this.getAgent(r.id);
      return agent.enabled !== false && agent.npmPackage === r.packageName && agent.version === r.installed;
    }) };
  }

  private probeProgram(file: string) {
    const allowed = /^(?:HOME|USERPROFILE|SYSTEMROOT|WINDIR|APPDATA|LOCALAPPDATA|PATH|PATHEXT|COMSPEC|PROGRAMFILES|LANG|TEMP|TMP|TMPDIR|XDG_(?:CONFIG|CACHE|DATA)_HOME)$/i;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
    return { file, env, cwd: homedir() };
  }

  // Like Orca, check this switch only on a real terminal launch. An old
  // executable must remain usable even if its help output is inconclusive.
  canIsolateCodex(file: string) {
    if (this.codexProbe?.file !== file || Date.now() - this.codexProbe.time > 300_000) {
      this.codexProbe = {
        file, time: Date.now(), pending: supportsCodexIsolation(this.probeProgram(file), this.lifetime.signal),
      };
    }
    return this.codexProbe.pending;
  }

  async version(id: AgentProviderId, surface: SessionSurfaceMode, binaryPath: string) {
    await this.queue;
    const agent = this.getAgent(id);
    check(id !== "mock" && (surface === "chat" || surface === "cli") && canLaunch(agent, surface),
      "请先安装并启用这个智能体");
    // A pending command edit or a different window may have changed the
    // binding. Only run the exact installed path visible when clicked.
    const file = surface === "chat" && agent.chatBinaryPath || agent.binaryPath;
    check(file && file === binaryPath, "程序路径已更改，请刷新后重试");
    let job = this.probes.get(file);
    if (!job) {
      job = probeVersion(this.probeProgram(file), this.lifetime.signal).finally(() => this.probes.delete(file));
      this.probes.set(file, job);
    }
    return { version: await job };
  }

  private cached<T>(agent: AgentCliHealth, scope: string, ttl = 15 * 60_000) {
    const file = agent.chatBinaryPath ?? agent.binaryPath;
    if (!file) return;
    const row = this.db.prepare(`SELECT metadata FROM agent_catalog
      WHERE provider=? AND scope=? AND executable=? AND updated_at>?`)
      .get(agent.providerId, scope, file, Date.now() - ttl);
    if (row) {
      try { return JSON.parse(String(row.metadata)) as T; } catch { /* Rebuild from the CLI. */ }
    }
  }

  private cache(agent: AgentCliHealth, scope: string, data: AgentModelCatalog | ComposerEntry[]) {
    const file = agent.chatBinaryPath ?? agent.binaryPath;
    if (!file || this.lifetime.signal.aborted) return;
    this.db.prepare(`INSERT OR REPLACE INTO agent_catalog (provider, scope, executable, metadata, updated_at)
      VALUES (?, ?, ?, ?, ?)`).run(agent.providerId, scope, file, JSON.stringify(data), Date.now());
  }

  observeCommands(id: AgentProviderId, scope: string, entries: ComposerEntry[]) {
    if (AGENT_CATALOG[id].acp || id === "gemini") this.cache(this.getAgent(id), scope, entries);
  }

  cachedCommands(id: AgentProviderId, scope: string) {
    const agent = this.getAgent(id);
    if (!AGENT_CATALOG[id].acp && id !== "gemini") return [];
    const local = this.cached<ComposerEntry[]>(agent, scope);
    const entries = local ?? this.cached<ComposerEntry[]>(agent, "commands");
    if (Array.isArray(entries)) return entries.map(e => ({ ...e, source: local ? "工作区 ACP" : "ACP" }));
  }

  async commands(id: AgentProviderId, scope: string) {
    const prior = this.cachedCommands(id, scope);
    if (prior) return prior;
    await this.ensureCatalog(id);
    return this.cachedCommands(id, scope) ?? [];
  }

  async probeModels(id: AgentProviderId, binaryPath: string) {
    await this.queue;
    const agent = this.getAgent(id);
    check(AGENT_CATALOG[id].acp || id === "gemini", "此智能体不支持 ACP 模型探测");
    check(canLaunch(agent, "chat") && binaryPath && (agent.chatBinaryPath ?? agent.binaryPath) === binaryPath,
      "程序路径已更改，请刷新后重试");
    if (!agent.defaultModel || !this.cached(agent, "models") || !this.cached(agent, "commands")) await this.ensureCatalog(id);
    return { found: !!this.getAgent(id).models?.length };
  }

  // Share one short-lived metadata connection across pickers and the first
  // slash. Never start every installed agent during startup or PATH refresh.
  private async ensureCatalog(id: AgentProviderId): Promise<void> {
    const agent = this.getAgent(id);
    const file = agent.chatBinaryPath ?? agent.binaryPath;
    if (!file || !canLaunch(agent, "chat") || this.lifetime.signal.aborted) return;
    const pending = this.catalogProbes.get(id);
    if (pending) return pending;
    const last = this.lastProbe.get(id);
    if (last !== undefined && Date.now() - last < 60_000) return;
    const revision = this.current.revision;
    const program = this.probeProgram(file);
    Object.assign(program.env, { NO_BROWSER: "true", AGY_CLI_DISABLE_AUTO_UPDATE: "true", KIMI_CODE_NO_AUTO_UPDATE: "1" });
    const valid = () => !this.lifetime.signal.aborted && this.current.revision === revision &&
      file === (this.getAgent(id).chatBinaryPath ?? this.getAgent(id).binaryPath);
    const job = (async () => {
      const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(8000)]);
      const result = await probeAcpCatalog(id, program, signal).catch(() => undefined);
      if (!valid() || signal.aborted) return;
      if (result) {
        const { commands, ...catalog } = result;
        if (commands) this.cache(agent, "commands", commands);
        this.observeModels(id, revision, catalog);
        if (catalog.models.length) this.lastProbe.set(id, Date.now());
      }
      if (id === "antigravity" && !result?.models.some(m => m.efforts.length)) {
        const fallback = await readAntigravityModels(program, this.lifetime.signal).catch(() => undefined);
        if (!valid() || !fallback?.models.length) return;
        this.observeModels(id, revision, { ...fallback, defaultModel: result?.defaultModel, defaultEffort: result?.defaultEffort });
        this.lastProbe.set(id, Date.now());
      }
    })().finally(() => {
      this.catalogProbes.delete(id);
    });
    this.catalogProbes.set(id, job);
    return job;
  }

  // Image capability is observed only during real turns.
  observeImageInput(id: AgentProviderId, revision: number, supported: boolean) {
    if (revision !== this.current.revision) return;
    const agent = this.getAgent(id);
    if (agent.supportsImageInput === supported) return;
    this.inventory = this.inventory.map(a => a === agent ? { ...agent, supportsImageInput: supported } : a);
    this.notify();
  }

  observeModels(id: AgentProviderId, revision: number, catalog: AgentModelCatalog) {
    if (revision !== this.current.revision || !catalog.models?.length) return;
    const agent = this.getAgent(id);
    if (id === "antigravity") this.cache(agent, "models", catalog);
    if (JSON.stringify(agent.models) === JSON.stringify(catalog.models) &&
        agent.defaultModel === catalog.defaultModel && agent.defaultEffort === catalog.defaultEffort) return;
    this.inventory = this.inventory.map(a => a === agent ? { ...agent, ...catalog } : a);
    this.notify();
  }

  // Serialize refresh and field-level mutations. Rebuild detection before
  // publishing so a delayed old scan cannot resurrect a disabled command.
  private serialize<T>(operation: () => Promise<T>) {
    const promise = this.queue.then(operation, operation);
    this.queue = promise.catch(() => {});
    return promise;
  }

  refresh() {
    return this.serialize(async () => {
      this.load();
      this.codexProbe = undefined;
      this.lastProbe.clear();
      this.inventory = await detectInstalledAgentClis(this.current, undefined, this.getEnv("codex").CODEX_HOME);
      const agy = this.inventory.find(a => a.providerId === "antigravity");
      const catalog = agy && this.cached<AgentModelCatalog>(agy, "models", 7 * 86400_000);
      if (agy && Array.isArray(catalog?.models)) Object.assign(agy, catalog);
      this.notify();
      return { detected: this.inventory.filter(a => a.installed && a.providerId !== "mock").length };
    });
  }

  update(change: AgentMutation, confirmed = false) {
    return this.serialize(async () => {
      const settings = structuredClone(this.current);
      const env = structuredClone(this.environment);
      mutate(settings, env, change, confirmed === true);
      const scan = change.kind === "reset" || change.kind === "environment" ||
        change.kind === "profile" && ("command" in change.patch || "args" in change.patch);
      const agents = scan
        ? (await detectInstalledAgentClis(settings, undefined, launchEnv(env.codex).CODEX_HOME)).map(a =>
          a.providerId === change.id ? a : this.inventory.find(old => old.providerId === a.providerId) ?? a)
        : this.inventory.map(a => ({ ...a, enabled: settings.profiles[a.providerId]?.enabled !== false }));
      if (change.kind === "defaults" && change.patch.preferred && isAgentId(change.patch.preferred)) {
        const agent = agents.find(a => a.providerId === change.patch.preferred);
        check(agent?.installed && agent.enabled !== false, "请选择已安装且启用的智能体");
      }
      if (change.kind === "profile" && change.patch.surface) {
        const agent = agents.find(a => a.providerId === change.id)!;
        check(agentSurface(settings, agent) === change.patch.surface, "此打开方式尚未安装");
      }
      settings.revision++;
      const write = this.db.prepare(`INSERT INTO agent_settings (id, revision, prefs, environment) VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, prefs=excluded.prefs, environment=excluded.environment
        WHERE agent_settings.revision=?`).run(settings.revision, JSON.stringify(settings), JSON.stringify(env), this.current.revision);
      check(write.changes, "智能体设置已在其他窗口更新，请刷新后重试");
      if (scan || change.kind === "profile" && change.patch.enabled === false) {
        this.db.prepare("DELETE FROM agent_catalog WHERE provider=?").run(change.id);
        this.lastProbe.delete(change.id);
      }
      if (this.current.checkCliUpdates && !settings.checkCliUpdates) this.releases.cancel();
      this.current = settings;
      this.environment = env;
      this.inventory = agents;
      this.notify();
      return { settings, agents };
    });
  }

  assertAvailable(id: AgentProviderId, surface: SessionSurfaceMode, policy: AgentPermission, launch = true) {
    const agent = this.getAgent(id);
    check(agent.enabled !== false, `${agent.displayName} 已停用，请在设置中启用`);
    check(!launch || agent.installed, `没有找到 ${agent.displayName}，请在设置中检查命令并刷新`);
    check(surface === "chat" ? agent.supportsStructuredChat : agent.supportsInteractiveCli,
      `${agent.displayName} 当前不支持${surface === "chat" ? "聊天" : "终端"}模式`);
    check(agentPermissions(id, surface).includes(policy), "当前打开方式不支持此权限，请先切换权限");
    return agent;
  }

  async flush() {
    this.lifetime.abort();
    this.releases.cancel();
    await Promise.allSettled([this.queue, ...this.probes.values(), ...this.catalogProbes.values(), this.codexProbe?.pending]);
  }
}

function launchEnv(variables?: Record<string, string>): Record<string, string> {
  if (process.platform !== "win32") return { ...variables };
  return Object.fromEntries(Object.entries(variables ?? {}).map(([name, value]) => [name.toUpperCase(), value]));
}
