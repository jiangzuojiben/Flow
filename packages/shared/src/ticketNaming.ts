import type { TeamTicketRecord, TicketEpicRecord } from "./domain.js";

export type TicketBranchCategory = "feature" | "bug";

export const BRANCH_SLUG_MAX_LENGTH = 32;
export const BRANCH_STEM_MAX_LENGTH = 56;
export const WORKSPACE_TITLE_MAX_LENGTH = 40;

export const BRANCH_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MANAGED_EPIC_BRANCH_PATTERN =
  /^flow\/(?:(?:feature|bug)-e-\d+(?:-[a-z0-9]+)*|epic-[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)$/;

export interface TicketWorkspaceNaming {
  category: TicketBranchCategory;
  workspaceName: string;
  branchStem: string;
  slug?: string;
}

export function isValidBranchSlug(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= BRANCH_SLUG_MAX_LENGTH &&
    BRANCH_SLUG_PATTERN.test(value)
  );
}

function truncateSlug(slug: string, maxLength: number): string | undefined {
  if (!slug || maxLength <= 0) return undefined;
  if (slug.length <= maxLength) return slug;
  const cut = slug.slice(0, maxLength);
  const lastDash = cut.lastIndexOf("-");
  const candidate =
    lastDash >= Math.floor(maxLength / 2) ? cut.slice(0, lastDash) : cut;
  const cleaned = candidate.replace(/-+$/g, "");
  return cleaned || undefined;
}

export function sanitizeBranchSlug(
  value: unknown,
  maxLength = BRANCH_SLUG_MAX_LENGTH,
): string | undefined {
  if (typeof value !== "string" || maxLength <= 0) return undefined;
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return truncateSlug(cleaned, maxLength);
}

export function validateBranchSlug(
  value: unknown,
  label = "分支别名",
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${label}格式无效`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!BRANCH_SLUG_PATTERN.test(trimmed)) {
    throw new Error(`${label}仅允许小写字母、数字和连字符`);
  }
  if (trimmed.length > BRANCH_SLUG_MAX_LENGTH) {
    throw new Error(`${label}长度不能超过 ${BRANCH_SLUG_MAX_LENGTH} 个字符`);
  }
  return trimmed;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function extractBranchSlugFromTitle(
  title: string,
  options?: { maxLength?: number; excludeIds?: string[] },
): string | undefined {
  const maxLength = options?.maxLength ?? BRANCH_SLUG_MAX_LENGTH;
  if (typeof title !== "string" || maxLength <= 0) return undefined;

  let source = title;
  for (const id of options?.excludeIds ?? []) {
    const cleanId = id.trim();
    if (!cleanId) continue;
    source = source.replace(new RegExp(`\\b${escapeRegExp(cleanId)}\\b`, "gi"), " ");
  }

  const rawTokens = source.match(/[A-Za-z0-9]+/g) ?? [];
  const tokens = rawTokens
    .map(token => token.toLowerCase())
    .filter(token => /[a-z]/.test(token));
  if (!tokens.length) return undefined;

  let result = "";
  for (const token of tokens) {
    if (!result) {
      result = token.length <= maxLength ? token : token.slice(0, maxLength);
      if (result.length >= maxLength) break;
      continue;
    }
    if (result.length + 1 + token.length > maxLength) break;
    result += `-${token}`;
  }
  const cleaned = result.replace(/^-+|-+$/g, "");
  return cleaned || undefined;
}

export function formatWorkspaceDisplayTitle(
  title: string,
  maxLength = WORKSPACE_TITLE_MAX_LENGTH,
): string {
  const normalized = title.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const chars = Array.from(normalized);
  if (chars.length <= maxLength) return normalized;
  if (maxLength <= 1) return chars.slice(0, Math.max(0, maxLength)).join("");
  return `${chars.slice(0, maxLength - 1).join("").trimEnd()}…`;
}

export function resolveEpicBranchCategory(
  tickets: ReadonlyArray<Pick<TeamTicketRecord, "kind">>,
): TicketBranchCategory {
  return tickets.length > 0 && tickets.every(ticket => ticket.kind === "bug")
    ? "bug"
    : "feature";
}

export function resolveTicketBranchCategory(
  ticket: Pick<TeamTicketRecord, "kind">,
): TicketBranchCategory {
  return ticket.kind === "bug" ? "bug" : "feature";
}

export function buildSemanticWorkspaceNaming(params: {
  category: TicketBranchCategory;
  id: string;
  title: string;
  branchSlug?: string;
}): TicketWorkspaceNaming {
  const cleanId = params.id.trim();
  const displayTitle = formatWorkspaceDisplayTitle(params.title);
  const workspaceName = displayTitle
    ? `${params.category}/${cleanId} · ${displayTitle}`
    : `${params.category}/${cleanId}`;

  const baseStem = `${params.category}-${cleanId.toLowerCase()}`;
  const slugBudget = Math.min(
    BRANCH_SLUG_MAX_LENGTH,
    Math.max(0, BRANCH_STEM_MAX_LENGTH - baseStem.length - 1),
  );
  const explicitSlug = sanitizeBranchSlug(params.branchSlug, slugBudget);
  const slug =
    explicitSlug ??
    extractBranchSlugFromTitle(params.title, {
      maxLength: slugBudget,
      excludeIds: [cleanId],
    });
  const branchStem = slug ? `${baseStem}-${slug}` : baseStem;

  return {
    category: params.category,
    workspaceName,
    branchStem,
    ...(slug ? { slug } : {}),
  };
}

export function buildEpicWorkspaceNaming(
  epic: Pick<TicketEpicRecord, "id" | "title" | "branchSlug">,
  siblings: ReadonlyArray<Pick<TeamTicketRecord, "kind">>,
): TicketWorkspaceNaming {
  return buildSemanticWorkspaceNaming({
    category: resolveEpicBranchCategory(siblings),
    id: epic.id,
    title: epic.title,
    branchSlug: epic.branchSlug,
  });
}

export function buildTicketWorkspaceNaming(
  ticket: Pick<TeamTicketRecord, "id" | "title" | "kind" | "branchSlug">,
): TicketWorkspaceNaming {
  return buildSemanticWorkspaceNaming({
    category: resolveTicketBranchCategory(ticket),
    id: ticket.id,
    title: ticket.title,
    branchSlug: ticket.branchSlug,
  });
}

export function formatTicketBranchName(branchStem: string, shortId: string): string {
  return `flow/${branchStem}-${shortId}`;
}

export function isManagedEpicBranch(branch: string | undefined | null): boolean {
  return (
    typeof branch === "string" &&
    !branch.includes("..") &&
    MANAGED_EPIC_BRANCH_PATTERN.test(branch)
  );
}
