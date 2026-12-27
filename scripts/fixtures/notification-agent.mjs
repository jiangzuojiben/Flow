// An offline stdio peer. The test releases each real control request using
// an empty marker file so its timing does not depend on machine speed.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [, , root, ...args] = process.argv;
if (args.includes("--version")) {
  console.log("1.0.4");
  process.exit(0);
}
if (!args.includes("--input-format")) process.exit(1);
const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const input = createInterface({ input: process.stdin });
let step = 0;
let last;
let timer;
function request(kind) {
  last = "request-" + step;
  const question = kind === "question";
  send({ type: "control_request", request_id: last, request: {
    subtype: "can_use_tool", tool_name: question ? "AskUserQuestion" : "Write",
    input: question ? { questions: [{ question: "离线问题 " + step }] } : { file_path: "review-" + step + ".txt" },
  } });
}
function advance() {
  for (const kind of ["question", "approval", "withdraw", "finish"]) {
    if (!existsSync(join(root, "next-" + (step + 1) + "-" + kind))) continue;
    step++;
    if (kind === "withdraw") send({ type: "control_cancel_request", request_id: last });
    else if (kind === "finish") {
      clearInterval(timer);
      send({ type: "result", result: "离线回合结束" });
    } else request(kind);
    return;
  }
}
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "user") {
    send({ type: "system", subtype: "init", session_id: "offline-notices" });
    request("question");
    timer = setInterval(advance, 25);
  }
  if (frame.type === "control_response") writeFileSync(join(root, "unexpected-response"), "");
}
clearInterval(timer);
