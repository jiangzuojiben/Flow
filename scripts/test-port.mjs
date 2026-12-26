import { randomInt } from "node:crypto";
import { once } from "node:events";

// Windows can allocate 5060/5061 for port 0. Chromium rejects those ports.
// Reserve an actual listener before handing its port to a child process.
export async function bindTestPort(server, except = 0) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const port = randomInt(20_000, 48_000);
    if (port === except) continue;
    try {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      return port;
    } catch (error) {
      if (!["EADDRINUSE", "EACCES"].includes(error.code)) throw error;
    }
  }
  throw new Error("No free test port");
}
