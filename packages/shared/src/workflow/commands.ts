import type { WorkflowDefinitionRecord, WorkflowRunRecord } from "../domain.js";
import type {
  WorkflowArtifactRef, WorkflowAttempt, WorkflowBranch, WorkflowGraph, WorkflowGraphNode, WorkflowNodeSpec, WorkflowPatch,
  WorkflowPlanRequest, WorkflowProposal, WorkflowRunPlan,
} from "./types.js";

interface Version { workflowId: string; expectedVersion: number }
interface Plan extends Version { worktreeId: string; plan: WorkflowPlanRequest }
export interface GraphAccess { sessionId: string; expiresAt: string }
export type GraphCommand =
  | { type: "workflow.catalog.list" }
  | { type: "workflow.graph.get"; workflowId: string; runId?: string }
  | ({ type: "workflow.graph.access"; sessionId: string; worktreeId: string; enabled: boolean } & Version)
  | { type: "workflow.history.list"; workflowId: string; nodeId: string; beforeId?: string; limit?: number }
  | { type: "workflow.attempt.get"; workflowId: string; attemptId: string }
  | { type: "workflow.artifact.read"; workflowId: string; artifactId: string }
  | ({ type: "workflow.run.plan" } & Plan)
  | ({ type: "workflow.branch.create"; digest: string } & Plan)
  | ({ type: "workflow.graph.propose"; summary: string; patches: WorkflowPatch[] } & Version)
  | ({ type: "workflow.graph.assist"; instruction: string; worktreeId: string; nodeId?: string; provider: "codex" | "claude" } & Version)
  | ({ type: "workflow.graph.decide"; proposalId: string; decision: "apply" | "reject" } & Version);

export interface GraphResults {
  "workflow.catalog.list": { nodes: WorkflowNodeSpec[]; example: WorkflowGraph; templates: { id: string; title: string; graph: WorkflowGraph }[] };
  "workflow.graph.get": { workflow: WorkflowDefinitionRecord; run?: WorkflowRunRecord; branches: WorkflowBranch[];
    proposals: WorkflowProposal[]; access: GraphAccess[] };
  "workflow.graph.access": { access: GraphAccess[] };
  "workflow.history.list": { attempts: WorkflowAttempt[]; next?: string };
  "workflow.attempt.get": { attempt: WorkflowAttempt; node: WorkflowGraphNode };
  "workflow.artifact.read": { ref: WorkflowArtifactRef; value: unknown };
  "workflow.run.plan": { plan: WorkflowRunPlan };
  "workflow.branch.create": { branch: WorkflowBranch };
  "workflow.graph.propose": { proposal: WorkflowProposal };
  "workflow.graph.assist": { proposal: WorkflowProposal };
  "workflow.graph.decide": { workflow: WorkflowDefinitionRecord };
}
