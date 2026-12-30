import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Globe,
  KeyRound,
  Monitor,
  RotateCcw,
  Save,
  ShieldCheck,
  Unplug,
} from "lucide-react";
import {
  DEFAULT_NETWORK_PROXY,
  LOOPBACK_NO_PROXY,
  mergeLoopbackNoProxy,
  type NetworkProxySettings,
  type NetworkProxySummary,
  type ProxyMode,
  type ProxyTestResult,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { flow, notice } from "../actions";
import { ToggleRow } from "./AgentsPage";
import "./proxyPage.css";

const MODE_OPTIONS: ReadonlyArray<{
  mode: ProxyMode;
  label: string;
  description: string;
  icon: typeof Monitor;
}> = [
  {
    mode: "system",
    label: "跟随系统",
    description: "沿用操作系统与当前进程环境中的代理配置。",
    icon: Monitor,
  },
  {
    mode: "manual",
    label: "手动代理",
    description: "统一通过下方配置的代理服务器访问外网（支持 HTTP / HTTPS / SOCKS5）。",
    icon: Globe,
  },
  {
    mode: "direct",
    label: "直连",
    description: "忽略系统及环境中的代理变量，强制直接连接网络。",
    icon: Unplug,
  },
];

const LOOPBACK_SET = new Set<string>(LOOPBACK_NO_PROXY.map(host => host.toLowerCase()));

function stripLoopbackTokens(noProxy: string): string {
  return noProxy
    .split(/[\s,;]+/)
    .map(token => token.trim())
    .filter(token => token && !LOOPBACK_SET.has(token.toLowerCase()))
    .join(", ");
}

function toSettings(summary?: NetworkProxySummary): NetworkProxySettings {
  if (!summary) return { ...DEFAULT_NETWORK_PROXY };
  return {
    mode: summary.mode,
    httpProxy: summary.httpProxy,
    httpsProxy: summary.httpsProxy,
    allProxy: summary.allProxy,
    noProxy: mergeLoopbackNoProxy(summary.noProxy),
    applyToAgents: summary.applyToAgents,
    applyToTerminals: summary.applyToTerminals,
    applyToServerRequests: summary.applyToServerRequests,
    applyToBrowser: summary.applyToBrowser,
  };
}

function hasDivergentProtocols(settings: NetworkProxySettings): boolean {
  const { httpProxy, httpsProxy, allProxy } = settings;
  if (!httpProxy && !httpsProxy && !allProxy) return false;
  if (httpProxy && httpProxy === httpsProxy && !allProxy) return false;
  if (allProxy && !httpProxy && !httpsProxy) return false;
  return true;
}

function readUnifiedUrl(settings: NetworkProxySettings): string {
  if (settings.httpProxy && settings.httpProxy === settings.httpsProxy && !settings.allProxy) {
    return settings.httpProxy;
  }
  if (settings.allProxy && !settings.httpProxy && !settings.httpsProxy) {
    return settings.allProxy;
  }
  return settings.httpsProxy || settings.httpProxy || settings.allProxy;
}

function applyUnifiedUrl(settings: NetworkProxySettings, rawUrl: string): NetworkProxySettings {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ...settings, httpProxy: "", httpsProxy: "", allProxy: "" };
  }
  if (/^socks5h?:\/\//i.test(trimmed)) {
    return { ...settings, httpProxy: "", httpsProxy: "", allProxy: rawUrl };
  }
  return { ...settings, httpProxy: rawUrl, httpsProxy: rawUrl, allProxy: "" };
}

function settingsEqual(a: NetworkProxySettings, b: NetworkProxySettings): boolean {
  return a.mode === b.mode
    && a.httpProxy.trim() === b.httpProxy.trim()
    && a.httpsProxy.trim() === b.httpsProxy.trim()
    && a.allProxy.trim() === b.allProxy.trim()
    && mergeLoopbackNoProxy(a.noProxy) === mergeLoopbackNoProxy(b.noProxy)
    && a.applyToAgents === b.applyToAgents
    && a.applyToTerminals === b.applyToTerminals
    && a.applyToServerRequests === b.applyToServerRequests
    && a.applyToBrowser === b.applyToBrowser;
}

function modeLabel(mode: ProxyMode): string {
  return mode === "manual" ? "手动代理" : mode === "direct" ? "直连" : "跟随系统";
}

export function ProxyPage() {
  const snapshotProxy = useFlowStore(s => s.snapshot.networkProxy);
  const [serverSummary, setServerSummary] = useState<NetworkProxySummary | undefined>(snapshotProxy);
  const saved = useMemo(() => toSettings(serverSummary), [serverSummary]);
  const [draft, setDraft] = useState<NetworkProxySettings>(() => toSettings(snapshotProxy));
  const [customNoProxy, setCustomNoProxy] = useState<string>(() => stripLoopbackTokens(toSettings(snapshotProxy).noProxy));
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(() => hasDivergentProtocols(toSettings(snapshotProxy)));
  const [testTarget, setTestTarget] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ProxyTestResult | null>(null);
  const dirtyRef = useRef(false);

  const dirty = !settingsEqual(draft, saved);
  dirtyRef.current = dirty;

  const hydrateFromServer = (summary: NetworkProxySummary, force = false) => {
    setServerSummary(summary);
    if (force || !dirtyRef.current) {
      const next = toSettings(summary);
      setDraft(next);
      setCustomNoProxy(stripLoopbackTokens(next.noProxy));
      if (hasDivergentProtocols(next)) setAdvancedOpen(true);
    }
  };

  useEffect(() => {
    if (snapshotProxy) hydrateFromServer(snapshotProxy, false);
  }, [snapshotProxy]);

  useEffect(() => {
    let active = true;
    void flow()
      .dispatchCommand({ type: "network.proxy.get" })
      .then(result => {
        if (active && result?.proxy) hydrateFromServer(result.proxy, false);
      })
      .catch(() => {
        // Fallback to snapshot or defaults when backend is still connecting.
      });
    return () => { active = false; };
  }, []);

  const updateDraft = (patch: Partial<NetworkProxySettings>) => {
    setError(null);
    setDraft(prev => ({ ...prev, ...patch }));
  };

  const handleCustomNoProxyChange = (value: string) => {
    setCustomNoProxy(value);
    updateDraft({ noProxy: mergeLoopbackNoProxy(value) });
  };

  const handleUnifiedChange = (value: string) => {
    setError(null);
    setDraft(prev => applyUnifiedUrl(prev, value));
  };

  const handleReset = () => {
    setError(null);
    setTestResult(null);
    setDraft(saved);
    setCustomNoProxy(stripLoopbackTokens(saved.noProxy));
    setAdvancedOpen(hasDivergentProtocols(saved));
  };

  const buildPayload = (): NetworkProxySettings => ({
    ...draft,
    httpProxy: draft.httpProxy.trim(),
    httpsProxy: draft.httpsProxy.trim(),
    allProxy: draft.allProxy.trim(),
    noProxy: mergeLoopbackNoProxy(customNoProxy),
  });

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const payload = buildPayload();
      const { proxy } = await flow().dispatchCommand({
        type: "network.proxy.update",
        settings: payload,
      });
      hydrateFromServer(proxy, true);
      await window.flowDesktop?.applyProxy?.(proxy).catch(() => {});
      notice("网络代理设置已保存");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setError(null);
    setTestResult(null);
    try {
      const result = await flow().dispatchCommand({
        type: "network.proxy.test",
        settings: buildPayload(),
        ...(testTarget.trim() ? { targetUrl: testTarget.trim() } : {}),
      });
      setTestResult(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const activeModeMeta = MODE_OPTIONS.find(option => option.mode === draft.mode) ?? MODE_OPTIONS[0];
  const unifiedUrl = readUnifiedUrl(draft);

  return <div className="proxy-page">
    <section className="pref-section">
      <h2>代理模式</h2>
      <p>统一管理智能体、内置终端、应用更新与内置预览的网络路由策略。</p>
      <div className="pref-card">
        <div className="pref-row proxy-mode-row">
          <div>
            <h3>连接方式</h3>
            <p>{activeModeMeta.description}</p>
          </div>
          <div className="proxy-modes" role="radiogroup" aria-label="代理模式">
            {MODE_OPTIONS.map(({ mode, label, icon: Icon }) => <label key={mode}>
              <input
                type="radio"
                name="proxy-mode"
                value={mode}
                checked={draft.mode === mode}
                onChange={() => updateDraft({ mode })}
              />
              <Icon size={14}/>
              <span>{label}</span>
            </label>)}
          </div>
        </div>

        {draft.mode === "manual" && <>
          <div className="pref-row proxy-field-row">
            <div>
              <h3>统一代理地址</h3>
              <p>支持 <code>http://</code>、<code>https://</code>、<code>socks5://</code>、<code>socks5h://</code>，例如 <code>http://127.0.0.1:7890</code>。</p>
            </div>
            <div className="proxy-input-wrap">
              <input
                type="text"
                className="proxy-input"
                aria-label="统一代理地址"
                placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:7891"
                value={unifiedUrl}
                onChange={e => handleUnifiedChange(e.target.value)}
              />
              {serverSummary?.hasCredentials && <span className="proxy-cred-note">
                <KeyRound size={12}/>已保存认证凭据（显示为 ***，保持原样将保留现有密码）
              </span>}
            </div>
          </div>

          <div className="proxy-advanced">
            <button
              type="button"
              className="proxy-advanced-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen(open => !open)}
            >
              {advancedOpen ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}
              <span>分协议高级设置（HTTP / HTTPS / ALL_PROXY）</span>
            </button>
            {advancedOpen && <div className="proxy-advanced-grid">
              <label className="proxy-protocol-field">
                <span>HTTP 代理 <small>HTTP_PROXY</small></span>
                <input
                  type="text"
                  className="proxy-input"
                  aria-label="HTTP 代理"
                  placeholder="http://127.0.0.1:7890"
                  value={draft.httpProxy}
                  onChange={e => updateDraft({ httpProxy: e.target.value })}
                />
              </label>
              <label className="proxy-protocol-field">
                <span>HTTPS 代理 <small>HTTPS_PROXY</small></span>
                <input
                  type="text"
                  className="proxy-input"
                  aria-label="HTTPS 代理"
                  placeholder="http://127.0.0.1:7890"
                  value={draft.httpsProxy}
                  onChange={e => updateDraft({ httpsProxy: e.target.value })}
                />
              </label>
              <label className="proxy-protocol-field">
                <span>全协议代理 <small>ALL_PROXY</small></span>
                <input
                  type="text"
                  className="proxy-input"
                  aria-label="全协议代理"
                  placeholder="socks5://127.0.0.1:7891"
                  value={draft.allProxy}
                  onChange={e => updateDraft({ allProxy: e.target.value })}
                />
              </label>
            </div>}
          </div>

          <div className="pref-row proxy-noproxy-row">
            <div>
              <h3>绕过列表（NO_PROXY）</h3>
              <p>多个域名、IP 或网段用逗号或空格分隔，例如 <code>*.corp.local, 10.0.0.0/8</code>。</p>
            </div>
            <div className="proxy-input-wrap">
              <input
                type="text"
                className="proxy-input"
                aria-label="NO_PROXY 绕过列表"
                placeholder="*.corp.local, 10.0.0.0/8, registry.npmmirror.com"
                value={customNoProxy}
                onChange={e => handleCustomNoProxyChange(e.target.value)}
              />
              <div className="proxy-loopback-guard" role="note">
                <ShieldCheck size={13}/>
                <span>回环保护已自动锁定：</span>
                {LOOPBACK_NO_PROXY.map(host => <code key={host}>{host}</code>)}
                <span className="proxy-loopback-desc">始终直连，确保本机 Flow 服务与本地通信不受代理干扰。</span>
              </div>
            </div>
          </div>
        </>}
      </div>
    </section>

    <section className="pref-section">
      <h2>生效范围</h2>
      <p>按需控制全局网络代理覆盖的模块。关闭某项后，该模块将恢复跟随系统环境。</p>
      <div className="pref-card">
        <ToggleRow
          title="智能体进程"
          description="注入到所有聊天（ACP / 原生）与交互式智能体 CLI。单个智能体的独立环境变量优先级更高。"
          value={draft.applyToAgents}
          onChange={applyToAgents => updateDraft({ applyToAgents })}
        />
        <ToggleRow
          title="内置终端"
          description="在新建普通内置终端时注入代理环境变量（已运行的终端需重开后生效）。"
          value={draft.applyToTerminals}
          onChange={applyToTerminals => updateDraft({ applyToTerminals })}
        />
        <ToggleRow
          title="应用更新与额度查询"
          description="用于 Flow 桌面更新检查、各账户额度/余额查询以及智能体 CLI npm 版本检查。"
          value={draft.applyToServerRequests}
          onChange={applyToServerRequests => updateDraft({ applyToServerRequests })}
        />
        <ToggleRow
          title="内置浏览器预览"
          description="同步应用到所有已打开及新建的内置预览标签页（本地开发端口始终直连）。"
          value={draft.applyToBrowser}
          onChange={applyToBrowser => updateDraft({ applyToBrowser })}
        />
      </div>
    </section>

    <section className="pref-section">
      <h2>连通性测试与保存</h2>
      <p>支持直接对当前表单中的草稿配置发起 8 秒超时连通性探测，验证通过后再保存。</p>
      <div className="pref-card proxy-actions-card">
        <div className="pref-row proxy-test-row">
          <div>
            <h3>探测地址（可选）</h3>
            <p>留空默认探测 <code>https://registry.npmjs.org/-/ping</code>。</p>
          </div>
          <input
            type="text"
            className="proxy-input proxy-target-input"
            aria-label="探测地址"
            placeholder="https://registry.npmjs.org/-/ping"
            value={testTarget}
            onChange={e => setTestTarget(e.target.value)}
          />
        </div>

        <div className="pref-row proxy-toolbar">
          <div className="proxy-toolbar-meta">
            {dirty
              ? <span className="proxy-unsaved">有未保存的更改</span>
              : serverSummary?.updatedAt
                ? <span className="proxy-saved-at">上次保存：{new Date(serverSummary.updatedAt).toLocaleString("zh-CN")}</span>
                : <span className="proxy-saved-at">当前配置已生效</span>}
          </div>
          <div className="proxy-toolbar-buttons">
            {dirty && <button type="button" className="subtle-action" disabled={saving || testing} onClick={handleReset}>
              <RotateCcw size={13}/>还原
            </button>}
            <button type="button" className="secondary" disabled={testing || saving} onClick={() => void handleTest()}>
              <Activity size={13} className={testing ? "animate-pulse" : ""}/>
              {testing ? "正在测试…" : "测试连接"}
            </button>
            <button type="button" className="primary" disabled={!dirty || saving} onClick={() => void handleSave()}>
              <Save size={13}/>
              {saving ? "保存中…" : "保存设置"}
            </button>
          </div>
        </div>

        {error && <div className="proxy-feedback is-error" role="alert">
          <AlertCircle size={15}/>
          <div>
            <strong>操作失败</strong>
            <p>{error}</p>
          </div>
        </div>}

        {testResult && <div className={`proxy-feedback ${testResult.ok ? "is-ok" : "is-error"}`} role="status">
          {testResult.ok ? <CheckCircle2 size={15}/> : <AlertCircle size={15}/>}
          <div className="proxy-feedback-body">
            <div className="proxy-feedback-head">
              <strong>{testResult.ok ? "连通性测试通过" : "连通性测试失败"}</strong>
              <span className="proxy-pill">{modeLabel(testResult.mode)}</span>
              {testResult.statusCode !== undefined && <span className="proxy-pill">HTTP {testResult.statusCode}</span>}
              <span className="proxy-pill">{testResult.latencyMs} ms</span>
            </div>
            <p>
              目标：{testResult.targetUrl} · 路径：{testResult.proxyUsed ? testResult.proxyUsed : "直连 / 绕过代理"}
            </p>
            {testResult.error && <p className="proxy-feedback-error">{testResult.error}</p>}
          </div>
        </div>}
      </div>
    </section>
  </div>;
}
