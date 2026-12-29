import { useEffect, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, LockKeyhole } from "lucide-react";
import type { AgentApproval, AgentProviderId } from "@flow/shared";
import { flow } from "./actions";
import { useQuestionDraft } from "./pendingDrafts";
import { AgentIcon } from "./ui";
import { providerNames } from "./tabs";
import { inputMethodActive } from "./inputMethod";

export function AgentPrompt({ request, provider, onResolved }: {
  request: AgentApproval; provider: AgentProviderId; onResolved?: () => void;
}) {
  const { id, questions } = request;
  const { draft, update, step, setStep } = useQuestionDraft(request);
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const cancelAdvance = () => clearTimeout(timer.current);
  useEffect(() => cancelAdvance, []);
  const go = (next: number) => {
    cancelAdvance();
    if (!busy && questions?.[next]) {
      setStep(next);
      if (form.current?.contains(document.activeElement)) form.current.focus({ preventScroll: true });
    }
  };
  const answers = draft.map(({ selected, other }) => [...new Set([...selected, other.trim()].filter(Boolean))]);
  const reply = async (optionId: string | null, submit = false) => {
    if (busy) return;
    const owner = document.activeElement?.closest(".agent-approval");
    cancelAdvance();
    setBusy(true);
    try {
      const result = submit ? await flow().dispatchCommand({ type: "agents.answer", id, answers })
        : await flow().dispatchCommand({ type: "agents.respond", id, optionId });
      if (result.resolved && owner && (document.activeElement === document.body || owner.contains(document.activeElement))) {
        onResolved?.();
      }
    } catch { /* The transport displays the error and the form stays editable. */ }
    finally { setBusy(false); }
  };
  const sender = <span className="prompt-sender"><AgentIcon id={provider} size={15}/>{providerNames[provider]}</span>;
  if (!questions?.length) return <section className="agent-approval" data-provider={provider} tabIndex={-1} aria-live="polite">
    {sender}
    <h3><LockKeyhole size={15}/>{request.title}</h3>
    {request.detail && <pre>{request.detail}</pre>}
    <div>
      {!request.options.some(o => o.optionId === "cancel") &&
        <button className="secondary" disabled={busy} onClick={() => reply(null)}>取消请求</button>}
      {request.options.map(o => <button className={o.kind === "allow_once" ? "primary" : "secondary"}
        key={o.optionId} disabled={busy} onClick={() => reply(o.optionId)}>{o.name}</button>)}
    </div>
  </section>;

  const q = questions[step];
  const { selected, other } = draft[step];
  const last = step === questions.length - 1;
  const choose = (label: string) => {
    cancelAdvance();
    if (busy) return;
    if (q.multiple) {
      const set = new Set(selected);
      if (set.has(label)) set.delete(label);
      else set.add(label);
      update(step, { selected: q.options.map(o => o.label).filter(v => set.has(v)), other });
    } else {
      update(step, { selected: [label], other: "" });
      if (!last && !q.options.some(o => o.preview)) timer.current = window.setTimeout(() => go(step + 1), 200);
    }
  };
  const proceed = () => {
    if (busy || !answers[step].length) return;
    if (!last) return go(step + 1);
    const missing = answers.findIndex(a => !a.length);
    if (missing >= 0) go(missing);
    else void reply(null, true);
  };
  return <form className="agent-approval agent-questions" data-provider={provider} ref={form}
    tabIndex={-1} aria-label="智能体提问" onSubmit={e => { e.preventDefault(); proceed(); }}
    onKeyDown={e => {
      if (inputMethodActive(e.nativeEvent) || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (e.target instanceof HTMLInputElement && e.target.type === "text") return;
      if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        if (!e.repeat) proceed();
      } else if (/^[1-9]$/.test(e.key)) {
        const option = q.options[Number(e.key) - 1];
        if (!option) return;
        e.preventDefault();
        if (!e.repeat) choose(option.label);
      }
    }}>
    <header>
      {sender}
      <span className="truncate">{q.header && q.header !== q.question ? q.header : "等待你的回答"}</span>
      {q.multiple && <small>可多选</small>}
      <span className="spacer"/>
      {questions.length > 1 && <span className="question-step" aria-live="polite">第 {step + 1} / {questions.length} 题</span>}
    </header>
    <section key={step}>
      <fieldset disabled={busy}>
        <legend>{q.question}</legend>
        {q.options.map(({ label, description, preview }, index) => {
          const shown = label.replace(/\s*[(（](?:recommended|推荐)[)）]\s*$/i, "") || label;
          const checked = selected.includes(label);
          return <div key={label} className="question-option" data-selected={checked}>
            <label>
              <input name={id + "-" + step} type={q.multiple ? "checkbox" : "radio"} checked={checked}
                onChange={() => choose(label)}/>
              <b aria-hidden>{checked ? <Check size={14} strokeWidth={3}/> : index + 1}</b>
              <span>{shown}{shown !== label && <em>推荐</em>}{description && <small>{description}</small>}</span>
            </label>
            {checked && preview && <pre>{preview}</pre>}
          </div>;
        })}
        {q.allowOther !== false && <input type="text" aria-label={`自定义回答 ${step + 1}`} maxLength={4096}
          autoComplete="off" value={other} onFocus={cancelAdvance}
          placeholder={q.options.length ? q.multiple ? "补充其他回答…" : "其他回答…" : "输入回答…"}
          onChange={event => {
            cancelAdvance();
            update(step, { selected: q.multiple ? selected : [], other: event.target.value });
          }}/>}
      </fieldset>
    </section>
    <div>
      <button type="button" className="secondary" disabled={busy} onClick={() => reply(null)}>跳过问题</button>
      <span className="spacer"/>
      {step > 0 && <button type="button" className="secondary" disabled={busy} onClick={() => go(step - 1)}>
        <ChevronLeft size={13}/>上一题</button>}
      <button type="submit" className="primary" disabled={busy || !answers[step].length}>
        {last ? "提交回答" : <>下一题<ChevronRight size={13}/></>}</button>
    </div>
  </form>;
}
