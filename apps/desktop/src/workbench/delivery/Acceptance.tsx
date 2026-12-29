import { useState } from "react";
import { ClipboardCopy, GitMerge, RotateCcw, UsersRound } from "lucide-react";
import { acceptance, checkPhaseNames, checkSummary, mergeMethods, type CiCheck, type CiSummary, type MergeMethod } from "@flow/shared";
import { copyText, flow } from "../actions";
import { Modal } from "../ui";
import { useRead } from "../integration/shared";
import { duration, localAcceptance, reportText, short, timeOf, type DeliveryEntry } from "./model";
import { External, Hero, Hint, State, type PaneProps } from "./parts";

const details: Record<string, string> = { TIMED_OUT: "超时", CANCELLED: "取消", ACTION_REQUIRED: "等待处理",
  STARTUP_FAILURE: "启动失败", WAITING: "等待中", QUEUED: "排队中", STALE: "已过期", NEUTRAL: "中性", ERROR: "错误" };

function CheckDetail({ check, view, head, close }: { check: CiCheck; view: PaneProps; head: string; close: () => void }) {
  const pr = view.gh!.pr!;
  const [retry, reload] = useState(0);
  const { data, error } = useRead(JSON.stringify([head, check.id, retry, check.detail]), () => flow().dispatchCommand({
    type: "delivery.check", worktreeId: view.wt.id, revision: view.ctx.revision, base: view.base,
    pr: pr.number, head, checkId: check.id!,
  }));
  return <Modal title="检查步骤与注释" width={695} close={close}>
    <div className="form-body dv-confirm">
      <div className="dv-row dv-wrap"><b>{check.name}</b><code>#{pr.number} · {short(head)}</code><span className="spacer"/>
        {check.url && <External href={check.url}>原始记录</External>}</div>
      <div className="dv-scroll">
        {!data ? error ? <Hint>{error}</Hint> : <p role="status">正在核对检查版本和运行步骤…</p> :
          <>
            {data.steps.map(step => <div className="dv-row dv-step" key={step.number}>
              <State state={step.phase}>{details[step.detail] || checkPhaseNames[step.phase]}</State>
              <span>{step.number}. {step.name}</span><span className="spacer"/>
              {step.seconds != null && <small>{step.seconds} 秒</small>}
            </div>)}
            {data.annotations.map((a, i) => <div className="dv-annotation" key={i}>
              <code>{a.level} · {a.path} · L{a.line}</code><p>{a.message}</p>
            </div>)}
            {!data.steps.length && !data.annotations.length && <p>该检查没有公开运行步骤或注释，请查看原始记录。</p>}
            {data.partial && <Hint>仅列出前 100 步和前 20 条注释，请打开原始记录核对其余内容。</Hint>}
          </>}
      </div>
      <footer>
        <button className="dv-link" disabled={!data && !error} onClick={() => reload(n => n + 1)}>刷新步骤</button>
        <button className="secondary" onClick={close}>返回检查</button>
      </footer>
    </div>
  </Modal>;
}

function Checks({ ci, view, after = false }: { ci: CiSummary; view: PaneProps; after?: boolean }) {
  const [filter, choose] = useState("all");
  const [opened, inspect] = useState<string>();
  const selected = opened && ci.checks.find(c => c.id === opened);
  const { checks, phase } = ci;
  const options = [["all", "全部"], ["failed", "失败"], ["pending", "进行中"], ["required", "必需"]] as const;
  const matches = (value: string) => checks.filter(c => value === "all" || (value === "required" ? c.required : c.phase === value));
  const visible = matches(filter);
  const pr = view.gh!.pr!;
  return <section className="dv-checks">
    <div className="dv-row dv-wrap dv-label">
      <b>{after ? "合并后回归" : "PR 检查"}</b>
      <code>{short(after ? pr.mergedHead : pr.head)}</code>
      <span className="spacer"/>
      <State state={phase}>{checkSummary(ci)}</State>
    </div>
    {!!checks.length && <div className="dv-filters">{options.map(([value, label]) =>
      <button key={value} aria-pressed={filter === value} onClick={() => choose(value)}>{label} {matches(value).length}</button>)}</div>}
    {!ci.complete && <Hint>检查列表不完整，请到 GitHub 核对剩余任务。</Hint>}
    {visible.map((c, i) => {
      const canRetry = !after && c.phase === "failed" && c.runId && pr.state === "OPEN" &&
        !checks.some(t => t.runId === c.runId && t.phase === "pending");
      return <article className="dv-check" key={i}>
        <State state={c.phase}>{details[c.detail] || checkPhaseNames[c.phase]}</State>
        <div>
          <div className="dv-row dv-wrap"><strong>{c.name}</strong>{c.required && <span className="dv-tag">必需</span>}</div>
          <small>{[c.workflow, c.startedAt && timeOf(c.startedAt), c.completedAt && c.startedAt &&
            duration(Date.parse(c.startedAt), Date.parse(c.completedAt))].filter(Boolean).join(" · ")}</small>
        </div>
        <div className="dv-actions">
          {canRetry && <button className="secondary" disabled={view.locked || !!view.blocked || pr.head !== view.ctx.tree.head}
            title={"仅重跑 GitHub Actions #" + c.runId + " 失败的任务"}
            onClick={() => view.request({ kind: "rerun", runId: c.runId! })}><RotateCcw size={13}/>重跑失败项</button>}
          {c.id && <button className="dv-link" disabled={view.locked} onClick={() => inspect(c.id)}>查看步骤</button>}
          {c.url && <External href={c.url}>详情</External>}
        </div>
      </article>;
    })}
    {!visible.length && <p className="dv-empty">{!checks.length ? "暂未收到 GitHub 检查，不能判断为通过。" : "没有符合筛选的检查。"}</p>}
    {selected && <CheckDetail check={selected} view={view} head={after ? pr.mergedHead! : pr.head} close={() => inspect(undefined)}/>}
  </section>;
}

export function CiPanel(view: PaneProps) {
  const { gh, analyze, select } = view;
  if (!gh?.pr) return <Hero title="CI 检查" hint={gh ? "当前分支还没有对应的 PR。" : "读取 GitHub 后，查看 PR 的检查状态。"}>
    <button className="secondary" onClick={() => select("pr")}>查看 PR</button>
  </Hero>;
  const pr = gh.pr;
  return <>
    <Hero title={"#" + pr.number + " · " + pr.title} hint="按失败、进行中、已完成排序。点击详情在 GitHub 查看原始日志。">
      <External href={pr.url + "/checks"}>全部检查</External>
      <button className="secondary" onClick={analyze}><UsersRound size={14}/>分析 CI</button>
    </Hero>
    {pr.mergedCi && <Checks key={pr.mergedHead} ci={pr.mergedCi} view={view} after/>}
    <Checks key={pr.head} ci={pr.ci} view={view}/>
  </>;
}

export function Acceptance(view: PaneProps & { afterMerge?: DeliveryEntry["afterMerge"] }) {
  const { ctx, gh, test, base, select, local, request, locked } = view;
  const pr = gh?.pr;
  const [method, set] = useState<MergeMethod>();
  const chosen = method && gh?.methods.includes(method) ? method : gh?.methods[0];
  const list = view.afterMerge ? localAcceptance(ctx, view.afterMerge, test) : acceptance(ctx.tree, test, gh);
  const warnings = list.filter(r => r.state === "warn").length;
  const blockers = list.filter(r => r.state === "block").length;
  const merged = pr?.state === "MERGED";
  const title = view.stale ? "验收信息需要刷新" : merged ? "已合并 · " + short(pr.mergedHead) : blockers ? blockers + " 项受阻" :
    warnings ? warnings + " 项待核对" : view.afterMerge ? "本地合并结果已通过测试" : "当前提交符合合并条件";
  return <>
    <Hero title={title} hint={view.afterMerge ? "核对实际合入后的目标提交，来源工作树的测试记录单独保留。" :
      merged ? "远端已合并。本地分支和工作树不会自动切换、同步或移除。" :
      "本地测试、远端检查和评审分别核对。提交或状态变化后需要重新确认。"}>
      <button className="secondary" disabled={view.stale} onClick={() => copyText(reportText(ctx, base, test, gh, view.afterMerge))}>
        <ClipboardCopy size={14}/>复制验收报告</button>
    </Hero>
    <div className="dv-checklist">
      {list.map(item => <div key={item.name} className="dv-check">
        <State state={item.state}>{item.state === "ok" ? "通过" : item.state === "warn" ? "核对" : "受阻"}</State>
        <div><strong>{item.name}</strong><small>{item.detail}</small></div>
        {item.name === "自动化测试" ? <button className="dv-link" onClick={() => select("tests")}>查看测试</button> :
          item.name === "CI 检查" || item.name === "合并后回归" ? <button className="dv-link" onClick={() => select("ci")}>查看 CI</button> :
            item.name === "代码评审" || item.name === "GitHub PR" ?
              <button className="dv-link" onClick={() => select("pr")}>查看 PR</button> : null}
      </div>)}
    </div>
    <div className="dv-row dv-wrap dv-label">
      <button className="secondary" onClick={local}><GitMerge size={14}/>工作树与合并</button>
      <span className="spacer"/>
      {pr && <External href={pr.url}>PR #{pr.number}</External>}
      {pr?.state === "OPEN" && chosen && <>
        <select aria-label="GitHub 合并方式" value={chosen} onChange={e => set(e.target.value as MergeMethod)}>
          {gh!.methods.map(m => <option key={m} value={m}>{mergeMethods[m]}</option>)}
        </select>
        <button className="primary" disabled={locked || !!view.blocked || !!blockers}
          onClick={() => request({ kind: "merge", method: chosen, acceptWarnings: !warnings })}>
          <GitMerge size={14}/>合并 PR</button>
      </>}
    </div>
    {!merged && !view.afterMerge && <small>GitHub 合并仅在远端执行，遵守仓库保护规则。本地合并请使用「工作树与合并」。</small>}
  </>;
}
