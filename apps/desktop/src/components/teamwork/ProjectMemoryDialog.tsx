import { useEffect, useState } from "react";
import { BookOpen, ChevronDown, Download, Plus, Trash2 } from "lucide-react";
import { useFlowStore } from "../../store/useFlowStore";
import { flow, notice, show } from "../../workbench/actions";
import { providerNames } from "../../workbench/tabs";
import { Action, Avatar, IconButton, Modal, Popup } from "../../workbench/ui";

function cleanRules(lines: string[]): string[] {
  return [...new Set(lines.map(line => line.trim()).filter(Boolean))];
}

export function ProjectMemoryDialog({ projectId: initialProjectId }: { projectId?: string }) {
  const projects = useFlowStore(s => s.snapshot.projects);
  const selectedProjectId = useFlowStore(s => s.selectedProjectId);
  const roleBots = useFlowStore(s => s.snapshot.roleBots);

  const defaultId =
    (initialProjectId && projects.some(p => p.id === initialProjectId) ? initialProjectId : undefined) ??
    (selectedProjectId && projects.some(p => p.id === selectedProjectId) ? selectedProjectId : undefined) ??
    projects[0]?.id ??
    "";

  const [projectId, setProjectId] = useState(defaultId);
  const currentProject = projects.find(p => p.id === projectId);
  const [rules, setRules] = useState<string[]>(() => currentProject?.memoryRules ?? []);
  const [newRule, setNewRule] = useState("");
  const [bulkMode, setBulkMode] = useState(false);
  const [bulkText, setBulkText] = useState(() => (currentProject?.memoryRules ?? []).join("\n"));
  const [importHint, setImportHint] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const next = projects.find(p => p.id === projectId)?.memoryRules ?? [];
    setRules(next);
    setBulkText(next.join("\n"));
    setNewRule("");
    setImportHint("");
    setError("");
  }, [projectId]);

  const botsWithRules = roleBots.filter(b => b.memoryRules.length > 0);
  const close = () => { if (!busy) show(null); };

  const activeRules = bulkMode ? cleanRules(bulkText.split(/\r?\n/)) : cleanRules(rules);

  const toggleBulkMode = () => {
    if (bulkMode) {
      setRules(cleanRules(bulkText.split(/\r?\n/)));
      setBulkMode(false);
    } else {
      setBulkText(rules.filter(r => r.trim()).join("\n"));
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
    const bot = roleBots.find(b => b.id === botId);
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
    if (!currentProject || busy) return;
    setBusy(true);
    setError("");
    try {
      const pendingNew = !bulkMode && newRule.trim() ? [newRule.trim()] : [];
      const finalRules = cleanRules([...activeRules, ...pendingNew]);
      await flow().dispatchCommand({
        type: "project.update",
        projectId: currentProject.id,
        memoryRules: finalRules,
      });
      notice(
        finalRules.length
          ? `已保存「${currentProject.name}」项目共享记忆（${finalRules.length} 条）`
          : `已清空「${currentProject.name}」项目共享记忆`
      );
      show(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally {
      setBusy(false);
    }
  };

  if (!projects.length) {
    return <Modal title="项目共享记忆" width={520} close={close}>
      <div className="form-body">
        <p className="modal-sub">请先导入至少一个本地项目。</p>
        <footer><button type="button" className="primary" onClick={close}>关闭</button></footer>
      </div>
    </Modal>;
  }

  return <Modal title="项目共享记忆" width={620} close={close}>
    <form className="form-body project-memory-form" onSubmit={e => { e.preventDefault(); void save(); }}>
      {projects.length > 1 && (
        <label>目标项目
          <select aria-label="目标项目" disabled={busy} value={projectId} onChange={e => setProjectId(e.target.value)}>
            {projects.map(p => (
              <option key={p.id} value={p.id}>
                {p.name}{p.memoryRules?.length ? `（${p.memoryRules.length} 条规则）` : ""}
              </option>
            ))}
          </select>
        </label>
      )}

      <div className="handoff-note project-memory-banner">
        <BookOpen size={15}/>
        <span>
          此项目下的所有规划对话与子单执行会话（无论使用 Codex、Antigravity 还是任意 Bot）均会自动注入这些工程规则。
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
            rows={9}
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

      {error && <span className="error-text" role="alert">{error}</span>}
      <footer>
        {activeRules.length > 0 && (
          <button
            type="button"
            className="feishu-filter-reset"
            disabled={busy}
            onClick={() => { setRules([]); setBulkText(""); setImportHint(""); }}
          >
            清空全部
          </button>
        )}
        <span className="spacer"/>
        <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "保存中…" : "保存共享记忆"}
        </button>
      </footer>
    </form>
  </Modal>;
}
