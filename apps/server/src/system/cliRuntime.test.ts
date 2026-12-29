import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { CliRuntime } from "./cliRuntime.js";

describe("Flow runtime discovery", () => {
  it("keeps one process lease and hands discovery over when the primary handle closes", () => {
    const dir = mkdtempSync(join(tmpdir(), "flow-cli-lease-"));
    const file = join(dir, "cli-runtime.json");
    const first = new CliRuntime(dir);
    const peer = new CliRuntime(dir);
    const independent = new DatabaseSync(join(dir, "runtime.lock"));
    const read = () => JSON.parse(readFileSync(file, "utf8"));
    try {
      first.publish(5111);
      peer.publish(5222);
      expect(read()).toMatchObject({ id: first.id, port: 5111 });
      expect(peer.environment({}, "chat", "worktree")).toMatchObject({
        FLOW_SERVER_URL: "http://127.0.0.1:5222", FLOW_RUNTIME_ID: peer.id,
        FLOW_SESSION_ID: "chat", FLOW_WORKTREE_ID: "worktree",
      });
      expect(() => independent.exec("BEGIN EXCLUSIVE")).toThrow();
      first.close();
      first.close();
      expect(read()).toMatchObject({ id: peer.id, port: 5222 });
      expect(() => independent.exec("BEGIN EXCLUSIVE")).toThrow();
      peer.close();
      expect(existsSync(file)).toBe(false);
      independent.exec("BEGIN EXCLUSIVE; ROLLBACK");
    } finally {
      first.close();
      peer.close();
      independent.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not delete a replacement descriptor or publish a failed startup", () => {
    const dir = mkdtempSync(join(tmpdir(), "flow-cli-lease-"));
    const file = join(dir, "cli-runtime.json");
    const primary = new CliRuntime(dir);
    const other = new CliRuntime(dir);
    try {
      other.close();
      expect(existsSync(file)).toBe(false);
      primary.publish(5333);
      writeFileSync(file, JSON.stringify({ id: "new-owner" }));
      primary.close();
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ id: "new-owner" });
    } finally {
      primary.close();
      other.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
