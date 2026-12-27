// Run only as the child of the isolated test PTY. Keep stdin distinct from
// terminal output: ConPTY may handle focus reports without giving them to us.
import { appendFileSync } from "node:fs";

if (!process.env.FLOW_TERMINAL_ID || !process.stdin.isTTY || !process.argv[2]) throw Error("Missing test PTY");
process.stdin.setRawMode(true);
process.stdin.on("data", data => {
  appendFileSync(process.argv[2], data);
  for (const byte of data) console.log("ACK-" + byte.toString(16).padStart(2, "0"));
});
process.stdin.resume();
console.log("READY-" + process.env.FLOW_TERMINAL_ID);
