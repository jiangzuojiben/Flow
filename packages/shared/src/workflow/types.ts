/** Portable graph data. Only the host catalog decides what code and capabilities a type has. */
export interface WorkflowTypeRef { id: string; major: number }
export interface WorkflowPort {
  key: string;
  label: string;
  type: WorkflowTypeRef;
  optional?: boolean;
  many?: boolean;
}
export type WorkflowField =
  | { type: "string"; title: string; default: string; maxLength: number; multiline?: boolean; enum?: string[]; minLength?: number; format?: string }
  | { type: "boolean"; title: string; default: boolean }
  | { type: "integer" | "number"; title: string; default: number; minimum: number; maximum: number };

export type WorkflowEffect = "model" | "workspace.read" | "billable" | "human";
export interface WorkflowNodeSpec {
  type: WorkflowTypeRef;
  revision: string;
  title: string;
  purpose: string;
  category: string;
  paramsSchema: { type: "object"; properties: Record<string, WorkflowField>; additionalProperties: false };
  inputs: WorkflowPort[];
  outputs: WorkflowPort[];
  effects: WorkflowEffect[];
  reuse: "deterministic" | "explicit" | "snapshot" | "never";
  /** Prefer this artifact in the viewer when it exists. */
  previewPort?: string;
  produces?: "verdict" | "decision";
}
export interface WorkflowGraphNode {
  id: string;
  type: WorkflowTypeRef;
  params: Record<string, unknown>;
}
export interface WorkflowEndpoint { node: string; port: string }
export type WorkflowEdge =
  | { kind: "data"; from: WorkflowEndpoint; to: WorkflowEndpoint; order?: number }
  | { kind: "control"; from: string; to: string; when: "succeeded" | "passed" | "accepted" };
export interface WorkflowLayout { x: number; y: number; label?: string; note?: string }
export interface WorkflowGraph {
  schemaVersion: 2;
  nodes: WorkflowGraphNode[];
  edges: WorkflowEdge[];
  presentation?: Record<string, WorkflowLayout>;
}

export interface WorkflowArtifactRef {
  id: string;
  attemptId: string;
  nodeId: string;
  port: string;
  type: WorkflowTypeRef;
  bytes: number;
  digest: string;
  summary: string;
  /** The inline value contains only the envelope. Raw bytes live in the archive. */
  binary?: boolean;
}
export interface WorkflowAttempt {
  id: string;
  projectId: string;
  workflowId: string;
  workflowVersion: number;
  runId: string;
  nodeId: string;
  type: WorkflowTypeRef;
  revision: string;
  status: "running" | "waiting_gate" | "completed" | "failed" | "canceled" | "interrupted";
  inputs: Record<string, WorkflowArtifactRef[]>;
  outputs: WorkflowArtifactRef[];
  verdict?: "pass" | "fail";
  decision?: "accepted" | "rejected";
  error?: string;
  startedAt: string;
  completedAt?: string;
}
export type WorkflowExecutionRange =
  | { scope: "all" }
  | { scope: "only" | "through" | "downstream"; nodeId: string };
export interface WorkflowForkRequest {
  attemptId: string;
  mode: "before" | "after";
}
export interface WorkflowPlanRequest {
  range: WorkflowExecutionRange;
  /** Use one lineage at a time. Omit for a fresh run. */
  sourceRunId?: string;
  /** Explicitly replay archived, read-only inputs from this run. Default to reading current files. */
  useArchivedInputs?: boolean;
  branchId?: string;
  fork?: WorkflowForkRequest;
}
export interface WorkflowRunPlan {
  /** One host-issued, expiring preview. Reusing it must not dispatch twice. */
  digest: string;
  expiresAt?: string;
  workflowVersion: number;
  sourceRunId?: string;
  execute: string[];
  reuse: Record<string, string>;
  excluded: string[];
  effects: WorkflowEffect[];
  blocked: string[];
  /** Node ID to host dependency versions checked during preview. */
  environments?: Record<string, string>;
}
export interface WorkflowBranch {
  id: string;
  workflowId: string;
  workflowVersion: number;
  worktreeId: string;
  sourceRunId: string;
  fork: WorkflowForkRequest;
  reuse: Record<string, string>;
  createdAt: string;
}

/** Deliberately not arbitrary JSON Patch. No code, policy, grant, position or run operations. */
export type WorkflowPatch =
  | { op: "add"; node: WorkflowGraphNode }
  | { op: "remove"; nodeId: string }
  | { op: "set"; nodeId: string; params: Record<string, unknown> }
  | { op: "connect" | "disconnect"; edge: WorkflowEdge };
export interface WorkflowProposal {
  id: string;
  workflowId: string;
  expectedVersion: number;
  source: string;
  summary: string;
  patches: WorkflowPatch[];
  affected: string[];
  effects: WorkflowEffect[];
  createdAt: string;
}
