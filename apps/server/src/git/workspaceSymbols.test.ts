import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { WorktreeRecord } from "@flow/shared";
import { WorkspaceIndexes } from "./workspaceIndex.js";
import { searchSymbols } from "./workspaceSymbols.js";

let root: string;
let wt: WorktreeRecord;
const index = new WorkspaceIndexes(() => {});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flow-symbols-"));
  wt = { id: "local", path: join(root, "tree"), baseCommit: "NONE" } as WorktreeRecord;
  mkdirSync(wt.path);
});
afterEach(() => {
  index.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});
const write = (path: string, source: string) => writeFileSync(join(wt.path, path), source);

it("distinguishes TS/TSX declarations from references and literals with exact UTF16 positions", async () => {
  write("a.ts", [
    "// function nextJob() {}", "/*", "export function nextJob() {}", "*/",
    "const fake = 'function nextJob() {}';", "nextJob()", "export function nextJob() {}",
    "export type NextJobInput = {}", "export interface NextJobData {}", "export enum Job { Ready }",
    "export default class JobRunner {}", "const template = \x60", "function nextJob() {}", "\x60;",
  ].join("\r\n"));
  write("b.tsx", "export const nextJob = () => <div />;");
  write("fake.js", "function nextJob() {}");
  const { matches } = await searchSymbols(index, wt, "nextJob");
  expect(matches.map(m => [m.path, m.line, m.column])).toEqual([
    ["a.ts", 7, 17], ["b.tsx", 1, 14], ["a.ts", 8, 13], ["a.ts", 9, 18],
  ]);
  expect((await searchSymbols(index, wt, "Job")).matches.map(m => m.name)).toContain("JobRunner");
});

it("distinguishes exported aliases from ordinary references and JSX examples", async () => {
  write("view.tsx", [
    "const view = <pre>", "export function nextJob() {{}}", "</pre>;",
    "export { local as nextJob, other as alias }", "export { nextJob }",
  ].join("\n"));
  expect((await searchSymbols(index, wt, "nextJob")).matches).toEqual([
    { name: "nextJob", kind: "导出", path: "view.tsx", line: 4, column: 19 },
  ]);
});

it("respects ignored paths, hard links, junctions, size and result limits", async () => {
  mkdirSync(join(wt.path, "node_modules"));
  const code = "export function nextJob() {}\n";
  write("node_modules/private.ts", code);
  write("big.ts", code + " ".repeat(270000));
  writeFileSync(join(root, "outside.ts"), code);
  linkSync(join(root, "outside.ts"), join(wt.path, "hard.ts"));
  symlinkSync(root, join(wt.path, "redirect"), "junction");
  expect((await searchSymbols(index, wt, "nextJob")).matches).toEqual([]);
  write("many.ts", Array.from({ length: 105 }, (_, i) => "export const nextJob" + i + " = 1;\n").join(""));
  index.invalidate(wt.id);
  const result = await searchSymbols(index, wt, "nextJob");
  expect(result.truncated).toBe(true);
  expect(result.matches).toHaveLength(100);
  await expect(searchSymbols(index, wt, "../")).rejects.toThrow();
  const controller = new AbortController();
  const pending = searchSymbols(index, wt, "nextJob", controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow();
});

it("uses Git exclusions", async () => {
  execFileSync("git", ["init", "-q"], { cwd: wt.path, windowsHide: true, stdio: "ignore" });
  wt.baseCommit = "HEAD";
  write(".gitignore", "private.ts\n");
  write("private.ts", "export const nextJob = 1");
  write("public.ts", "export const nextJob = 2");
  expect((await searchSymbols(index, wt, "nextJob")).matches.map(m => m.path)).toEqual(["public.ts"]);
});
