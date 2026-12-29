import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { beforeEach, expect, it, vi } from "vitest";
import { githubApi } from "./githubApi.js";

// Exercise the CLI transport as well as the higher-level in-process fixtures.
// No gh process, user profile or authenticated endpoint is used.
const transport = vi.hoisted(() => ({ run: vi.fn(), input: vi.fn() }));
vi.mock("node:child_process", () => ({
  execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: transport.run }),
}));

const request = { method: "POST" as const, path: "repos/org/repo/pulls", body: {
  title: "标题与引用", body: "private draft\n**review** $(echo text)", head: "feature/queue", base: "main",
} };
let output: string;
let failure: unknown;
beforeEach(() => {
  expect(vi.isMockFunction(execFile)).toBe(true);
  output = '{"number":7}';
  failure = undefined;
  transport.input.mockReset();
  transport.run.mockReset().mockImplementation(() => Object.assign(
    failure ? Promise.reject(failure) : Promise.resolve({ stdout: output }),
    { child: { stdin: { on: vi.fn().mockReturnThis(), end: transport.input } } }
  ));
});

it("fixes host and arguments, with the entire user payload on stdin", async () => {
  expect(await githubApi(request)).toEqual({ number: 7 });
  const [file, args, options] = transport.run.mock.calls[0];
  expect(file).toBe("gh");
  expect(args).toEqual(["api", "--hostname", "github.com", "--method", "POST",
    "repos/org/repo/pulls", "--input", "-", "-H", "Accept: application/vnd.github+json"]);
  expect(options.cwd).toBe(homedir());
  expect(options.shell).toBeFalsy();
  expect(options.env.GH_PROMPT_DISABLED).toBe("1");
  expect(options.env.GH_DEBUG).toBe("");
  expect(transport.input).toHaveBeenCalledWith(JSON.stringify(request.body));
});

it("accepts empty success responses but never interprets partial GraphQL data as success", async () => {
  output = "";
  expect(await githubApi(request)).toEqual({});
  output = '{"data":{"repository":{}},"errors":[{"message":"private"}]}';
  await expect(githubApi(request)).rejects.toThrow(/无法确认/);
  output = "not valid JSON";
  await expect(githubApi(request)).rejects.toThrow(/无法确认/);
});

it("reports login, rate limit and uncertain results without echoing stderr, URLs or draft text", async () => {
  for (const [error, reason] of [
    [{ code: "ENOENT" }, "找不到 GitHub CLI"], [{ stderr: "401" }, "gh auth login"],
    [{ stderr: "403 rate limit" }, "限额"], [{ stderr: "403 forbidden" }, "权限"],
    [{ stderr: "HTTP 422" }, "未接受"], [{ killed: true }, "超时"], [{ code: 1 }, "无法确认"],
  ] as const) {
    failure = { ...error, stdout: "https://private.invalid/omitted " + request.body.body };
    const message = await githubApi(request).then(() => "", (e: Error) => e.message);
    expect(message).toContain(reason);
    expect(message).not.toMatch(/private|omitted/);
  }
});
