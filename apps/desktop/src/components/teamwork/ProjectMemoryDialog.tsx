import { useState } from "react";
import { botsForProject, type GitUploadMode, type ProjectGitDeliveryPolicy, type ProjectRecord } from "@flow/shared";
import { BookOpen, ChevronDown, Download, GitBranch, Plus, SquareTerminal, Trash2 } from "lucide-react";
import { useFlowStore } from "../../store/useFlowStore";
import { flow, notice, show } from "../../workbench/actions";
import { providerNames } from "../../workbench/tabs";
import { Action, Avatar, IconButton, Modal, Popup } from "../../workbench/ui";
import "./projectSpace.css";

function cleanRules(lines: string[]): string[] {
  return [...new Set(lines.map(line => line.trim()).filter(Boolean))];
}

export function ProjectMemoryDialog({ projectId: initialProjectId }: { projectId?: string }) {
  const projects = useFlowStore(s => s.snapshot.projects);
  const selectedProjectId = useFlowStore(s => s.selectedProjectId);

  const defaultId =
    (initialProjectId && projects.some(p => p.id === initialProjectId) ? initialProjectId : undefined) ??
    (selectedProjectId && projects.some(p => p.id === selectedProjectId) ? selectedProjectId : undefined) ??
    projects[0]?.id ??
    "";

  const [projectId, setProjectId] = useState(defaultId);
  const currentProject = projects.find(p => p.id === projectId) ?? projects[0];
  if (!currentProject) {
    const close = () => show(null);
    return <Modal title="项目共享记忆" width={520} close={close}>
      <div className="form-body">
        <p className="modal-sub">请先导入至少一个本地项目。</p>
        <footer><button type="button" className="primary" onClick={close}>关闭</button></footer>
      </div>
    </Modal>;
  }
  return <ProjectMemoryEditor key={currentProject.id} currentProject={currentProject} projects={projects} setProjectId={setProjectId}/>;
}

function ProjectMemoryEditor({ currentProject, projects, setProjectId }: {
  currentProject: ProjectRecord; projects: ProjectRecord[]; setProjectId: (id: string) => void;
}) {
  const projectId = currentProject.id;
  const roleBots = useFlowStore(s => s.snapshot.roleBots);
  const [rules, setRules] = useState(currentProject.memoryRules ?? []);
  const [newRule, setNewRule] = useState("");
  const [bulkMode, setBulkMode] = useState(false);
  const [bulkText, setBulkText] = useState(() => rules.join("\n"));
  const [verify, setVerify] = useState(currentProject.defaultVerifyCommand ?? "");
  const [visualVerify, setVisualVerify] = useState(currentProject.visualVerifyCommand ?? "");
  const [commands, setCommands] = useState(currentProject.worktreeSetup?.commands ?? [""]);
  const [uploadMode, setUploadMode] = useState<GitUploadMode | "">(currentProject.gitDeliveryPolicy?.uploadMode ?? "");
  const [remoteName, setRemoteName] = useState(currentProject.gitDeliveryPolicy?.remoteName ?? "");
  const [branchPrefix, setBranchPrefix] = useState(currentProject.gitDeliveryPolicy?.branchPrefix ?? "");
  const [share, setShare] = useState(currentProject.configSync === "synced");
  const [warning, setWarning] = useState(currentProject.configSync === "conflict"
    ? "项目配置有冲突，同步已暂停。请在项目菜单中重新扫描 .flow 配置并确认。"
    : currentProject.configSync === "error" ? "上次同步失败，请检查配置内容和目录权限后重新开启同步。" : "");
  const [importHint, setImportHint] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const botsWithRules = botsForProject(roleBots, projectId).filter(b => b.memoryRules.length > 0);
  const close = () => { if (!busy) show(null); };

  const activeRules = bulkMode ? cleanRules(bulkText.split(/\r?\n/)) : cleanRules(rules);

  const toggleBulkMode = () => {
    if (bulkMode) {
      setRules(cleanRules(bulkText.split(/\r?\n/)));
      setBulkMode(false);
    } else {
      setBulkText([...rules, newRule].filter(r => r.trim()).join("\n"));
      setNewRule("");
      setBulkMode(true);
    }
  };

  const addSingleRule = () => {
    const trimmed = newRule.trim();
    if (!trimmed) return;
    const next = cleanRules([...rules, ...trimmed.split(/\r?\n/)]);
    setRules(next);
    setBulkText(next.join("\n"));
    setNewRule("");
  };

  const importFromBot = (botId: string) => {
    const bot = botsWithRules.find(b => b.id === botId);
    if (!bot) return;
    const base = bulkMode ? cleanRules(bulkText.split(/\r?\n/)) : cleanRules(rules);
    const merged = cleanRules([...base, ...bot.memoryRules]);
    const added = merged.length - base.length;
    setRules(merged);
    setBulkText(merged.join("\n"));
    setImportHint(
      added > 0
        ? `已从「${bot.name}」导入 ${added} 条新规则（共 ${merged.length} 条）`
        : `「${bot.name}」的 ${bot.memoryRules.length} 条规则已全部包含在当前列表中`
    );
  };

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const pendingNew = !bulkMode ? newRule.split(/\r?\n/) : [];
      const finalRules = cleanRules([...activeRules, ...pendingNew]);
      const setup = commands.map(command => command.trim()).filter(Boolean);
      const gitDeliveryPolicy: ProjectGitDeliveryPolicy | null | undefined = !currentProject.isGitRepo
        ? undefined
        : uploadMode
          ? {
              uploadMode,
              ...(remoteName.trim() ? { remoteName: remoteName.trim() } : {}),
              ...(uploadMode === "branch_pr" && branchPrefix.trim() ? { branchPrefix: branchPrefix.trim() } : {}),
            }
          : null;
      const { warning } = await flow().dispatchCommand({
        type: "project.update",
        projectId: currentProject.id,
        memoryRules: finalRules,
        defaultVerifyCommand: verify.trim() || null,
        visualVerifyCommand: visualVerify.trim() || null,
        worktreeSetup: setup.length ? { commands: setup } : null,
        ...(gitDeliveryPolicy !== undefined ? { gitDeliveryPolicy } : {}),
        shareConfig: share,
      });
      if (warning) {
        setWarning(warning);
        setShare(false);
        return;
      }
      notice(`已保存「${currentProject.name}」项目配置（${finalRules.length} 条记忆规则）`);
      show(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally {
      setBusy(false);
    }
  };

  return <Modal title="项目共享记忆与配置" width={640} close={close}>
    <form className="form-body project-memory-form project-space" onSubmit={e => { e.preventDefault(); void save(); }}>
      {projects.length > 1 ? (
        <label>目标项目
          <select aria-label="目标项目" disabled={busy} value={projectId} onChange={e => setProjectId(e.target.value)}>
            {projects.map(p => (
              <option key={p.id} value={p.id}>
                {p.name}{p.memoryRules?.length ? `（${p.memoryRules.length} 条规则）` : ""}
              </option>
            ))}
          </select>
        </label>
      ) : <strong>{currentProject.name}</strong>}

      <div className="handoff-note project-memory-banner">
        <BookOpen size={15}/>
        <span>
          此项目的规划对话和子单执行会话都会自动注入这些工程规则。
        </span>
      </div>

      <div className="project-memory-toolbar">
        <span className="drawer-field-label">
          共享工程规则 · 共 <strong>{activeRules.length}</strong> 条
        </span>
        <span className="spacer"/>
        {botsWithRules.length > 0 && (
          <Popup
            label="从现有 Bot 一键导入规则"
            align="end"
            width={250}
            className="secondary project-memory-import-btn"
            disabled={busy}
            trigger={<><Download size={13}/><span>从现有 Bot 一键导入规则</span><ChevronDown size={12}/></>}
          >
            <div className="menu-title">选择 Bot（自动去重追加）</div>
            {botsWithRules.map(b => (
              <Action
                key={b.id}
                icon={<Avatar bot={b} size={18}/>}
                hint={`${b.memoryRules.length} 条`}
                onClick={() => importFromBot(b.id)}
              >
                {b.name} · {providerNames[b.providerId]}
              </Action>
            ))}
          </Popup>
        )}
        <button type="button" className="feishu-link-btn" disabled={busy} onClick={toggleBulkMode}>
          {bulkMode ? "切换逐条编辑" : "批量多行编辑"}
        </button>
      </div>

      {importHint && <small className="project-memory-hint">{importHint}</small>}

      {bulkMode ? (
        <label>规则列表（每行一条，保存时自动去除空行与重复项）
          <textarea
            data-autofocus
            aria-label="项目共享记忆批量编辑"
            rows={5}
            disabled={busy}
            value={bulkText}
            placeholder={"例如：\n禁止未经授权执行 git push\n所有金额字段统一使用整数分存储\nUI 组件样式统一写入对应模块 CSS"}
            onChange={e => setBulkText(e.target.value)}
          />
        </label>
      ) : (
        <div className="project-memory-list-wrap">
          {rules.length > 0 ? (
            <div className="project-memory-list">
              {rules.map((rule, idx) => (
                <div key={idx} className="project-memory-item">
                  <span className="project-memory-index">{idx + 1}</span>
                  <input
                    aria-label={`项目规则 ${idx + 1}`}
                    value={rule}
                    disabled={busy}
                    placeholder="输入工程规则…"
                    onChange={e => {
                      const next = rules.slice();
                      next[idx] = e.target.value;
                      setRules(next);
                    }}
                  />
                  <IconButton
                    label={`删除规则 ${idx + 1}`}
                    disabled={busy}
                    onClick={() => setRules(rules.filter((_, i) => i !== idx))}
                  >
                    <Trash2 size={13}/>
                  </IconButton>
                </div>
              ))}
            </div>
          ) : (
            <p className="project-memory-empty">
              当前项目暂无共享记忆规则。可在下方逐条添加，或点击上方「从现有 Bot 一键导入规则」快速复用。
            </p>
          )}
          <div className="drawer-check-add">
            <input
              data-autofocus
              aria-label="新增项目共享记忆规则"
              value={newRule}
              disabled={busy}
              placeholder="输入一条工程约束或记忆规则，按 Enter 添加…"
              onChange={e => setNewRule(e.target.value)}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  addSingleRule();
                }
              }}
            />
            <button type="button" className="secondary" disabled={busy || !newRule.trim()} onClick={addSingleRule}>
              <Plus size={13}/>添加
            </button>
          </div>
        </div>
      )}

      <section className="project-contract">
        <h3><SquareTerminal size={15}/>项目命令</h3>
        <label>默认验收命令
          <textarea aria-label="默认验收命令" rows={1} spellCheck={false} disabled={busy}
            placeholder="例如 npm test" value={verify} onChange={e => setVerify(e.target.value)}/>
        </label>
        <label>视觉采集命令（可选）
          <textarea aria-label="视觉采集命令" rows={1} spellCheck={false} disabled={busy}
            placeholder="例如 node scripts/visual-capture.mjs" value={visualVerify} onChange={e => setVisualVerify(e.target.value)}/>
        </label>
        <div className="project-space-row">
          <span>Worktree 初始化命令</span>
          <button type="button" className="secondary" disabled={busy} onClick={() => setCommands([...commands, ""])}>
            <Plus size={13}/>添加命令
          </button>
        </div>
        <p className="project-space-note">新建正式单隔离工作区时按顺序执行，忽略空项。</p>
        {commands.map((command, index) => (
          <div className="project-memory-item" key={index}>
            <span className="project-memory-index">{index + 1}</span>
            <textarea aria-label={`初始化命令 ${index + 1}`} rows={1} spellCheck={false} disabled={busy}
              placeholder="例如 npm ci" value={command}
              onChange={e => setCommands(commands.with(index, e.target.value))}/>
            <IconButton label={`删除初始化命令 ${index + 1}`} disabled={busy}
              onClick={() => setCommands(commands.filter((_, i) => i !== index))}><Trash2 size={13}/></IconButton>
          </div>
        ))}
      </section>

      {currentProject.isGitRepo && (
        <section className="project-contract">
          <h3><GitBranch size={15}/>Git 交付规范</h3>
          <label>单子与母单默认上传方式
            <select aria-label="单子与母单默认上传方式" disabled={busy} value={uploadMode}
              onChange={e => setUploadMode(e.target.value as GitUploadMode | "")}>
              <option value="">未单独指定（默认独立分支 + PR 交付）</option>
              <option value="branch_pr">独立分支 + PR 交付（拦截直推 {currentProject.defaultBranch}）</option>
              <option value="direct_main">直推主分支（允许直接推送至 {currentProject.defaultBranch}）</option>
            </select>
          </label>
          {uploadMode && (
            <div className="form-pair">
              <label>默认远端（可选）
                <input aria-label="默认远端" disabled={busy} value={remoteName} placeholder="默认 origin"
                  onChange={e => setRemoteName(e.target.value)}/>
              </label>
              {uploadMode === "branch_pr" && (
                <label>特性分支前缀（可选）
                  <input aria-label="特性分支前缀" disabled={busy} value={branchPrefix} placeholder="例如 feat/"
                    onChange={e => setBranchPrefix(e.target.value)}/>
                </label>
              )}
            </div>
          )}
          <p className="project-space-note">保存在本机项目设置中，单子与母单结单后「上传 Git」时自动套用。</p>
        </section>
      )}

      <div className="project-sharing">
        <label className="project-space-check">
          <input type="checkbox" role="switch" checked={share} disabled={busy} onChange={e => setShare(e.target.checked)}/>
          同步项目配置到 .flow/project.json
        </label>
        <p className="project-space-note">{share
          ? "保存时会将记忆和命令写入仓库目录。请勿填写密钥、凭据或本机路径。"
          : "仅保存在本机。关闭同步会保留仓库中已有的配置文件。"}</p>
      </div>
      <div className="project-space-actions">
        {warning && <p className="project-space-warning" role="alert">{warning}</p>}
        {error && <span className="error-text" role="alert">{error}</span>}
        <footer>
          {activeRules.length > 0 && (
            <button type="button" className="feishu-filter-reset" disabled={busy}
              onClick={() => { setRules([]); setBulkText(""); setNewRule(""); setImportHint(""); }}>
              清空规则
            </button>
          )}
          <span className="spacer"/>
          <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "保存中…" : "保存项目配置"}
          </button>
        </footer>
      </div>
    </form>
  </Modal>;
}
