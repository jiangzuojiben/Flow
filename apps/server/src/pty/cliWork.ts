import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgentProviderId } from "@flow/shared";
import { initialCmdTree } from "./cmdJob.js";
import { terminalStart, terminalTree, type TerminalProcess } from "./terminalProcesses.js";

type CliWork = { verdict: "agent" | "other"; tree: TerminalProcess[] }
  | { verdict: "exited"; tree: TerminalProcess[] } | { verdict: "unknown" };

const shell = /^(?:powershell|pwsh|cmd|bash|zsh|sh|fish|wsl)$/i;
const identity = (tree: TerminalProcess[]) => JSON.stringify(tree.map(p => [p.pid, p.parent, p.started, p.name]));

// Only AgentSessionService supplies launch metadata. A terminal title or a
// linkedAgentSessionId supplied to terminal.create cannot prove ownership.
export class CliWorkTracker {
  readonly started: string | undefined;
  private readonly batch: boolean;
  private anchor?: string;
  private observing: boolean;

  constructor(private readonly pid: number, readonly provider: AgentProviderId, private readonly file?: string,
    private readonly terminalId?: string) {
    this.started = terminalStart(pid);
    this.batch = process.platform === "win32" && !!file && /\.(cmd|bat)$/i.test(file);
    this.observing = provider === "mock" || process.platform !== "win32";
  }

  // Flow Mock starts in a reusable shell with a known prompt. A .cmd
  // launch has no such marker: its first output can belong to a later job.
  observe(output: string) {
    if (!this.observing) return;
    if (this.provider === "mock" ? !output.includes("mock-cli>") : !stripVTControlCharacters(output).trim()) return;
    this.observing = false;
    const tree = terminalTree(this.pid);
    if (!tree?.length || !this.started || tree[0].started !== this.started) return;
    if (this.file) {
      // A POSIX script may exec its interpreter before it first writes.
      this.anchor = identity([tree[0]]);
      return;
    }
    if (tree[1]?.name === "node") this.anchor = identity(tree.slice(0, 2));
  }

  input(data: string) {
    if (/[\r\n\x03\x04]/.test(data)) this.observing = false;
  }

  inspect(): CliWork {
    const tree = terminalTree(this.pid);
    if (!tree?.length || !this.started || tree.some(p => !p.started)) return { verdict: "unknown" };
    if (tree[0].started !== this.started) throw new Error("终端进程已变更，已保留终端。");
    if (process.platform === "win32" && this.file) {
      if (!this.terminalId || tree.length < (this.batch ? 3 : 2)) return { verdict: "unknown" };
      const initial = initialCmdTree(this.terminalId, tree.map(p => p.pid));
      if (initial === undefined) return { verdict: "unknown" };
      const [shim, cmd, program, native] = tree;
      if (!this.batch) {
        const expected = basename(this.file).replace(/\.exe$/i, "").toLowerCase();
        if (shell.test(cmd.name) && tree.length === 2) return { verdict: "unknown" };
        const original = initial && tree.length === 2 && cmd.parent === shim.pid && cmd.name === expected;
        return { verdict: original ? "agent" : "other", tree };
      }
      const expected = basename(this.file).replace(/\.(cmd|bat)$/i, "").toLowerCase();
      const original = initial && cmd.name === "cmd" && cmd.parent === shim.pid && program.parent === cmd.pid &&
        ["node", expected, this.provider].includes(program.name) && (tree.length === 3 ||
          tree.length === 4 && program.name === "node" && native.parent === program.pid && native.name === this.provider);
      return { verdict: original ? "agent" : "other", tree };
    }

    if (this.provider === "mock") {
      if (!this.anchor) return { verdict: "unknown" };
      if (tree.length === 1) return { verdict: "exited", tree };
      return { verdict: identity(tree) === this.anchor ? "agent" : "other", tree };
    }

    if (tree.length > 1) return { verdict: "other", tree };
    const name = tree[0].name;
    const expected = this.file && basename(this.file).replace(/\.exe$/i, "").toLowerCase();
    // POSIX exec can replace the program while retaining the PID.
    const original = this.anchor ? this.anchor === identity(tree) : name.toLowerCase() === expected;
    return !shell.test(name) && original ? { verdict: "agent", tree } : { verdict: "unknown" };
  }
}
