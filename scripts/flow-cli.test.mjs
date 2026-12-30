import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Ajv } from "ajv";
import { commandSchemas } from "./cli-schema.mjs";
import { pathChange } from "../apps/cli/src/installation.ts";
import { current, project, session, worktree } from "../apps/cli/src/selectors.ts";
import { TerminalScreen } from "../apps/cli/src/terminals.ts";

let Args, contract, specs, output;
const schemas = commandSchemas(resolve(import.meta.dirname, ".."));
beforeAll(async () => {
  vi.stubGlobal("__FLOW_SCHEMAS__", schemas);
  vi.stubGlobal("__FLOW_VERSION__", "test");
  ({ Args } = await import("../apps/cli/src/args.ts"));
  contract = await import("../apps/cli/src/contract.ts");
  specs = await import("../apps/cli/src/specs.ts");
  output = await import("../apps/cli/src/output.ts");
});
afterAll(() => vi.unstubAllGlobals());

describe("Flow terminal screen", () => {
  it("tracks visible changes across split VT sequences, repaints, resize and gaps in scrollback", async () => {
    const screen = new TerminalScreen();
    let nextCursor = 0;
    const update = (data, cols = 40) => {
      nextCursor += data.length;
      return screen.update({ data, nextCursor, terminal: { cols, rows: 8 } });
    };
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(1000);
      expect(await update("Ready")).toBe("Ready");
      now.mockReturnValue(2000);
      expect(await update("\rReady\x1b[?25l\x1b[")).toBe("Ready");
      expect(await update("1;1H")).toBe("Ready");
      expect(screen.changedAt).toBe(1000);
      expect(await update("Start")).toBe("Start");
      expect(screen.changedAt).toBe(2000);
      now.mockReturnValue(3000);
      await update("", 44);
      expect(screen.changedAt).toBe(3000);
      nextCursor += 300000;
      expect(await update("OK", 44)).toBe("OK");
      await expect(update("x", 1001)).rejects.toThrow();
    } finally { now.mockRestore(); screen.dispose(); }
  });
});

describe("Flow CLI discovery", () => {
  it("compiles all commands from the shared discriminated union without losing required fields", () => {
    const ajv = new Ajv({ ownProperties: true });
    expect(Object.keys(schemas).length).toBeGreaterThan(100);
    for (const [method, schema] of Object.entries(schemas)) {
      expect(ajv.validateSchema(schema), method).toBe(true);
      expect(schema.properties.type.const).toBe(method);
      const validate = ajv.compile(schema);
      expect(validate({ type: method, extra: true }), method).toBe(false);
      const spec = new Args(["rpc", method, "--help"]).spec;
      expect(spec.method).toBe(method);
      for (const key of Object.keys(schema.properties)) {
        if (key !== "type") expect(spec.flags, method).toHaveProperty(contract.kebab(key));
      }
    }
    expect(schemas["session.create"].properties.initialPrompt.type).toBe("string");
    expect(schemas["session.queue"].properties.operation.anyOf.length).toBeGreaterThan(4);
    expect(schemas["worktree.integrate"].properties.change.anyOf.length).toBeGreaterThan(1);
  });

  it("round-trips every advertised command, positional argument, alias and help page", () => {
    for (const spec of output.discovery().commands) {
      const parsed = new Args([...spec.path.split(" "), "--help"]);
      expect(parsed.path, spec.path).toBe(spec.path);
      expect(parsed.spec.summary, spec.path).toBeTruthy();
      expect(output.help(parsed)).toContain(spec.usage);
      for (const arg of spec.args) expect(spec.flags, spec.path).toHaveProperty(arg);
    }
    for (const [alias, canonical] of Object.entries(specs.aliases)) {
      const parsed = new Args(["help", ...alias.split(" ")]);
      expect(parsed.path, alias).toBe(canonical);
      expect(output.help(parsed)).toBeTruthy();
    }
  });

  it("supports positional and named selectors, short flags, literal text, seconds and JSON arrays", () => {
    const a = new Args(["-j", "agent", "send", "--session", "id", "--timeout", "1.5", "--", "--literal"]);
    expect(a.bool("json")).toBe(true);
    expect(a.require("prompt")).toBe("--literal");
    expect(a.int("timeout-ms", 1, 1, 10000)).toBe(1500);
    expect(new Args(["terminal", "rename", "--id", "t", "hello"]).require("title")).toBe("hello");
    expect(new Args(["approval", "answer", "q", '[["a","b"]]']).flags.get("answers")).toEqual([["a","b"]]);
    expect(new Args(["worktree", "stage", "file", "--staged=false"]).flags.get("staged")).toBe(false);
    expect(new Args(["chat", "rename", "--session", "a", "--name", "新的名称"]).require("name")).toBe("新的名称");
    expect(new Args(["file", "check", "README", "revision"]).optional("version")).toBe("revision");
    expect(new Args(["agent", "launch", "--focus"]).bool("activate")).toBe(true);
    expect(new Args(["worktree", "set", "--display-name", "联调"]).require("name")).toBe("联调");
    expect(new Args(["terminal", "send", "--interrupt"]).bool("ctrl-c")).toBe(true);
    expect(new Args(["agent", "send", "--interrupt"]).has("ctrl-c")).toBe(false);
  });

  it.each([
    ["agent", "read", "--id", "a", "--id", "b"],
    ["agent", "launch", "--activate", "--focus"],
    ["terminal", "send", "--ctrl-c", "--interrupt"],
    ["terminal", "read", "--terminal="],
    ["agent", "wait", "--timeout", "3", "--timeout-ms", "200"],
    ["status", "--port", "99999"],
    ["status", "--server", "http://localhost:1234", "--port", "1234"],
    ["rpc", "not-a-method"],
    ["agent", "launch", "--prompt", "--json"],
    ["project", "remove", "--repo="],
    ["__proto__"], ["constructor", "--help"], ["terminal", "list", "--constructor"],
  ].map(tokens => [tokens]))("rejects ambiguous or malformed input %j", tokens => {
    expect(() => new Args(tokens)).toThrow();
  });

  it("protects destructive nested operations even through raw RPC", () => {
    const guarded = command => contract.needsConfirmation(command.type, command);
    expect(guarded({ type: "terminal.close" })).toBe(true);
    expect(guarded({ type: "ticket.split.publish" })).toBe(true);
    expect(guarded({ type: "ticket.create" })).toBe(true);
    expect(guarded({ type: "review.notes", operation: { action: "remove" } })).toBe(true);
    expect(guarded({ type: "review.notes", operation: { action: "list" } })).toBe(false);
    expect(guarded({ type: "session.queue", operation: { action: "sendNow", sendNow: { kind: "interrupt" } } })).toBe(true);
    expect(guarded({ type: "team.tasks.control", command: { action: "stop" } })).toBe(true);
    expect(guarded({ type: "team.tasks.control", command: { action: "pause" } })).toBe(false);
  });

  it("documents flow-tickets proposal cards in the shipped flow-cli skill", () => {
    const skill = readFileSync(resolve(import.meta.dirname, "../apps/cli/skills/flow-cli/SKILL.md"), "utf8");
    expect(skill).toContain("```flow-tickets");
    expect(skill).toContain("flow ticket split publish");
    expect(skill).toContain("--yes");
    expect(specs.registry.get("ticket split publish")?.flags.yes).toBe("boolean");
    expect(specs.registry.get("ticket create")?.flags.yes).toBe("boolean");
  });
});

describe("Flow selectors and launch paths", () => {
  const state = {
    projects: [{ id: "p1", name: "project", repoPath: resolve("repo") }, { id: "p2", name: "project", repoPath: resolve("other") }],
    worktrees: [
      { id: "m", projectId: "p1", path: resolve("repo"), name: "main", branch: "main", isMainCheckout: true },
      { id: "sub", projectId: "p2", path: resolve("repo/child"), name: "main", branch: "other" },
    ],
    agentSessions: [{ id: "s", title: "A" }],
  };
  it("prefers the deepest matching root and rejects ambiguous names and path lookalikes", () => {
    expect(current(state, resolve("repo/child/src"), "m").id).toBe("sub");
    expect(current(state, resolve("elsewhere"), "m").id).toBe("m");
    expect(() => current(state, resolve("repo-other"), "")).toThrow();
    expect(() => project(state, "project")).toThrow();
    expect(() => project(state, "path:")).toThrow();
    expect(() => worktree(state, "main")).toThrow();
    expect(worktree(state, "name:main", "id:p1").id).toBe("m");
    expect(worktree(state, "branch:other").id).toBe("sub");
    expect(session(state, "flow_session_id:s").title).toBe("A");
  });

  it("updates only its own directory and preserves Unicode, expandable and empty PATH entries", () => {
    const dir = "C:\\开发 目录\\Flow\\resources\\bin";
    const prior = "%USERPROFILE%\\bin;;\"C:\\目录 空格\";C:\\Tools;";
    const { next } = pathChange(prior, dir, "install");
    expect(pathChange(next, dir.toUpperCase() + "\\", "install").next).toBe(next);
    expect(pathChange(next, dir, "uninstall").next).toBe(prior);
    expect(pathChange("", dir, "install").next).toBe(dir);
    expect(pathChange(dir, dir, "uninstall").next).toBe("");
  });
});
