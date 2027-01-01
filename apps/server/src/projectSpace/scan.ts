import { listFlowFiles, readFlowFile, type FlowFile } from "./files.js";

export type ExecutionReason = "defaultVerifyCommand" | "visualVerifyCommand" | "worktreeSetup" | "dag" | "ts";
export type ScannedFlowFile = FlowFile & { executable: boolean; executionReasons: ExecutionReason[] };

function executionReasons(file: FlowFile): ExecutionReason[] {
  if (file.kind === "bot") return [];
  if (file.kind === "project") {
    const reasons: ExecutionReason[] = [];
    if (file.config.defaultVerifyCommand?.trim()) reasons.push("defaultVerifyCommand");
    if (file.config.visualVerifyCommand?.trim()) reasons.push("visualVerifyCommand");
    if (file.config.worktreeSetup?.commands.some(command => command.trim())) reasons.push("worktreeSetup");
    return reasons;
  }
  if (file.workflow.kind === "ts_code") return ["ts"];
  if (file.workflow.kind === "graph_v2") return ["dag"];
  // Only a pure decision gate is passive. A shell node without a command
  // still runs the engine's default verification command.
  return file.workflow.nodes.some(node => node.kind !== "decision_gate" || node.config.command?.trim()) ? ["dag"] : [];
}

/** Read-only discovery. Even the engine's TS validation invokes a factory, so TS stays opaque here. */
export function scanFlowFiles(root: string) {
  const { paths, skipped, truncated } = listFlowFiles(root);
  const files: ScannedFlowFile[] = [];
  for (const path of paths) {
    try {
      const file = readFlowFile(root, path);
      const reasons = executionReasons(file);
      files.push({ ...file, executable: reasons.length > 0, executionReasons: reasons });
    } catch {
      // A malformed or unsafe file must not hide other entries or expose its contents.
      skipped.push(path);
    }
  }
  return { files, skipped, truncated };
}
