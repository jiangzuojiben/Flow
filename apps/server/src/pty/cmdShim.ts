import { spawn } from "cross-spawn";

// node-pty launches executables, while npm on Windows installs .cmd files.
// Inherit ConPTY verbatim, using the same argv handling as structured chat.
const [file, ...args] = process.argv.slice(2);
const child = spawn(file, args, { stdio: "inherit", shell: false });
child.once("error", error => {
  console.error(error.message);
  process.exitCode = 1;
});
child.once("exit", code => { process.exitCode = code ?? 1; });
process.on("SIGINT", () => { /* ConPTY forwards Ctrl+C to the interactive child. */ });
