import { afterEach, describe, expect, it, vi } from "vitest";
import { agentAttachmentCapabilities, type AgentCliHealth, type ChatImage } from "@flow/shared";
import {
  attachmentCapabilitySummary,
  attachmentText,
  checkLimits,
  compressImageIfNeeded,
  extractLocationMentions,
  parseUserMessageAttachments,
  readAttachments,
  type StageAttachmentFn,
} from "./attachments";
import type { Attachment } from "./desk";

const TINY_PNG_BYTES = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII="),
  c => c.charCodeAt(0),
);

function makeChatImage(byteLen: number, name = "img.png"): ChatImage {
  const bytes = new Uint8Array(byteLen);
  bytes.set(TINY_PNG_BYTES.subarray(0, Math.min(byteLen, TINY_PNG_BYTES.length)));
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return { name, mime: "image/png", base64: btoa(bin) };
}

function makeFile(bytes: Uint8Array | string, name: string, type = ""): File {
  const part: BlobPart = typeof bytes === "string" ? bytes : new Uint8Array(bytes);
  return new File([part], name, { type });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("checkLimits", () => {
  it("keeps legacy 4-image default when capabilities are omitted", () => {
    const img = makeChatImage(100);
    const four: Attachment[] = Array.from({ length: 4 }, (_, i) => ({ name: `${i}.png`, text: "", image: img }));
    expect(() => checkLimits(four)).not.toThrow();
    expect(() => checkLimits([...four, { name: "5.png", text: "", image: img }])).toThrow(/4 张/);
  });

  it("enforces per-Agent capabilities dynamically", () => {
    const img = makeChatImage(100);
    const claudeCaps = agentAttachmentCapabilities("claude");
    const agyCaps = agentAttachmentCapabilities("antigravity");
    const textOnlyCaps = agentAttachmentCapabilities("dsh", {
      providerId: "dsh",
      supportsImageInput: false,
    } as AgentCliHealth);

    const eight: Attachment[] = Array.from({ length: 8 }, (_, i) => ({ name: `${i}.png`, text: "", image: img }));
    expect(() => checkLimits(eight, claudeCaps)).not.toThrow();
    expect(() => checkLimits([...eight, { name: "9.png", text: "", image: img }], claudeCaps)).toThrow(/8 张/);

    const ten: Attachment[] = Array.from({ length: 10 }, (_, i) => ({ name: `${i}.png`, text: "", image: img }));
    expect(() => checkLimits(ten, agyCaps)).not.toThrow();
    expect(() => checkLimits([...ten, { name: "11.png", text: "", image: img }], agyCaps)).toThrow(/10 张/);

    expect(() => checkLimits([{ name: "a.png", text: "", image: img }], textOnlyCaps)).toThrow(/不支持内联图片/);
  });

  it("does not count staged or workspace path references toward the inline text limit", () => {
    const staged: Attachment = {
      name: "giant.fbx",
      text: "",
      media: true,
      delivery: "staged_ref",
      stagedPath: "/tmp/sessions/s1/scratch/attachments/giant.fbx",
      mediaKind: "model3d",
    };
    const wsRef: Attachment = {
      name: "scene.obj",
      text: "assets/scene.obj",
      media: true,
      delivery: "workspace_ref",
      mediaKind: "model3d",
    };
    expect(() => checkLimits([staged, wsRef], agentAttachmentCapabilities("antigravity"))).not.toThrow();
  });
});

describe("compressImageIfNeeded", () => {
  it("keeps images already within maxBytes as inline without re-encoding", async () => {
    const file = makeFile(TINY_PNG_BYTES, "small.png", "image/png");
    const result = await compressImageIfNeeded(file, 1024 * 1024);
    expect(result).not.toBeNull();
    expect(result!.delivery).toBe("inline");
    expect(result!.image.name).toBe("small.png");
    expect(result!.image.mime).toBe("image/png");
    expect(result!.sizeBytes).toBe(file.size);
  });

  it("downscales and re-encodes oversized PNG to WebP when canvas is available", async () => {
    const oversized = makeFile(new Uint8Array(200_000), "hero.png", "image/png");
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 2000, height: 1000, close })));

    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
      getContext() {
        return {
          fillStyle: "",
          fillRect: vi.fn(),
          drawImage: vi.fn(),
        };
      }
      async convertToBlob(opts: { type: string }) {
        return new Blob([new Uint8Array(12_000)], { type: opts.type });
      }
    }
    vi.stubGlobal("OffscreenCanvas", MockOffscreenCanvas);

    const result = await compressImageIfNeeded(oversized, 50_000);
    expect(result).not.toBeNull();
    expect(result!.delivery).toBe("compressed");
    expect(result!.image.mime).toBe("image/webp");
    expect(result!.image.name).toBe("hero.webp");
    expect(result!.sizeBytes).toBe(12_000);
    expect(result!.originalSizeBytes).toBe(200_000);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("returns null when image cannot be compressed under maxBytes", async () => {
    const oversized = makeFile(new Uint8Array(200_000), "huge.png", "image/png");
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 1000, height: 1000, close: vi.fn() })));
    class AlwaysLargeCanvas {
      getContext() {
        return { fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() };
      }
      async convertToBlob(opts: { type: string }) {
        return new Blob([new Uint8Array(150_000)], { type: opts.type });
      }
    }
    vi.stubGlobal("OffscreenCanvas", AlwaysLargeCanvas);

    const result = await compressImageIfNeeded(oversized, 50_000);
    expect(result).toBeNull();
  });
});

describe("readAttachments dynamic routing & staging", () => {
  it("downgrades 3D, texture, HTML, and PDF inside workspace to workspace_ref and outside to staged_ref", async () => {
    const workspace = "D:/Dev/Game";
    const workspaceFile = makeFile(new Uint8Array([1, 2, 3, 4]), "hero.fbx");
    const textureFile = makeFile(new Uint8Array([5, 6, 7, 8]), "albedo.tga");
    const externalPdf = makeFile("%PDF-1.7\n", "design.pdf", "application/pdf");
    const externalHtml = makeFile("<h1>Spec</h1>", "preview.html", "text/html");

    const filePaths = new WeakMap<File, string>([
      [workspaceFile, "D:/Dev/Game/assets/hero.fbx"],
      [textureFile, "D:/Dev/Game/textures/albedo.tga"],
      [externalPdf, "C:/Downloads/design.pdf"],
      [externalHtml, "C:/Downloads/preview.html"],
    ]);
    vi.stubGlobal("window", {
      flowDesktop: {
        getFilePath: (file: File) => filePaths.get(file),
      },
    });

    const stage = vi.fn<StageAttachmentFn>(async inputs =>
      inputs.map((input, idx) => ({
        name: input.name,
        relativePath: `attachments/${idx}-${input.name}`,
        path: `C:/Users/me/.flow-ade/sessions/s1/scratch/attachments/${idx}-${input.name}`,
        mime: input.mime,
        sizeBytes: Buffer.from(input.base64, "base64").length,
      })),
    );

    const attachments = await readAttachments([workspaceFile, textureFile, externalPdf, externalHtml], {
      capabilities: agentAttachmentCapabilities("antigravity"),
      workspace,
      stage,
    });

    expect(attachments).toHaveLength(4);
    expect(attachments[0]).toMatchObject({
      name: "hero.fbx",
      text: "assets/hero.fbx",
      delivery: "workspace_ref",
      media: true,
      mediaKind: "model3d",
    });
    expect(attachments[1]).toMatchObject({
      name: "albedo.tga",
      text: "textures/albedo.tga",
      delivery: "workspace_ref",
      media: true,
      mediaKind: "texture",
    });
    expect(attachments[2]).toMatchObject({
      name: "design.pdf",
      delivery: "staged_ref",
      mediaKind: "pdf",
      stagedPath: "C:/Users/me/.flow-ade/sessions/s1/scratch/attachments/0-design.pdf",
    });
    expect(attachments[3]).toMatchObject({
      name: "preview.html",
      delivery: "staged_ref",
      mediaKind: "html",
      stagedPath: "C:/Users/me/.flow-ade/sessions/s1/scratch/attachments/1-preview.html",
    });
    expect(stage).toHaveBeenCalledTimes(1);

    expect(attachmentText(attachments[0])).toBe('工作区资源 @"assets/hero.fbx"');
    expect(attachmentText(attachments[2])).toBe(
      '临时附件 design.pdf @"C:/Users/me/.flow-ade/sessions/s1/scratch/attachments/0-design.pdf"',
    );
  });

  it("downgrades images to staged_ref when current Agent does not support inline images", async () => {
    const imgFile = makeFile(TINY_PNG_BYTES, "shot.png", "image/png");
    const textOnlyCaps = agentAttachmentCapabilities("dsh", {
      providerId: "dsh",
      supportsImageInput: false,
    } as AgentCliHealth);
    const stage = vi.fn<StageAttachmentFn>(async inputs => [
      {
        name: inputs[0].name,
        relativePath: "attachments/abc-shot.png",
        path: "/tmp/sessions/s1/scratch/attachments/abc-shot.png",
        mime: "image/png",
        sizeBytes: TINY_PNG_BYTES.length,
      },
    ]);

    const result = await readAttachments([imgFile], {
      capabilities: textOnlyCaps,
      workspace: "/repo",
      stage,
    });

    expect(result).toHaveLength(1);
    expect(result[0].image).toBeUndefined();
    expect(result[0].delivery).toBe("staged_ref");
    expect(result[0].stagedPath).toBe("/tmp/sessions/s1/scratch/attachments/abc-shot.png");
    expect(result[0].mediaKind).toBe("image");
  });

  it("auto-compresses oversized PNG for Claude when over 5 MB single-image limit", async () => {
    const bigBytes = new Uint8Array(6 * 1024 * 1024);
    bigBytes.set(TINY_PNG_BYTES);
    const bigPng = makeFile(bigBytes, "big-ui.png", "image/png");
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 3200, height: 1800, close: vi.fn() })));
    class MockOffscreenCanvas {
      getContext() {
        return { fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() };
      }
      async convertToBlob(opts: { type: string }) {
        return new Blob([new Uint8Array(800_000)], { type: opts.type });
      }
    }
    vi.stubGlobal("OffscreenCanvas", MockOffscreenCanvas);

    const result = await readAttachments([bigPng], {
      capabilities: agentAttachmentCapabilities("claude"),
    });

    expect(result).toHaveLength(1);
    expect(result[0].delivery).toBe("compressed");
    expect(result[0].image?.mime).toBe("image/webp");
    expect(result[0].name).toBe("big-ui.webp");
    expect(result[0].sizeBytes).toBe(800_000);
    expect(result[0].originalSizeBytes).toBe(6 * 1024 * 1024);
  });
});

describe("extractLocationMentions", () => {
  it("parses @path, @path:10-25, @path#L10-25, @path:line:col, and quoted paths", () => {
    const text = [
      "请对比 @src/Player.ts:10-25 和 @src/Enemy.ts#L42-L60，",
      '以及 @"assets/my level/Config.json"#L8 和 @src/main.ts:12:4 与 @README.md。',
      "忽略邮箱 dev@example.com 和普通提及 @alice。",
    ].join("\n");

    const mentions = extractLocationMentions(text);
    expect(mentions.map(m => ({
      path: m.path,
      startLine: m.startLine,
      endLine: m.endLine,
      column: m.column,
      rangeLabel: m.rangeLabel,
    }))).toEqual([
      { path: "src/Player.ts", startLine: 10, endLine: 25, column: undefined, rangeLabel: "#L10-25" },
      { path: "src/Enemy.ts", startLine: 42, endLine: 60, column: undefined, rangeLabel: "#L42-60" },
      { path: "assets/my level/Config.json", startLine: 8, endLine: undefined, column: undefined, rangeLabel: "#L8" },
      { path: "src/main.ts", startLine: 12, endLine: undefined, column: 4, rangeLabel: "#L12:4" },
      { path: "README.md", startLine: undefined, endLine: undefined, column: undefined, rangeLabel: "" },
    ]);
  });

  it("ignores attachment reference lines and deduplicates repeated mentions", () => {
    const text = [
      "看 @src/App.tsx#L10-20 再次看 @src/App.tsx:10-20",
      '工作区资源 @"assets/hero.fbx"',
      '临时附件 screen.png @"/tmp/screen.png"',
    ].join("\n");

    const mentions = extractLocationMentions(text);
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toMatchObject({
      path: "src/App.tsx",
      startLine: 10,
      endLine: 20,
      rangeLabel: "#L10-20",
    });
  });
});

describe("parseUserMessageAttachments", () => {
  it("separates workspace refs, staged refs, multi-paragraph text attachments, and location chips", () => {
    const content = [
      "请优化 @src/Physics.ts#L10-25 的碰撞检测",
      "",
      '工作区资源 @"assets/boss.fbx"',
      "",
      '临时附件 perf.html @"/tmp/sessions/s1/scratch/attachments/a1b2-perf.html"',
      "",
      "附件 crash.log",
      "Line 1: NullReferenceException",
      "",
      "Line 3: at Physics.step()",
    ].join("\n");

    const parsed = parseUserMessageAttachments(content);
    expect(parsed.body).toBe("请优化 @src/Physics.ts#L10-25 的碰撞检测");
    expect(parsed.locations).toHaveLength(1);
    expect(parsed.locations[0]).toMatchObject({
      path: "src/Physics.ts",
      startLine: 10,
      endLine: 25,
      rangeLabel: "#L10-25",
    });
    expect(parsed.attachments).toEqual([
      expect.objectContaining({
        kind: "workspace_ref",
        name: "boss.fbx",
        path: "assets/boss.fbx",
        mediaKind: "model3d",
      }),
      expect.objectContaining({
        kind: "staged_ref",
        name: "perf.html",
        path: "/tmp/sessions/s1/scratch/attachments/a1b2-perf.html",
        mediaKind: "html",
      }),
      expect.objectContaining({
        kind: "text_attachment",
        name: "crash.log",
        text: "Line 1: NullReferenceException\n\nLine 3: at Physics.step()",
      }),
    ]);
  });

  it("preserves plain text messages unchanged", () => {
    const parsed = parseUserMessageAttachments("你好，帮我解释这段逻辑。");
    expect(parsed).toEqual({
      body: "你好，帮我解释这段逻辑。",
      attachments: [],
      locations: [],
    });
  });
});

describe("attachmentCapabilitySummary", () => {
  it("formats readable capability summaries", () => {
    expect(attachmentCapabilitySummary("Antigravity", agentAttachmentCapabilities("antigravity"))).toContain("10 张图");
    expect(attachmentCapabilitySummary("Claude", agentAttachmentCapabilities("claude"))).toContain("单张 5 MB");
    const textOnly = attachmentCapabilitySummary(
      "DSH",
      agentAttachmentCapabilities("dsh", { providerId: "dsh", supportsImageInput: false } as AgentCliHealth),
    );
    expect(textOnly).toContain("路径/暂存引用模式");
  });
});
