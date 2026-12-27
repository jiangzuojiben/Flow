import { workspaceSearchPattern, type WorkspaceSearchOptions } from "@flow/shared";

// Never execute a user's regex against an unsaved line on the renderer thread.
self.onmessage = ({ data }: MessageEvent<{
  fields: WorkspaceSearchOptions & { query: string }; line: string; offset: number; length: number;
}>) => {
  const { fields, line, offset, length } = data;
  const pattern = workspaceSearchPattern(fields.query, { ...fields, includePositions: true });
  for (const hit of line.matchAll(pattern)) {
    if (hit.index < offset) continue;
    self.postMessage(hit.index === offset && hit[0].length === length);
    return;
  }
  self.postMessage(false);
};
