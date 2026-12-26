import { useState } from "react";
import { CircleHelp, LockKeyhole } from "lucide-react";
import type { AgentApproval } from "@flow/shared";
import { flow } from "./actions";

type Reply = { selected: string[]; other: string };

export function AgentPrompt({ request }: { request: AgentApproval }) {
  const { id, questions } = request;
  const [draft, setDraft] = useState<Reply[]>(() => questions?.map(() => ({ selected: [], other: "" })) ?? []);
  const [busy, setBusy] = useState(false);
  const update = (index: number, next: Reply) => setDraft(prev => prev.map((r, i) => i === index ? next : r));
  const answers = draft.map(({ selected, other }) => [...new Set([...selected, other.trim()].filter(Boolean))]);
  const reply = async (optionId: string | null, submit = false) => {
    if (busy) return;
    setBusy(true);
    try {
      if (submit) await flow().dispatchCommand({ type: "agents.answer", id, answers });
      else await flow().dispatchCommand({ type: "agents.respond", id, optionId });
    } catch { /* The transport displays the error and the form stays editable. */ }
    finally { setBusy(false); }
  };
  if (!questions) return <section className="agent-approval" tabIndex={-1} aria-live="polite">
    <h3><LockKeyhole size={15}/>{request.title}</h3>
    {request.detail && <pre>{request.detail}</pre>}
    <div>
      {!request.options.some(o => o.optionId === "cancel") &&
        <button className="secondary" disabled={busy} onClick={() => reply(null)}>取消请求</button>}
      {request.options.map(o => <button className={o.kind === "allow_once" ? "primary" : "secondary"}
        key={o.optionId} disabled={busy} onClick={() => reply(o.optionId)}>{o.name}</button>)}
    </div>
  </section>;

  return <form className="agent-approval agent-questions" tabIndex={-1} aria-label="智能体提问"
    onSubmit={e => { e.preventDefault(); if (answers.every(a => a.length)) void reply(null, true); }}>
    <h3><CircleHelp size={15}/>等待你的回答<span>{answers.filter(a => a.length).length} / {questions.length}</span></h3>
    <section>
      {questions.map((q, i) => {
        const { selected, other } = draft[i];
        return <fieldset key={i} disabled={busy}>
          <legend>
            {q.header && q.header !== q.question && <small>{q.header}</small>}
            {q.question}{q.multiple && <small>（可多选）</small>}
          </legend>
          {q.options.map(({ label, description }) => <label key={label}>
            <input name={id + "-" + i} type={q.multiple ? "checkbox" : "radio"} checked={selected.includes(label)}
              onChange={event => update(i, q.multiple ? {
                selected: event.target.checked ? [...selected, label] : selected.filter(v => v !== label), other,
              } : { selected: [label], other: "" })}/>
            <span>{label}{description && <small>{description}</small>}</span>
          </label>)}
          <input type="text" aria-label={`自定义回答 ${i + 1}`} maxLength={4096} autoComplete="off" value={other}
            placeholder={q.options.length ? "其他回答…" : "输入回答…"}
            onChange={event => update(i, { selected: q.multiple ? selected : [], other: event.target.value })}/>
        </fieldset>;
      })}
    </section>
    <div>
      <button type="button" className="secondary" disabled={busy} onClick={() => reply(null)}>跳过问题</button>
      <button type="submit" className="primary" disabled={busy || answers.some(a => !a.length)}>提交回答</button>
    </div>
  </form>;
}
