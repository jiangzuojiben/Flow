import { useRef, useState } from "react";
import { ArrowUpFromLine, ClipboardCopy, FileDiff, GitPullRequest, MessageCircle, Send, UsersRound } from "lucide-react";
import { inlineLimits, reviewProblem, type InlineComment, type PrFeedback, type PullRequest, type ReviewVerdict } from "@flow/shared";
import { copyText } from "../actions";
import { commentLocation, prBody, short, testEvidence, timeOf } from "./model";
import { External, Hero, Hint, type PaneProps } from "./parts";
import { PullFiles } from "./PullFiles";

const verdicts = { COMMENT: "仅评论", APPROVE: "批准", REQUEST_CHANGES: "请求修改" };
const states: Record<string, string> = { COMMENTED: "评论", APPROVED: "批准", CHANGES_REQUESTED: "请求修改",
  DISMISSED: "已撤销", PENDING: "待提交" };
const decisions: Record<string, string> = { APPROVED: "已批准", REVIEW_REQUIRED: "等待批准", CHANGES_REQUESTED: "请求修改" };

interface Draft { title: string; body: string; draft: boolean; head: string }
interface Comment { body: string; verdict: ReviewVerdict; comments?: InlineComment[] }
const drafts = new Map<string, Draft>();
const comments = new Map<string, Comment>();
function save<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key);
  if (map.size > 60) map.delete(map.keys().next().value!);
  map.set(key, value);
}

function DraftEditor({ view, id }: { view: PaneProps; id: string }) {
  const { ctx, test, locked, blocked, gh, base, request } = view;
  const initial = () => ({ title: ctx.subject, body: prBody(ctx, test), draft: true, head: ctx.tree.head });
  const [form, set] = useState<Draft>(() => drafts.get(id) ?? initial());
  const [reset, confirmReset] = useState(false);
  const edit = (patch: Partial<Draft>) => {
    const next = { ...form, ...patch };
    set(next); save(drafts, id, next);
  };
  const reason = !gh ? "先读取 GitHub 并核对目标分支" : blocked || (!gh.baseHead ? "远端没有该目标分支" :
    gh.remoteHead !== ctx.tree.head ? "请先同步来源提交" :
    gh.baseHead === ctx.tree.head ? "来源和目标提交相同" : !form.title.trim() ? "请填写 PR 标题" :
    form.head !== ctx.tree.head ? "草稿来自旧版本，请核对后更新" : !["WRITE", "ADMIN", "MAINTAIN"].includes(gh.permission) ?
      "当前账号没有仓库写入权限" : undefined);
  const evidence = testEvidence(ctx, test);
  const compareUrl = ctx.repo && base && base !== ctx.tree.branch ?
    "https://github.com/" + ctx.repo + "/compare/" + encodeURIComponent(base) + "..." + encodeURIComponent(ctx.tree.branch) : null;
  return <>
    <Hero title="创建拉取请求" hint={ctx.template ? "已读取项目的 PR 模板" : "由最新提交和本地测试记录生成"}>
      <button className="dv-link" onClick={() => copyText(form.title + "\n\n" + form.body)}><ClipboardCopy size={14}/>复制草稿</button>
      {compareUrl && <External href={compareUrl}>浏览器比较</External>}
    </Hero>
    {gh?.pr?.state === "CLOSED" && <p className="dv-note"><External href={gh.pr.url}>PR #{gh.pr.number}</External> 已关闭，可创建新的 PR。</p>}
    <div className="dv-form">
      <label>标题<input aria-label="PR 标题" maxLength={256} value={form.title}
        placeholder="feat(scope): 简述本次改动" onChange={e => edit({ title: e.target.value })}/></label>
      <label>说明<textarea aria-label="PR 说明" value={form.body} rows={8} maxLength={60000}
        spellCheck={false} onChange={e => edit({ body: e.target.value })}/></label>
      <div className="dv-row dv-wrap">
        <button className="dv-link" onClick={() => {
          const line = /^- 本地测试 · .*$/m;
          edit({ body: line.test(form.body) ? form.body.replace(line, "- " + evidence) : form.body + "\n\n- " + evidence,
            head: ctx.tree.head });
        }}>更新验证摘要</button>
        <span className="spacer"/>
        {reset ? <>
          <button className="dv-link" onClick={() => confirmReset(false)}>取消重置</button>
          <button className="dv-link" onClick={() => { edit(initial()); confirmReset(false); }}>覆盖当前草稿</button>
        </> : <button className="dv-link" onClick={() => confirmReset(true)}>重置模板</button>}
      </div>
      {!form.body.includes(evidence) && <Hint>草稿未包含最新测试摘要，请核对公开内容。</Hint>}
      <div className="dv-row dv-wrap">
        <label className="dv-checkbox"><input type="checkbox" checked={form.draft}
          onChange={e => edit({ draft: e.target.checked })}/>创建为草稿</label>
        <span className="spacer"/>
        <button className="primary" disabled={!!reason || locked} title={reason}
          onClick={() => request({ kind: "create", title: form.title, body: form.body, draft: form.draft },
            () => drafts.delete(id))}><GitPullRequest size={14}/>{form.draft ? "创建草稿 PR" : "创建 PR"}</button>
      </div>
      <small>{reason || "草稿只保存在当前窗口。确认后才会向 GitHub 发送标题和说明。"}</small>
    </div>
  </>;
}

const replies = new Map<string, string>();
function Feedback({ item, view }: { item: PrFeedback; view?: PaneProps }) {
  const thread = item.thread;
  const id = [view?.gh?.viewer, thread?.id, view?.gh?.pr?.head].join(":");
  const [body, edit] = useState(replies.get(id));
  const reset = () => { edit(undefined); replies.delete(id); };
  const locked = view?.locked || !!view?.blocked;
  return <article className="dv-feedback">
    <div className="dv-row dv-wrap">
      <b>@{item.author}</b>
      <span className="dv-mute">{item.path ? item.outdated ? "旧版本讨论" : "未解决" : states[item.state] || item.state}</span>
      {item.head && <code title={item.head}>{short(item.head)}</code>}
      <span className="spacer"/>
      <span className="dv-mute">{timeOf(item.at)}</span>
      {item.url && <External href={item.url}>原文</External>}
    </div>
    {item.path && <code>{item.path}{item.line ? " · L" + item.line : ""}</code>}
    {item.body && <p>{item.body}</p>}
    {view && thread && view.gh?.pr?.state === "OPEN" && (thread.canReply || thread.canResolve) && <>
      {body !== undefined && <textarea aria-label="讨论回复" value={body} maxLength={16000} rows={2}
        onChange={e => { edit(e.target.value); save(replies, id, e.target.value); }}
        placeholder="在这条讨论下回复。确认后对仓库访问者可见。"/>}
      <div className="dv-row dv-wrap">
        {thread.canReply && (body === undefined ?
          <button className="dv-link" onClick={() => edit("")}>回复</button> :
          <>
            <button className="secondary" disabled={locked || !body.trim()}
              onClick={() => view.request({ kind: "reply", threadId: thread.id, body }, reset)}>回复讨论</button>
            <button className="dv-link" onClick={reset}>取消回复</button>
          </>)}
        <span className="spacer"/>
        {thread.canResolve && <button className="dv-link" disabled={locked || !!body}
          onClick={() => view.request({ kind: "resolve", threadId: thread.id }, reset)}>解决讨论</button>}
      </div>
    </>}
  </article>;
}
function Existing({ pr, view }: { pr: PullRequest; view: PaneProps }) {
  const { ctx, gh, blocked, locked, request, analyze, select } = view;
  const prefix = JSON.stringify([gh?.repo, gh?.viewer, pr.id]) + ":";
  const key = prefix + pr.head + ":" + pr.baseHead;
  // The target may advance while a teammate is preparing feedback. Expose
  // old text for recovery, without transplanting line anchors or approvals.
  const previous = [...comments].reverse().filter(([id, c]) =>
    id !== key && id.startsWith(prefix) && (!!c.body.trim() || c.comments?.length));
  const [reviewing, review] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const [form, set] = useState<Comment>(() => comments.get(key) ?? { verdict: "COMMENT", body: "" });
  const edit = (patch: Partial<Comment>) => {
    const next = { ...form, ...patch };
    set(next); save(comments, key, next);
  };
  const notes = form.comments ?? [];
  const reason = blocked || (notes.some(n => !n.body.trim()) ? "请补全或移除空白的行内批注" :
    gh?.remoteHead !== ctx.tree.head || pr.head !== ctx.tree.head || gh.baseHead !== pr.baseHead ?
    "本地提交与 PR 尚未对齐" : reviewProblem(pr, form.verdict, form.body));
  return <>
    <Hero title={pr.title} hint={"@" + pr.author + " · " + pr.changed + " 个文件 · " + short(pr.head)}>
      <External href={pr.url}>查看 #{pr.number}</External>
      {pr.state === "OPEN" && <button className="secondary" onClick={() => review(true)}>
        <FileDiff size={14}/>评审改动</button>}
      <button className="secondary" onClick={analyze}><UsersRound size={14}/>智能体评审</button>
    </Hero>
    <div className="dv-row dv-wrap dv-pull-meta">
      <b>{pr.state === "MERGED" ? "已合并" : pr.draft ? "草稿" : "已打开"}</b>
      <span>{decisions[pr.decision || ""] || "未设评审结论"}</span>
      <span>{pr.threads.length} 条未解决讨论</span>
      {!!pr.requested.length && <span>待评审 · {pr.requested.join("、")}</span>}
      <span className="spacer"/>
      {pr.draft && pr.canUpdate && pr.state === "OPEN" && <button className="secondary" disabled={locked || !!blocked || pr.head !== ctx.tree.head}
        onClick={() => request({ kind: "ready" })}>转为正式评审</button>}
      {pr.state === "MERGED" && <button className="secondary" onClick={() => select("accept")}>查看合并验收</button>}
    </div>
    {pr.body && <details className="dv-description"><summary>PR 说明</summary><p>{pr.body}</p></details>}
    {!!previous.length && <details className="dv-description">
      <summary>旧版本评审草稿 · {previous.length} 份</summary>
      <p>来源或目标提交已变化。以下草稿仅供核对，行内批注和评审结论不会自动用于新版本。</p>
      {previous.map(([id, draft]) => {
        const [head, target] = id.slice(prefix.length).split(":");
        const text = [draft.body, ...draft.comments?.map(c => commentLocation(c) + "\n" + c.body) ?? []].filter(Boolean).join("\n\n");
        return <article key={id} className="dv-feedback">
          <div className="dv-row dv-wrap">
            <code title={head + " → " + target}>{short(head)} → {short(target)}</code>
            <span className="spacer"/>
            <button className="dv-link" onClick={() => copyText(text)}><ClipboardCopy size={13}/>复制旧版意见</button>
          </div>
          <p>{text}</p>
        </article>;
      })}
    </details>}
    {!pr.threadsComplete && <Hint>未能读取全部讨论或评审，请在 GitHub 核对。</Hint>}
    {pr.threads.map((t, i) => <Feedback key={t.thread?.id ?? i} item={t} view={view}/>)}
    {pr.state === "OPEN" && <div className="dv-form dv-review-box">
      <div className="dv-row dv-wrap">
        <b>提交评审</b>
        <span className="spacer"/>
        <select aria-label="评审结论" value={form.verdict} onChange={e => edit({ verdict: e.target.value as ReviewVerdict })}>
          {Object.entries(verdicts).map(([value, name]) =>
            <option key={value} value={value} disabled={pr.own && value !== "COMMENT"}>{name}</option>)}
        </select>
      </div>
      <textarea ref={input} aria-label="PR 评审意见" value={form.body} maxLength={16000} rows={3}
        placeholder="写下复现条件、影响范围与建议。确认后将在 PR 中可见。" onChange={e => edit({ body: e.target.value })}/>
      {notes.map(note => <div className="dv-feedback" key={commentLocation(note)}>
        <div className="dv-row dv-wrap">
          <code>{commentLocation(note)}</code><span className="spacer"/>
          <button className="dv-link" onClick={() => edit({ comments: notes.filter(n => n !== note) })}>移除批注</button>
        </div>
        <textarea rows={2} aria-label={"行内批注 " + commentLocation(note)} value={note.body} maxLength={inlineLimits.body}
          onChange={e => edit({ comments: notes.map(c => c === note ? { ...note, body: e.target.value } : c) })}/>
      </div>)}
      <div className="dv-row dv-wrap">
        <small>{reason || (pr.own ? "自己的 PR 只能评论" : "对应提交 " + short(pr.head))}</small>
        <span className="spacer"/>
        <button className="primary" disabled={locked || !!reason} onClick={() => request({ kind: "review", ...form },
          () => { comments.delete(key); set({ verdict: "COMMENT", body: "" }); })}>
          <Send size={14}/>{form.verdict === "COMMENT" ? "提交评论" : verdicts[form.verdict]}</button>
      </div>
    </div>}
    <div className="dv-label dv-row"><MessageCircle size={14}/><b>最近的评审与评论</b><span>{pr.reviews.length}</span></div>
    {pr.reviews.map((r, i) => <Feedback key={i} item={r}/>)}
    {!pr.reviews.length && <small>还没有评审记录或评论。</small>}
    {reviewing && gh && <PullFiles worktreeId={ctx.tree.worktreeId} gh={gh} pr={pr} close={() => review(false)}
      reviewOpen={view.reviewOpen} comments={notes} update={comments => edit({ comments })}
      cite={line => {
        const name = line.path.replace(/[\r\n]/g, " ");
        edit({ body: [form.body, name + " · " + (line.side === "before" ? "修改前" : "修改后") + " L" + line.from + "  "]
          .filter(Boolean).join("\n\n") });
        review(false);
        requestAnimationFrame(() => input.current?.focus());
      }}/>}
  </>;
}

export function PullPanel(view: PaneProps) {
  const { ctx, gh, locked, request, blocked, base } = view;
  const pr = gh?.pr;
  const id = JSON.stringify([ctx.tree.worktreeId, ctx.tree.branch, ctx.repo, base]);
  return <>
    {gh && pr?.state !== "MERGED" && <div className="dv-sync dv-row dv-wrap">
      <span>本地 <code>{short(ctx.tree.head)}</code></span>
      <span>远端 <code>{gh.remoteHead ? short(gh.remoteHead) : "未推送"}</code></span>
      <span className="spacer"/>
      {gh.canPush ? <button className="secondary" disabled={locked || !!blocked} onClick={() => request({ kind: "push" })}>
        <ArrowUpFromLine size={14}/>推送来源分支</button> : <span className="dv-mute">{gh.pushReason}</span>}
    </div>}
    {pr && pr.state !== "CLOSED" ? <Existing view={view} key={[gh?.viewer, pr.id, pr.head, pr.baseHead, pr.state].join(":")} pr={pr}/> :
      <DraftEditor key={id} view={view} id={id}/>}
  </>;
}
