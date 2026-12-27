import { spawn } from "cross-spawn";

// Join the per-terminal observation job before starting a Windows provider.
// Inherit ConPTY verbatim, using the same argv handling as structured chat.
const [file, ...args] = process.argv.slice(2);
if (process.env.FLOW_TERMINAL_ID && process.env.FLOW_CLI_JOB === process.env.FLOW_TERMINAL_ID) {
  delete process.env.FLOW_CLI_JOB;
  const job = new URL(import.meta.url.endsWith(".ts") ? "./cmdJob.ts" : "./cmdJob.js", import.meta.url);
  (await import(job.href)).trackCmdLaunch(process.env.FLOW_TERMINAL_ID);
}
const child = spawn(file, args, { stdio: "inherit", shell: false });
child.once("error", error => {
  console.error(error.message);
  process.exitCode = 1;
});
child.once("exit", code => { process.exitCode = code ?? 1; });
process.on("SIGINT", () => { /* ConPTY forwards Ctrl+C to the interactive child. */ });
