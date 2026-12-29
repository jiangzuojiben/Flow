import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Play } from "lucide-react";
import { testActive, testLimits, type DeliveryContext, type WorktreeRecord } from "@flow/shared";
import { assertSaved, flow } from "../actions";
import { Modal } from "../ui";
import { commandsFor, reason, short, type TestForm } from "./model";
import { refreshTests, useTestFeed } from "./testFeed";
import { Hint } from "./parts";

export interface LaunchPlan {
  form: TestForm;
  trees: WorktreeRecord[];
}
interface Candidate { ctx?: DeliveryContext; error?: string; checked: boolean; retry?: boolean }

export function TestConfirm({ plan: { form, trees }, close, finish }: {
  plan: LaunchPlan; close: () => void; finish: (count: number, errors: string[]) => void;
}) {
  const [rows, setRows] = useState<Record<string, Candidate>>({});
  const [running, setRunning] = useState(false);
  const locked = useRef(false);
  const batch = trees.length > 1;
  const commands = commandsFor(form.commands);
  const selected = trees.filter(w => rows[w.id]?.checked);
  const failed = trees.filter(w => rows[w.id]?.retry);
  const loading = trees.length - Object.keys(rows).length;
  useEffect(() => {
    let next = 0, live = true;
    const inspect = async () => {
      while (live && next < trees.length) {
        const wt = trees[next++];
        let row: Candidate;
        try {
          assertSaved([wt.id]);
          const ctx = await flow().dispatchCommand({ type: "delivery.context", worktreeId: wt.id });
          const test = useTestFeed.getState().items.find(r => r.worktreeId === wt.id);
          const error = ctx.tree.error || ctx.tree.busy || (ctx.tree.operation ? "请先完成 Git 操作" :
            testActive(test?.phase) ? "已有运行中的测试" : undefined);
          const eligible = !error && !ctx.tree.dirty && !wt.isMainCheckout;
          row = { ctx, error, checked: batch ? eligible : !error,
            retry: eligible && test?.branch === wt.branch && test.phase === "failed" };
        } catch (e) { row = { error: reason(e), checked: false }; }
        if (live) setRows(prev => ({ ...prev, [wt.id]: row }));
      }
    };
    void inspect();
    if (batch) void inspect();
    return () => { live = false; };
  }, [trees, batch]);

  const run = async () => {
    if (!selected.length || locked.current || loading) return;
    locked.current = true;
    setRunning(true);
    const errors: string[] = [];
    let index = 0;
    const start = async () => {
      while (index < selected.length) {
        const wt = selected[index++];
        try {
          assertSaved([wt.id]);
          await flow().dispatchCommand({ type: "delivery.start", worktreeId: wt.id, revision: rows[wt.id].ctx!.revision,
            plan: { commands, minutes: form.minutes } });
          void refreshTests();
        } catch (e) { errors.push(wt.branch + " · " + reason(e)); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(testLimits.slots, selected.length) }, start));
    await refreshTests();
    finish(selected.length - errors.length, errors);
  };
  return <Modal title={batch ? "确认批量测试" : "确认运行测试"} width={654} close={() => { if (!locked.current) close(); }}>
    <div className="form-body dv-confirm">
      <p>按当前用户权限执行本地命令。请仅在可信仓库运行，先核对各工作树中的脚本。</p>
      <div className="dv-scroll">
        <pre>{commands.join("\n")}</pre>
        <p>每步超时 {form.minutes} 分钟 · 失败即停{batch ? " · 最多同时运行 " + testLimits.slots + " 棵工作树" : ""}</p>
        {batch && !loading && !!failed.length && <button className="dv-link" disabled={running}
          title="在上次未通过的干净独立工作树中执行上方方案" onClick={() => setRows(current =>
            Object.fromEntries(Object.entries(current).map(([id, r]) => [id, { ...r, checked: !!r.retry }])))}>
          只选上次失败的独立分支 · {failed.length}
        </button>}
        {trees.map(wt => {
          const row = rows[wt.id];
          const item = row?.ctx?.tree;
          return <label className="dv-candidate" key={wt.id}>
            {batch && <input type="checkbox" aria-label={"测试 " + wt.branch} disabled={running || !row || !!row.error}
              checked={!!row?.checked} onChange={e => {
                const checked = e.target.checked;
                setRows(prev => ({ ...prev, [wt.id]: { ...row, checked } }));
              }}/>}
            <span>
              <b>{wt.branch}{item && " · " + short(item.head)}{wt.isMainCheckout && " · 主工作树"}{row?.retry && " · 上次失败"}</b>
              <small>{wt.path}</small>
              {!row && <small>正在核对…</small>}
              {!!item?.dirty && <small className="dv-warn">包含 {item.dirty} 个未提交文件，结果不作为提交通过的证据。</small>}
              {row?.error && <small className="dv-warn">{row.error}</small>}
              {row?.checked && row.ctx?.suggestions.filter(p => p.script && commands.includes(p.command))
                .map(p => <code key={p.command}>{p.command} → {p.script}</code>)}
            </span>
          </label>;
        })}
      </div>
      {!loading && !selected.length && <Hint>没有选中可执行测试的工作树。</Hint>}
      <footer>
        <button className="secondary" data-autofocus disabled={running} onClick={close}>取消</button>
        <button className="primary" disabled={running || !!loading || !selected.length} onClick={() => void run()}>
          {running || loading ? <LoaderCircle className="animate-spin" size={14}/> : <Play size={14}/>}
          {running ? "正在提交…" : loading ? "正在核对…" : batch ? "启动 " + selected.length + " 组测试" : "确认执行"}
        </button>
      </footer>
    </div>
  </Modal>;
}
