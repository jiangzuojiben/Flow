import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorkflowDefinitionRecord } from "@flow/shared";

function fileContents(wf: WorkflowDefinitionRecord) {
  if (wf.kind === "ts_code") return wf.tsSource ?? "";
  return JSON.stringify({ name: wf.name, description: wf.description ?? "", version: wf.version, nodes: wf.nodes }, null, 2);
}

function filename(wf: WorkflowDefinitionRecord) {
  const ext = wf.kind === "ts_code" ? ".ts" : ".dag.json";
  let stem = wf.name.normalize("NFC").toLowerCase();
  if (stem.endsWith(ext)) stem = stem.slice(0, -ext.length);
  stem = Array.from(stem.replace(/[^\p{L}\p{N}\p{M}._-]+/gu, "-")).slice(0, 55).join("").replace(/^[-.]+|[-.]+$/g, "");
  if (!stem || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem)) stem = "workflow";
  return { stem, ext };
}

// The database remains the source of truth. Only replace our own unmodified
// mirror. User files, links and external edits must survive a workflow save.
export function mirrorWorkflow(root: string, wf: WorkflowDefinitionRecord, previous?: WorkflowDefinitionRecord) {
  let dir = root;
  try {
    for (const part of [".flow", "workflows"]) {
      dir = join(dir, part);
      if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir);
      const info = lstatSync(dir);
      if (info.isSymbolicLink() || !info.isDirectory()) return;
    }
    const text = fileContents(wf);
    const { stem, ext } = filename(wf);
    if (previous?.filePath && previous.name === wf.name && dirname(previous.filePath) === dir &&
        previous.filePath.endsWith(ext)) {
      const path = previous.filePath;
      const info = lstatSync(path, { throwIfNoEntry: false });
      const original = fileContents(previous);
      if (info?.isFile() && info.nlink === 1 && info.size === Buffer.byteLength(original) &&
          readFileSync(path, "utf8") === original) {
        const temp = join(dir, ".flow-" + randomUUID() + ".tmp");
        writeFileSync(temp, text, { flag: "wx" });
        try { renameSync(temp, path); }
        catch (error) { unlinkSync(temp); throw error; }
        return path;
      }
    }
    for (let n = 1; n <= 100; n++) {
      const path = join(dir, stem + (n === 1 ? "" : "-" + n) + ext);
      try {
        writeFileSync(path, text, { flag: "wx" });
        return path;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  } catch {
    // A missing or read-only project must not destroy the local definition.
    return undefined;
  }
}
