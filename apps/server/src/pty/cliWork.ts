import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgentProviderId } from "@flow/shared";
import { terminalStart, terminalTree, type TerminalProcess } from "./terminalProcesses.js";

export type CliWork = "agent" | "exited" | "other" | "unknown";

const shell = /^(?:powershell|pwsh|cmd|bash|zsh|sh|fish|wsl)$/i;
const identity = (tree: TerminalProcess[]) => JSON.stringify(tree.map(p => [p.pid, p.parent, p.started, p.name]));

// Only AgentSessionService supplies launch metadata. A terminal title or a
// linkedAgentSessionId supplied to terminal.create cannot prove ownership.
export class CliWorkTracker {
  readonly started: string | undefined;
  private readonly batch: boolean;
  private anchor?: string;
  private observing: boolean;

  constructor(private readonly pid: number, readonly provider: AgentProviderId, private readonly file?: string) {
    this.started = terminalStart(pid);
    this.batch = process.platform === "win32" && !!file && /\.(cmd|bat)$/i.test(file);
    this.observing = this.batch || provider === "mock" || process.platform !== "win32";
  }

  // Flow Mock runs in a reusable shell. Batch launches use node -> cmd ->
  // program. Pin the initial program once, before a later job can replace it
  // (including another node.exe). Output only tells us when to sample.
  observe(output: string) {
    if (!this.observing) return;
    if (this.provider === "mock" ? !output.includes("mock-cli>") : !stripVTControlCharacters(output).trim()) return;
    this.observing = false;
    const tree = terminalTree(this.pid);
    if (!tree || !this.started || tree[0].started !== this.started) return;
    if (this.file && !this.batch) {
      // A POSIX script may exec its interpreter before it first writes.
      this.anchor = identity([tree[0]]);
      return;
    }
    const child = this.batch ? tree[2] : tree[1];
    if (!child || this.batch && (tree[1].name !== "cmd" || child.parent !== tree[1].pid)) return;
    const expected = this.file && basename(this.file).replace(/\.(cmd|bat)$/i, "").toLowerCase();
    if (child.name === "node" || child.name === expected || child.name === this.provider) {
      // Pin the native binary too if the initial npm launcher runs one.
      // A same-named child started later is still a different job.
      const native = this.batch && tree[3]?.parent === child.pid && tree[3].name === this.provider;
      this.anchor = identity(tree.slice(0, native ? 4 : this.batch ? 3 : 2));
    }
  }

  input(data: string) {
    if (/[\r\n\x03\x04]/.test(data)) this.observing = false;
  }

  inspect(): { verdict: CliWork; fingerprint?: string } {
    const tree = terminalTree(this.pid);
    const started = tree?.[0].started ?? terminalStart(this.pid);
    if (this.started && started && started !== this.started) throw new Error("终端进程已变更，已保留终端。");
    if (!tree) return { verdict: "unknown", fingerprint: started };
    const fingerprint = identity(tree);
    if (!this.started) return { verdict: "unknown", fingerprint };

    if (this.provider === "mock" || this.batch) {
      if (tree.length === 1 && this.anchor && !this.batch) return { verdict: "exited" };
      if (!this.anchor) return { verdict: "unknown", fingerprint };
      return { verdict: fingerprint === this.anchor ? "agent" : "other", fingerprint };
    }

    if (tree.length > 1) return { verdict: "other", fingerprint };
    const name = tree[0].name;
    const expected = this.file && basename(this.file).replace(/\.exe$/i, "").toLowerCase();
    // POSIX exec can replace the program while retaining the PID.
    const original = this.anchor ? this.anchor === fingerprint : name.toLowerCase() === expected;
    return { verdict: !shell.test(name) && original ? "agent" : "unknown", fingerprint };
  }
}
