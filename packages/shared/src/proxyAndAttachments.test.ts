import { describe, expect, it } from "vitest";
import {
  agentAttachmentCapabilities,
  buildConfiguredProxyEnv,
  DEFAULT_NETWORK_PROXY,
  isCompanionMedia,
  LOOPBACK_NO_PROXY,
  mediaKind,
  mediaType,
  mergeLoopbackNoProxy,
  normalizeProxyUrl,
  sanitizeProxyUrl,
  summarizeNetworkProxy,
  validateImages,
  type AgentCliHealth,
  type ChatImage,
  type NetworkProxySettings,
} from "./index.js";

const MB = 1024 * 1024;

function makePng(totalBytes: number, name = "sample.png"): ChatImage {
  const buf = Buffer.alloc(Math.max(16, totalBytes));
  // PNG 8-byte magic header
  Buffer.from("89504e470d0a1a0a", "hex").copy(buf, 0);
  return { name, mime: "image/png", base64: buf.toString("base64") };
}

function makeHealth(overrides: Partial<AgentCliHealth> & Pick<AgentCliHealth, "providerId">): AgentCliHealth {
  return {
    displayName: overrides.providerId,
    installed: true,
    supportsStructuredChat: true,
    supportsInteractiveCli: true,
    supportsSessionResume: true,
    ...overrides,
  };
}

describe("agentAttachmentCapabilities", () => {
  it("disables inline images when supportsImages is false while keeping pathReferences", () => {
    expect(agentAttachmentCapabilities("dsh")).toEqual({
      inlineImages: false,
      maxImages: 0,
      maxSingleImageBytes: 0,
      maxTotalImageBytes: 0,
      pathReferences: true,
      autoCompressImages: false,
    });

    const probedNoImage = makeHealth({ providerId: "claude", supportsImageInput: false });
    expect(agentAttachmentCapabilities("claude", probedNoImage)).toEqual({
      inlineImages: false,
      maxImages: 0,
      maxSingleImageBytes: 0,
      maxTotalImageBytes: 0,
      pathReferences: true,
      autoCompressImages: false,
    });
  });

  it("returns provider-specific limits for antigravity, gemini, codex, claude, and fallback agents", () => {
    expect(agentAttachmentCapabilities("antigravity")).toEqual({
      inlineImages: true,
      maxImages: 10,
      maxSingleImageBytes: 10 * MB,
      maxTotalImageBytes: 24 * MB,
      pathReferences: true,
      autoCompressImages: true,
    });
    expect(agentAttachmentCapabilities("gemini")).toEqual(agentAttachmentCapabilities("antigravity"));

    expect(agentAttachmentCapabilities("codex")).toEqual({
      inlineImages: true,
      maxImages: 10,
      maxSingleImageBytes: 16 * MB,
      maxTotalImageBytes: 32 * MB,
      pathReferences: true,
      autoCompressImages: true,
    });

    expect(agentAttachmentCapabilities("claude")).toEqual({
      inlineImages: true,
      maxImages: 8,
      maxSingleImageBytes: 5 * MB,
      maxTotalImageBytes: 20 * MB,
      pathReferences: true,
      autoCompressImages: true,
    });

    for (const id of ["mock", "pi", "kimi"] as const) {
      expect(agentAttachmentCapabilities(id)).toEqual({
        inlineImages: true,
        maxImages: 6,
        maxSingleImageBytes: 6 * MB,
        maxTotalImageBytes: 16 * MB,
        pathReferences: true,
        autoCompressImages: true,
      });
    }

    const dshWithImages = makeHealth({ providerId: "dsh", supportsImageInput: true });
    expect(agentAttachmentCapabilities("dsh", dshWithImages)).toEqual({
      inlineImages: true,
      maxImages: 6,
      maxSingleImageBytes: 6 * MB,
      maxTotalImageBytes: 16 * MB,
      pathReferences: true,
      autoCompressImages: true,
    });
  });
});

describe("network proxy helpers", () => {
  it("exports expected defaults and loopback exclusions", () => {
    expect(LOOPBACK_NO_PROXY).toEqual(["127.0.0.1", "localhost", "::1"]);
    expect(DEFAULT_NETWORK_PROXY).toMatchObject({
      mode: "system",
      httpProxy: "",
      httpsProxy: "",
      allProxy: "",
      noProxy: "127.0.0.1,localhost,::1",
      applyToAgents: true,
      applyToTerminals: true,
      applyToServerRequests: true,
      applyToBrowser: true,
    });
  });

  it("validates and normalizes proxy URLs while rejecting unsupported protocols", () => {
    expect(normalizeProxyUrl("  ")).toBe("");
    expect(normalizeProxyUrl("  http://127.0.0.1:7890/  ")).toBe("http://127.0.0.1:7890");
    expect(normalizeProxyUrl("https://user:pass@proxy.example.com:8443")).toBe(
      "https://user:pass@proxy.example.com:8443",
    );
    expect(normalizeProxyUrl("socks5://127.0.0.1:7891")).toBe("socks5://127.0.0.1:7891");
    expect(normalizeProxyUrl("socks5h://alice:secret@127.0.0.1:7891")).toBe(
      "socks5h://alice:secret@127.0.0.1:7891",
    );
    expect(() => normalizeProxyUrl("ftp://127.0.0.1:21")).toThrow();
    expect(() => normalizeProxyUrl("http://127.0.0.1:7890\nfoo")).toThrow();
    expect(() => normalizeProxyUrl("not-a-url")).toThrow();
  });

  it("redacts passwords in sanitizeProxyUrl and summarizeNetworkProxy", () => {
    expect(sanitizeProxyUrl("")).toBe("");
    expect(sanitizeProxyUrl("  http://127.0.0.1:7890/ ")).toBe("http://127.0.0.1:7890");
    expect(sanitizeProxyUrl("http://alice:supersecret@127.0.0.1:7890")).toBe(
      "http://alice:***@127.0.0.1:7890",
    );
    expect(sanitizeProxyUrl("socks5://bob:pw123@proxy.local:1080")).toBe(
      "socks5://bob:***@proxy.local:1080",
    );
    expect(sanitizeProxyUrl("http://alice:p@ss@bad host:8080")).not.toContain("p@ss");

    const summary = summarizeNetworkProxy(
      {
        ...DEFAULT_NETWORK_PROXY,
        mode: "manual",
        httpProxy: "http://alice:secret@127.0.0.1:7890",
        httpsProxy: "http://127.0.0.1:7890",
        noProxy: "*.corp.local",
      },
      "2026-12-30T00:00:00.000Z",
    );
    expect(summary.httpProxy).toBe("http://alice:***@127.0.0.1:7890");
    expect(summary.httpsProxy).toBe("http://127.0.0.1:7890");
    expect(summary.noProxy).toBe("127.0.0.1,localhost,::1,*.corp.local");
    expect(summary.hasCredentials).toBe(true);
    expect(summary.updatedAt).toBe("2026-12-30T00:00:00.000Z");
  });

  it("always merges loopback addresses into NO_PROXY without duplicates", () => {
    expect(mergeLoopbackNoProxy()).toBe("127.0.0.1,localhost,::1");
    expect(mergeLoopbackNoProxy("")).toBe("127.0.0.1,localhost,::1");
    expect(mergeLoopbackNoProxy("LOCALHOST; *.internal.local, 10.0.0.0/8 127.0.0.1")).toBe(
      "127.0.0.1,localhost,::1,*.internal.local,10.0.0.0/8",
    );
  });

  it("keeps baseEnv in system mode and clears inherited proxy vars in direct mode", () => {
    const base = {
      PATH: "/usr/bin",
      HTTP_PROXY: "http://sys:8080",
      http_proxy: "http://sys:8080",
      HTTPS_PROXY: "http://sys:8443",
      all_proxy: "socks5://sys:1080",
      No_Proxy: "example.com",
    };

    const sysEnv = buildConfiguredProxyEnv({ ...DEFAULT_NETWORK_PROXY, mode: "system" }, base);
    expect(sysEnv).toEqual(base);

    const directEnv = buildConfiguredProxyEnv({ ...DEFAULT_NETWORK_PROXY, mode: "direct" }, base);
    expect(directEnv.PATH).toBe("/usr/bin");
    expect(directEnv.HTTP_PROXY).toBeUndefined();
    expect(directEnv.http_proxy).toBeUndefined();
    expect(directEnv.HTTPS_PROXY).toBeUndefined();
    expect(directEnv.https_proxy).toBeUndefined();
    expect(directEnv.ALL_PROXY).toBeUndefined();
    expect(directEnv.all_proxy).toBeUndefined();
    expect(directEnv.NO_PROXY).toBeUndefined();
    expect(directEnv.no_proxy).toBeUndefined();
    expect(directEnv.No_Proxy).toBeUndefined();
  });

  it("writes synchronized upper/lower proxy vars with loopback NO_PROXY in manual mode", () => {
    const settings: NetworkProxySettings = {
      ...DEFAULT_NETWORK_PROXY,
      mode: "manual",
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7890",
      allProxy: "",
      noProxy: ".corp.local",
    };
    const env = buildConfiguredProxyEnv(settings, {
      PATH: "/bin",
      ALL_PROXY: "socks5://stale:1080",
    });

    expect(env.PATH).toBe("/bin");
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.http_proxy).toBe("http://127.0.0.1:7890");
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.https_proxy).toBe("http://127.0.0.1:7890");
    expect(env.ALL_PROXY).toBeUndefined();
    expect(env.all_proxy).toBeUndefined();
    expect(env.NO_PROXY).toBe("127.0.0.1,localhost,::1,.corp.local");
    expect(env.no_proxy).toBe("127.0.0.1,localhost,::1,.corp.local");
  });

  it("never overwrites proxy variables explicitly set in agentOverrides", () => {
    const manual: NetworkProxySettings = {
      ...DEFAULT_NETWORK_PROXY,
      mode: "manual",
      httpProxy: "http://global:7890",
      httpsProxy: "http://global:7890",
      allProxy: "socks5://global:7891",
      noProxy: ".corp.local",
    };

    const manualEnv = buildConfiguredProxyEnv(
      manual,
      { HTTP_PROXY: "http://sys:1", https_proxy: "http://sys:2" },
      { HTTPS_PROXY: "http://agent-only:9999", no_proxy: "custom.local" },
    );
    expect(manualEnv.HTTP_PROXY).toBe("http://global:7890");
    expect(manualEnv.http_proxy).toBe("http://global:7890");
    expect(manualEnv.HTTPS_PROXY).toBe("http://agent-only:9999");
    expect(manualEnv.https_proxy).toBe("http://agent-only:9999");
    expect(manualEnv.ALL_PROXY).toBe("socks5://global:7891");
    expect(manualEnv.NO_PROXY).toBe("custom.local");
    expect(manualEnv.no_proxy).toBe("custom.local");

    const directEnv = buildConfiguredProxyEnv(
      { ...DEFAULT_NETWORK_PROXY, mode: "direct" },
      { HTTP_PROXY: "http://sys:1", HTTPS_PROXY: "http://sys:2" },
      { HTTP_PROXY: "http://agent-direct-override:8888" },
    );
    expect(directEnv.HTTP_PROXY).toBe("http://agent-direct-override:8888");
    expect(directEnv.http_proxy).toBe("http://agent-direct-override:8888");
    expect(directEnv.HTTPS_PROXY).toBeUndefined();
    expect(directEnv.https_proxy).toBeUndefined();
  });
});

describe("extended media registry and validateImages", () => {
  it("recognizes extended image, texture, 3D model, companion, html, and pdf formats", () => {
    expect(mediaType("favicon.ico")).toBe("image/x-icon");
    expect(mediaType("albedo.tga")).toBe("image/x-tga");
    expect(mediaType("env.hdr")).toBe("image/vnd.radiance");
    expect(mediaType("lightmap.exr")).toBe("image/x-exr");
    expect(mediaType("hero.FBX")).toBe("model/vnd.autodesk.fbx");
    expect(mediaType("prop.obj")).toBe("model/obj");
    expect(mediaType("prop.mtl")).toBe("model/mtl");
    expect(mediaType("scene.glb")).toBe("model/gltf-binary");
    expect(mediaType("scene.gltf")).toBe("model/gltf+json");
    expect(mediaType("scene.bin")).toBe("application/octet-stream");
    expect(mediaType("bracket.stl")).toBe("model/stl");
    expect(mediaType("scan.ply")).toBe("model/ply");
    expect(mediaType("report.html")).toBe("text/html");
    expect(mediaType("legacy.htm")).toBe("text/html");
    expect(mediaType("spec.pdf")).toBe("application/pdf");
    expect(mediaType("notes.ts")).toBeUndefined();
  });

  it("classifies mediaKind and companion media accurately", () => {
    expect(mediaKind("a.png")).toBe("image");
    expect(mediaKind("a.ico")).toBe("image");
    expect(mediaKind("a.tga")).toBe("texture");
    expect(mediaKind("a.hdr")).toBe("texture");
    expect(mediaKind("a.exr")).toBe("texture");
    expect(mediaKind("a.mp4")).toBe("video");
    expect(mediaKind("a.wav")).toBe("audio");
    expect(mediaKind("a.fbx")).toBe("model3d");
    expect(mediaKind("a.obj")).toBe("model3d");
    expect(mediaKind("a.glb")).toBe("model3d");
    expect(mediaKind("a.gltf")).toBe("model3d");
    expect(mediaKind("a.stl")).toBe("model3d");
    expect(mediaKind("a.ply")).toBe("model3d");
    expect(mediaKind("a.html")).toBe("html");
    expect(mediaKind("a.htm")).toBe("html");
    expect(mediaKind("a.pdf")).toBe("pdf");
    expect(mediaKind("a.mtl")).toBeUndefined();
    expect(mediaKind("a.bin")).toBeUndefined();

    expect(isCompanionMedia("mesh.mtl")).toBe(true);
    expect(isCompanionMedia("mesh.MTL")).toBe(true);
    expect(isCompanionMedia("buffer.bin")).toBe(true);
    expect(isCompanionMedia("mesh.obj")).toBe(false);
    expect(isCompanionMedia("mesh.gltf")).toBe(false);
  });

  it("preserves default validateImages limits and supports custom per-agent options", () => {
    const small = makePng(1024);
    expect(() => validateImages([small, small, small, small])).not.toThrow();
    expect(() => validateImages([small, small, small, small, small])).toThrow("每条消息最多添加 4 张图片。");

    const fivePointFiveMb = makePng(Math.floor(5.5 * MB));
    expect(() => validateImages([fivePointFiveMb])).not.toThrow();
    expect(() => validateImages([fivePointFiveMb, makePng(MB)])).toThrow("图片合计不能超过 6 MB。");

    // Claude limits: 8 images, 5 MB single, 20 MB total
    const claudeOpts = { maxCount: 8, maxSingleBytes: 5 * MB, maxTotalBytes: 20 * MB };
    expect(() => validateImages([fivePointFiveMb], 0, claudeOpts)).toThrow("单张图片不能超过 5 MB。");
    expect(() => validateImages(Array.from({ length: 8 }, () => small), 0, claudeOpts)).not.toThrow();
    expect(() => validateImages(Array.from({ length: 9 }, () => small), 0, claudeOpts)).toThrow(
      "每条消息最多添加 8 张图片。",
    );

    // Zero inline image capability
    expect(() => validateImages([], 0, { maxCount: 0, maxSingleBytes: 0, maxTotalBytes: 0 })).not.toThrow();
    expect(() => validateImages([small], 0, { maxCount: 0, maxSingleBytes: 0, maxTotalBytes: 0 })).toThrow(
      "当前智能体不支持内联图片。",
    );
  });
});
