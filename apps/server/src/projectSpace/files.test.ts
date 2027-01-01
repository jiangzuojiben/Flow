import { createHash } from "node:crypto";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoleBotRecord, WorkflowDefinitionRecord, WorkflowNodeDef } from "@flow/shared";
import { mirrorWorkflow } from "../workflow/workflowFile.js";
import {
  deleteFlowFile, FlowFileConflict, MAX_FLOW_FILE_BYTES, MAX_FLOW_FILES, readFlowFile,
  writeFlowFile, type FlowDocument,
} from "./files.js";
import { scanFlowFiles } from "./scan.js";

const project = ".flow/project.json";
const botPath = ".flow/bots/review.json";
const dagPath = ".flow/workflows/check.dag.json";
const tsPath = ".flow/workflows/check.ts";
const config: FlowDocument = { kind: "project", config: { memoryRules: ["Use cents"] } };
const bot: RoleBotRecord = {
  id: "local", name: "Review", role: "reviewer", providerId: "mock", model: "test",
  policy: "plan_readonly", systemPrompt: "Review totals", memoryRules: ["Use cents"],
  isBuiltin: false, projectIds: ["local"], shareState: "shared", createdAt: "", updatedAt: "",
};
function dag(kind: WorkflowNodeDef["kind"], config: WorkflowNodeDef["config"] = {}): FlowDocument {
  return { kind: "workflow", workflow: {
    kind: "json_dag", name: "Check", description: "", version: 1,
    nodes: [{ id: "check", title: "Check", kind, dependsOn: [], config }],
  } };
}
function ts(tsSource: string): FlowDocument {
  return { kind: "workflow", workflow: { kind: "ts_code", tsSource } };
}

let root: string;
let repo: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flow-config-"));
  repo = join(root, "repo");
  mkdirSync(repo);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});

describe("project space files", () => {
  it("only accepts canonical paths, even on case-insensitive filesystems", () => {
    expect(scanFlowFiles(repo).files).toEqual([]);
    for (const path of [".FLOW/project.json", ".flow/PROJECT.json", "../.flow/project.json", join(root, project),
      ".flow/bots/../project.json", ".flow/bots/aux.json", ".flow/bots/a.json:stream", ".flow\\project.json",
      ".flow/workflows/sub/a.ts", ".flow/workflows/A.ts", ".flow/workflows/a.TS", ".flow/workflows/a.json"]) {
      expect(() => readFlowFile(repo, path)).toThrow();
      expect(() => writeFlowFile(repo, path, path.endsWith(".ts") ? ts("") : config)).toThrow();
      expect(() => deleteFlowFile(repo, path, "hash")).toThrow();
    }
    expect(existsSync(join(repo, ".flow"))).toBe(false);
    mkdirSync(join(repo, ".flow", "workflows"), { recursive: true });
    mkdirSync(join(repo, ".flow", "Bots"));
    writeFileSync(join(repo, ".flow", "Bots", "review.json"), JSON.stringify(bot));
    writeFileSync(join(repo, ".flow", "Project.json"), "{}");
    writeFileSync(join(repo, ".flow", "workflows", "A.ts"), "");
    expect(scanFlowFiles(repo).files).toEqual([]);
    expect(() => readFlowFile(repo, botPath)).toThrow();
    if (existsSync(join(repo, project))) expect(() => writeFlowFile(repo, project, config)).toThrow();
    expect(readFileSync(join(repo, ".flow", "Project.json"), "utf8")).toBe("{}");
  });

  it("round-trips only portable fields, including nested DAG config", () => {
    const record = { memoryRules: ["Use cents"], repoPath: "C:\\Users\\local", configSync: "synced",
      visualVerifyCommand: "node scripts/visual-capture.mjs",
      worktreeSetup: { commands: ["npm ci"], trusted: true } };
    writeFlowFile(repo, project, { kind: "project", config: record });
    writeFlowFile(repo, botPath, { kind: "bot", bot });
    writeFlowFile(repo, dagPath, dag("shell_verify", { command: "npm test", trusted: true, arbitrary: "local" }));
    const fromDisk = (path: string) => JSON.parse(readFileSync(join(repo, path), "utf8"));
    expect(fromDisk(project)).toEqual({
      memoryRules: ["Use cents"],
      visualVerifyCommand: "node scripts/visual-capture.mjs",
      worktreeSetup: { commands: ["npm ci"] },
    });
    expect(fromDisk(botPath)).toEqual({
      name: "Review", role: "reviewer", providerId: "mock", model: "test",
      policy: "plan_readonly", systemPrompt: "Review totals", memoryRules: ["Use cents"],
    });
    expect(fromDisk(dagPath).nodes[0].config).toEqual({ command: "npm test" });
    expect(scanFlowFiles(repo).files.map(file => file.kind)).toEqual(["bot", "project", "workflow"]);
  });

  it("requires an exact byte revision to update or delete, and leaves no partial files", () => {
    const path = join(repo, project);
    const first = writeFlowFile(repo, project, config);
    expect(first.contentHash).toBe(createHash("sha256").update(readFileSync(path)).digest("hex"));
    expect(() => writeFlowFile(repo, project, config)).toThrow(FlowFileConflict);
    const change: FlowDocument = { kind: "project", config: { memoryRules: ["Keep UTC"] } };
    const second = writeFlowFile(repo, project, change, first.contentHash);
    expect(readFlowFile(repo, project)).toMatchObject({ ...change, ...second });
    const external = readFileSync(path, "utf8") + "\r\n";
    writeFileSync(path, external);
    expect(() => writeFlowFile(repo, project, config, second.contentHash)).toThrow(FlowFileConflict);
    expect(() => deleteFlowFile(repo, project, second.contentHash)).toThrow(FlowFileConflict);
    expect(readFileSync(path, "utf8")).toBe(external);
    expect(readdirSync(join(repo, ".flow"))).toEqual(["project.json"]);
    deleteFlowFile(repo, project, readFlowFile(repo, project).contentHash);
    expect(existsSync(path)).toBe(false);
  });

  it("recognizes the byte order of a legacy DAG mirror and refuses to publish sensitive replacements", () => {
    const path = join(repo, dagPath);
    const previous: WorkflowDefinitionRecord = {
      id: "check", projectId: "local", kind: "json_dag", name: "Check", description: "", version: 1,
      filePath: path, createdAt: "", updatedAt: "",
      nodes: [{ id: "check", kind: "agent_task", title: "Check", dependsOn: [],
        config: { prompt: "Run basic tests", providerId: "mock" }, position: { y: 1, x: 5 } }],
    };
    mkdirSync(join(repo, ".flow", "workflows"), { recursive: true });
    const { name, description, version, nodes } = previous;
    writeFileSync(path, JSON.stringify({ name, description, version, nodes }, null, 2));
    const updated = { ...previous, version: 2 };
    expect(mirrorWorkflow(repo, updated, previous)).toBe(path);
    expect(mirrorWorkflow(repo, { ...updated, version: 3, description: "token=private" }, updated)).toBeUndefined();
    expect(mirrorWorkflow(repo, { ...updated, kind: "ts_code", name: "token=private", tsSource: "export {}" })).toBeUndefined();
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(2);
    expect(readdirSync(join(repo, ".flow", "workflows"))).toEqual(["check.dag.json"]);
  });

  it("refuses linked directories, linked files and non-files for every operation", () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    const file = writeFlowFile(outside, project, config);
    const target = join(outside, project);
    const original = readFileSync(target, "utf8");
    const reject = () => {
      expect(() => readFlowFile(repo, project)).toThrow();
      expect(() => writeFlowFile(repo, project, config)).toThrow();
      expect(() => writeFlowFile(repo, project, config, file.contentHash)).toThrow();
      expect(() => deleteFlowFile(repo, project, file.contentHash)).toThrow();
      expect(scanFlowFiles(repo).files).toEqual([]);
      expect(readFileSync(target, "utf8")).toBe(original);
    };
    symlinkSync(join(outside, ".flow"), join(repo, ".flow"), "junction");
    reject();
    repo = join(root, "linked-root");
    symlinkSync(outside, repo, "junction");
    reject();
    repo = join(root, "linked-file");
    mkdirSync(join(repo, ".flow"), { recursive: true });
    symlinkSync(outside, join(repo, project), "junction");
    reject();
    repo = join(root, "hardlink");
    mkdirSync(join(repo, ".flow"), { recursive: true });
    linkSync(target, join(repo, project));
    reject();
    repo = join(root, "directory");
    mkdirSync(join(repo, project), { recursive: true });
    reject();
  });

  it("blocks sensitive fields and text across file types before writing", () => {
    for (const value of ["sk-proj-abcdefghijkl", "ghp_abcdefghijk", "Authorization: Bearer abcdef",
      "-----BEGIN RSA PRIVATE KEY-----", "API_KEY=abc", "echo $GITHUB_TOKEN", "echo %MY_PASSWORD%",
      "process.env.AWS_SECRET_ACCESS_KEY", "npm --token xyz", "/Users/me/.ssh/id", "cd /home/me/code",
      "C:\\Users\\me\\private", "D:/repo/local", "\\\\host\\share\\id"]) {
      expect(() => writeFlowFile(repo, project, { kind: "project", config: { memoryRules: [value] } })).toThrow();
      expect(() => writeFlowFile(repo, botPath, { kind: "bot", bot: { ...bot, systemPrompt: value } })).toThrow();
      expect(() => writeFlowFile(repo, dagPath, dag("agent_task", { prompt: value }))).toThrow();
      expect(() => writeFlowFile(repo, tsPath, ts(value))).toThrow();
    }
    for (const key of ["apiKey", "accessToken", "env", "environment", "privateKey", "password"]) {
      expect(() => writeFlowFile(repo, dagPath, dag("agent_task", { [key]: "abc" }))).toThrow();
    }
    expect(existsSync(join(repo, ".flow"))).toBe(false);
  });

  it("bounds bytes on read and write, and limits the total across directories", () => {
    expect(() => writeFlowFile(repo, tsPath, ts("字".repeat(MAX_FLOW_FILE_BYTES / 2)))).toThrow();
    writeFlowFile(repo, project, config);
    const dir = join(repo, ".flow", "workflows");
    mkdirSync(dir);
    writeFileSync(join(repo, tsPath), Buffer.alloc(MAX_FLOW_FILE_BYTES + 1, 65));
    expect(() => readFlowFile(repo, tsPath)).toThrow();
    expect(scanFlowFiles(repo).skipped).toContain(tsPath);
    writeFileSync(join(repo, tsPath), "");
    for (let i = 0; i < MAX_FLOW_FILES - 2; i++) writeFileSync(join(dir, i + ".ts"), "");
    expect(() => writeFlowFile(repo, botPath, { kind: "bot", bot })).toThrow();
    writeFileSync(join(dir, "extra.ts"), "");
    const result = scanFlowFiles(repo);
    expect(result.truncated).toBe(true);
    expect(result.files).toHaveLength(MAX_FLOW_FILES);
  });
});

describe("static .flow scan", () => {
  it("marks commands, active DAGs and opaque TS without evaluating a factory or a command", () => {
    vi.stubEnv("FLOW_SCAN_TEST", "untouched");
    const command = "node -e \"require('fs').writeFileSync('executed','yes')\"";
    writeFlowFile(repo, project, { kind: "project", config: {
      defaultVerifyCommand: command, visualVerifyCommand: "node scripts/visual-capture.mjs",
      worktreeSetup: { commands: [" ", "npm ci"] },
    } });
    writeFlowFile(repo, botPath, { kind: "bot", bot });
    writeFlowFile(repo, tsPath, ts("process.env.FLOW_SCAN_TEST = 'ran'; throw Error('factory ran')"));
    for (const kind of ["agent_task", "shell_verify", "decision_gate", "code_step", "team_round"] as const) {
      writeFlowFile(repo, ".flow/workflows/" + kind + ".dag.json", dag(kind));
    }
    const result = scanFlowFiles(repo);
    expect(result.skipped).toEqual([]);
    expect(result.files.find(file => file.kind === "project")?.executionReasons)
      .toEqual(["defaultVerifyCommand", "visualVerifyCommand", "worktreeSetup"]);
    expect(result.files.filter(file => !file.executable).map(file => file.relativePath))
      .toEqual([botPath, ".flow/workflows/decision_gate.dag.json"]);
    expect(result.files.filter(file => file.executable)).toHaveLength(6);
    expect(process.env.FLOW_SCAN_TEST).toBe("untouched");
    expect(existsSync(join(repo, "executed"))).toBe(false);
  });

  it("isolates invalid, binary and sensitive input and ignores blank commands", () => {
    writeFlowFile(repo, project, { kind: "project", config: {
      defaultVerifyCommand: "  ", visualVerifyCommand: "  ", worktreeSetup: { commands: [""] },
    } });
    mkdirSync(join(repo, ".flow", "workflows"));
    mkdirSync(join(repo, ".flow", "bots"));
    writeFileSync(join(repo, tsPath), Buffer.from([0xff]));
    writeFileSync(join(repo, dagPath), "{bad-json}");
    writeFileSync(join(repo, botPath), JSON.stringify({ ...bot, systemPrompt: "secret=do-not-return" }));
    const result = scanFlowFiles(repo);
    expect(result.files).toMatchObject([{ relativePath: project, executable: false }]);
    expect(result.skipped).toEqual([botPath, dagPath, tsPath]);
    expect(JSON.stringify(result)).not.toContain("do-not-return");
  });
});
