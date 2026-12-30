import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { check } from "@flow/shared/plugin-node";

export type Credential =
  | { type: "key"; token: string }
  | { type: "oauth"; token: string; clientId: string; refresh?: string; expiresAt: number };

// Windows DPAPI uses the logged-in user's key. Bind each credential to its
// reviewed plugin and endpoint so a copied row cannot authorize a new server.
function windowsProtection() {
  const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  const crypto = koffi.load("Crypt32.dll");
  const free = koffi.load("Kernel32.dll").func("void * __stdcall LocalFree(void *)");
  const blob = koffi.struct({ length: "uint32_t", bytes: "void *" });
  const signature = [koffi.pointer(blob), "void *", koffi.pointer(blob), "void *", "void *", "uint32_t",
    koffi.out(koffi.pointer(blob))];
  const protect = crypto.func("__stdcall", "CryptProtectData", "int", signature);
  const unprotect = crypto.func("__stdcall", "CryptUnprotectData", "int", signature);
  return (data: Buffer, scope: string, encrypt: boolean) => {
    const entropy = Buffer.from("Flow.plugin.v1:" + scope);
    const output = { length: 0, bytes: null };
    const ok = (encrypt ? protect : unprotect)({ length: data.length, bytes: data }, null,
      { length: entropy.length, bytes: entropy }, null, null, 1 /* CRYPTPROTECT_UI_FORBIDDEN */, output);
    check(ok && output.bytes && output.length, "无法使用 Windows 凭据保护，请重新连接插件。");
    try {
      const view = Buffer.from(koffi.view(output.bytes, output.length));
      const copy = Buffer.from(view);
      view.fill(0);
      return copy;
    } finally { free(output.bytes); }
  };
}

let dpapi: ReturnType<typeof windowsProtection> | undefined;

export class PluginCredentials {
  private readonly volatile = new Map<string, Credential>();
  readonly storage = process.platform === "win32" ? "windows" : "memory";
  constructor(private db: DatabaseSync) {
    db.exec("CREATE TABLE IF NOT EXISTS plugin_credentials (scope TEXT PRIMARY KEY, value BLOB NOT NULL)");
  }

  get(scope: string): Credential | undefined {
    if (this.storage === "memory") return this.volatile.get(scope);
    const row = this.db.prepare("SELECT value FROM plugin_credentials WHERE scope=?").get(scope);
    if (!row) return;
    const buffer = (dpapi ??= windowsProtection())(Buffer.from(row.value as Uint8Array), scope, false);
    try { return JSON.parse(buffer.toString("utf8")); }
    finally { buffer.fill(0); }
  }

  set(scope: string, value: Credential) {
    if (this.storage === "memory") {
      this.volatile.set(scope, value);
      return;
    }
    const buffer = Buffer.from(JSON.stringify(value));
    try {
      const encrypted = (dpapi ??= windowsProtection())(buffer, scope, true);
      this.db.prepare("INSERT OR REPLACE INTO plugin_credentials (scope, value) VALUES (?,?)").run(scope, encrypted);
    } finally { buffer.fill(0); }
  }

  remove(scope: string) {
    this.volatile.delete(scope);
    this.db.prepare("DELETE FROM plugin_credentials WHERE scope=?").run(scope);
  }
}
