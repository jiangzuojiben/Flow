import { basename, join } from "node:path";
import type { WorkflowDefinitionRecord } from "@flow/shared";
import {
  flowDocumentHash, FlowFileConflict, flowFileStem, MAX_FLOW_FILES, writeFlowFile, type FlowDocument,
} from "../projectSpace/files.js";

function document(wf: WorkflowDefinitionRecord): FlowDocument {
  return { kind: "workflow", workflow: wf.kind === "ts_code"
    ? { kind: wf.kind, tsSource: wf.tsSource ?? "" }
    : wf.kind === "graph_v2" ? { kind: wf.kind, name: wf.name, description: wf.description, version: wf.version, graph: wf.graph! }
    : { kind: wf.kind, name: wf.name, description: wf.description, version: wf.version, nodes: wf.nodes } };
}

// The database remains the source of truth. Only replace our own unmodified
// mirror. User files, links and external edits must survive a workflow save.
export function mirrorWorkflow(root: string, wf: WorkflowDefinitionRecord, previous?: WorkflowDefinitionRecord) {
  try {
    const data = document(wf);
    const ext = wf.kind === "ts_code" ? ".ts" : wf.kind === "graph_v2" ? ".flowgraph" : ".dag.json";
    const stem = flowFileStem(wf.name, ext, "workflow");
    if (previous?.filePath && previous.projectId === wf.projectId && previous.id === wf.id &&
        previous.name === wf.name && previous.kind === wf.kind) {
      const path = ".flow/workflows/" + basename(previous.filePath);
      if (previous.filePath === join(root, path) && path.endsWith(ext)) {
        try {
          writeFlowFile(root, path, data, flowDocumentHash(document(previous)));
          return previous.filePath;
        } catch (error) {
          if (!(error instanceof FlowFileConflict)) throw error;
        }
      }
    }
    for (let n = 1; n <= MAX_FLOW_FILES; n++) {
      const path = ".flow/workflows/" + stem + (n === 1 ? "" : "-" + n) + ext;
      try {
        writeFlowFile(root, path, data);
        return join(root, path);
      } catch (error) {
        if (!(error instanceof FlowFileConflict)) throw error;
      }
    }
  } catch {
    // A missing or read-only project must not destroy the local definition.
    return undefined;
  }
}
