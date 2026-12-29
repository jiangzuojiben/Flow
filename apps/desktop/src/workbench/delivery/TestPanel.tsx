import { useEffect, useState } from "react";
import { Check, ClipboardCopy, ListPlus, Play, RotateCcw, Square, UsersRound } from "lucide-react";
import { currentTest, onlyWhitespaceCheck, testActive, testLimits, testPhaseNames, type DeliveryContext,
  type TestRecord, type WorktreeRecord } from "@flow/shared";
import { copyText } from "../actions";
import { commandsFor, duration, planError, short, timeOf, type TestForm } from "./model";
import { Hero, Hint, State } from "./parts";

interface Props {
  ctx: DeliveryContext;
  records: TestRecord[];
  peers: WorktreeRecord[];
  open: (form: TestForm, batch: boolean) => void;
  cancel: (run: TestRecord) => void;
  analyze: (run: TestRecord) => void;
  busy: boolean;
}

const plans = new Map<string, TestForm>();
function formFor(run: TestRecord): TestForm {
  return { commands: run.steps.map(s => s.command).join("\n"), minutes: run.minutes };
}
function Plan({ ctx, form, change }: {
  ctx: DeliveryContext; form: TestForm; change: (v: TestForm) => void;
}) {
  const commands = commandsFor(form.commands);
  const presets = ctx.suggestions;
  return <div className="dv-plan">
    <div className="dv-row">
      <b>测试步骤</b>
      <span className="dv-mute">每行一条，失败即停止</span>
      <span className="spacer"/>
      <label>单步超时 <input aria-label="单步超时（分钟）" type="number" min={1} max={testLimits.minutes}
        value={form.minutes || ""} onChange={e => change({ ...form, minutes: Number(e.target.value) })}/> 分钟</label>
    </div>
    <textarea aria-label="测试命令" rows={Math.min(7, Math.max(3, commands.length + 1))} value={form.commands} spellCheck={false}
      onChange={e => change({ ...form, commands: e.target.value })} placeholder="每行输入一条本地命令"/>
    <div className="dv-presets" aria-label="项目可用命令">
      {presets.map(p => {
        const selected = commands.includes(p.command);
        return <button key={p.command} className="dv-preset" title={p.script || "检查当前提交的空白错误"}
          aria-pressed={selected} onClick={() => change({ ...form, commands:
            (selected ? commands.filter(c => c !== p.command) : [...commands, p.command]).join("\n") })}>
          {selected ? <Check size={13}/> : <ListPlus size={13}/>}{p.command}
        </button>;
      })}
    </div>
    {onlyWhitespaceCheck(commands) && <Hint>当前方案只检查提交中的 Git 空白错误。添加项目测试命令后可用于合并验收。</Hint>}
    <small>按当前用户权限在工作树中执行。确认前可以核对脚本。测试可能写入文件或访问网络。</small>
  </div>;
}

function RunOutput({ run, ctx, busy, open, cancel, analyze }: Omit<Props, "peers" | "records"> & { run: TestRecord }) {
  const active = testActive(run.phase);
  const failed = run.steps.some(s => s.phase === "failed");
  const matching = currentTest(ctx.tree, run);
  return <div className="dv-output">
    <div className="dv-row dv-wrap">
      <State state={run.phase}>{testPhaseNames[run.phase]} · {run.passed} / {run.total}</State>
      <code title={run.head}>{short(run.head)}</code>
      <span className="dv-mute">{timeOf(run.createdAt)} · {duration(run.createdAt, run.endedAt)}</span>
      <span className="spacer"/>
      {active ? <button className="secondary" disabled={busy || run.phase === "stopping"}
        onClick={() => cancel(run)}><Square size={13}/>{run.phase === "queued" ? "取消排队" : "停止测试"}</button> :
        <>
          {failed && <button className="secondary" onClick={() => analyze(run)}><UsersRound size={14}/>分析失败</button>}
          <button className="secondary" onClick={() => open(formFor(run), false)} disabled={busy || !!ctx.tree.busy || !!ctx.tree.operation || !!ctx.tree.error}>
            <RotateCcw size={13}/>在当前版本重跑</button>
        </>}
    </div>
    {(run.reason || !active && !matching) && <Hint>{run.reason || "旧记录与当前工作树不一致，请重新测试。"}</Hint>}
    {run.whitespaceOnly && <Hint>本次仅检查 Git 空白错误，尚未运行项目测试。</Hint>}
    <div className="dv-steps">
      {run.steps.map((s, i) => {
        const output = [s.stdout, s.stderr].filter(Boolean).join("\n").trim();
        return <details key={i} open={s.phase === "running" || s.phase === "failed"}>
          <summary>
            <span className="dv-index">{i + 1}</span><code>{s.command}</code>
            <State state={s.phase}>{testPhaseNames[s.phase]}</State>
            <span className="dv-mute">{duration(s.startedAt, s.endedAt)}</span>
          </summary>
          <div className="dv-log">
            <div className="dv-row">
              {s.exitCode != null ? "退出码 " + s.exitCode : testPhaseNames[s.phase]}
              <span className="spacer"/>
              {output && <button className="dv-link" onClick={() => copyText(output)}><ClipboardCopy size={13}/>复制输出</button>}
            </div>
            <pre>{output || (s.phase === "running" ? "正在等待命令输出…" : "暂无输出")}</pre>
          </div>
        </details>;
      })}
    </div>
    <small>只在本机保存最近 {testLimits.retained} 次运行。每步标准输出和错误分别保留末尾 10,000 个字符。复制前请检查敏感信息。</small>
  </div>;
}

export function TestPanel(props: Props) {
  const { ctx, records, peers, busy, open } = props;
  const latest = records[0], active = testActive(latest?.phase);
  const id = ctx.tree.worktreeId;
  const [form, set] = useState<TestForm>(() => plans.get(id) ?? (latest ? formFor(latest) :
    { commands: ctx.suggestions.filter(p => p.selected).map(p => p.command).join("\n"), minutes: 15 }));
  const [editing, edit] = useState(!latest);
  const [selected, choose] = useState<string>();
  const run = records.find(r => r.id === selected) ?? latest;
  useEffect(() => { if (latest) { choose(undefined); edit(false); } }, [latest?.id]);
  const change = (value: TestForm) => {
    if (plans.size > 80) plans.delete(plans.keys().next().value!);
    plans.set(id, value); set(value);
  };
  const block = ctx.tree.error || ctx.tree.busy || (ctx.tree.operation && "请先完成 Git 操作");
  const problem = planError(form);
  return <>
    <Hero title="自动化测试" hint={ctx.tree.branch + " · " + short(ctx.tree.head) + " · " + (ctx.tree.dirty ? "包含本地改动" : "已提交版本")}>
      {latest && !active && <button className="secondary" onClick={() => edit(!editing)}>{editing ? "收起方案" : "编辑方案"}</button>}
      {peers.length > 1 && <button className="secondary" disabled={busy || !!problem}
        onClick={() => open(form, true)}>批量测试</button>}
      {editing && !active && <button className="primary" disabled={busy || !!problem || !!block}
        onClick={() => open(form, false)}><Play size={14}/>运行测试</button>}
    </Hero>
    {block && !active && <Hint>{block}</Hint>}
    {editing && !active && <Plan {...{ ctx, form, change }}/>}
    {editing && problem && !active && <Hint>{problem}</Hint>}
    {ctx.tree.dirty > 0 && !active && <Hint>当前有 {ctx.tree.dirty} 个未提交文件。可以先运行，提交后需要重新验证。</Hint>}
    {run && <>
      <div className="dv-label dv-row"><b>运行记录</b><span className="spacer"/>
        {records.length > 1 && <select aria-label="历史测试记录" value={run.id} onChange={e => choose(e.target.value)}>
          {records.map((r, i) => <option key={r.id} value={r.id}>{i === 0 ? "最新 · " : ""}{timeOf(r.createdAt)} · {short(r.head)} · {testPhaseNames[r.phase]}</option>)}
        </select>}
      </div>
      <RunOutput key={run.id} {...props} run={run} busy={busy || !!active && run !== latest}/>
    </>}
  </>;
}
