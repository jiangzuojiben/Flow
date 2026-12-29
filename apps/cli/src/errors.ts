export class CliError extends Error {
  readonly code: string;
  readonly details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function usage(message: string): never {
  throw new CliError("invalid_argument", message);
}

export function check(value: unknown, message: string): asserts value {
  if (!value) usage(message);
}

export function jsonValue(text: string, label: string): unknown {
  try { return JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { return usage(label + " 必须是有效的 JSON。"); }
}

export function objectValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
