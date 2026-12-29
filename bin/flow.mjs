#!/usr/bin/env node
// Development checkout. Packaged builds ship the self-contained bundle here.
import { existsSync } from "node:fs";
const entry = new URL("../apps/cli/dist/flow.mjs", import.meta.url);
if (!existsSync(entry)) await import("../scripts/build-cli.mjs");
await import(entry.href);
