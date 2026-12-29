import { CheckCircle2, CircleDashed, CircleMinus, CircleX, ExternalLink, LoaderCircle, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { DeliveryContext, GithubAction, GithubSnapshot, TestRecord, WorktreeRecord } from "@flow/shared";
import type { Section } from "./model";

export interface PaneProps {
  ctx: DeliveryContext;
  wt: WorktreeRecord;
  base: string;
  test?: TestRecord;
  gh?: GithubSnapshot;
  locked: boolean;
  stale: boolean;
  blocked?: string;
  request: (action: GithubAction, done?: () => void) => void;
  reviewOpen: (open: boolean) => void;
  select: (tab: Section) => void;
  analyze: () => void;
  local: () => void;
}

export function State({ state, children }: { state?: string; children?: ReactNode }) {
  const [Icon, tone] = state === "ok" || state === "passed" ? [CheckCircle2, "good"] :
    ["failed", "block"].includes(state || "") ? [CircleX, "bad"] :
    ["stale", "warn", "interrupted", "unknown"].includes(state || "") ? [TriangleAlert, "warn"] :
    ["pending", "stopping", "running"].includes(state || "") ? [LoaderCircle, "busy"] :
    state === "queued" ? [CircleDashed, "busy"] : [CircleMinus, "muted"];
  return <span className="dv-state" data-tone={tone}>
    <Icon size={14} className={Icon === LoaderCircle ? "animate-spin" : ""}/>{children}
  </span>;
}
export function External({ href, children }: { href: string; children: ReactNode }) {
  return <a className="dv-link" target="_blank" rel="noopener noreferrer" href={href}>
    {children}<ExternalLink size={13}/>
  </a>;
}
export function Hero({ title, hint, children }: { title: ReactNode; hint?: ReactNode; children?: ReactNode }) {
  return <div className="dv-hero">
    <div><h3>{title}</h3>{hint && <p>{hint}</p>}</div>
    <div className="dv-actions">{children}</div>
  </div>;
}
export function Hint({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <p className="dv-hint" data-error={error} role={error ? "alert" : undefined}><TriangleAlert size={14}/>{children}</p>;
}
