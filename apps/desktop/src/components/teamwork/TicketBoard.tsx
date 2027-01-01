import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle, ArrowDown, ArrowUp, ArrowUpDown, BookOpen, Check, CheckCircle2, CheckSquare, ChevronDown,
  ChevronLeft, ChevronRight, Columns3, Copy, CopyPlus, FolderOpen, GitBranch, GitCommitHorizontal, Link2, LoaderCircle,
  Paperclip, Pause, PencilLine, Play, Plus, RefreshCw, Search, SlidersHorizontal, Table2, Tag, Tickets, Trash2, Upload, X,
} from "lucide-react";
import { DEFAULT_FORMAL_TICKET_KIND, DEFAULT_TEMP_TICKET_KIND } from "@flow/shared";
import type {
  EpicAutoRunRecord, EpicDeliveryState, LocalTempTicketRecord, MergeTrainEntry, TeamMemberRecord, TeamTicketRecord,
  TicketEpicRecord, TicketKind, TicketPriority, TicketStatus, WorktreeRecord,
} from "@flow/shared";
import { useFlowStore, type TicketScope } from "../../store/useFlowStore";
import { flow, notice, openChat, report, show } from "../../workbench/actions";
import {
  findProjectPreview, previewSourceInfo, refreshMainPreview, resolveTicketPreviewWorktree, startMainPreview,
} from "../../workbench/mainPreview";
import { worktreeName } from "../../workbench/tabs";
import { Action, Modal, Popup, relativeTime } from "../../workbench/ui";
import { AssigneeField, HubBadge, isAssignedTo } from "./TeamHubDialog";
import { DEMO_STATUS_LABELS, TempCard, TempTicketDialog } from "./TempTickets";
import { QuickTicketDialog, type QuickTicketSeed } from "./QuickTicketDialog";
import { EpicDeliveryControls } from "./EpicLandDialog";
import { TicketDrawer } from "./TicketDrawer";
import { TicketGitDeliveryBadge, TicketGitUploadDialog } from "./TicketGitUploadDialog";
import { setTicketStatus } from "./TicketReview";
import {
  batchClaimTickets, enterTicket, findLocalDemoForTicket, formatLinkedDemoTooltip, getTicketClaimState,
  InlineAssigneeCell, InlineReviewerCell, isMineTicket, parseTagsInput, PRIORITIES, ProjectBadge,
  resolveLinkedDemoInfo, resolveTicketKind, resolveTicketReporter, resolveTicketReviewer, startTicket, STATUS_KEYS,
  STATUS_LABELS, TICKET_KIND_KEYS, TICKET_KIND_KEYWORDS, TICKET_KIND_LABELS, TicketAgentBadge, TicketKindBadge,
  ticketKey, useProjectVerifyCommand, worktreeForProject,
} from "./ticketShared";

function TriCheckbox({
  checked,
  indeterminate,
  disabled,
  ariaLabel,
  title,
  onChange,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  title?: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = Boolean(indeterminate && !checked);
  }, [checked, indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="bitable-checkbox"
      aria-label={ariaLabel}
      title={title}
      checked={checked}
      disabled={disabled}
      onClick={e => e.stopPropagation()}
      onChange={onChange}
    />
  );
}

type ViewMode = "table" | "kanban";
type ViewPreset = "all" | "mine" | "reported" | "review" | "temp";
type GroupByMode = "epic" | "status" | "assignee" | "reporter" | "flat";
type SortByMode = "default" | "priority" | "status" | "updated" | "id";
type SortableColumnKey = Exclude<SortByMode, "default">;
type SortDirection = "asc" | "desc";

export type OptionalColumnKey =
  | "project"
  | "priority"
  | "status"
  | "assignee"
  | "reviewer"
  | "reporter"
  | "checks"
  | "updated";

export type ColumnVisibilityPrefs = Record<OptionalColumnKey, boolean>;

interface BatchUpdatePatch {
  status?: TicketStatus;
  priority?: TicketPriority;
  kind?: TicketKind;
  assignee?: string;
  reviewer?: string;
  addTags?: string[];
  removeTags?: string[];
}

const VIEW_MODE_KEY = "flow.ticketViewMode";
const GROUP_BY_KEY = "flow.ticketGroupBy";
const SORT_BY_KEY = "flow.ticketSortBy";
export const SORT_DIR_KEY = "flow.ticketSortDir";
export const COLUMN_PREFS_KEY = "flow.ticketColumns.v2";
export const FILTER_PREFS_KEY = "flow.ticketFilters.v1";

const OPTIONAL_COLUMN_DEFS: readonly {
  key: OptionalColumnKey;
  label: string;
  width: number;
  allScopeOnly?: boolean;
}[] = [
  { key: "project", label: "项目", width: 96, allScopeOnly: true },
  { key: "priority", label: "优先级", width: 78 },
  { key: "status", label: "状态", width: 96 },
  { key: "assignee", label: "负责人", width: 106 },
  { key: "reviewer", label: "验收人", width: 106 },
  { key: "reporter", label: "提单人", width: 96 },
  { key: "checks", label: "验收进度", width: 76 },
  { key: "updated", label: "更新时间", width: 88 },
];

export const DEFAULT_COLUMN_PREFS: ColumnVisibilityPrefs = {
  project: true,
  priority: true,
  status: true,
  assignee: true,
  reviewer: true,
  reporter: false,
  checks: false,
  updated: false,
};

const ALL_COLUMN_PREFS: ColumnVisibilityPrefs = {
  project: true,
  priority: true,
  status: true,
  assignee: true,
  reviewer: true,
  reporter: true,
  checks: true,
  updated: true,
};

const COMPACT_COLUMN_PREFS: ColumnVisibilityPrefs = {
  project: true,
  priority: true,
  status: true,
  assignee: true,
  reviewer: false,
  reporter: false,
  checks: false,
  updated: false,
};

function loadColumnPrefs(): ColumnVisibilityPrefs {
  try {
    const raw = localStorage.getItem(COLUMN_PREFS_KEY);
    if (!raw) return { ...DEFAULT_COLUMN_PREFS };
    const parsed = JSON.parse(raw) as Partial<Record<OptionalColumnKey, unknown>>;
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_COLUMN_PREFS };
    const next = { ...DEFAULT_COLUMN_PREFS };
    for (const def of OPTIONAL_COLUMN_DEFS) {
      if (typeof parsed[def.key] === "boolean") {
        next[def.key] = parsed[def.key] as boolean;
      }
    }
    return next;
  } catch {
    return { ...DEFAULT_COLUMN_PREFS };
  }
}

function defaultSortDir(mode: SortByMode): SortDirection {
  return mode === "updated" ? "desc" : "asc";
}

function loadSortDir(mode: SortByMode): SortDirection {
  try {
    const raw = localStorage.getItem(SORT_DIR_KEY);
    if (raw === "asc" || raw === "desc") return raw;
  } catch { /* ignore */ }
  return defaultSortDir(mode);
}

export const DEFAULT_ACTIVE_STATUSES: readonly TicketStatus[] = ["open", "in_progress", "in_review"];
const VALID_STATUS_VALUES = new Set<string>([
  ...STATUS_KEYS,
  "pending_handoff",
  "local_fixing",
  "temp_done",
]);

interface StoredTicketFilters {
  status: string[];
  kind: TicketKind[];
  priority: TicketPriority[];
  assignee: string[];
  reviewer: string[];
  reporter: string[];
  tag: string[];
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

function isSameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== b.length) return false;
  return b.every(item => setA.has(item));
}

function defaultFilterPrefs(): StoredTicketFilters {
  return {
    status: [...DEFAULT_ACTIVE_STATUSES],
    kind: [],
    priority: [],
    assignee: [],
    reviewer: [],
    reporter: [],
    tag: [],
  };
}

function loadFilterPrefs(): StoredTicketFilters {
  const defaults = defaultFilterPrefs();
  try {
    const raw = localStorage.getItem(FILTER_PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<Record<keyof StoredTicketFilters, unknown>>;
    if (!parsed || typeof parsed !== "object") return defaults;
    const status = Array.isArray(parsed.status)
      ? uniqueStrings(parsed.status.filter((v): v is string => typeof v === "string" && VALID_STATUS_VALUES.has(v)))
      : defaults.status;
    const kind = Array.isArray(parsed.kind)
      ? uniqueStrings(
          parsed.kind.filter((v): v is TicketKind =>
            typeof v === "string" && (TICKET_KIND_KEYS as readonly string[]).includes(v)
          )
        ) as TicketKind[]
      : [];
    const priority = Array.isArray(parsed.priority)
      ? uniqueStrings(
          parsed.priority.filter((v): v is TicketPriority =>
            typeof v === "string" && (PRIORITIES as readonly string[]).includes(v)
          )
        ) as TicketPriority[]
      : [];
    const assignee = Array.isArray(parsed.assignee)
      ? uniqueStrings(parsed.assignee.filter((v): v is string => typeof v === "string" && v.trim().length > 0))
      : [];
    const reviewer = Array.isArray(parsed.reviewer)
      ? uniqueStrings(parsed.reviewer.filter((v): v is string => typeof v === "string" && v.trim().length > 0))
      : [];
    const reporter = Array.isArray(parsed.reporter)
      ? uniqueStrings(parsed.reporter.filter((v): v is string => typeof v === "string" && v.trim().length > 0))
      : [];
    const tag = Array.isArray(parsed.tag)
      ? uniqueStrings(parsed.tag.filter((v): v is string => typeof v === "string" && v.trim().length > 0))
      : [];
    return { status, kind, priority, assignee, reviewer, reporter, tag };
  } catch {
    return defaults;
  }
}

export interface MultiSelectOption {
  value: string;
  label: string;
  badge?: ReactNode;
  searchText?: string;
}

export interface MultiSelectPreset {
  label: string;
  values: readonly string[];
  title?: string;
}

export function MultiSelectFilter({
  label,
  ariaLabel,
  placeholder,
  options,
  selected,
  onChange,
  quickPresets,
  compactLabel,
  searchable = true,
  disabled = false,
}: {
  label: string;
  ariaLabel: string;
  placeholder: string;
  options: MultiSelectOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  quickPresets?: MultiSelectPreset[];
  compactLabel?: (selected: string[], options: MultiSelectOption[]) => string | null;
  searchable?: boolean;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (open) {
      setSearch("");
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [open]);

  const effectiveOptions = useMemo(() => {
    const known = new Set(options.map(opt => opt.value));
    const extras: MultiSelectOption[] = [];
    for (const val of selected) {
      if (!known.has(val)) {
        extras.push({ value: val, label: val === "__unassigned__" ? "未指派" : val });
      }
    }
    return extras.length ? [...options, ...extras] : options;
  }, [options, selected]);

  const optionMap = useMemo(
    () => new Map(effectiveOptions.map(opt => [opt.value, opt])),
    [effectiveOptions]
  );

  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const filteredOptions = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return effectiveOptions;
    return effectiveOptions.filter(opt => {
      const hay = `${opt.label} ${opt.value} ${opt.searchText ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [effectiveOptions, search]);

  const toggleValue = (val: string) => {
    if (selectedSet.has(val)) {
      onChange(selected.filter(v => v !== val));
    } else {
      onChange([...selected, val]);
    }
  };

  const selectAllVisible = () => {
    const merged = new Set(selected);
    for (const opt of filteredOptions) merged.add(opt.value);
    onChange([...merged]);
  };

  const allVisibleSelected =
    filteredOptions.length > 0 && filteredOptions.every(opt => selectedSet.has(opt.value));

  const customEcho = selected.length > 0 ? compactLabel?.(selected, effectiveOptions) : null;
  const firstSelectedLabel = selected.length > 0
    ? (optionMap.get(selected[0])?.label ?? selected[0])
    : "";

  const summaryTitle = selected.length > 0
    ? `${label}：${selected.map(v => optionMap.get(v)?.label ?? v).join("、")}`
    : placeholder;

  return <div ref={rootRef} className="msf-root">
    <div className={"msf-control" + (selected.length > 0 ? " is-active" : "") + (open ? " is-open" : "")}>
      <button
        type="button"
        className="msf-trigger"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={summaryTitle}
        disabled={disabled}
        onClick={() => setOpen(v => !v)}
      >
        {selected.length === 0 ? (
          <span className="msf-placeholder">{placeholder}</span>
        ) : customEcho ? (
          <>
            <span className="msf-prefix">{label}</span>
            <span className="msf-value">{customEcho}</span>
          </>
        ) : (
          <>
            <span className="msf-prefix">{label}</span>
            <span className="msf-value">{firstSelectedLabel}</span>
            {selected.length > 1 && <span className="msf-count">+{selected.length - 1}</span>}
          </>
        )}
        <ChevronDown size={12} className={"msf-chevron" + (open ? " is-open" : "")}/>
      </button>
      {selected.length > 0 && !disabled && (
        <button
          type="button"
          className="msf-clear"
          aria-label={`清除${label}筛选`}
          title={`清除${label}筛选`}
          onClick={e => {
            e.stopPropagation();
            onChange([]);
          }}
        >
          <X size={11}/>
        </button>
      )}
    </div>

    {open && (
      <div className="msf-popover" role="dialog" aria-label={`${label}筛选面板`}>
        {searchable && (
          <div className="msf-search">
            <Search size={12}/>
            <input
              ref={searchInputRef}
              type="text"
              aria-label={`搜索${label}选项`}
              value={search}
              placeholder={`搜索${label}…`}
              onChange={e => setSearch(e.target.value)}
            />
            {search && (
              <button type="button" aria-label={`清空${label}搜索`} onClick={() => setSearch("")}>
                <X size={11}/>
              </button>
            )}
          </div>
        )}

        {quickPresets && quickPresets.length > 0 && (
          <div className="msf-presets">
            {quickPresets.map(presetItem => {
              const active = isSameStringSet(selected, presetItem.values);
              return <button
                key={presetItem.label}
                type="button"
                className={"msf-preset-btn" + (active ? " is-active" : "")}
                aria-pressed={active}
                title={presetItem.title}
                onClick={() => onChange([...presetItem.values])}
              >
                {presetItem.label}
              </button>;
            })}
          </div>
        )}

        <div className="msf-options" role="group" aria-label={`${label}选项列表`}>
          {filteredOptions.length > 0 ? filteredOptions.map(opt => {
            const checked = selectedSet.has(opt.value);
            return <label
              key={opt.value}
              className={"msf-option" + (checked ? " is-checked" : "")}
            >
              <input
                type="checkbox"
                className="bitable-checkbox"
                checked={checked}
                onChange={() => toggleValue(opt.value)}
              />
              {opt.badge && <span className="msf-option-badge">{opt.badge}</span>}
              <span className="msf-option-label truncate" title={opt.label}>{opt.label}</span>
            </label>;
          }) : (
            <div className="msf-empty">无匹配选项</div>
          )}
        </div>

        <div className="msf-footer">
          <button
            type="button"
            className="msf-footer-btn"
            disabled={filteredOptions.length === 0 || allVisibleSelected}
            onClick={selectAllVisible}
          >
            全选
          </button>
          <button
            type="button"
            className="msf-footer-btn"
            disabled={selected.length === 0}
            onClick={() => onChange([])}
          >
            清空
          </button>
          <span className="spacer"/>
          <span className="msf-footer-count">已选 {selected.length}</span>
        </div>
      </div>
    )}
  </div>;
}

function ColumnSettingsPopover({
  prefs,
  scope,
  disabled = false,
  onChange,
}: {
  prefs: ColumnVisibilityPrefs;
  scope: TicketScope;
  disabled?: boolean;
  onChange: (next: ColumnVisibilityPrefs) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const relevantDefs = useMemo(
    () => OPTIONAL_COLUMN_DEFS.filter(d => scope === "all" || !d.allScopeOnly),
    [scope]
  );
  const visibleCount = relevantDefs.filter(d => prefs[d.key]).length;
  const hiddenCount = relevantDefs.length - visibleCount;
  const isDefault = relevantDefs.every(d => prefs[d.key] === DEFAULT_COLUMN_PREFS[d.key]);

  return <div ref={rootRef} className="msf-root colcfg-root">
    <div className={"msf-control" + (!isDefault ? " is-active" : "") + (open ? " is-open" : "")}>
      <button
        type="button"
        className="msf-trigger colcfg-trigger"
        aria-label="列设置"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        title={disabled ? "仅表格视图支持配置列显隐" : "自定义表格显示列（自动记住偏好）"}
        onClick={() => setOpen(v => !v)}
      >
        <SlidersHorizontal size={12}/>
        <span>列设置</span>
        {hiddenCount > 0 && <span className="msf-count">{visibleCount}/{relevantDefs.length}</span>}
      </button>
    </div>

    {open && (
      <div className="msf-popover colcfg-popover" role="dialog" aria-label="列设置面板">
        <div className="colcfg-head">
          <strong>显示字段列</strong>
          <span>单号、标题、操作始终显示</span>
        </div>
        <div className="msf-options" role="group" aria-label="可配置表格列">
          {OPTIONAL_COLUMN_DEFS.map(def => {
            const checked = prefs[def.key];
            return <label
              key={def.key}
              className={"msf-option" + (checked ? " is-checked" : "")}
            >
              <input
                type="checkbox"
                className="bitable-checkbox"
                checked={checked}
                onChange={() => onChange({ ...prefs, [def.key]: !checked })}
              />
              <span className="msf-option-label">{def.label}</span>
              {def.allScopeOnly && scope !== "all" && (
                <span className="colcfg-scope-hint">跨项目</span>
              )}
            </label>;
          })}
        </div>
        <div className="msf-footer">
          <button
            type="button"
            className="msf-footer-btn"
            disabled={OPTIONAL_COLUMN_DEFS.every(d => prefs[d.key])}
            onClick={() => onChange({ ...ALL_COLUMN_PREFS })}
          >
            全部显示
          </button>
          <button
            type="button"
            className="msf-footer-btn"
            title="仅保留核心与常用列，最大化窄屏标题列宽度"
            onClick={() => onChange({ ...COMPACT_COLUMN_PREFS })}
          >
            精简列
          </button>
          <span className="spacer"/>
          <button
            type="button"
            className="msf-footer-btn"
            disabled={isDefault}
            onClick={() => onChange({ ...DEFAULT_COLUMN_PREFS })}
          >
            重置
          </button>
        </div>
      </div>
    )}
  </div>;
}

type BatchMenuKey = "status" | "priority" | "kind" | "assignee" | "reviewer" | "tags";

function FloatingBatchBar({
  selectedTickets,
  selectedClaimableTickets,
  totalSelectableCount,
  busy,
  claiming,
  members,
  self,
  knownPeople,
  knownTags,
  onSelectAll,
  onClear,
  onBatchClaim,
  onBatchUpdate,
  onRequestDelete,
}: {
  selectedTickets: TeamTicketRecord[];
  selectedClaimableTickets: TeamTicketRecord[];
  totalSelectableCount: number;
  busy: boolean;
  claiming: boolean;
  members: TeamMemberRecord[];
  self?: TeamMemberRecord;
  knownPeople: string[];
  knownTags: string[];
  onSelectAll: () => void;
  onClear: () => void;
  onBatchClaim: () => void;
  onBatchUpdate: (patch: BatchUpdatePatch, label: string) => Promise<void>;
  onRequestDelete: () => void;
}) {
  const [openMenu, setOpenMenu] = useState<BatchMenuKey | null>(null);
  const [personDraft, setPersonDraft] = useState("");
  const [tagDraft, setTagDraft] = useState("");
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  const personChoices = useMemo(() => {
    const raw = [
      ...(self?.name ? [self.name] : []),
      ...members.map(m => m.name),
      ...knownPeople,
    ];
    return collectPersonOptions(raw, members, self, false);
  }, [members, self, knownPeople]);

  const selectedTags = useMemo(() => {
    const set = new Set<string>();
    for (const t of selectedTickets) {
      for (const tag of t.tags ?? []) {
        if (tag.trim()) set.add(tag.trim());
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [selectedTickets]);

  const toggleMenu = (key: BatchMenuKey) => {
    setPersonDraft("");
    setTagDraft("");
    setOpenMenu(prev => (prev === key ? null : key));
  };

  const applyPatch = (patch: BatchUpdatePatch, label: string) => {
    setOpenMenu(null);
    setPersonDraft("");
    setTagDraft("");
    report(onBatchUpdate(patch, label));
  };

  const submitPerson = (field: "assignee" | "reviewer") => {
    const clean = personDraft.trim();
    if (!clean || busy) return;
    const label = field === "assignee" ? `负责人 → ${clean}` : `验收人 → ${clean}`;
    applyPatch(field === "assignee" ? { assignee: clean } : { reviewer: clean }, label);
  };

  const submitTags = (mode: "add" | "remove") => {
    const tags = parseTagsInput(tagDraft);
    if (!tags.length || busy) return;
    if (mode === "add") {
      applyPatch({ addTags: tags }, `添加标签 ${tags.map(t => `#${t}`).join(" ")}`);
    } else {
      applyPatch({ removeTags: tags }, `移除标签 ${tags.map(t => `#${t}`).join(" ")}`);
    }
  };

  return <div
    ref={barRef}
    className="ticket-floating-batch-bar"
    role="region"
    aria-label="批量操作浮动工具栏"
  >
    <div className="ticket-floating-batch-summary">
      <span className="ticket-batch-count">
        已选 <strong>{selectedTickets.length}</strong> 项
      </span>
      {selectedTickets.length < totalSelectableCount && (
        <button
          type="button"
          className="ticket-floating-link"
          disabled={busy}
          onClick={onSelectAll}
        >
          全选 ({totalSelectableCount})
        </button>
      )}
    </div>

    <span className="ticket-floating-sep" aria-hidden="true"/>

    <div className="ticket-floating-actions">
      <button
        type="button"
        className="primary ticket-floating-btn"
        disabled={busy || selectedClaimableTickets.length === 0}
        title={
          selectedClaimableTickets.length === 0
            ? "所选单子中没有可直接认领开工的单子"
            : selectedClaimableTickets.length < selectedTickets.length
              ? `将按可认领子集执行：所选 ${selectedTickets.length} 张中有 ${selectedClaimableTickets.length} 张可认领开工`
              : `批量认领开工 ${selectedClaimableTickets.length} 张单子`
        }
        onClick={onBatchClaim}
      >
        {claiming ? <LoaderCircle size={12} className="animate-spin"/> : <Play size={11}/>}
        <span>{claiming ? "认领中…" : `批量认领开工 (${selectedClaimableTickets.length})`}</span>
      </button>

      {/* Status */}
      <div className="ticket-batch-pop-wrap">
        <button
          type="button"
          className={"secondary ticket-floating-btn" + (openMenu === "status" ? " is-open" : "")}
          aria-label="批量改状态"
          aria-haspopup="dialog"
          aria-expanded={openMenu === "status"}
          disabled={busy}
          onClick={() => toggleMenu("status")}
        >
          <span>改状态</span>
          <ChevronDown size={11}/>
        </button>
        {openMenu === "status" && (
          <div className="ticket-batch-popover" role="dialog" aria-label="批量改状态面板">
            <div className="ticket-batch-pop-title">批量修改状态</div>
            {STATUS_KEYS.map(st => (
              <button
                key={st}
                type="button"
                className="ticket-batch-pop-item"
                onClick={() => applyPatch({ status: st }, `状态 → ${STATUS_LABELS[st]}`)}
              >
                <span className="kanban-status-dot" data-status={st}/>
                <span>{STATUS_LABELS[st]}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Priority */}
      <div className="ticket-batch-pop-wrap">
        <button
          type="button"
          className={"secondary ticket-floating-btn" + (openMenu === "priority" ? " is-open" : "")}
          aria-label="批量改优先级"
          aria-haspopup="dialog"
          aria-expanded={openMenu === "priority"}
          disabled={busy}
          onClick={() => toggleMenu("priority")}
        >
          <span>改优先级</span>
          <ChevronDown size={11}/>
        </button>
        {openMenu === "priority" && (
          <div className="ticket-batch-popover" role="dialog" aria-label="批量改优先级面板">
            <div className="ticket-batch-pop-title">批量修改优先级</div>
            {PRIORITIES.map(p => (
              <button
                key={p}
                type="button"
                className="ticket-batch-pop-item"
                onClick={() => applyPatch({ priority: p }, `优先级 → ${p}`)}
              >
                <span className="msf-priority-dot" data-priority={p}/>
                <span>{p}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Kind */}
      <div className="ticket-batch-pop-wrap">
        <button
          type="button"
          className={"secondary ticket-floating-btn" + (openMenu === "kind" ? " is-open" : "")}
          aria-label="批量改类别"
          aria-haspopup="dialog"
          aria-expanded={openMenu === "kind"}
          disabled={busy}
          onClick={() => toggleMenu("kind")}
        >
          <span>改类别</span>
          <ChevronDown size={11}/>
        </button>
        {openMenu === "kind" && (
          <div className="ticket-batch-popover" role="dialog" aria-label="批量改类别面板">
            <div className="ticket-batch-pop-title">批量修改类别</div>
            {TICKET_KIND_KEYS.map(k => (
              <button
                key={k}
                type="button"
                className="ticket-batch-pop-item"
                onClick={() => applyPatch({ kind: k }, `类别 → ${TICKET_KIND_LABELS[k]}`)}
              >
                <TicketKindBadge kind={k} compact/>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Assignee */}
      <div className="ticket-batch-pop-wrap">
        <button
          type="button"
          className={"secondary ticket-floating-btn" + (openMenu === "assignee" ? " is-open" : "")}
          aria-label="批量改负责人"
          aria-haspopup="dialog"
          aria-expanded={openMenu === "assignee"}
          disabled={busy}
          onClick={() => toggleMenu("assignee")}
        >
          <span>改负责人</span>
          <ChevronDown size={11}/>
        </button>
        {openMenu === "assignee" && (
          <div className="ticket-batch-popover is-wide" role="dialog" aria-label="批量改负责人面板">
            <div className="ticket-batch-pop-title">批量修改负责人</div>
            <form
              className="ticket-batch-inline-form"
              onSubmit={e => {
                e.preventDefault();
                submitPerson("assignee");
              }}
            >
              <input
                autoFocus
                aria-label="输入批量负责人"
                value={personDraft}
                placeholder="输入负责人姓名…"
                onChange={e => setPersonDraft(e.target.value)}
              />
              <button type="submit" className="primary" disabled={!personDraft.trim() || busy}>
                应用
              </button>
            </form>
            {personChoices.length > 0 && (
              <div className="ticket-batch-pop-list">
                {personChoices.map(opt => (
                  <button
                    key={opt.value}
                    type="button"
                    className="ticket-batch-pop-item"
                    onClick={() => applyPatch({ assignee: opt.value }, `负责人 → ${opt.value}`)}
                  >
                    <span className="person-avatar">{opt.value.slice(0, 1).toUpperCase()}</span>
                    <span className="truncate">{opt.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Reviewer */}
      <div className="ticket-batch-pop-wrap">
        <button
          type="button"
          className={"secondary ticket-floating-btn" + (openMenu === "reviewer" ? " is-open" : "")}
          aria-label="批量改验收人"
          aria-haspopup="dialog"
          aria-expanded={openMenu === "reviewer"}
          disabled={busy}
          onClick={() => toggleMenu("reviewer")}
        >
          <span>改验收人</span>
          <ChevronDown size={11}/>
        </button>
        {openMenu === "reviewer" && (
          <div className="ticket-batch-popover is-wide" role="dialog" aria-label="批量改验收人面板">
            <div className="ticket-batch-pop-title">批量修改验收人</div>
            <form
              className="ticket-batch-inline-form"
              onSubmit={e => {
                e.preventDefault();
                submitPerson("reviewer");
              }}
            >
              <input
                autoFocus
                aria-label="输入批量验收人"
                value={personDraft}
                placeholder="输入验收人姓名…"
                onChange={e => setPersonDraft(e.target.value)}
              />
              <button type="submit" className="primary" disabled={!personDraft.trim() || busy}>
                应用
              </button>
            </form>
            {personChoices.length > 0 && (
              <div className="ticket-batch-pop-list">
                {personChoices.map(opt => (
                  <button
                    key={opt.value}
                    type="button"
                    className="ticket-batch-pop-item"
                    onClick={() => applyPatch({ reviewer: opt.value }, `验收人 → ${opt.value}`)}
                  >
                    <span className="person-avatar">{opt.value.slice(0, 1).toUpperCase()}</span>
                    <span className="truncate">{opt.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Tags */}
      <div className="ticket-batch-pop-wrap">
        <button
          type="button"
          className={"secondary ticket-floating-btn" + (openMenu === "tags" ? " is-open" : "")}
          aria-label="批量打标签"
          aria-haspopup="dialog"
          aria-expanded={openMenu === "tags"}
          disabled={busy}
          onClick={() => toggleMenu("tags")}
        >
          <Tag size={11}/>
          <span>打标签</span>
          <ChevronDown size={11}/>
        </button>
        {openMenu === "tags" && (
          <div className="ticket-batch-popover is-wide" role="dialog" aria-label="批量打标签面板">
            <div className="ticket-batch-pop-title">批量添加 / 移除标签</div>
            <form
              className="ticket-batch-tag-form"
              onSubmit={e => {
                e.preventDefault();
                submitTags("add");
              }}
            >
              <input
                autoFocus
                aria-label="批量标签输入"
                value={tagDraft}
                placeholder="输入标签，逗号或空格分隔…"
                onChange={e => setTagDraft(e.target.value)}
              />
              <div className="ticket-batch-tag-actions">
                <button
                  type="submit"
                  className="primary"
                  disabled={!parseTagsInput(tagDraft).length || busy}
                >
                  添加标签
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={!parseTagsInput(tagDraft).length || busy}
                  onClick={() => submitTags("remove")}
                >
                  移除标签
                </button>
              </div>
            </form>
            {knownTags.length > 0 && (
              <div className="ticket-batch-tag-section">
                <span className="ticket-batch-tag-caption">快捷添加已有标签</span>
                <div className="ticket-batch-tag-chips">
                  {knownTags.map(tag => (
                    <button
                      key={tag}
                      type="button"
                      className="ticket-tag-pill"
                      onClick={() => applyPatch({ addTags: [tag] }, `添加标签 #${tag}`)}
                    >
                      + #{tag}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {selectedTags.length > 0 && (
              <div className="ticket-batch-tag-section">
                <span className="ticket-batch-tag-caption">点击移除所选单子标签</span>
                <div className="ticket-batch-tag-chips">
                  {selectedTags.map(tag => (
                    <button
                      key={tag}
                      type="button"
                      className="ticket-tag-pill is-remove"
                      onClick={() => applyPatch({ removeTags: [tag] }, `移除标签 #${tag}`)}
                    >
                      × #{tag}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <span className="ticket-floating-sep" aria-hidden="true"/>

      <button
        type="button"
        className="ticket-floating-btn is-danger"
        aria-label="批量删除"
        disabled={busy}
        onClick={() => {
          setOpenMenu(null);
          onRequestDelete();
        }}
      >
        <Trash2 size={12}/>
        <span>删除</span>
      </button>
    </div>

    <button
      type="button"
      className="ticket-floating-close"
      aria-label="取消选择"
      title="取消选择"
      disabled={busy}
      onClick={onClear}
    >
      <X size={13}/>
    </button>
  </div>;
}

function epicDeliveryCacheKey(epic: Pick<TicketEpicRecord, "projectId" | "id" | "createdAt">): string {
  return `${epic.projectId}:${epic.id}:${epic.createdAt}`;
}

export function isCompletedEpicPendingDelivery(
  epic: Pick<TicketEpicRecord, "projectId" | "id">,
  siblings: TeamTicketRecord[],
  autoRun: EpicAutoRunRecord | undefined,
  worktrees: WorktreeRecord[],
  mergeTrains: MergeTrainEntry[] | undefined,
  liveDelivery?: EpicDeliveryState,
): boolean {
  if (mergeTrains?.some(e => e.projectId === epic.projectId && e.epicId === epic.id)) {
    return true;
  }

  const wtIds = new Set<string>();
  if (liveDelivery?.worktreeId) wtIds.add(liveDelivery.worktreeId);
  if (autoRun?.worktreeId) wtIds.add(autoRun.worktreeId);
  if (autoRun?.delivery?.worktreeId) wtIds.add(autoRun.delivery.worktreeId);
  for (const t of siblings) {
    if (t.worktreeId) wtIds.add(t.worktreeId);
  }
  const hasActiveIsolatedWorktree = worktrees.some(
    w => w.projectId === epic.projectId && !w.isMainCheckout && w.status !== "archived" && wtIds.has(w.id)
  );

  // Real-time delivery inspection from EpicDeliveryControls takes precedence over stale autoRun records.
  if (liveDelivery) {
    if (liveDelivery.train) {
      return true;
    }
    if (
      liveDelivery.status === "landed" ||
      liveDelivery.status === "no_changes" ||
      liveDelivery.status === "unavailable" ||
      liveDelivery.pullRequest?.state === "MERGED"
    ) {
      return false;
    }
    if (
      liveDelivery.status === "ready" ||
      liveDelivery.status === "base_dirty" ||
      liveDelivery.status === "conflict" ||
      liveDelivery.status === "blocked"
    ) {
      return hasActiveIsolatedWorktree;
    }
  }

  // Without an active isolated worktree, a completed epic has nothing left to land locally,
  // even if a historical autoRun record still says paused/failed/ready.
  if (!hasActiveIsolatedWorktree) {
    return false;
  }

  const delivery = autoRun?.delivery;
  if (delivery) {
    if (
      delivery.status === "landed" ||
      delivery.status === "no_changes" ||
      delivery.status === "unavailable" ||
      delivery.pullRequest?.state === "MERGED"
    ) {
      return false;
    }
    if (
      delivery.status === "ready" ||
      delivery.status === "base_dirty" ||
      delivery.status === "conflict" ||
      delivery.status === "blocked"
    ) {
      return true;
    }
  }

  return true;
}

const GROUP_BY_OPTIONS: { value: GroupByMode; label: string }[] = [
  { value: "epic", label: "按母单分组" },
  { value: "status", label: "按状态分组" },
  { value: "assignee", label: "按负责人分组" },
  { value: "reporter", label: "按提单人分组" },
  { value: "flat", label: "平铺显示" },
];

const SORT_BY_OPTIONS: { value: SortByMode; label: string }[] = [
  { value: "default", label: "默认排序" },
  { value: "priority", label: "按优先级" },
  { value: "status", label: "按状态" },
  { value: "updated", label: "按更新时间" },
  { value: "id", label: "按单号" },
];

function loadViewMode(): ViewMode {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === "kanban" ? "kanban" : "table";
  } catch {
    return "table";
  }
}

function loadGroupBy(): GroupByMode {
  try {
    const raw = localStorage.getItem(GROUP_BY_KEY);
    if (raw === "epic" || raw === "status" || raw === "assignee" || raw === "reporter" || raw === "flat") {
      return raw;
    }
  } catch { /* ignore */ }
  return "epic";
}

function loadSortBy(): SortByMode {
  try {
    const raw = localStorage.getItem(SORT_BY_KEY);
    if (raw === "default" || raw === "priority" || raw === "status" || raw === "updated" || raw === "id") {
      return raw;
    }
  } catch { /* ignore */ }
  return "default";
}

function matchesPersonFilter(candidate: string, filter: string, members: TeamMemberRecord[]): boolean {
  const clean = candidate.trim();
  if (filter === "__unassigned__") return !clean;
  if (!clean) return false;
  if (clean === filter) return true;
  const matchedMember = members.find(m => isAssignedTo(filter, m));
  return matchedMember ? isAssignedTo(clean, matchedMember) : false;
}

function collectPersonOptions(
  values: string[],
  members: TeamMemberRecord[],
  self?: TeamMemberRecord,
  includeUnassigned = false,
): { value: string; label: string }[] {
  const seen = new Set<string>();
  const options: { value: string; label: string; isSelf: boolean }[] = [];
  let hasEmpty = false;
  for (const raw of values) {
    const clean = raw.trim();
    if (!clean) {
      hasEmpty = true;
      continue;
    }
    const member = members.find(m => isAssignedTo(clean, m));
    const canonical = member ? member.name : clean;
    const dedupeKey = member ? `member:${member.id}` : `raw:${clean.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const isSelf = isAssignedTo(canonical, self);
    options.push({
      value: canonical,
      label: isSelf ? `${canonical} (我)` : canonical,
      isSelf,
    });
  }
  options.sort((a, b) => {
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
    return a.value.localeCompare(b.value, "zh-CN");
  });
  const result = options.map(({ value, label }) => ({ value, label }));
  if (includeUnassigned && hasEmpty) {
    result.push({ value: "__unassigned__", label: "未指派" });
  }
  return result;
}

export function isDirtyWorktreeRunAlert(
  autoRun?: EpicAutoRunRecord,
  worktree?: WorktreeRecord,
): boolean {
  if (!autoRun || (autoRun.status !== "paused" && autoRun.status !== "failed")) return false;
  const text = `${autoRun.lastError ?? ""} ${autoRun.delivery?.reason ?? ""}`;
  if (/未提交|脏工作树|偏离验收时的提交/.test(text)) return true;
  if (autoRun.delivery?.hasUncommittedChanges) return true;
  if (worktree && !worktree.isMainCheckout && worktree.status === "dirty" && Boolean(autoRun.lastError)) {
    return true;
  }
  return false;
}

export function TicketBoard({
  wt,
  scope,
  epics,
  tickets,
  temps,
  initialTicketId,
}: {
  wt: WorktreeRecord;
  scope: TicketScope;
  epics: TicketEpicRecord[];
  tickets: TeamTicketRecord[];
  temps: LocalTempTicketRecord[];
  initialTicketId?: string;
}) {
  const snap = useFlowStore(s => s.snapshot);
  const hub = snap.teamHub;

  const [viewMode, setViewMode] = useState<ViewMode>(loadViewMode);
  const [groupBy, setGroupBy] = useState<GroupByMode>(loadGroupBy);
  const [sortBy, setSortBy] = useState<SortByMode>(loadSortBy);
  const [sortDir, setSortDir] = useState<SortDirection>(() => loadSortDir(loadSortBy()));
  const [columnPrefs, setColumnPrefs] = useState<ColumnVisibilityPrefs>(loadColumnPrefs);
  const [preset, setPreset] = useState<ViewPreset>("all");
  const [query, setQuery] = useState("");
  const [initialFilters] = useState<StoredTicketFilters>(loadFilterPrefs);
  const [kindFilter, setKindFilter] = useState<TicketKind[]>(initialFilters.kind);
  const [priorityFilter, setPriorityFilter] = useState<TicketPriority[]>(initialFilters.priority);
  const [statusFilter, setStatusFilter] = useState<string[]>(initialFilters.status);
  const [assigneeFilter, setAssigneeFilter] = useState<string[]>(initialFilters.assignee);
  const [reviewerFilter, setReviewerFilter] = useState<string[]>(initialFilters.reviewer);
  const [reporterFilter, setReporterFilter] = useState<string[]>(initialFilters.reporter);
  const [tagFilter, setTagFilter] = useState<string[]>(initialFilters.tag);
  const [onlyMyReview, setOnlyMyReview] = useState(false);

  const [creatingTemp, setCreatingTemp] = useState(false);
  const [highlightedDemoKey, setHighlightedDemoKey] = useState<string | null>(null);
  const [quickDialogSeed, setQuickDialogSeed] = useState<QuickTicketSeed | null>(null);
  const [uploadTarget, setUploadTarget] = useState<{ projectId: string; ticketId: string } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [busyTicketKey, setBusyTicketKey] = useState<string | null>(null);
  const [busyEpicKey, setBusyEpicKey] = useState<string | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [batchClaiming, setBatchClaiming] = useState(false);
  const [batchMutating, setBatchMutating] = useState(false);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const batchBusy = batchClaiming || batchMutating;

  // Epic edit / delete & single-ticket delete modals
  const [editingEpic, setEditingEpic] = useState<{
    epic: TicketEpicRecord;
    title: string;
    summary: string;
    busy: boolean;
    error: string;
  } | null>(null);
  const [deletingEpic, setDeletingEpic] = useState<{
    epic: TicketEpicRecord;
    cascadeConfirmed: boolean;
    busy: boolean;
    error: string;
  } | null>(null);
  const [deletingTicket, setDeletingTicket] = useState<{
    ticket: TeamTicketRecord;
    busy: boolean;
    error: string;
  } | null>(null);

  // Row inline title edit, ID hover copy feedback & context menu
  const [inlineTitleEdit, setInlineTitleEdit] = useState<{
    projectId: string;
    ticketId: string;
    originalTitle: string;
    value: string;
    saving: boolean;
  } | null>(null);
  const inlineTitleGuardRef = useRef<"idle" | "canceled" | "committing">("idle");
  const [copiedIdKey, setCopiedIdKey] = useState<string | null>(null);
  const copiedIdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [rowContextMenu, setRowContextMenu] = useState<{
    ticket: TeamTicketRecord;
    siblings: TeamTicketRecord[];
    x: number;
    y: number;
    target: HTMLElement;
  } | null>(null);

  useEffect(() => () => {
    if (copiedIdTimerRef.current) clearTimeout(copiedIdTimerRef.current);
  }, []);

  // Collapsible states
  const [collapsedEpics, setCollapsedEpics] = useState<Record<string, boolean>>({});
  const [expandedDoneEpics, setExpandedDoneEpics] = useState<Record<string, boolean>>({});
  const [completedEpicsOpen, setCompletedEpicsOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [tempCollapsed, setTempCollapsed] = useState(false);
  const [kanbanDoneExpanded, setKanbanDoneExpanded] = useState(false);
  const [liveDeliveriesByEpic, setLiveDeliveriesByEpic] = useState<Record<string, EpicDeliveryState>>({});

  const handleEpicDeliveryChange = (epic: TicketEpicRecord, next: EpicDeliveryState) => {
    const cacheKey = epicDeliveryCacheKey(epic);
    setLiveDeliveriesByEpic(prev => {
      const current = prev[cacheKey];
      if (
        current &&
        current.status === next.status &&
        current.worktreeId === next.worktreeId &&
        current.branch === next.branch &&
        current.cleanedUp === next.cleanedUp &&
        current.landedCommit === next.landedCommit &&
        current.landedSource === next.landedSource &&
        Boolean(current.train) === Boolean(next.train)
      ) {
        return prev;
      }
      return { ...prev, [cacheKey]: next };
    });
  };

  useEffect(() => {
    const payload: StoredTicketFilters = {
      status: statusFilter,
      kind: kindFilter,
      priority: priorityFilter,
      assignee: assigneeFilter,
      reviewer: reviewerFilter,
      reporter: reporterFilter,
      tag: tagFilter,
    };
    try {
      localStorage.setItem(FILTER_PREFS_KEY, JSON.stringify(payload));
    } catch { /* ignore */ }
  }, [statusFilter, kindFilter, priorityFilter, assigneeFilter, reviewerFilter, reporterFilter, tagFilter]);

  // Drawer selection (projectId + ticketId avoids cross-project E-01-T1 collisions)
  const [selectedRef, setSelectedRef] = useState<{ projectId: string; ticketId: string } | null>(
    initialTicketId ? { projectId: wt.projectId, ticketId: initialTicketId } : null
  );
  const selectedTemp = selectedRef && temps.find(t => t.projectId === selectedRef.projectId && t.id === selectedRef.ticketId);

  // Inline quick-create row state
  const [inlineOpen, setInlineOpen] = useState(false);
  const [inlineProjectId, setInlineProjectId] = useState(wt.projectId);
  const [inlineEpicId, setInlineEpicId] = useState("");
  const [inlineTitle, setInlineTitle] = useState("");
  const [inlineKind, setInlineKind] = useState<TicketKind>(DEFAULT_FORMAL_TICKET_KIND);
  const [inlinePriority, setInlinePriority] = useState<TicketPriority>("P1");
  const [inlineAssignee, setInlineAssignee] = useState(hub.self?.name ?? "");
  const [inlineBusy, setInlineBusy] = useState(false);
  const inlineInputRef = useRef<HTMLInputElement>(null);

  // Kanban drag & drop state
  const draggingRef = useRef<{ projectId: string; ticketId: string } | null>(null);
  const [dropColumn, setDropColumn] = useState<TicketStatus | null>(null);

  const switchView = (mode: ViewMode) => {
    setViewMode(mode);
    try { localStorage.setItem(VIEW_MODE_KEY, mode); } catch { /* ignore */ }
  };

  const changeGroupBy = (next: GroupByMode) => {
    setGroupBy(next);
    try { localStorage.setItem(GROUP_BY_KEY, next); } catch { /* ignore */ }
  };

  const changeSortBy = (next: SortByMode) => {
    const nextDir = defaultSortDir(next);
    setSortBy(next);
    setSortDir(nextDir);
    try {
      localStorage.setItem(SORT_BY_KEY, next);
      localStorage.setItem(SORT_DIR_KEY, nextDir);
    } catch { /* ignore */ }
  };

  const toggleSortDirection = () => {
    if (sortBy === "default") return;
    const nextDir: SortDirection = sortDir === "asc" ? "desc" : "asc";
    setSortDir(nextDir);
    try { localStorage.setItem(SORT_DIR_KEY, nextDir); } catch { /* ignore */ }
  };

  const toggleColumnSort = (col: SortableColumnKey) => {
    const nextDir: SortDirection = sortBy === col
      ? (sortDir === "asc" ? "desc" : "asc")
      : defaultSortDir(col);
    setSortBy(col);
    setSortDir(nextDir);
    try {
      localStorage.setItem(SORT_BY_KEY, col);
      localStorage.setItem(SORT_DIR_KEY, nextDir);
    } catch { /* ignore */ }
  };

  const updateColumnPrefs = (next: ColumnVisibilityPrefs) => {
    setColumnPrefs(next);
    try { localStorage.setItem(COLUMN_PREFS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  };

  const resetFilters = () => {
    setQuery("");
    setKindFilter([]);
    setPriorityFilter([]);
    setStatusFilter([...DEFAULT_ACTIVE_STATUSES]);
    setAssigneeFilter([]);
    setReviewerFilter([]);
    setReporterFilter([]);
    setTagFilter([]);
    setOnlyMyReview(false);
  };

  const epicsByKey = useMemo(
    () => new Map(epics.map(e => [ticketKey(e), e])),
    [epics]
  );

  const epicOf = (ticket: Pick<TeamTicketRecord, "projectId" | "epicId">) =>
    epicsByKey.get(`${ticket.projectId}:${ticket.epicId}`);

  const reporterOf = (ticket: TeamTicketRecord) => resolveTicketReporter(ticket, epicOf(ticket));
  const reviewerOf = (ticket: TeamTicketRecord) => resolveTicketReviewer(ticket, epicOf(ticket));
  const isMyReview = (ticket: TeamTicketRecord) =>
    ticket.status === "in_review" && isAssignedTo(reviewerOf(ticket), hub.self);

  const projectsById = useMemo(
    () => new Map(snap.projects.map(p => [p.id, p])),
    [snap.projects]
  );

  const projectNames = useMemo(
    () => new Map(snap.projects.map(p => [p.id, p.name])),
    [snap.projects]
  );

  const sessionsById = useMemo(
    () => new Map(snap.agentSessions.map(s => [s.id, s])),
    [snap.agentSessions]
  );

  const worktreesById = useMemo(
    () => new Map(snap.worktrees.filter(w => w.status !== "archived").map(w => [w.id, w])),
    [snap.worktrees]
  );

  const getTicketSessionHealth = (ticket: TeamTicketRecord) => {
    if (ticket.status !== "in_progress" || !ticket.sessionId) return undefined;
    const session = sessionsById.get(ticket.sessionId);
    if (!session) return undefined;
    if (session.status === "running") return { kind: "running" as const, session };
    if (session.lastMessageStatus === "aborted") return { kind: "interrupted" as const, session };
    if (session.status === "error" || session.lastMessageStatus === "error") {
      return { kind: "error" as const, session };
    }
    return undefined;
  };

  const renderSessionHealthBadge = (ticket: TeamTicketRecord) => {
    const health = getTicketSessionHealth(ticket);
    if (!health) return null;
    if (health.kind === "running") {
      return <button
        type="button"
        className="ticket-session-badge is-running"
        title="智能体正在该单子会话中执行（点击查看）"
        onClick={e => {
          e.stopPropagation();
          openChat(health.session.worktreeId, health.session.id);
        }}
      >
        <LoaderCircle size={11} className="animate-spin"/>
        <span>执行中</span>
      </button>;
    }
    if (health.kind === "interrupted") {
      return <button
        type="button"
        className="ticket-session-badge is-interrupted"
        title="单子处于开发中，但后台对话已停止（点击打开会话，或点母单「继续连跑」自动续跑）"
        onClick={e => {
          e.stopPropagation();
          openChat(health.session.worktreeId, health.session.id);
        }}
      >
        <AlertTriangle size={11}/>
        <span>对话已停止</span>
      </button>;
    }
    return <button
      type="button"
      className="ticket-session-badge is-error"
      title={health.session.lastError || "单子会话执行出错（点击打开会话排障）"}
      onClick={e => {
        e.stopPropagation();
        openChat(health.session.worktreeId, health.session.id);
      }}
    >
      <AlertTriangle size={11}/>
      <span>对话异常</span>
    </button>;
  };

  const selectedFormalStatuses = useMemo(
    () => new Set(statusFilter.filter((s): s is TicketStatus => (STATUS_KEYS as string[]).includes(s))),
    [statusFilter]
  );
  const selectedTempStatuses = useMemo(
    () => new Set(statusFilter.filter(s => s === "pending_handoff" || s === "local_fixing" || s === "temp_done")),
    [statusFilter]
  );
  const isDefaultActiveStatus = useMemo(
    () => isSameStringSet(statusFilter, DEFAULT_ACTIVE_STATUSES),
    [statusFilter]
  );

  // Preset counts reflect current active status scope (excluding done by default)
  const activeScopeTickets = useMemo(() => {
    if (statusFilter.length === 0) return tickets;
    if (selectedFormalStatuses.size === 0) return [];
    return tickets.filter(t => selectedFormalStatuses.has(t.status));
  }, [tickets, statusFilter.length, selectedFormalStatuses]);

  const allScopeCount = activeScopeTickets.length;
  const mineCount = useMemo(
    () => activeScopeTickets.filter(t => isAssignedTo(t.assignee, hub.self)).length,
    [activeScopeTickets, hub.self]
  );
  const reportedCount = useMemo(
    () => activeScopeTickets.filter(t => isAssignedTo(resolveTicketReporter(t, epicsByKey.get(`${t.projectId}:${t.epicId}`)), hub.self)).length,
    [activeScopeTickets, epicsByKey, hub.self]
  );
  const reviewCount = useMemo(
    () => tickets.filter(t => t.status === "in_review").length,
    [tickets]
  );
  const myReviewCount = useMemo(
    () => tickets.filter(t =>
      t.status === "in_review" &&
      isAssignedTo(resolveTicketReviewer(t, epicsByKey.get(`${t.projectId}:${t.epicId}`)), hub.self)
    ).length,
    [tickets, epicsByKey, hub.self]
  );
  const activeTempsCount = useMemo(
    () => temps.filter(t => t.status !== "done").length,
    [temps]
  );
  const pendingHandoffCount = useMemo(
    () => temps.filter(t => t.status === "pending_handoff").length,
    [temps]
  );

  // Dynamic filter dropdown options
  const assigneeOptions = useMemo(
    () => collectPersonOptions(tickets.map(t => t.assignee ?? ""), hub.members, hub.self, true),
    [tickets, hub.members, hub.self]
  );
  const reviewerOptions = useMemo(
    () => collectPersonOptions(
      tickets.map(t => resolveTicketReviewer(t, epicsByKey.get(`${t.projectId}:${t.epicId}`))),
      hub.members,
      hub.self,
    ),
    [tickets, epicsByKey, hub.members, hub.self]
  );
  const reporterOptions = useMemo(
    () => collectPersonOptions(
      tickets.map(t => resolveTicketReporter(t, epicsByKey.get(`${t.projectId}:${t.epicId}`))),
      hub.members,
      hub.self,
    ),
    [tickets, epicsByKey, hub.members, hub.self]
  );
  const tagOptions = useMemo(() => {
    const set = new Set<string>();
    for (const t of tickets) {
      for (const tag of t.tags ?? []) {
        if (tag.trim()) set.add(tag.trim());
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [tickets]);

  const kindSelectOptions = useMemo<MultiSelectOption[]>(
    () => TICKET_KIND_KEYS.map(k => ({
      value: k,
      label: TICKET_KIND_LABELS[k],
      searchText: TICKET_KIND_KEYWORDS[k].join(" "),
    })),
    []
  );
  const prioritySelectOptions = useMemo<MultiSelectOption[]>(
    () => PRIORITIES.map(p => ({
      value: p,
      label: p,
      badge: <span className="msf-priority-dot" data-priority={p}/>,
    })),
    []
  );
  const formalStatusSelectOptions = useMemo<MultiSelectOption[]>(
    () => STATUS_KEYS.map(k => ({
      value: k,
      label: STATUS_LABELS[k],
      badge: <span className="kanban-status-dot" data-status={k}/>,
    })),
    []
  );
  const tempStatusSelectOptions = useMemo<MultiSelectOption[]>(
    () => [
      { value: "local_fixing", label: DEMO_STATUS_LABELS.local_fixing },
      { value: "pending_handoff", label: DEMO_STATUS_LABELS.pending_handoff },
      { value: "temp_done", label: DEMO_STATUS_LABELS.done },
    ],
    []
  );
  const tagSelectOptions = useMemo<MultiSelectOption[]>(
    () => tagOptions.map(tag => ({ value: tag, label: `#${tag}`, searchText: tag })),
    [tagOptions]
  );

  const needle = query.trim().toLowerCase();

  const hasFormalStatusRestriction = preset !== "review" && preset !== "temp" && statusFilter.length > 0;
  const hidesDoneByStatus =
    hasFormalStatusRestriction &&
    selectedFormalStatuses.size > 0 &&
    !selectedFormalStatuses.has("done");
  const searchPenetratingDone = Boolean(needle) && hidesDoneByStatus;

  const baseMatchedTickets = useMemo(() => {
    if (preset === "temp") return [];
    return tickets.filter(t => {
      const epic = epicsByKey.get(`${t.projectId}:${t.epicId}`);
      const reporter = resolveTicketReporter(t, epic);
      const reviewer = resolveTicketReviewer(t, epic);
      const kind = resolveTicketKind(t.kind, DEFAULT_FORMAL_TICKET_KIND);

      if (preset === "mine" && !isAssignedTo(t.assignee, hub.self)) return false;
      if (preset === "reported" && !isAssignedTo(reporter, hub.self)) return false;
      if (preset === "review") {
        if (t.status !== "in_review") return false;
        if (onlyMyReview && !isAssignedTo(reviewer, hub.self)) return false;
      }
      if (kindFilter.length > 0 && !kindFilter.includes(kind)) return false;
      if (priorityFilter.length > 0 && !priorityFilter.includes(t.priority)) return false;
      if (assigneeFilter.length > 0 && !assigneeFilter.some(f => matchesPersonFilter(t.assignee ?? "", f, hub.members))) return false;
      if (reviewerFilter.length > 0 && !reviewerFilter.some(f => matchesPersonFilter(reviewer, f, hub.members))) return false;
      if (reporterFilter.length > 0 && !reporterFilter.some(f => matchesPersonFilter(reporter, f, hub.members))) return false;
      if (tagFilter.length > 0 && !tagFilter.some(tag => (t.tags ?? []).includes(tag))) return false;
      if (needle) {
        const projName = (projectNames.get(t.projectId) ?? "").toLowerCase();
        const kindHit = TICKET_KIND_KEYWORDS[kind].some(kw => kw.includes(needle) || needle.includes(kw));
        const tagHit = (t.tags ?? []).some(tag => tag.toLowerCase().includes(needle));
        const hit =
          kindHit ||
          tagHit ||
          t.id.toLowerCase().includes(needle) ||
          t.title.toLowerCase().includes(needle) ||
          (t.assignee ?? "").toLowerCase().includes(needle) ||
          reporter.toLowerCase().includes(needle) ||
          reviewer.toLowerCase().includes(needle) ||
          (t.agentSpec?.providerId ?? "").toLowerCase().includes(needle) ||
          (t.agentSpec?.model ?? "").toLowerCase().includes(needle) ||
          t.useCase.toLowerCase().includes(needle) ||
          (t.description ?? "").toLowerCase().includes(needle) ||
          (t.linkedTempRef?.tempId ?? "").toLowerCase().includes(needle) ||
          (t.linkedTempRef?.branch ?? "").toLowerCase().includes(needle) ||
          (t.linkedTempRef?.pushedBranch ?? "").toLowerCase().includes(needle) ||
          projName.includes(needle);
        if (!hit) return false;
      }
      return true;
    });
  }, [
    tickets, epicsByKey, preset, hub.self, hub.members, onlyMyReview, kindFilter, priorityFilter,
    assigneeFilter, reviewerFilter, reporterFilter, tagFilter, needle, projectNames,
  ]);

  const filteredTickets = useMemo(() => {
    if (!hasFormalStatusRestriction) return baseMatchedTickets;
    return baseMatchedTickets.filter(t => {
      if (selectedFormalStatuses.has(t.status)) return true;
      if (searchPenetratingDone && t.status === "done") return true;
      return false;
    });
  }, [baseMatchedTickets, hasFormalStatusRestriction, selectedFormalStatuses, searchPenetratingDone]);

  const penetratedDoneCount = useMemo(
    () => (searchPenetratingDone ? filteredTickets.filter(t => t.status === "done").length : 0),
    [searchPenetratingDone, filteredTickets]
  );

  const hiddenDoneCount = useMemo(
    () => (hidesDoneByStatus && !searchPenetratingDone ? baseMatchedTickets.filter(t => t.status === "done").length : 0),
    [hidesDoneByStatus, searchPenetratingDone, baseMatchedTickets]
  );

  const filteredTemps = useMemo(() => {
    if (preset === "mine" || preset === "reported" || preset === "review") return [];
    if (preset === "all") {
      if (statusFilter.length > 0 && !isDefaultActiveStatus && selectedTempStatuses.size === 0 && !needle) {
        return [];
      }
    }
    const statusOrder: Record<LocalTempTicketRecord["status"], number> = {
      local_fixing: 0,
      pending_handoff: 1,
      done: 2,
    };
    return temps.filter(t => {
      const kind = resolveTicketKind(t.kind, DEFAULT_TEMP_TICKET_KIND);
      if (kindFilter.length > 0 && !kindFilter.includes(kind)) return false;
      if (priorityFilter.length > 0 && !priorityFilter.includes(t.priority)) return false;
      if (selectedTempStatuses.size > 0) {
        const mapped = t.status === "done" ? "temp_done" : t.status;
        if (!selectedTempStatuses.has(mapped) && !(needle && t.status === "done")) return false;
      } else if (preset !== "temp" && t.status === "done" && !needle) {
        return false;
      }
      if (needle) {
        const projName = (projectNames.get(t.projectId) ?? "").toLowerCase();
        const kindHit = TICKET_KIND_KEYWORDS[kind].some(kw => kw.includes(needle) || needle.includes(kw));
        const hit =
          kindHit ||
          t.id.toLowerCase().includes(needle) ||
          t.title.toLowerCase().includes(needle) ||
          t.summary.toLowerCase().includes(needle) ||
          (t.branch ?? "").toLowerCase().includes(needle) ||
          (t.pushedBranch ?? "").toLowerCase().includes(needle) ||
          projName.includes(needle);
        if (!hit) return false;
      }
      return true;
    }).toSorted((a, b) => {
      const orderDiff = statusOrder[a.status] - statusOrder[b.status];
      if (orderDiff !== 0) return orderDiff;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }, [temps, preset, kindFilter, priorityFilter, statusFilter.length, isDefaultActiveStatus, selectedTempStatuses, needle, projectNames]);

  const compareTickets = (a: TeamTicketRecord, b: TeamTicketRecord, context: "epic" | "table" | "kanban"): number => {
    if (preset === "review" && sortBy === "default") {
      const am = isMyReview(a);
      const bm = isMyReview(b);
      if (am !== bm) return am ? -1 : 1;
    }
    const dir = sortDir === "asc" ? 1 : -1;
    if (sortBy === "priority") {
      const pa = PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority);
      if (pa !== 0) return pa * dir;
      const ua = b.updatedAt.localeCompare(a.updatedAt);
      return ua !== 0 ? ua : a.id.localeCompare(b.id, "en", { numeric: true });
    }
    if (sortBy === "status") {
      const sa = STATUS_KEYS.indexOf(a.status) - STATUS_KEYS.indexOf(b.status);
      if (sa !== 0) return sa * dir;
      const pa = PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority);
      return pa !== 0 ? pa : a.id.localeCompare(b.id, "en", { numeric: true });
    }
    if (sortBy === "updated") {
      const ua = a.updatedAt.localeCompare(b.updatedAt);
      if (ua !== 0) return ua * dir;
      return a.id.localeCompare(b.id, "en", { numeric: true });
    }
    if (sortBy === "id") {
      const ia = a.id.localeCompare(b.id, "en", { numeric: true });
      if (ia !== 0) return ia * dir;
      return a.projectId.localeCompare(b.projectId);
    }
    // default sort
    if (context === "kanban") {
      const pa = PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority);
      return pa !== 0 ? pa : b.updatedAt.localeCompare(a.updatedAt);
    }
    if (context === "epic") {
      return a.id.localeCompare(b.id, "en", { numeric: true });
    }
    const epicCmp = b.epicId.localeCompare(a.epicId, "en", { numeric: true });
    return epicCmp !== 0 ? epicCmp : a.id.localeCompare(b.id, "en", { numeric: true });
  };

  // Siblings lookup by projectId:epicId for prerequisite checks
  const siblingsByEpic = useMemo(() => {
    const map = new Map<string, TeamTicketRecord[]>();
    for (const t of tickets) {
      const k = `${t.projectId}:${t.epicId}`;
      const arr = map.get(k);
      if (arr) arr.push(t);
      else map.set(k, [t]);
    }
    for (const arr of map.values()) {
      arr.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
    }
    return map;
  }, [tickets]);

  const claimStateByKey = useMemo(() => {
    const map = new Map<string, ReturnType<typeof getTicketClaimState>>();
    for (const t of baseMatchedTickets) {
      const siblings = siblingsByEpic.get(`${t.projectId}:${t.epicId}`) ?? [t];
      map.set(ticketKey(t), getTicketClaimState(t, siblings, hub, snap.worktrees));
    }
    return map;
  }, [baseMatchedTickets, siblingsByEpic, hub, snap.worktrees]);

  const sortedEpics = useMemo(() => {
    return epics.toSorted((a, b) => {
      if (scope === "all" && a.projectId !== b.projectId) {
        const pa = projectNames.get(a.projectId) ?? "";
        const pb = projectNames.get(b.projectId) ?? "";
        return pa.localeCompare(pb, "zh-CN");
      }
      return b.id.localeCompare(a.id, "en", { numeric: true });
    });
  }, [epics, scope, projectNames]);

  const autoRunsByEpic = useMemo(() => {
    const map = new Map<string, EpicAutoRunRecord>();
    for (const run of snap.epicAutoRuns ?? []) {
      map.set(`${run.projectId}:${run.epicId}`, run);
    }
    return map;
  }, [snap.epicAutoRuns]);

  const epicBuckets = useMemo(() => {
    type MainEpicGroup = {
      epic: TicketEpicRecord;
      eKey: string;
      siblings: TeamTicketRecord[];
      rows: TeamTicketRecord[];
      hiddenDone: TeamTicketRecord[];
      doneTotalCount: number;
      pendingUnlanded: boolean;
    };
    type CompletedCollapsedEpic = {
      epic: TicketEpicRecord;
      eKey: string;
      siblings: TeamTicketRecord[];
      doneRows: TeamTicketRecord[];
      doneTotalCount: number;
    };

    const mainEpics: MainEpicGroup[] = [];
    const completedCollapsedEpics: CompletedCollapsedEpic[] = [];

    const hasTicketAttrFilters = Boolean(
      kindFilter.length ||
      priorityFilter.length ||
      assigneeFilter.length ||
      reviewerFilter.length ||
      reporterFilter.length ||
      tagFilter.length
    );

    for (const epic of sortedEpics) {
      const eKey = ticketKey(epic);
      const siblings = siblingsByEpic.get(eKey) ?? [];
      const doneTotalCount = siblings.filter(t => t.status === "done").length;
      const isAllDoneEpic = siblings.length > 0 && doneTotalCount === siblings.length;
      const epicBaseMatched = baseMatchedTickets
        .filter(t => t.projectId === epic.projectId && t.epicId === epic.id)
        .toSorted((a, b) => compareTickets(a, b, "epic"));

      if (siblings.length === 0) {
        if (preset === "all" && !hasTicketAttrFilters) {
          const epicHay = `${epic.id} ${epic.title} ${epic.summary} ${projectNames.get(epic.projectId) ?? ""}`.toLowerCase();
          if (!needle || epicHay.includes(needle)) {
            mainEpics.push({
              epic,
              eKey,
              siblings,
              rows: [],
              hiddenDone: [],
              doneTotalCount: 0,
              pendingUnlanded: false,
            });
          }
        }
        continue;
      }

      if (!epicBaseMatched.length) continue;

      const epicVisible = filteredTickets
        .filter(t => t.projectId === epic.projectId && t.epicId === epic.id)
        .toSorted((a, b) => compareTickets(a, b, "epic"));
      const epicHiddenDone = hidesDoneByStatus && !searchPenetratingDone
        ? epicBaseMatched.filter(t => t.status === "done")
        : [];

      if (!hidesDoneByStatus || searchPenetratingDone) {
        if (epicVisible.length > 0) {
          mainEpics.push({
            epic,
            eKey,
            siblings,
            rows: epicVisible,
            hiddenDone: [],
            doneTotalCount,
            pendingUnlanded: false,
          });
        }
        continue;
      }

      if (!isAllDoneEpic) {
        if (epicVisible.length > 0) {
          mainEpics.push({
            epic,
            eKey,
            siblings,
            rows: epicVisible,
            hiddenDone: epicHiddenDone,
            doneTotalCount,
            pendingUnlanded: false,
          });
        }
        continue;
      }

      const pendingDelivery = isCompletedEpicPendingDelivery(
        epic,
        siblings,
        autoRunsByEpic.get(eKey),
        snap.worktrees,
        snap.mergeTrains,
        liveDeliveriesByEpic[epicDeliveryCacheKey(epic)],
      );
      if (pendingDelivery) {
        mainEpics.push({
          epic,
          eKey,
          siblings,
          rows: [],
          hiddenDone: epicHiddenDone,
          doneTotalCount,
          pendingUnlanded: true,
        });
      } else {
        completedCollapsedEpics.push({
          epic,
          eKey,
          siblings,
          doneRows: epicHiddenDone,
          doneTotalCount,
        });
      }
    }

    return { mainEpics, completedCollapsedEpics };
  }, [
    sortedEpics, siblingsByEpic, baseMatchedTickets, filteredTickets, hidesDoneByStatus,
    searchPenetratingDone, autoRunsByEpic, liveDeliveriesByEpic, snap.worktrees, snap.mergeTrains, sortBy, sortDir, preset, hub.self,
    kindFilter.length, priorityFilter.length, assigneeFilter.length, reviewerFilter.length, reporterFilter.length,
    tagFilter.length, needle, projectNames,
  ]);

  const kanbanDoneTickets = useMemo(
    () => baseMatchedTickets.filter(t => t.status === "done").toSorted((a, b) => compareTickets(a, b, "kanban")),
    [baseMatchedTickets, sortBy, sortDir, preset, hub.self]
  );

  const isExplicitDoneOnly = selectedFormalStatuses.size === 1 && selectedFormalStatuses.has("done");
  const isKanbanDoneExpanded = kanbanDoneExpanded || penetratedDoneCount > 0 || isExplicitDoneOnly;

  const selectableTickets = useMemo(() => {
    if (preset === "temp") return [];
    const seen = new Set<string>();
    const out: TeamTicketRecord[] = [];
    const push = (list: TeamTicketRecord[]) => {
      for (const t of list) {
        const k = ticketKey(t);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(t);
      }
    };
    if (viewMode === "kanban") {
      push(filteredTickets);
      if (isKanbanDoneExpanded) push(kanbanDoneTickets);
      return out;
    }
    if (groupBy === "epic") {
      for (const group of epicBuckets.mainEpics) {
        push(group.rows);
        if (expandedDoneEpics[group.eKey]) push(group.hiddenDone);
      }
      if (completedEpicsOpen) {
        for (const item of epicBuckets.completedCollapsedEpics) {
          push(item.doneRows);
        }
      }
      return out;
    }
    push(filteredTickets);
    return out;
  }, [
    preset, viewMode, groupBy, filteredTickets, isKanbanDoneExpanded, kanbanDoneTickets,
    epicBuckets, expandedDoneEpics, completedEpicsOpen,
  ]);

  const selectableKeySet = useMemo(
    () => new Set(selectableTickets.map(ticketKey)),
    [selectableTickets]
  );

  const selectedKeySet = useMemo(
    () => new Set(selectedKeys.filter(k => selectableKeySet.has(k))),
    [selectedKeys, selectableKeySet]
  );

  const selectedTickets = useMemo(
    () => selectableTickets.filter(t => selectedKeySet.has(ticketKey(t))),
    [selectableTickets, selectedKeySet]
  );

  const selectedClaimableTickets = useMemo(
    () => selectedTickets.filter(t => claimStateByKey.get(ticketKey(t))?.canClaim),
    [selectedTickets, claimStateByKey]
  );

  const toggleSelectTicket = (key: string) => {
    if (!selectableKeySet.has(key)) return;
    setSelectedKeys(prev => {
      const cleaned = prev.filter(k => selectableKeySet.has(k));
      return cleaned.includes(key) ? cleaned.filter(k => k !== key) : [...cleaned, key];
    });
  };

  const toggleSelectTickets = (keys: string[]) => {
    const valid = keys.filter(k => selectableKeySet.has(k));
    if (!valid.length) return;
    setSelectedKeys(prev => {
      const cleaned = prev.filter(k => selectableKeySet.has(k));
      const allSelected = valid.every(k => cleaned.includes(k));
      if (allSelected) {
        const drop = new Set(valid);
        return cleaned.filter(k => !drop.has(k));
      }
      const merged = new Set(cleaned);
      for (const k of valid) merged.add(k);
      return [...merged];
    });
  };

  const selectAllVisible = () => {
    setSelectedKeys(selectableTickets.map(ticketKey));
  };

  const clearBatchSelection = () => {
    setSelectedKeys([]);
  };

  const runBatchClaim = async () => {
    if (batchBusy || !selectedClaimableTickets.length) return;
    setBatchClaiming(true);
    try {
      const targets = selectedClaimableTickets;
      const { claimed, failed } = await batchClaimTickets(targets, wt);
      if (claimed.length) {
        const claimedKeySet = new Set(claimed.map(c => ticketKey(c.ticket)));
        setSelectedKeys(prev => prev.filter(k => !claimedKeySet.has(k)));
      }
      if (claimed.length && !failed.length) {
        notice(`已批量认领 ${claimed.length} 张单子（${claimed.map(c => c.ticket.id).join("、")}），已分别准备隔离工作区与会话`);
      } else if (claimed.length && failed.length) {
        const firstFail = failed[0];
        notice(`已批量认领 ${claimed.length} 张单子，${failed.length} 张未能认领（${firstFail.ticketId}：${firstFail.reason}）`);
      } else if (failed.length) {
        const firstFail = failed[0];
        throw new Error(`批量认领失败（${firstFail.ticketId}：${firstFail.reason}）`);
      }
    } finally {
      setBatchClaiming(false);
    }
  };

  const runBatchUpdate = async (patch: BatchUpdatePatch, actionLabel: string) => {
    if (batchBusy || !selectedTickets.length) return;
    setBatchMutating(true);
    try {
      const byProject = new Map<string, string[]>();
      for (const t of selectedTickets) {
        const arr = byProject.get(t.projectId);
        if (arr) arr.push(t.id);
        else byProject.set(t.projectId, [t.id]);
      }

      let updatedCount = 0;
      const skipped: Array<{ ticketId: string; reason: string }> = [];
      for (const [projectId, ticketIds] of byProject) {
        const res = await flow().dispatchCommand({
          type: "ticket.batch.update",
          projectId,
          ticketIds,
          ...patch,
        });
        updatedCount += res.updated.length;
        skipped.push(...res.skipped);
      }

      if (updatedCount && !skipped.length) {
        notice(`已批量更新 ${updatedCount} 张单子（${actionLabel}）`);
      } else if (updatedCount && skipped.length) {
        notice(`已批量更新 ${updatedCount} 张单子（${actionLabel}），${skipped.length} 张被跳过（${skipped[0].ticketId}：${skipped[0].reason}）`);
      } else if (skipped.length) {
        throw new Error(`批量更新未生效：${skipped[0].ticketId}（${skipped[0].reason}）`);
      }
    } finally {
      setBatchMutating(false);
    }
  };

  const runBatchDelete = async () => {
    if (batchBusy || !selectedTickets.length) return;
    setBatchMutating(true);
    try {
      const byProject = new Map<string, string[]>();
      for (const t of selectedTickets) {
        const arr = byProject.get(t.projectId);
        if (arr) arr.push(t.id);
        else byProject.set(t.projectId, [t.id]);
      }

      const deletedKeySet = new Set<string>();
      const skipped: Array<{ ticketId: string; reason: string }> = [];
      let cleanedDepCount = 0;

      for (const [projectId, ticketIds] of byProject) {
        const res = await flow().dispatchCommand({
          type: "ticket.batch.delete",
          projectId,
          ticketIds,
        });
        for (const id of res.deletedIds) deletedKeySet.add(`${projectId}:${id}`);
        skipped.push(...res.skipped);
        cleanedDepCount += res.cleanedDependentIds.length;
      }

      setConfirmBatchDelete(false);
      if (deletedKeySet.size) {
        setSelectedKeys(prev => prev.filter(k => !deletedKeySet.has(k)));
        if (selectedRef && deletedKeySet.has(`${selectedRef.projectId}:${selectedRef.ticketId}`)) {
          setSelectedRef(null);
        }
      }

      const depNote = cleanedDepCount > 0 ? `，已自动清理 ${cleanedDepCount} 张单子的前置依赖` : "";
      if (deletedKeySet.size && !skipped.length) {
        notice(`已批量删除 ${deletedKeySet.size} 张单子${depNote}`);
      } else if (deletedKeySet.size && skipped.length) {
        notice(`已批量删除 ${deletedKeySet.size} 张单子${depNote}，${skipped.length} 张被跳过（${skipped[0].ticketId}：${skipped[0].reason}）`);
      } else if (skipped.length) {
        throw new Error(`批量删除未生效：${skipped[0].ticketId}（${skipped[0].reason}）`);
      }
    } finally {
      setBatchMutating(false);
    }
  };

  const activeTicket = useMemo(
    () => selectedRef
      ? tickets.find(t => t.projectId === selectedRef.projectId && t.id === selectedRef.ticketId)
      : undefined,
    [tickets, selectedRef]
  );
  const activeEpic = useMemo(
    () => activeTicket
      ? epics.find(e => e.projectId === activeTicket.projectId && e.id === activeTicket.epicId)
      : undefined,
    [epics, activeTicket]
  );
  const activeSiblings = useMemo(
    () => activeTicket ? (siblingsByEpic.get(`${activeTicket.projectId}:${activeTicket.epicId}`) ?? [activeTicket]) : [],
    [activeTicket, siblingsByEpic]
  );
  const uploadTicket = useMemo(
    () => uploadTarget
      ? tickets.find(t => t.projectId === uploadTarget.projectId && t.id === uploadTarget.ticketId)
      : undefined,
    [tickets, uploadTarget]
  );

  const syncTickets = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      if (scope === "all") {
        const targets = snap.projects;
        const results = await Promise.allSettled(
          targets.map(p => flow().dispatchCommand({ type: "ticket.sync", projectId: p.id }))
        );
        let total = 0;
        let okCount = 0;
        const errors: string[] = [];
        results.forEach((r, idx) => {
          if (r.status === "fulfilled") {
            okCount++;
            total += r.value.syncedTickets;
          } else {
            errors.push(`${targets[idx]?.name ?? "项目"}: ${(r.reason as Error)?.message ?? r.reason}`);
          }
        });
        if (errors.length && !okCount) throw new Error(errors[0]);
        notice(
          errors.length
            ? `已同步 ${okCount}/${targets.length} 个项目（${total} 张子单）· 部分失败：${errors[0]}`
            : `已同步全部 ${okCount} 个项目 · 共 ${total} 张子单`
        );
      } else {
        const { note, syncedTickets } = await flow().dispatchCommand({ type: "ticket.sync", projectId: wt.projectId });
        notice(`${note} · ${syncedTickets} 张子单`);
      }
    } finally {
      setSyncing(false);
    }
  };

  const openInlineCreate = (targetProjectId?: string, targetEpicId?: string) => {
    const validCurrent = snap.projects.some(p => p.id === inlineProjectId) ? inlineProjectId : wt.projectId;
    const pid = targetProjectId ?? (scope === "all" ? validCurrent : wt.projectId);
    const projEpics = epics
      .filter(e => e.projectId === pid)
      .toSorted((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }));
    const eid = targetEpicId !== undefined
      ? targetEpicId
      : (projEpics.some(e => e.id === inlineEpicId) ? inlineEpicId : (projEpics[0]?.id ?? ""));
    setInlineProjectId(pid);
    setInlineEpicId(eid);
    if (!inlineAssignee && hub.self?.name) setInlineAssignee(hub.self.name);
    setInlineOpen(true);
    if (targetEpicId) {
      setCollapsedEpics(prev => ({ ...prev, [`${pid}:${targetEpicId}`]: false }));
    }
    requestAnimationFrame(() => {
      inlineInputRef.current?.scrollIntoView({ block: "nearest" });
      inlineInputRef.current?.focus();
    });
  };

  const inlineTargetProjectId = scope === "all" && snap.projects.some(p => p.id === inlineProjectId)
    ? inlineProjectId
    : wt.projectId;

  const inlineProjectEpics = useMemo(() => {
    return epics
      .filter(e => e.projectId === inlineTargetProjectId)
      .toSorted((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }));
  }, [epics, inlineTargetProjectId]);

  const validInlineEpicId = inlineProjectEpics.some(e => e.id === inlineEpicId) ? inlineEpicId : "";
  const inlineVerifyCommand = useProjectVerifyCommand(inlineTargetProjectId);

  const submitInlineCreate = async () => {
    const cleanTitle = inlineTitle.trim();
    if (!cleanTitle || inlineBusy) return;
    setInlineBusy(true);
    try {
      const { ticket } = await flow().dispatchCommand({
        type: "ticket.create",
        projectId: inlineTargetProjectId,
        epicId: validInlineEpicId || undefined,
        title: cleanTitle,
        kind: inlineKind,
        priority: inlinePriority,
        useCase: cleanTitle.slice(0, 200),
        assignee: inlineAssignee.trim() || undefined,
        reporter: hub.self?.name || undefined,
        reviewer: hub.self?.name || undefined,
        acceptance: ["完成功能实现并通过验收"],
        verifyCommand: inlineVerifyCommand,
      });
      setInlineTitle("");
      notice(`已快速创建 ${ticket.id}`);
      requestAnimationFrame(() => inlineInputRef.current?.focus());
    } finally {
      setInlineBusy(false);
    }
  };

  const runTicketAction = async (ticket: TeamTicketRecord, fn: () => Promise<unknown>) => {
    const key = ticketKey(ticket);
    if (busyTicketKey === key) return;
    setBusyTicketKey(key);
    try { await fn(); }
    finally { setBusyTicketKey(prev => (prev === key ? null : prev)); }
  };

  const copyToClipboard = (text: string, message: string, idKey?: string) => {
    const write = navigator.clipboard?.writeText
      ? navigator.clipboard.writeText(text)
      : Promise.reject(new Error("当前环境不支持剪贴板写入"));
    report(write.then(() => {
      notice(message);
      if (idKey) {
        setCopiedIdKey(idKey);
        if (copiedIdTimerRef.current) clearTimeout(copiedIdTimerRef.current);
        copiedIdTimerRef.current = setTimeout(() => {
          setCopiedIdKey(curr => (curr === idKey ? null : curr));
        }, 1500);
      }
    }));
  };

  const startInlineTitleEdit = (ticket: TeamTicketRecord) => {
    inlineTitleGuardRef.current = "idle";
    setInlineTitleEdit({
      projectId: ticket.projectId,
      ticketId: ticket.id,
      originalTitle: ticket.title,
      value: ticket.title,
      saving: false,
    });
  };

  const cancelInlineTitleEdit = () => {
    inlineTitleGuardRef.current = "canceled";
    setInlineTitleEdit(null);
  };

  const commitInlineTitleEdit = async () => {
    if (inlineTitleGuardRef.current !== "idle") return;
    const current = inlineTitleEdit;
    if (!current || current.saving) return;
    const cleanTitle = current.value.trim();
    if (!cleanTitle) {
      inlineTitleGuardRef.current = "canceled";
      setInlineTitleEdit(null);
      notice("单子标题不能为空");
      return;
    }
    if (cleanTitle === current.originalTitle) {
      inlineTitleGuardRef.current = "canceled";
      setInlineTitleEdit(null);
      return;
    }
    inlineTitleGuardRef.current = "committing";
    setInlineTitleEdit(prev => (prev ? { ...prev, saving: true } : null));
    try {
      await flow().dispatchCommand({
        type: "ticket.update",
        projectId: current.projectId,
        ticketId: current.ticketId,
        title: cleanTitle,
      });
      setInlineTitleEdit(null);
      notice(`已更新 ${current.ticketId} 标题`);
    } catch (err) {
      inlineTitleGuardRef.current = "idle";
      setInlineTitleEdit(prev => (prev ? { ...prev, saving: false } : null));
      throw err;
    }
  };

  const cloneTicket = async (source: TeamTicketRecord) => {
    const res = await flow().dispatchCommand({
      type: "ticket.create",
      projectId: source.projectId,
      epicId: source.epicId,
      title: `${source.title}（副本）`,
      kind: resolveTicketKind(source.kind, DEFAULT_FORMAL_TICKET_KIND),
      priority: source.priority,
      useCase: source.useCase || source.title,
      description: source.description,
      tags: source.tags?.length ? [...source.tags] : undefined,
      assignee: source.assignee || undefined,
      reporter: hub.self?.name || source.reporter || undefined,
      reviewer: source.reviewer || hub.self?.name || undefined,
      agentSpec: source.agentSpec ? { ...source.agentSpec } : undefined,
      dependsOn: source.dependsOn.length ? [...source.dependsOn] : undefined,
      acceptance: source.acceptance.length
        ? source.acceptance.map(a => a.text)
        : ["完成功能实现并通过验收"],
      verifyCommand: source.verifyCommand || undefined,
      uiVerify: source.uiVerify ? { ...source.uiVerify } : undefined,
      targetPaths: source.targetPaths?.length ? [...source.targetPaths] : undefined,
    });
    notice(`已克隆为新子单 ${res.ticket.id}`);
    setSelectedRef({ projectId: res.ticket.projectId, ticketId: res.ticket.id });
  };

  const openEditEpicModal = (epic: TicketEpicRecord) => {
    setEditingEpic({
      epic,
      title: epic.title,
      summary: epic.summary,
      busy: false,
      error: "",
    });
  };

  const submitEditEpic = async () => {
    if (!editingEpic || editingEpic.busy) return;
    const cleanTitle = editingEpic.title.trim();
    const cleanSummary = editingEpic.summary.trim();
    if (!cleanTitle) {
      setEditingEpic(prev => (prev ? { ...prev, error: "母单标题不能为空" } : null));
      return;
    }
    if (!cleanSummary) {
      setEditingEpic(prev => (prev ? { ...prev, error: "母单总目标不能为空" } : null));
      return;
    }
    if (cleanTitle === editingEpic.epic.title && cleanSummary === editingEpic.epic.summary) {
      setEditingEpic(null);
      return;
    }
    setEditingEpic(prev => (prev ? { ...prev, busy: true, error: "" } : null));
    try {
      await flow().dispatchCommand({
        type: "ticket.epic.update",
        projectId: editingEpic.epic.projectId,
        epicId: editingEpic.epic.id,
        title: cleanTitle,
        summary: cleanSummary,
      });
      notice(`已更新母单 ${editingEpic.epic.id}`);
      setEditingEpic(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      flow().clearError();
      setEditingEpic(prev => (prev ? { ...prev, busy: false, error: msg } : null));
    }
  };

  const openDeleteEpicModal = (epic: TicketEpicRecord) => {
    setDeletingEpic({
      epic,
      cascadeConfirmed: false,
      busy: false,
      error: "",
    });
  };

  const submitDeleteEpic = async () => {
    if (!deletingEpic || deletingEpic.busy) return;
    const { epic, cascadeConfirmed } = deletingEpic;
    const children = siblingsByEpic.get(ticketKey(epic)) ?? [];
    const needsCascade = children.length > 0;
    if (needsCascade && !cascadeConfirmed) return;
    setDeletingEpic(prev => (prev ? { ...prev, busy: true, error: "" } : null));
    try {
      const res = await flow().dispatchCommand({
        type: "ticket.epic.delete",
        projectId: epic.projectId,
        epicId: epic.id,
        cascade: needsCascade,
      });
      const deletedKeys = new Set(res.deletedTicketIds.map(id => `${epic.projectId}:${id}`));
      if (deletedKeys.size > 0) {
        setSelectedKeys(prev => prev.filter(k => !deletedKeys.has(k)));
        if (selectedRef && deletedKeys.has(`${selectedRef.projectId}:${selectedRef.ticketId}`)) {
          setSelectedRef(null);
        }
      }
      setDeletingEpic(null);
      notice(
        res.deletedTicketIds.length > 0
          ? `已删除母单 ${epic.id} 及 ${res.deletedTicketIds.length} 张子单`
          : `已删除空母单 ${epic.id}`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      flow().clearError();
      setDeletingEpic(prev => (prev ? { ...prev, busy: false, error: msg } : null));
    }
  };

  const submitDeleteTicket = async () => {
    if (!deletingTicket || deletingTicket.busy) return;
    const target = deletingTicket.ticket;
    setDeletingTicket(prev => (prev ? { ...prev, busy: true, error: "" } : null));
    try {
      await flow().dispatchCommand({
        type: "ticket.delete",
        projectId: target.projectId,
        ticketId: target.id,
      });
      const tKey = ticketKey(target);
      setSelectedKeys(prev => prev.filter(k => k !== tKey));
      if (selectedRef && selectedRef.projectId === target.projectId && selectedRef.ticketId === target.id) {
        setSelectedRef(null);
      }
      setDeletingTicket(null);
      notice(`已删除 ${target.id}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      flow().clearError();
      setDeletingTicket(prev => (prev ? { ...prev, busy: false, error: msg } : null));
    }
  };

  useEffect(() => {
    if (!highlightedDemoKey) return;
    const timer = setTimeout(() => setHighlightedDemoKey(null), 2400);
    return () => clearTimeout(timer);
  }, [highlightedDemoKey]);

  const revealDemoTicket = (projectId: string, tempId: string) => {
    const target = temps.find(t => t.projectId === projectId && t.id === tempId);
    if (!target) {
      notice(`本机未找到 Demo 单 ${tempId}`);
      return;
    }
    setPreset("temp");
    setOnlyMyReview(false);
    resetFilters();
    setSelectedRef(null);
    setHighlightedDemoKey(ticketKey(target));
    requestAnimationFrame(() => {
      document.getElementById(`demo-${projectId}-${tempId}`)?.scrollIntoView({ block: "nearest" });
    });
  };

  const revealFormalTicket = (formal?: TeamTicketRecord) => {
    if (!formal) return;
    setPreset("all");
    resetFilters();
    if (formal.status === "done") {
      setStatusFilter([]);
    }
    setSelectedRef({ projectId: formal.projectId, ticketId: formal.id });
    setCollapsedEpics(prev => ({ ...prev, [`${formal.projectId}:${formal.epicId}`]: false }));
    requestAnimationFrame(() => {
      document.getElementById(`formal-${formal.projectId}-${formal.id}`)?.scrollIntoView({ block: "nearest" });
    });
  };

  const hasFilters = Boolean(
    query ||
    kindFilter.length ||
    priorityFilter.length ||
    !isDefaultActiveStatus ||
    assigneeFilter.length ||
    reviewerFilter.length ||
    reporterFilter.length ||
    tagFilter.length ||
    onlyMyReview
  );
  const showProjectCol = scope === "all" && columnPrefs.project;
  const visibleOptionalCols = useMemo(
    () => OPTIONAL_COLUMN_DEFS.filter(def => (def.key === "project" ? showProjectCol : columnPrefs[def.key])),
    [showProjectCol, columnPrefs]
  );
  const tableColSpan = 4 + visibleOptionalCols.length;
  // Core columns (select 34 + id 94 + actions 184 = 312) + guaranteed minimum 260px for title + badges + visible optional columns
  const tableMinWidth = 312 + 260 + visibleOptionalCols.reduce((sum, col) => sum + col.width, 0);

  const splitTargetWt = worktreeForProject(wt.projectId, wt) ?? wt;
  const currentProject = snap.projects.find(p => p.id === wt.projectId);
  const memoryCount = scope === "all"
    ? snap.projects.reduce((sum, p) => sum + (p.memoryRules?.length ?? 0), 0)
    : (currentProject?.memoryRules?.length ?? 0);

  const runEpicAutoAction = async (
    epic: TicketEpicRecord,
    action: "start" | "stop",
    options?: { checkpointDirty?: boolean },
  ) => {
    const eKey = ticketKey(epic);
    if (busyEpicKey === eKey) return;
    setBusyEpicKey(eKey);
    try {
      const baseWt = worktreeForProject(epic.projectId, wt);
      await flow().dispatchCommand({
        type: "ticket.epic.autorun",
        projectId: epic.projectId,
        epicId: epic.id,
        action,
        baseWorktreeId: baseWt?.id,
        ...(options?.checkpointDirty ? { checkpointDirty: true } : {}),
      });
      notice(
        action === "stop"
          ? `${epic.id} 已暂停连跑`
          : options?.checkpointDirty
            ? `${epic.id} 已触发一键收口提交并继续连跑`
            : `${epic.id} 已启动自动连跑`
      );
    } finally {
      setBusyEpicKey(prev => (prev === eKey ? null : prev));
    }
  };

  const renderEpicAutoRunControls = (epic: TicketEpicRecord, siblings: TeamTicketRecord[]) => {
    const eKey = ticketKey(epic);
    const autoRun = autoRunsByEpic.get(eKey);
    const busy = busyEpicKey === eKey;
    const unfinishedMine = siblings.filter(
      t => isMineTicket(t.assignee, hub.self) && (t.status === "open" || t.status === "in_progress")
    );
    const reviewTicket = [...siblings].reverse().find(t => t.status === "in_review");

    if (autoRun?.status === "running") {
      const canWatch = Boolean(autoRun.worktreeId && autoRun.activeSessionId);
      return <div className="epic-autorun-controls" onClick={e => e.stopPropagation()}>
        <button
          type="button"
          className="epic-autorun-pill is-running"
          disabled={!canWatch && !autoRun.worktreeId}
          title={canWatch ? "点击打开正在实时编码的执行会话" : "正在准备母单共享隔离工作树…"}
          onClick={() => {
            if (autoRun.worktreeId && autoRun.activeSessionId) {
              openChat(autoRun.worktreeId, autoRun.activeSessionId);
            } else if (autoRun.worktreeId) {
              flow().selectWorktree(autoRun.worktreeId);
            }
          }}
        >
          <LoaderCircle size={12} className="animate-spin"/>
          <span>自动连跑中 · {autoRun.activeTicketId ?? "准备中"}</span>
        </button>
        <button
          type="button"
          className="epic-autorun-btn is-stop"
          disabled={busy}
          onClick={() => report(runEpicAutoAction(epic, "stop"))}
        >
          <Pause size={11}/>暂停连跑
        </button>
      </div>;
    }

    const activeTicketObj = autoRun?.activeTicketId
      ? siblings.find(t => t.id === autoRun.activeTicketId)
      : undefined;
    const interruptedEntry = siblings
      .map(t => ({ ticket: t, health: getTicketSessionHealth(t) }))
      .find(entry => entry.health?.kind === "interrupted" || entry.health?.kind === "error");
    const sessionWtId = autoRun?.worktreeId ?? activeTicketObj?.worktreeId ?? interruptedEntry?.health?.session.worktreeId;
    const sessionTargetId = autoRun?.activeSessionId ?? activeTicketObj?.sessionId ?? interruptedEntry?.health?.session.id;
    const canJumpSession = Boolean(
      sessionWtId &&
      sessionTargetId &&
      snap.worktrees.some(w => w.id === sessionWtId && w.status !== "archived") &&
      snap.agentSessions.some(s => s.id === sessionTargetId)
    );
    const hasRunAlert = autoRun?.status === "paused" || autoRun?.status === "failed";
    const showInterruptedAlert = !hasRunAlert && Boolean(interruptedEntry);
    const shouldResumeLabel = hasRunAlert || showInterruptedAlert;
    const epicWorktreeId = autoRun?.worktreeId ?? siblings.find(t => t.worktreeId)?.worktreeId;
    const epicWorktree = epicWorktreeId
      ? snap.worktrees.find(w => w.id === epicWorktreeId && w.status !== "archived")
      : undefined;
    const showDirtyCheckpointBtn =
      hasRunAlert &&
      isDirtyWorktreeRunAlert(autoRun, epicWorktree) &&
      (unfinishedMine.length > 0 || siblings.some(t => t.status === "done" || t.status === "in_review"));

    return <div className="epic-autorun-controls" onClick={e => e.stopPropagation()}>
      {hasRunAlert && (
        canJumpSession ? (
          <button
            type="button"
            className={"epic-autorun-pill " + (autoRun.status === "failed" ? "is-failed" : "is-paused")}
            title={`${autoRun.lastError || "连跑已暂停"}（点击打开执行会话排障）`}
            onClick={() => openChat(sessionWtId!, sessionTargetId!)}
          >
            {(autoRun.status === "failed" || autoRun.lastError) && <AlertTriangle size={11}/>}
            <span className="truncate">{autoRun.lastError || "连跑已暂停"}</span>
          </button>
        ) : (
          <span
            className={"epic-autorun-pill " + (autoRun.status === "failed" ? "is-failed" : "is-paused")}
            title={autoRun.lastError || "连跑已暂停"}
          >
            {(autoRun.status === "failed" || autoRun.lastError) && <AlertTriangle size={11}/>}
            <span className="truncate">{autoRun.lastError || "连跑已暂停"}</span>
          </span>
        )
      )}

      {showDirtyCheckpointBtn && (
        <button
          type="button"
          className="epic-autorun-btn is-checkpoint"
          disabled={busy}
          title="先执行前序已完成子单验收并安全收口提交隔离工作树未提交改动，随后自动继续连跑"
          onClick={() => report(runEpicAutoAction(epic, "start", { checkpointDirty: true }))}
        >
          <GitCommitHorizontal size={12}/>
          <span>{busy ? "收口续跑中…" : "一键收口提交并继续连跑"}</span>
        </button>
      )}

      {showInterruptedAlert && interruptedEntry && (
        <button
          type="button"
          className={"epic-autorun-pill " + (interruptedEntry.health?.kind === "error" ? "is-failed" : "is-paused")}
          title={`${interruptedEntry.ticket.id} 后台对话已停止（点击打开会话，或点「继续连跑」自动续跑）`}
          onClick={() => openChat(interruptedEntry.health!.session.worktreeId, interruptedEntry.health!.session.id)}
        >
          <AlertTriangle size={11}/>
          <span className="truncate">
            {interruptedEntry.ticket.id} {interruptedEntry.health?.kind === "error" ? "对话异常" : "对话已停止"}
          </span>
        </button>
      )}

      {unfinishedMine.length > 0 && (
        <button
          type="button"
          className="epic-autorun-btn is-start"
          disabled={busy}
          title={`在母单共享隔离工作树按拓扑依赖自动接力执行 ${unfinishedMine.length} 张本人子单`}
          onClick={() => report(runEpicAutoAction(epic, "start"))}
        >
          <Play size={11}/>
          <span>
            {busy
              ? "启动中…"
              : shouldResumeLabel
                ? "继续连跑"
                : "自动连跑我的单子"}
          </span>
        </button>
      )}

      {reviewTicket && (
        <button
          type="button"
          className="epic-autorun-btn is-review"
          title={`打开 ${reviewTicket.id} 所在隔离工作树进行整张母单累积变更面板对比总验收`}
          onClick={() => enterTicket(reviewTicket, wt, true)}
        >
          面板对比总验收
        </button>
      )}
    </div>;
  };

  const renderEpicControls = (epic: TicketEpicRecord, siblings: TeamTicketRecord[]) => <>
    {renderEpicAutoRunControls(epic, siblings)}
    <EpicDeliveryControls
      key={epic.createdAt}
      epic={epic}
      siblings={siblings}
      autoRun={autoRunsByEpic.get(ticketKey(epic))}
      syncing={syncing}
      onDeliveryChange={next => handleEpicDeliveryChange(epic, next)}
    />
  </>;

  const renderPrimaryAction = (ticket: TeamTicketRecord, siblings: TeamTicketRecord[]) => {
    const key = ticketKey(ticket);
    const busy = busyTicketKey === key;
    const project = projectsById.get(ticket.projectId);
    const canUploadGit = ticket.status === "done" && Boolean(project?.isGitRepo);
    const localCheckout = snap.worktrees.some(w => w.projectId === ticket.projectId && w.id === ticket.worktreeId && w.status !== "archived");
    const previewWt = resolveTicketPreviewWorktree(ticket, snap);
    const activePreview = previewWt ? findProjectPreview(snap, previewWt.projectId) : undefined;
    const isPreviewingThis = Boolean(previewWt && activePreview?.sourceWorktreeId === previewWt.id);
    const isPreviewingOther = Boolean(previewWt && activePreview && activePreview.sourceWorktreeId !== previewWt.id);
    const otherSource = isPreviewingOther && activePreview ? previewSourceInfo(snap, activePreview) : undefined;
    const claimState = claimStateByKey.get(key) ?? getTicketClaimState(ticket, siblings, hub, snap.worktrees);
    const { canStart, waiting, otherOwner } = claimState;
    const canReview = ticket.status === "in_review" || (ticket.uiVerify && ticket.uiVerify.mode !== "none");

    return <div className="bitable-actions-cell" onClick={e => e.stopPropagation()}>
      {previewWt && (
        isPreviewingThis ? (
          <button
            type="button"
            className="bitable-action-btn is-preview-active"
            disabled={busy}
            title={`当前主工程正在试玩「${worktreeName(previewWt)}」，点击刷新试玩快照`}
            onClick={() => report(runTicketAction(ticket, () => refreshMainPreview(previewWt.projectId)))}
          >
            <RefreshCw size={11}/>试玩中 · 刷新
          </button>
        ) : (
          <button
            type="button"
            className="bitable-action-btn is-preview"
            disabled={busy}
            aria-label={isPreviewingOther ? "在主工程试玩（切换）" : "在主工程试玩"}
            title={
              isPreviewingOther && otherSource
                ? `当前主工程正在试玩「${otherSource.label}」，点击直接切换试玩本单工作树`
                : `将隔离工作树「${worktreeName(previewWt)}」检出到主工程试玩`
            }
            onClick={() => report(runTicketAction(ticket, () => startMainPreview(previewWt)))}
          >
            <Play size={11}/>在主工程试玩
          </button>
        )
      )}
      {canStart && (
        <button
          type="button"
          className="bitable-action-btn is-primary"
          disabled={busy || batchClaiming || !!waiting.length || otherOwner}
          title={otherOwner ? "请由指定负责人开工，或先改派" : waiting.length ? "请先完成前置单 " + waiting.join("、") : undefined}
          onClick={() => report(runTicketAction(ticket, () => startTicket(ticket, wt)))}
        >
          {busy ? "认领中…" : "认领开工"}
        </button>
      )}
      {ticket.status === "in_progress" && (
        <>
          {!canStart && (
            <button type="button" className="bitable-action-btn" disabled={busy}
              onClick={() => enterTicket(ticket, wt)}>
              进入工作区
            </button>
          )}
          <button type="button" className="bitable-action-btn is-primary" disabled={busy}
            onClick={() => report(runTicketAction(ticket, () => setTicketStatus(ticket, "in_review")))}>
            提交验收
          </button>
        </>
      )}
      {ticket.status === "in_review" && (
        <button type="button" className="bitable-action-btn is-review" disabled={busy}
          onClick={() => enterTicket(ticket, wt, true)}>
          对比验收
        </button>
      )}
      {ticket.status === "done" && (
        <>
          {canUploadGit && (
            <button
              type="button"
              className={"bitable-action-btn" + (ticket.gitDelivery ? "" : " is-upload")}
              disabled={busy}
              title={ticket.gitDelivery ? "已上传 Git，点击检查本地新提交或再次上传更新" : "提交并推送本单改动到 Git 远端"}
              onClick={() => setUploadTarget({ projectId: ticket.projectId, ticketId: ticket.id })}
            >
              <Upload size={11}/>{ticket.gitDelivery ? "再次上传" : "上传 Git"}
            </button>
          )}
          {canReview ? (
            <button type="button" className="bitable-action-btn" disabled={busy}
              onClick={() => enterTicket(ticket, wt, true)}>
              对比验收
            </button>
          ) : localCheckout ? (
            <button type="button" className="bitable-action-btn" disabled={busy}
              onClick={() => enterTicket(ticket, wt)}>
              工作区
            </button>
          ) : !canUploadGit ? (
            <span className="bitable-done-text">已结单</span>
          ) : null}
        </>
      )}
    </div>;
  };

  const renderTicketRow = (ticket: TeamTicketRecord, siblings: TeamTicketRecord[]) => {
    const tKey = ticketKey(ticket);
    const epic = epicOf(ticket);
    const reporter = resolveTicketReporter(ticket, epic);
    const claimState = claimStateByKey.get(tKey) ?? getTicketClaimState(ticket, siblings, hub, snap.worktrees);
    const waiting = claimState.waiting;
    const checkedCount = ticket.acceptance.filter(i => i.checked).length;
    const isSelected = activeTicket?.projectId === ticket.projectId && activeTicket?.id === ticket.id;
    const myReview = isMyReview(ticket);
    const isBatchChecked = selectedKeySet.has(tKey);
    const isEditingTitle =
      inlineTitleEdit?.projectId === ticket.projectId && inlineTitleEdit.ticketId === ticket.id;
    const visibleTags = ticket.tags?.slice(0, 3) ?? [];
    const extraTagCount = Math.max(0, (ticket.tags?.length ?? 0) - visibleTags.length);
    const linkedWt = ticket.worktreeId ? worktreesById.get(ticket.worktreeId) : undefined;
    const semanticWtLabel = linkedWt && !linkedWt.isMainCheckout ? worktreeName(linkedWt) : undefined;
    const linkedDemo = resolveLinkedDemoInfo(ticket, findLocalDemoForTicket(ticket, temps));

    return <tr
      key={tKey}
      id={`formal-${ticket.projectId}-${ticket.id}`}
      tabIndex={0}
      className={
        "bitable-row" +
        (isSelected ? " is-selected" : "") +
        (myReview ? " is-my-review" : "") +
        (isBatchChecked ? " is-batch-checked" : "")
      }
      onClick={() => setSelectedRef({ projectId: ticket.projectId, ticketId: ticket.id })}
      onContextMenu={e => {
        e.preventDefault();
        e.stopPropagation();
        setRowContextMenu({
          ticket,
          siblings,
          x: e.clientX,
          y: e.clientY,
          target: e.currentTarget,
        });
      }}
      onKeyDown={e => {
        if (e.key === "Enter" && e.target === e.currentTarget) {
          setSelectedRef({ projectId: ticket.projectId, ticketId: ticket.id });
        }
      }}
    >
      <td className="col-select" onClick={e => e.stopPropagation()}>
        <input
          type="checkbox"
          className="bitable-checkbox"
          aria-label={`选择单子 ${ticket.id}`}
          title={`勾选以批量操作 ${ticket.id}`}
          checked={isBatchChecked}
          disabled={batchBusy}
          onChange={() => toggleSelectTicket(tKey)}
        />
      </td>
      <td className="col-id">
        <div className="bitable-id-cell">
          <code className="truncate" title={ticket.id}>{ticket.id}</code>
          <button
            type="button"
            className={"bitable-id-copy-btn" + (copiedIdKey === tKey ? " is-copied" : "")}
            aria-label={`复制单号 ${ticket.id}`}
            title={`复制单号 ${ticket.id}`}
            onClick={e => {
              e.stopPropagation();
              copyToClipboard(ticket.id, `已复制单号 ${ticket.id}`, tKey);
            }}
          >
            {copiedIdKey === tKey ? <Check size={11}/> : <Copy size={11}/>}
          </button>
        </div>
      </td>
      <td className="col-title">
        <div className="bitable-title-cell">
          <TicketKindBadge
            kind={ticket.kind}
            compact
            active={kindFilter.includes(resolveTicketKind(ticket.kind))}
            onClick={e => {
              e.stopPropagation();
              const resolvedKind = resolveTicketKind(ticket.kind);
              setKindFilter(prev => prev.includes(resolvedKind) ? prev.filter(x => x !== resolvedKind) : [...prev, resolvedKind]);
            }}
          />
          {isEditingTitle ? (
            <input
              autoFocus
              aria-label={`编辑 ${ticket.id} 标题`}
              className="bitable-inline-title-input"
              value={inlineTitleEdit.value}
              disabled={inlineTitleEdit.saving}
              onClick={e => e.stopPropagation()}
              onDoubleClick={e => e.stopPropagation()}
              onChange={e => setInlineTitleEdit(prev => (prev ? { ...prev, value: e.target.value } : null))}
              onBlur={() => report(commitInlineTitleEdit())}
              onKeyDown={e => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.stopPropagation();
                  report(commitInlineTitleEdit());
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelInlineTitleEdit();
                }
              }}
            />
          ) : (
            <span
              className="bitable-title-text truncate"
              title={`${ticket.title}（双击行内编辑标题）`}
              onDoubleClick={e => {
                e.stopPropagation();
                startInlineTitleEdit(ticket);
              }}
            >
              {ticket.title}
            </span>
          )}
          {waiting.length > 0 && (
            <span className="ticket-block" title={`等待前置单 ${waiting.join("、")} 完成`}>
              阻塞
            </span>
          )}
          {myReview && (
            <span className="bitable-my-review-badge" title="该单子已提交验收，当前验收人为你">
              待我验收
            </span>
          )}
          {visibleTags.map(tag => (
            <button
              key={tag}
              type="button"
              className={"ticket-tag-pill" + (tagFilter.includes(tag) ? " is-active" : "")}
              title={`按标签「${tag}」筛选`}
              onClick={e => {
                e.stopPropagation();
                setTagFilter(prev => prev.includes(tag) ? prev.filter(x => x !== tag) : [...prev, tag]);
              }}
            >
              #{tag}
            </button>
          ))}
          {extraTagCount > 0 && (
            <span className="ticket-tag-pill is-more" title={ticket.tags?.slice(3).join("、")}>
              +{extraTagCount}
            </span>
          )}
          {renderSessionHealthBadge(ticket)}
          {ticket.gitDelivery && (
            <TicketGitDeliveryBadge
              delivery={ticket.gitDelivery}
              onClick={
                ticket.status === "done" && projectsById.get(ticket.projectId)?.isGitRepo
                  ? e => {
                      e.stopPropagation();
                      setUploadTarget({ projectId: ticket.projectId, ticketId: ticket.id });
                    }
                  : undefined
              }
            />
          )}
          {ticket.agentSpec && <TicketAgentBadge projectId={ticket.projectId} spec={ticket.agentSpec}/>}
          {!!ticket.attachments?.length && (
            <span className="bitable-meta-tag" title={`${ticket.attachments.length} 个附件`}>
              <Paperclip size={11}/>{ticket.attachments.length}
            </span>
          )}
          {linkedDemo && (
            <span
              className={"bitable-meta-tag is-temp" + (linkedDemo.isRemoteRetained ? " is-retained" : "")}
              title={formatLinkedDemoTooltip(linkedDemo)}
              data-demo-id={linkedDemo.tempId}
              data-demo-branch={linkedDemo.displayBranch ?? ""}
            >
              <Link2 size={10}/>
              <span>{linkedDemo.tempId}</span>
            </span>
          )}
          {(semanticWtLabel || ticket.branch) && (
            <span
              className="bitable-meta-tag is-branch"
              title={[
                semanticWtLabel ? `工作区：${semanticWtLabel}` : "",
                ticket.branch ? `分支：${ticket.branch}` : "",
              ].filter(Boolean).join("\n")}
            >
              <GitBranch size={11}/>
              <span className="truncate">{semanticWtLabel ?? ticket.branch}</span>
            </span>
          )}
        </div>
      </td>
      {showProjectCol && (
        <td className="col-project">
          <ProjectBadge projectId={ticket.projectId}/>
        </td>
      )}
      {columnPrefs.priority && (
        <td className="col-priority" onClick={e => e.stopPropagation()}>
          <select
            aria-label={`${ticket.id} 优先级`}
            className="bitable-priority-select"
            data-priority={ticket.priority}
            value={ticket.priority}
            onChange={e => report(flow().dispatchCommand({
              type: "ticket.update",
              projectId: ticket.projectId,
              ticketId: ticket.id,
              priority: e.target.value as TicketPriority,
            }))}
          >
            {PRIORITIES.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </td>
      )}
      {columnPrefs.status && (
        <td className="col-status" onClick={e => e.stopPropagation()}>
          <select
            aria-label={`${ticket.id} 状态`}
            className="bitable-status-select"
            data-status={ticket.status}
            value={ticket.status}
            onChange={e => report(setTicketStatus(ticket, e.target.value as TicketStatus))}
          >
            {STATUS_KEYS.map(k => <option key={k} value={k}>{STATUS_LABELS[k]}</option>)}
          </select>
        </td>
      )}
      {columnPrefs.assignee && (
        <td className="col-assignee" onClick={e => e.stopPropagation()}>
          <InlineAssigneeCell ticket={ticket}/>
        </td>
      )}
      {columnPrefs.reviewer && (
        <td className="col-reviewer" onClick={e => e.stopPropagation()}>
          <InlineReviewerCell ticket={ticket} epic={epic}/>
        </td>
      )}
      {columnPrefs.reporter && (
        <td className="col-reporter">
          <span
            className="bitable-reporter-pill"
            data-mine={isAssignedTo(reporter, hub.self)}
            title={reporter ? `提单人：${reporter}` : "未记录提单人"}
          >
            <span className="person-avatar">{(reporter || "?").slice(0, 1).toUpperCase()}</span>
            <span className="truncate">{reporter || "未记录"}</span>
          </span>
        </td>
      )}
      {columnPrefs.checks && (
        <td className="col-checks">
          <button
            type="button"
            className="bitable-check-pill"
            data-complete={checkedCount === ticket.acceptance.length && ticket.acceptance.length > 0}
            title="打开右侧详情抽屉查看与勾选验收项"
            onClick={e => {
              e.stopPropagation();
              setSelectedRef({ projectId: ticket.projectId, ticketId: ticket.id });
            }}
          >
            <CheckSquare size={11}/>
            <span>{checkedCount}/{ticket.acceptance.length}</span>
          </button>
        </td>
      )}
      {columnPrefs.updated && (
        <td className="col-updated">
          <span
            className="bitable-updated-text truncate"
            title={ticket.updatedAt ? `更新于 ${new Date(ticket.updatedAt).toLocaleString("zh-CN")}` : ""}
          >
            {relativeTime(ticket.updatedAt) || "—"}
          </span>
        </td>
      )}
      <td className="col-actions">
        {renderPrimaryAction(ticket, siblings)}
      </td>
    </tr>;
  };

  const renderEpicGroupBody = (
    epic: TicketEpicRecord,
    eKey: string,
    siblings: TeamTicketRecord[],
    rows: TeamTicketRecord[],
    hiddenDone: TeamTicketRecord[],
    doneTotalCount: number,
    options?: { pendingUnlanded?: boolean; isCompletedSection?: boolean },
  ) => {
    const collapsed = !!collapsedEpics[eKey];
    const doneExpanded = !!expandedDoneEpics[eKey];
    const pct = siblings.length ? Math.round((doneTotalCount / siblings.length) * 100) : 0;
    const epicSelectableKeys = [...rows, ...(doneExpanded ? hiddenDone : [])].map(ticketKey);
    const epicSelectedCount = epicSelectableKeys.filter(k => selectedKeySet.has(k)).length;

    return <tbody
      key={eKey}
      className={
        "bitable-epic-group" +
        (options?.pendingUnlanded ? " is-unlanded-epic" : "") +
        (options?.isCompletedSection ? " is-completed-epic" : "")
      }
    >
      <tr className="bitable-group-row">
        <td colSpan={tableColSpan}>
          <div className="bitable-group-bar">
            {epicSelectableKeys.length > 0 && (
              <TriCheckbox
                ariaLabel={`全选 ${epic.id} 下单子`}
                title={`选择 ${epic.id} 下 ${epicSelectableKeys.length} 张单子`}
                checked={epicSelectedCount === epicSelectableKeys.length}
                indeterminate={epicSelectedCount > 0 && epicSelectedCount < epicSelectableKeys.length}
                disabled={batchBusy}
                onChange={() => toggleSelectTickets(epicSelectableKeys)}
              />
            )}
            <button
              type="button"
              className="bitable-group-toggle"
              aria-expanded={!collapsed}
              onClick={() => setCollapsedEpics(prev => ({ ...prev, [eKey]: !collapsed }))}
            >
              {collapsed ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}
              {scope === "all" && <ProjectBadge projectId={epic.projectId}/>}
              <span className="bitable-epic-title">{epic.id} · {epic.title}</span>
            </button>
            <span className="bitable-epic-progress" title={`子单已完成 ${doneTotalCount}/${siblings.length}`}>
              <span className="bitable-progress-track">
                <span className="bitable-progress-fill" style={{ width: `${pct}%` }}/>
              </span>
              <span>子单 {doneTotalCount}/{siblings.length}</span>
            </span>
            {options?.pendingUnlanded && (
              <span
                className="bitable-epic-unlanded-badge"
                title="该母单子单已全部完成，但尚未合入主分支，强制保留可见以防遗漏合入"
              >
                未合入主分支
              </span>
            )}
            <span className="bitable-epic-desc truncate" title={epic.summary}>{epic.summary}</span>
            {renderEpicControls(epic, siblings)}
            <div className="bitable-epic-manage" onClick={e => e.stopPropagation()}>
              <button
                type="button"
                className="bitable-epic-icon-btn"
                aria-label={`编辑母单 ${epic.id}`}
                title="编辑母单标题与总目标"
                onClick={() => openEditEpicModal(epic)}
              >
                <PencilLine size={12}/>
              </button>
              <button
                type="button"
                className="bitable-epic-icon-btn is-danger"
                aria-label={`删除母单 ${epic.id}`}
                title={siblings.length === 0 ? "删除空母单" : `删除母单（含 ${siblings.length} 张子单级联删除）`}
                onClick={() => openDeleteEpicModal(epic)}
              >
                <Trash2 size={12}/>
              </button>
            </div>
            <button
              type="button"
              className="bitable-group-add"
              onClick={() => openInlineCreate(epic.projectId, epic.id)}
            >
              <Plus size={12}/>添加子单
            </button>
          </div>
        </td>
      </tr>
      {!collapsed && siblings.length === 0 && (
        <tr className="bitable-empty-epic-row">
          <td colSpan={tableColSpan}>
            <div className="bitable-empty-epic-bar">
              <span>该母单暂无子单</span>
              <button
                type="button"
                className="feishu-link-btn"
                onClick={() => openInlineCreate(epic.projectId, epic.id)}
              >
                添加首张子单
              </button>
              <button
                type="button"
                className="feishu-link-btn is-danger"
                onClick={() => openDeleteEpicModal(epic)}
              >
                删除空母单
              </button>
            </div>
          </td>
        </tr>
      )}
      {!collapsed && rows.map(ticket => renderTicketRow(ticket, siblings))}
      {!collapsed && hiddenDone.length > 0 && doneExpanded && hiddenDone.map(ticket => renderTicketRow(ticket, siblings))}
      {!collapsed && hiddenDone.length > 0 && (
        <tr className="bitable-hidden-done-row">
          <td colSpan={tableColSpan}>
            <button
              type="button"
              className="bitable-hidden-done-btn"
              aria-expanded={doneExpanded}
              onClick={() => setExpandedDoneEpics(prev => ({ ...prev, [eKey]: !doneExpanded }))}
            >
              {doneExpanded ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}
              <span>
                {doneExpanded
                  ? `收起 ${hiddenDone.length} 张已完成子单`
                  : `已隐藏 ${hiddenDone.length} 张已完成子单 · 展开`}
              </span>
            </button>
          </td>
        </tr>
      )}
    </tbody>;
  };

  const renderGroupedTableBodies = () => {
    if (groupBy === "flat") {
      const sorted = filteredTickets.toSorted((a, b) => compareTickets(a, b, "table"));
      if (!sorted.length) return null;
      return <tbody className="bitable-flat-body">
        {sorted.map(ticket => renderTicketRow(ticket, siblingsByEpic.get(`${ticket.projectId}:${ticket.epicId}`) ?? [ticket]))}
      </tbody>;
    }

    if (groupBy === "status") {
      return STATUS_KEYS.map(st => {
        const shown = filteredTickets
          .filter(t => t.status === st)
          .toSorted((a, b) => compareTickets(a, b, "table"));
        if (!shown.length) return null;
        const gKey = `status:${st}`;
        const collapsed = !!collapsedGroups[gKey];
        const groupKeys = shown.map(ticketKey);
        const groupSelectedCount = groupKeys.filter(k => selectedKeySet.has(k)).length;
        return <tbody key={gKey} className="bitable-epic-group">
          <tr className="bitable-group-row">
            <td colSpan={tableColSpan}>
              <div className="bitable-group-bar">
                <TriCheckbox
                  ariaLabel={`全选${STATUS_LABELS[st]}组单子`}
                  title={`选择${STATUS_LABELS[st]}组下 ${groupKeys.length} 张单子`}
                  checked={groupSelectedCount === groupKeys.length}
                  indeterminate={groupSelectedCount > 0 && groupSelectedCount < groupKeys.length}
                  disabled={batchBusy}
                  onChange={() => toggleSelectTickets(groupKeys)}
                />
                <button
                  type="button"
                  className="bitable-group-toggle"
                  aria-expanded={!collapsed}
                  onClick={() => setCollapsedGroups(prev => ({ ...prev, [gKey]: !collapsed }))}
                >
                  {collapsed ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}
                  <span className="kanban-status-dot" data-status={st}/>
                  <span>{STATUS_LABELS[st]}</span>
                </button>
                <span className="kanban-col-count">{shown.length} 张</span>
              </div>
            </td>
          </tr>
          {!collapsed && shown.map(ticket =>
            renderTicketRow(ticket, siblingsByEpic.get(`${ticket.projectId}:${ticket.epicId}`) ?? [ticket])
          )}
        </tbody>;
      });
    }

    if (groupBy === "assignee" || groupBy === "reporter") {
      const map = new Map<string, { label: string; isSelf: boolean; isEmpty: boolean; items: TeamTicketRecord[] }>();
      for (const ticket of filteredTickets) {
        const raw = groupBy === "assignee" ? (ticket.assignee ?? "") : reporterOf(ticket);
        const clean = raw.trim();
        const member = clean ? hub.members.find(m => isAssignedTo(clean, m)) : undefined;
        const label = member ? member.name : (clean || (groupBy === "assignee" ? "未指派" : "未记录"));
        const key = member ? `m:${member.id}` : clean ? `r:${clean.toLowerCase()}` : "__empty__";
        const existing = map.get(key);
        if (existing) {
          existing.items.push(ticket);
        } else {
          map.set(key, {
            label,
            isSelf: Boolean(clean) && isAssignedTo(label, hub.self),
            isEmpty: !clean,
            items: [ticket],
          });
        }
      }
      const entries = [...map.entries()].sort(([, a], [, b]) => {
        if (a.isEmpty !== b.isEmpty) return a.isEmpty ? 1 : -1;
        if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
        return a.label.localeCompare(b.label, "zh-CN");
      });
      return entries.map(([key, group]) => {
        const gKey = `${groupBy}:${key}`;
        const collapsed = !!collapsedGroups[gKey];
        const shown = group.items.toSorted((a, b) => compareTickets(a, b, "table"));
        const doneCount = shown.filter(t => t.status === "done").length;
        const pct = shown.length ? Math.round((doneCount / shown.length) * 100) : 0;
        const groupKeys = shown.map(ticketKey);
        const groupSelectedCount = groupKeys.filter(k => selectedKeySet.has(k)).length;
        return <tbody key={gKey} className="bitable-epic-group">
          <tr className="bitable-group-row">
            <td colSpan={tableColSpan}>
              <div className="bitable-group-bar">
                <TriCheckbox
                  ariaLabel={`全选${group.label}组单子`}
                  title={`选择${group.label}组下 ${groupKeys.length} 张单子`}
                  checked={groupSelectedCount === groupKeys.length}
                  indeterminate={groupSelectedCount > 0 && groupSelectedCount < groupKeys.length}
                  disabled={batchBusy}
                  onChange={() => toggleSelectTickets(groupKeys)}
                />
                <button
                  type="button"
                  className="bitable-group-toggle"
                  aria-expanded={!collapsed}
                  onClick={() => setCollapsedGroups(prev => ({ ...prev, [gKey]: !collapsed }))}
                >
                  {collapsed ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}
                  <span className="person-avatar">{group.isEmpty ? "?" : group.label.slice(0, 1).toUpperCase()}</span>
                  <span>{groupBy === "assignee" ? "负责人" : "提单人"}：{group.label}{group.isSelf ? "（我）" : ""}</span>
                </button>
                <span className="bitable-epic-progress">
                  <span className="bitable-progress-track">
                    <span className="bitable-progress-fill" style={{ width: `${pct}%` }}/>
                  </span>
                  <span>已完成 {doneCount}/{shown.length}</span>
                </span>
              </div>
            </td>
          </tr>
          {!collapsed && shown.map(ticket =>
            renderTicketRow(ticket, siblingsByEpic.get(`${ticket.projectId}:${ticket.epicId}`) ?? [ticket])
          )}
        </tbody>;
      });
    }

    // Default: groupBy === "epic"
    const { mainEpics, completedCollapsedEpics } = epicBuckets;
    return <>
      {mainEpics.map(group =>
        renderEpicGroupBody(
          group.epic,
          group.eKey,
          group.siblings,
          group.rows,
          group.hiddenDone,
          group.doneTotalCount,
          { pendingUnlanded: group.pendingUnlanded },
        )
      )}
      {completedCollapsedEpics.length > 0 && (
        <tbody className="bitable-completed-epics-section">
          <tr className="bitable-completed-epics-row">
            <td colSpan={tableColSpan}>
              <button
                type="button"
                className="bitable-completed-epics-toggle"
                aria-expanded={completedEpicsOpen}
                onClick={() => setCompletedEpicsOpen(v => !v)}
              >
                {completedEpicsOpen ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}
                <CheckCircle2 size={13}/>
                <span>已完成母单 ({completedCollapsedEpics.length})</span>
                <span className="bitable-completed-epics-hint">
                  已全部完成且无待合入分支，点击{completedEpicsOpen ? "收起" : "展开查看"}
                </span>
              </button>
            </td>
          </tr>
        </tbody>
      )}
      {completedEpicsOpen && completedCollapsedEpics.map(item =>
        renderEpicGroupBody(
          item.epic,
          item.eKey,
          item.siblings,
          item.doneRows,
          [],
          item.doneTotalCount,
          { isCompletedSection: true },
        )
      )}
    </>;
  };

  return <div className="ticket-board-shell">
    {/* Feishu-style Top View Presets + Actions Bar */}
    <div className="feishu-topbar">
      <div className="feishu-presets" role="tablist" aria-label="单子快捷视图">
        <button type="button" role="tab" aria-selected={preset === "all"}
          className="feishu-preset-tab" onClick={() => { setPreset("all"); setOnlyMyReview(false); }}>
          <span>全部单子</span>
          <span className="preset-count">{allScopeCount}</span>
        </button>
        <button type="button" role="tab" aria-selected={preset === "mine"}
          className="feishu-preset-tab is-mine" onClick={() => { setPreset("mine"); setOnlyMyReview(false); }}>
          <span>指派给我</span>
          <span className="preset-count">{mineCount}</span>
        </button>
        <button type="button" role="tab" aria-selected={preset === "reported"}
          className="feishu-preset-tab is-reported" onClick={() => { setPreset("reported"); setOnlyMyReview(false); }}>
          <span>我提的单子</span>
          <span className="preset-count">{reportedCount}</span>
        </button>
        <button type="button" role="tab" aria-selected={preset === "review"}
          className={"feishu-preset-tab is-review" + (myReviewCount > 0 ? " has-my-review" : "")}
          onClick={() => { setPreset("review"); }}>
          <span>待验收</span>
          {myReviewCount > 0 && (
            <span className="preset-review-mine-badge" title={`其中 ${myReviewCount} 张待当前用户验收`}>
              待我 {myReviewCount}
            </span>
          )}
          <span className="preset-count">{reviewCount}</span>
        </button>
        <button type="button" role="tab" aria-selected={preset === "temp"}
          className="feishu-preset-tab" onClick={() => { setPreset("temp"); setOnlyMyReview(false); }}>
          <span>Demo 单</span>
          {pendingHandoffCount > 0 ? (
            <span className="preset-handoff-badge">待发正式单 · {pendingHandoffCount}</span>
          ) : (
            <span className="preset-count">{activeTempsCount}</span>
          )}
        </button>
      </div>

      <div className="feishu-actions">
        {preset !== "temp" && (
          <div className="feishu-view-switch" role="group" aria-label="视图模式">
            <button type="button" aria-pressed={viewMode === "table"} onClick={() => switchView("table")}>
              <Table2 size={13}/>表格
            </button>
            <button type="button" aria-pressed={viewMode === "kanban"} onClick={() => switchView("kanban")}>
              <Columns3 size={13}/>看板
            </button>
          </div>
        )}

        <button type="button" className="primary" onClick={() => setQuickDialogSeed({ projectId: wt.projectId })}>
          <Plus size={14}/>新建单子
        </button>
        <button type="button" className="secondary" onClick={() => setCreatingTemp(true)}>
          <Plus size={13}/>Demo 单
        </button>
        <button type="button" className="secondary" onClick={() => show({ type: "ticketSplit", wt: splitTargetWt })}>
          <Tickets size={13}/>AI 拆单
        </button>
        <button
          type="button"
          className="secondary"
          title="编辑项目级共享工程规则（自动注入该项目所有对话与子单会话）"
          onClick={() => show({ type: "projectMemory", projectId: wt.projectId })}
        >
          <BookOpen size={13}/>
          {memoryCount > 0 ? `项目记忆 · ${memoryCount}` : "项目记忆"}
        </button>
        <button type="button" className="secondary" disabled={syncing} onClick={() => report(syncTickets())}>
          <RefreshCw size={13} className={syncing ? "animate-spin" : ""}/>
          {scope === "all" ? "全部同步" : hub.paired ? "同步" : "Git 同步"}
        </button>
        <HubBadge hub={hub}/>
      </div>
    </div>

    {/* Feishu-style Multi-dimensional Filter, Group & Sort Bar */}
    <div className="feishu-filterbar">
      <div className="feishu-search">
        <Search size={13}/>
        <input
          aria-label="搜索单子"
          value={query}
          placeholder={scope === "all"
            ? "搜单号、标题、类别、人员、标签、项目…"
            : "搜单号、标题、类别、负责人/验收人/提单人、标签…"}
          onChange={e => setQuery(e.target.value)}
        />
        {query && (
          <button type="button" aria-label="清除搜索" onClick={() => setQuery("")}>
            <X size={12}/>
          </button>
        )}
      </div>

      <MultiSelectFilter
        label="类别"
        ariaLabel="类别筛选"
        placeholder="全部类别"
        options={kindSelectOptions}
        selected={kindFilter}
        onChange={next => setKindFilter(next as TicketKind[])}
      />

      <MultiSelectFilter
        label="优先级"
        ariaLabel="优先级筛选"
        placeholder="全部优先级"
        options={prioritySelectOptions}
        selected={priorityFilter}
        onChange={next => setPriorityFilter(next as TicketPriority[])}
      />

      {preset !== "review" && (
        preset === "temp" ? (
          <MultiSelectFilter
            label="状态"
            ariaLabel="状态筛选"
            placeholder="全部状态"
            options={tempStatusSelectOptions}
            selected={[...selectedTempStatuses]}
            quickPresets={[
              {
                label: "仅未发布",
                values: ["local_fixing", "pending_handoff"],
                title: "仅显示 Demo 开发中与 Demo 已完成 · 待发正式单的 Demo 单",
              },
            ]}
            compactLabel={sel =>
              isSameStringSet(sel, ["local_fixing", "pending_handoff"]) ? "仅未发布" : null
            }
            onChange={next => {
              const keptFormal = statusFilter.filter(s => (STATUS_KEYS as string[]).includes(s));
              setStatusFilter([...keptFormal, ...next]);
            }}
          />
        ) : (
          <MultiSelectFilter
            label="状态"
            ariaLabel="状态筛选"
            placeholder="全部状态"
            options={formalStatusSelectOptions}
            selected={[...selectedFormalStatuses]}
            quickPresets={[
              {
                label: "仅未完成",
                values: DEFAULT_ACTIVE_STATUSES,
                title: "仅显示待认领、开发中、待验收的单子（隐藏已完成）",
              },
            ]}
            compactLabel={sel => {
              if (isSameStringSet(sel, DEFAULT_ACTIVE_STATUSES)) return "仅未完成";
              if (isSameStringSet(sel, STATUS_KEYS)) return "全部状态";
              return null;
            }}
            onChange={next => setStatusFilter(next)}
          />
        )
      )}

      {preset !== "temp" && (
        <>
          <MultiSelectFilter
            label="负责人"
            ariaLabel="负责人筛选"
            placeholder="全部负责人"
            options={assigneeOptions}
            selected={assigneeFilter}
            onChange={setAssigneeFilter}
          />

          <MultiSelectFilter
            label="验收人"
            ariaLabel="验收人筛选"
            placeholder="全部验收人"
            options={reviewerOptions}
            selected={reviewerFilter}
            onChange={setReviewerFilter}
          />

          <MultiSelectFilter
            label="提单人"
            ariaLabel="提单人筛选"
            placeholder="全部提单人"
            options={reporterOptions}
            selected={reporterFilter}
            onChange={setReporterFilter}
          />

          <MultiSelectFilter
            label="标签"
            ariaLabel="标签筛选"
            placeholder="全部标签"
            options={tagSelectOptions}
            selected={tagFilter}
            onChange={setTagFilter}
          />

          <span className="feishu-filter-divider" aria-hidden="true"/>

          <select
            aria-label="分组方式"
            className="feishu-view-pref-select"
            disabled={viewMode === "kanban"}
            title={viewMode === "kanban" ? "看板视图固定按状态分列" : "切换表格分组方式（自动记住偏好）"}
            value={groupBy}
            onChange={e => changeGroupBy(e.target.value as GroupByMode)}
          >
            {GROUP_BY_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>

          <select
            aria-label="排序方式"
            className="feishu-view-pref-select"
            title="切换单子排序方式（自动记住偏好，与表头排序同步）"
            value={sortBy}
            onChange={e => changeSortBy(e.target.value as SortByMode)}
          >
            {SORT_BY_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>

          {sortBy !== "default" && (
            <button
              type="button"
              className="feishu-sort-dir-btn"
              aria-label="切换排序方向"
              title={sortDir === "asc" ? "当前升序，点击切换为降序" : "当前降序，点击切换为升序"}
              onClick={toggleSortDirection}
            >
              {sortDir === "asc" ? <ArrowUp size={12}/> : <ArrowDown size={12}/>}
            </button>
          )}

          <ColumnSettingsPopover
            prefs={columnPrefs}
            scope={scope}
            disabled={viewMode === "kanban"}
            onChange={updateColumnPrefs}
          />
        </>
      )}

      {hasFilters && (
        <button type="button" className="feishu-filter-reset" onClick={resetFilters}>
          重置筛选
        </button>
      )}

      <span className="spacer"/>
      <span className="feishu-summary-count">
        {preset === "temp"
          ? `共 ${filteredTemps.length} 张 Demo 单`
          : `显示 ${filteredTickets.length} / ${allScopeCount} 张活跃单${hiddenDoneCount > 0 ? ` · 已隐藏 ${hiddenDoneCount} 张已完成` : ""}${scope === "all" ? ` · 跨 ${snap.projects.length} 个项目` : ""}`}
      </span>
    </div>

    {preset !== "temp" && penetratedDoneCount > 0 && (
      <div className="feishu-search-penetration-hint" role="status" aria-live="polite">
        <Search size={12}/>
        <span>搜索已自动穿透隐藏范围，匹配到 <strong>{penetratedDoneCount}</strong> 张已完成单子</span>
        <button
          type="button"
          className="feishu-link-btn"
          onClick={() => setStatusFilter([])}
        >
          显示全部状态
        </button>
      </div>
    )}

    {creatingTemp && <TempTicketDialog wt={wt} close={() => setCreatingTemp(false)}/>}
    {selectedTemp && <TempTicketDialog wt={wt} temp={selectedTemp} close={() => setSelectedRef(null)}/>}
    {quickDialogSeed && (
      <QuickTicketDialog
        wt={wt}
        scope={scope}
        seed={quickDialogSeed}
        close={() => setQuickDialogSeed(null)}
        onCreated={created => setSelectedRef({ projectId: created.projectId, ticketId: created.id })}
      />
    )}
    {uploadTicket && (
      <TicketGitUploadDialog
        ticket={uploadTicket}
        worktreeId={uploadTicket.worktreeId}
        onClose={() => setUploadTarget(null)}
      />
    )}

    {/* Main Workspace Split: Left Table/Kanban + Right Details Drawer */}
    <div className="ticket-board-body">
      <div className="ticket-board-main">
        {/* Local Temp Tickets View or Collapsible Section */}
        {preset === "temp" ? (
          <div className="temp-tickets-pane">
            {filteredTemps.length > 0 ? (
              <div className="temp-cards-list">
                {filteredTemps.map(temp => {
                  const formal = tickets.find(t =>
                    t.projectId === temp.projectId &&
                    t.id === temp.linkedFormalTicketId &&
                    t.linkedTempRef?.tempId === temp.id &&
                    (!temp.linkedFormalCreatedAt || temp.linkedFormalCreatedAt === t.createdAt)
                  );
                  const tempWt = worktreeForProject(temp.projectId, wt) ?? wt;
                  const dKey = ticketKey(temp);
                  return <div
                    key={dKey}
                    id={`demo-${temp.projectId}-${temp.id}`}
                    className={"demo-card-target" + (highlightedDemoKey === dKey ? " is-highlighted" : "")}
                  >
                    <TempCard
                      temp={temp}
                      wt={tempWt}
                      epics={epics}
                      formal={formal}
                      formalStatus={formal && STATUS_LABELS[formal.status]}
                      showProject={scope === "all"}
                      reveal={() => revealFormalTicket(formal)}
                    />
                  </div>;
                })}
              </div>
            ) : (
              <div className="chat-empty">
                <div className="empty-icon"><Tickets/></div>
                <h2>{temps.length ? "没有符合筛选的 Demo 单" : "暂无 Demo 单"}</h2>
                <p>先在本地隔离分支完成 Demo 验证并补充图文截图，推送分支留存远端、按需清理本地工作区，完成后顺序发布正式单。</p>
                <div className="ticket-row">
                  <button type="button" className="primary" onClick={() => setCreatingTemp(true)}>
                    <Plus size={14}/>新建 Demo 单
                  </button>
                  {temps.some(t => t.status === "done") && selectedTempStatuses.size > 0 && !selectedTempStatuses.has("temp_done") && (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => setStatusFilter(prev => uniqueStrings([...prev, "temp_done"]))}
                    >
                      查看已发布正式单的 Demo 单
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <>
            {preset === "all" && filteredTemps.length > 0 && (
              <section className="temp-banner-section">
                <div className="temp-banner-head">
                  <button type="button" className="temp-banner-toggle" aria-expanded={!tempCollapsed}
                    onClick={() => setTempCollapsed(v => !v)}>
                    {tempCollapsed ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}
                    <strong>Demo 单（隔离分支验证 · 顺序发正式单）</strong>
                    <span className="preset-handoff-badge">{filteredTemps.length} 张未发布</span>
                  </button>
                  <span className="spacer"/>
                  <button type="button" className="feishu-link-btn" onClick={() => setPreset("temp")}>
                    进入 Demo 单视图
                  </button>
                </div>
                {!tempCollapsed && (
                  <div className="temp-cards-list compact">
                    {filteredTemps.map(temp => {
                      const formal = tickets.find(t =>
                        t.projectId === temp.projectId &&
                        t.id === temp.linkedFormalTicketId &&
                        t.linkedTempRef?.tempId === temp.id &&
                        (!temp.linkedFormalCreatedAt || temp.linkedFormalCreatedAt === t.createdAt)
                      );
                      const tempWt = worktreeForProject(temp.projectId, wt) ?? wt;
                      return <TempCard
                        key={ticketKey(temp)}
                        temp={temp}
                        wt={tempWt}
                        epics={epics}
                        formal={formal}
                        formalStatus={formal && STATUS_LABELS[formal.status]}
                        showProject={scope === "all"}
                        reveal={() => revealFormalTicket(formal)}
                      />;
                    })}
                  </div>
                )}
              </section>
            )}

            {preset === "review" && myReviewCount > 0 && (
              <section className="review-focus-banner" aria-label="待我验收提示">
                <CheckCircle2 size={14}/>
                <strong>有 {myReviewCount} 张单子待你验收</strong>
                <span className="review-focus-sub">已优先置顶并高亮标注，点击「对比验收」或行内抽屉即可核验。</span>
                <span className="spacer"/>
                <div className="review-focus-switch" role="group" aria-label="待验收范围">
                  <button type="button" aria-pressed={!onlyMyReview} onClick={() => setOnlyMyReview(false)}>
                    全部待验收 ({reviewCount})
                  </button>
                  <button type="button" aria-pressed={onlyMyReview} onClick={() => setOnlyMyReview(true)}>
                    仅看待我验收 ({myReviewCount})
                  </button>
                </div>
              </section>
            )}

            {/* VIEW A: Feishu Multi-dimensional Table View */}
            {viewMode === "table" && (
              <div className={"bitable-container" + (selectedTickets.length > 0 ? " has-floating-bar" : "")}>
                <table className="bitable-table" style={{ minWidth: `${tableMinWidth}px` }}>
                  <thead>
                    <tr>
                      <th className="col-select">
                        <TriCheckbox
                          ariaLabel="全选当前可见单子"
                          title={selectableTickets.length
                            ? `全选当前可见的 ${selectableTickets.length} 张单子`
                            : "当前没有可选单子"}
                          checked={selectableTickets.length > 0 && selectedTickets.length === selectableTickets.length}
                          indeterminate={selectedTickets.length > 0 && selectedTickets.length < selectableTickets.length}
                          disabled={batchBusy || selectableTickets.length === 0}
                          onChange={() => toggleSelectTickets(selectableTickets.map(ticketKey))}
                        />
                      </th>
                      <th
                        className="col-id is-sortable"
                        aria-sort={sortBy === "id" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                      >
                        <button
                          type="button"
                          className={"bitable-sort-header" + (sortBy === "id" ? " is-active" : "")}
                          aria-label="按单号排序"
                          title={sortBy === "id" ? `单号（当前${sortDir === "asc" ? "升序" : "降序"}，点击切换）` : "点击按单号排序"}
                          onClick={() => toggleColumnSort("id")}
                        >
                          <span>单号</span>
                          {sortBy === "id" ? (
                            sortDir === "asc"
                              ? <ArrowUp size={12} className="bitable-sort-icon is-active" aria-hidden="true"/>
                              : <ArrowDown size={12} className="bitable-sort-icon is-active" aria-hidden="true"/>
                          ) : (
                            <ArrowUpDown size={11} className="bitable-sort-icon" aria-hidden="true"/>
                          )}
                        </button>
                      </th>
                      <th className="col-title">标题</th>
                      {showProjectCol && <th className="col-project">项目</th>}
                      {columnPrefs.priority && (
                        <th
                          className="col-priority is-sortable"
                          aria-sort={sortBy === "priority" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                        >
                          <button
                            type="button"
                            className={"bitable-sort-header" + (sortBy === "priority" ? " is-active" : "")}
                            aria-label="按优先级排序"
                            title={sortBy === "priority" ? `优先级（当前${sortDir === "asc" ? "升序" : "降序"}，点击切换）` : "点击按优先级排序"}
                            onClick={() => toggleColumnSort("priority")}
                          >
                            <span>优先级</span>
                            {sortBy === "priority" ? (
                              sortDir === "asc"
                                ? <ArrowUp size={12} className="bitable-sort-icon is-active" aria-hidden="true"/>
                                : <ArrowDown size={12} className="bitable-sort-icon is-active" aria-hidden="true"/>
                            ) : (
                              <ArrowUpDown size={11} className="bitable-sort-icon" aria-hidden="true"/>
                            )}
                          </button>
                        </th>
                      )}
                      {columnPrefs.status && (
                        <th
                          className="col-status is-sortable"
                          aria-sort={sortBy === "status" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                        >
                          <button
                            type="button"
                            className={"bitable-sort-header" + (sortBy === "status" ? " is-active" : "")}
                            aria-label="按状态排序"
                            title={sortBy === "status" ? `状态（当前${sortDir === "asc" ? "升序" : "降序"}，点击切换）` : "点击按状态排序"}
                            onClick={() => toggleColumnSort("status")}
                          >
                            <span>状态</span>
                            {sortBy === "status" ? (
                              sortDir === "asc"
                                ? <ArrowUp size={12} className="bitable-sort-icon is-active" aria-hidden="true"/>
                                : <ArrowDown size={12} className="bitable-sort-icon is-active" aria-hidden="true"/>
                            ) : (
                              <ArrowUpDown size={11} className="bitable-sort-icon" aria-hidden="true"/>
                            )}
                          </button>
                        </th>
                      )}
                      {columnPrefs.assignee && <th className="col-assignee">负责人</th>}
                      {columnPrefs.reviewer && <th className="col-reviewer">验收人</th>}
                      {columnPrefs.reporter && <th className="col-reporter">提单人</th>}
                      {columnPrefs.checks && <th className="col-checks">验收进度</th>}
                      {columnPrefs.updated && (
                        <th
                          className="col-updated is-sortable"
                          aria-sort={sortBy === "updated" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                        >
                          <button
                            type="button"
                            className={"bitable-sort-header" + (sortBy === "updated" ? " is-active" : "")}
                            aria-label="按更新时间排序"
                            title={sortBy === "updated" ? `更新时间（当前${sortDir === "asc" ? "升序" : "降序"}，点击切换）` : "点击按更新时间排序"}
                            onClick={() => toggleColumnSort("updated")}
                          >
                            <span>更新时间</span>
                            {sortBy === "updated" ? (
                              sortDir === "asc"
                                ? <ArrowUp size={12} className="bitable-sort-icon is-active" aria-hidden="true"/>
                                : <ArrowDown size={12} className="bitable-sort-icon is-active" aria-hidden="true"/>
                            ) : (
                              <ArrowUpDown size={11} className="bitable-sort-icon" aria-hidden="true"/>
                            )}
                          </button>
                        </th>
                      )}
                      <th className="col-actions">操作</th>
                    </tr>
                  </thead>
                  {renderGroupedTableBodies()}

                  {/* Quick inline create footer row */}
                  <tfoot>
                    <tr className="bitable-quick-row">
                      <td colSpan={tableColSpan}>
                        {!inlineOpen ? (
                          <button type="button" className="bitable-quick-trigger" onClick={() => openInlineCreate()}>
                            <Plus size={14}/>
                            <span>快速新建单子（点击在行内直接输入标题回车建单）</span>
                          </button>
                        ) : (
                          <form className="bitable-quick-form" onSubmit={e => { e.preventDefault(); report(submitInlineCreate()); }}>
                            {scope === "all" && (
                              <select
                                aria-label="快速建单所属项目"
                                value={inlineTargetProjectId}
                                disabled={inlineBusy}
                                onChange={e => {
                                  const nextPid = e.target.value;
                                  setInlineProjectId(nextPid);
                                  const nextEpics = epics
                                    .filter(ep => ep.projectId === nextPid)
                                    .toSorted((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }));
                                  setInlineEpicId(nextEpics[0]?.id ?? "");
                                }}
                              >
                                {snap.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                              </select>
                            )}
                            <select
                              aria-label="快速建单归属母单"
                              value={validInlineEpicId}
                              disabled={inlineBusy}
                              onChange={e => setInlineEpicId(e.target.value)}
                            >
                              <option value="">+ 自动新建母单</option>
                              {inlineProjectEpics.map(e => (
                                <option key={e.id} value={e.id}>{e.id} · {e.title.slice(0, 18)}</option>
                              ))}
                            </select>
                            <select
                              aria-label="快速建单类别"
                              className="bitable-kind-select"
                              data-kind={inlineKind}
                              value={inlineKind}
                              disabled={inlineBusy}
                              onChange={e => setInlineKind(e.target.value as TicketKind)}
                            >
                              {TICKET_KIND_KEYS.map(k => <option key={k} value={k}>{TICKET_KIND_LABELS[k]}</option>)}
                            </select>
                            <select
                              aria-label="快速建单优先级"
                              className="bitable-priority-select"
                              data-priority={inlinePriority}
                              value={inlinePriority}
                              disabled={inlineBusy}
                              onChange={e => setInlinePriority(e.target.value as TicketPriority)}
                            >
                              {PRIORITIES.map(p => <option key={p} value={p}>{p}</option>)}
                            </select>
                            <input
                              ref={inlineInputRef}
                              aria-label="快速新建单子标题"
                              className="bitable-quick-input"
                              value={inlineTitle}
                              disabled={inlineBusy}
                              placeholder="输入单子标题，按 Enter 一键创建正式单…"
                              onChange={e => setInlineTitle(e.target.value)}
                              onKeyDown={e => {
                                if (e.key === "Escape") {
                                  e.preventDefault();
                                  setInlineOpen(false);
                                }
                              }}
                            />
                            <div className="bitable-quick-assignee">
                              <AssigneeField required={false} value={inlineAssignee} onChange={setInlineAssignee}/>
                            </div>
                            <button type="submit" className="primary" disabled={inlineBusy || !inlineTitle.trim()}>
                              {inlineBusy ? "创建中…" : "回车创建"}
                            </button>
                            <button
                              type="button"
                              className="secondary"
                              disabled={inlineBusy}
                              onClick={() => {
                                setQuickDialogSeed({
                                  projectId: inlineTargetProjectId,
                                  epicId: validInlineEpicId || undefined,
                                  title: inlineTitle,
                                  kind: inlineKind,
                                  priority: inlinePriority,
                                  assignee: inlineAssignee,
                                });
                                setInlineOpen(false);
                              }}
                            >
                              完整填写…
                            </button>
                            <button type="button" className="feishu-filter-reset" disabled={inlineBusy}
                              onClick={() => setInlineOpen(false)}>
                              取消
                            </button>
                          </form>
                        )}
                      </td>
                    </tr>
                  </tfoot>
                </table>

                {!filteredTickets.length && !(groupBy === "epic" && (epicBuckets.mainEpics.length > 0 || epicBuckets.completedCollapsedEpics.length > 0)) && (
                  <div className="bitable-empty-state">
                    <Tickets size={24}/>
                    <h3>
                      {hiddenDoneCount > 0
                        ? `当前活跃范围暂无未完成单子（已隐藏 ${hiddenDoneCount} 张已完成）`
                        : tickets.length
                          ? "没有符合当前筛选的单子"
                          : "当前单池暂无正式单"}
                    </h3>
                    <p>可点击上方表格底部的「+ 快速新建单子」一行秒建单，或使用右上角「新建单子 / AI 拆单」。</p>
                    {hiddenDoneCount > 0 && (
                      <button type="button" className="secondary" onClick={() => setStatusFilter([])}>
                        查看全部状态
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* VIEW B: Feishu 4-Column Kanban Swimlane View */}
            {viewMode === "kanban" && (
              <>
                {(() => {
                  const visibleStripEpics = sortedEpics.filter(epic => {
                    const eKey = ticketKey(epic);
                    const siblings = siblingsByEpic.get(eKey) ?? [];
                    if (!siblings.length) return false;
                    if (!hidesDoneByStatus || searchPenetratingDone) return true;
                    const doneCount = siblings.filter(t => t.status === "done").length;
                    if (doneCount < siblings.length) return true;
                    return isCompletedEpicPendingDelivery(
                      epic,
                      siblings,
                      autoRunsByEpic.get(eKey),
                      snap.worktrees,
                      snap.mergeTrains,
                      liveDeliveriesByEpic[epicDeliveryCacheKey(epic)],
                    );
                  });
                  if (!visibleStripEpics.length) return null;
                  return <div className="kanban-epic-strip" aria-label="母单自动连跑与进度控制栏">
                    {visibleStripEpics.map(epic => {
                      const eKey = ticketKey(epic);
                      const siblings = siblingsByEpic.get(eKey) ?? [];
                      const doneCount = siblings.filter(t => t.status === "done").length;
                      return <div key={eKey} className="kanban-epic-chip">
                        {scope === "all" && <ProjectBadge projectId={epic.projectId}/>}
                        <strong className="kanban-epic-name truncate" title={`${epic.id} · ${epic.title}`}>
                          {epic.id} · {epic.title}
                        </strong>
                        <span className="kanban-epic-count">子单 {doneCount}/{siblings.length}</span>
                        {renderEpicControls(epic, siblings)}
                      </div>;
                    })}
                  </div>;
                })()}
              <div className={"kanban-board" + (!isKanbanDoneExpanded ? " is-done-collapsed" : "")}>
                {STATUS_KEYS.map(colStatus => {
                  const isCollapsedDone = colStatus === "done" && !isKanbanDoneExpanded;
                  const colTickets = colStatus === "done"
                    ? kanbanDoneTickets
                    : filteredTickets
                        .filter(t => t.status === colStatus)
                        .toSorted((a, b) => compareTickets(a, b, "kanban"));
                  const colSelectableKeys = colTickets.map(ticketKey);
                  const colSelectedCount = colSelectableKeys.filter(k => selectedKeySet.has(k)).length;
                  const isDropTarget = dropColumn === colStatus;

                  const handleColumnDrop = (e: React.DragEvent<HTMLElement>) => {
                    e.preventDefault();
                    setDropColumn(null);
                    let payload = draggingRef.current;
                    draggingRef.current = null;
                    if (!payload) {
                      try {
                        payload = JSON.parse(e.dataTransfer.getData("application/x-flow-ticket"));
                      } catch { /* ignore */ }
                    }
                    if (!payload) return;
                    const dragged = tickets.find(
                      t => t.projectId === payload!.projectId && t.id === payload!.ticketId
                    );
                    if (dragged && dragged.status !== colStatus) {
                      report(setTicketStatus(dragged, colStatus));
                    }
                  };

                  return <section
                    key={colStatus}
                    className={
                      "kanban-column" +
                      (isCollapsedDone ? " is-collapsed" : "") +
                      (isDropTarget ? " is-drop-target" : "")
                    }
                    aria-label={STATUS_LABELS[colStatus]}
                    onDragOver={e => {
                      if (!draggingRef.current && !e.dataTransfer.types.includes("application/x-flow-ticket")) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      if (dropColumn !== colStatus) setDropColumn(colStatus);
                    }}
                    onDragLeave={e => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setDropColumn(prev => (prev === colStatus ? null : prev));
                      }
                    }}
                    onDrop={handleColumnDrop}
                  >
                    {isCollapsedDone ? (
                      <button
                        type="button"
                        className="kanban-collapsed-trigger"
                        aria-label={`展开已完成列（${colTickets.length} 张）`}
                        aria-expanded={false}
                        title={`点击展开已完成列（共 ${colTickets.length} 张），或直接拖拽卡片至此结单`}
                        onClick={() => setKanbanDoneExpanded(true)}
                      >
                        <ChevronLeft size={13} className="kanban-collapsed-icon"/>
                        <span className="kanban-status-dot" data-status="done"/>
                        <span className="kanban-col-count">{colTickets.length}</span>
                        <span className="kanban-collapsed-label">{STATUS_LABELS.done}</span>
                        {isDropTarget && (
                          <span className="kanban-collapsed-drop-hint">松手结单</span>
                        )}
                      </button>
                    ) : (
                      <>
                    <header className="kanban-col-header">
                      {colSelectableKeys.length > 0 && (
                        <TriCheckbox
                          ariaLabel={`全选${STATUS_LABELS[colStatus]}列单子`}
                          title={`选择${STATUS_LABELS[colStatus]}列全部 ${colSelectableKeys.length} 张单子`}
                          checked={colSelectedCount === colSelectableKeys.length}
                          indeterminate={colSelectedCount > 0 && colSelectedCount < colSelectableKeys.length}
                          disabled={batchBusy}
                          onChange={() => toggleSelectTickets(colSelectableKeys)}
                        />
                      )}
                      <span className="kanban-status-dot" data-status={colStatus}/>
                      <strong>{STATUS_LABELS[colStatus]}</strong>
                      <span className="kanban-col-count">{colTickets.length}</span>
                      <span className="spacer"/>
                      {colStatus === "done" && penetratedDoneCount === 0 && !isExplicitDoneOnly && (
                        <button
                          type="button"
                          className="kanban-col-add"
                          title="折叠已完成列为窄竖条"
                          aria-label="折叠已完成列"
                          onClick={() => setKanbanDoneExpanded(false)}
                        >
                          <ChevronRight size={14}/>
                        </button>
                      )}
                      <button
                        type="button"
                        className="kanban-col-add"
                        title="快速新建正式单"
                        aria-label={`在${STATUS_LABELS[colStatus]}列新建单子`}
                        onClick={() => setQuickDialogSeed({ projectId: wt.projectId })}
                      >
                        <Plus size={14}/>
                      </button>
                    </header>

                    <div className="kanban-col-cards">
                      {colTickets.map(ticket => {
                        const tKey = ticketKey(ticket);
                        const epic = epicOf(ticket);
                        const reporter = resolveTicketReporter(ticket, epic);
                        const reviewer = resolveTicketReviewer(ticket, epic);
                        const siblings = siblingsByEpic.get(`${ticket.projectId}:${ticket.epicId}`) ?? [];
                        const claimState = claimStateByKey.get(tKey) ?? getTicketClaimState(ticket, siblings, hub, snap.worktrees);
                        const waiting = claimState.waiting;
                        const checkedCount = ticket.acceptance.filter(i => i.checked).length;
                        const mine = isAssignedTo(ticket.assignee, hub.self);
                        const myReview = isMyReview(ticket);
                        const isSelected =
                          activeTicket?.projectId === ticket.projectId && activeTicket?.id === ticket.id;
                        const isBatchChecked = selectedKeySet.has(tKey);
                        const visibleTags = ticket.tags?.slice(0, 4) ?? [];
                        const extraTagCount = Math.max(0, (ticket.tags?.length ?? 0) - visibleTags.length);
                        const linkedWt = ticket.worktreeId ? worktreesById.get(ticket.worktreeId) : undefined;
                        const semanticWtLabel = linkedWt && !linkedWt.isMainCheckout ? worktreeName(linkedWt) : undefined;
                        const linkedDemo = resolveLinkedDemoInfo(ticket, findLocalDemoForTicket(ticket, temps));

                        return <article
                          key={tKey}
                          id={`formal-${ticket.projectId}-${ticket.id}`}
                          draggable
                          tabIndex={0}
                          className={
                            "kanban-card" +
                            (isSelected ? " is-selected" : "") +
                            (myReview ? " is-my-review" : "") +
                            (isBatchChecked ? " is-batch-checked" : "")
                          }
                          onDragStart={e => {
                            const ref = { projectId: ticket.projectId, ticketId: ticket.id };
                            draggingRef.current = ref;
                            e.dataTransfer.setData("application/x-flow-ticket", JSON.stringify(ref));
                            e.dataTransfer.effectAllowed = "move";
                          }}
                          onDragEnd={() => {
                            draggingRef.current = null;
                            setDropColumn(null);
                          }}
                          onClick={() => setSelectedRef({ projectId: ticket.projectId, ticketId: ticket.id })}
                          onKeyDown={e => {
                            if (e.key === "Enter" && e.target === e.currentTarget) {
                              setSelectedRef({ projectId: ticket.projectId, ticketId: ticket.id });
                            }
                          }}
                        >
                          <div className="kanban-card-top">
                            <input
                              type="checkbox"
                              className="bitable-checkbox"
                              aria-label={`选择单子 ${ticket.id}`}
                              title={`勾选以批量操作 ${ticket.id}`}
                              checked={isBatchChecked}
                              disabled={batchBusy}
                              onClick={e => e.stopPropagation()}
                              onChange={() => toggleSelectTicket(tKey)}
                            />
                            <TicketKindBadge kind={ticket.kind} compact/>
                            <span className="ticket-priority" data-priority={ticket.priority}>{ticket.priority}</span>
                            <code>{ticket.id}</code>
                            {scope === "all" && <ProjectBadge projectId={ticket.projectId}/>}
                            {myReview && (
                              <span className="bitable-my-review-badge">待我验收</span>
                            )}
                            {waiting.length > 0 && (
                              <span className="ticket-block" title={`等待前置单 ${waiting.join("、")}`}>
                                阻塞
                              </span>
                            )}
                            {renderSessionHealthBadge(ticket)}
                          </div>

                          <strong className="kanban-card-title">{ticket.title}</strong>
                          <p className="kanban-card-desc">{ticket.useCase}</p>
                          {visibleTags.length > 0 && (
                            <div className="kanban-card-tags">
                              {visibleTags.map(tag => (
                                <button
                                  key={tag}
                                  type="button"
                                  className={"ticket-tag-pill" + (tagFilter.includes(tag) ? " is-active" : "")}
                                  title={`按标签「${tag}」筛选`}
                                  onClick={e => {
                                    e.stopPropagation();
                                    setTagFilter(prev => prev.includes(tag) ? prev.filter(x => x !== tag) : [...prev, tag]);
                                  }}
                                >
                                  #{tag}
                                </button>
                              ))}
                              {extraTagCount > 0 && (
                                <span className="ticket-tag-pill is-more" title={ticket.tags?.slice(4).join("、")}>
                                  +{extraTagCount}
                                </span>
                              )}
                            </div>
                          )}
                          {ticket.agentSpec && (
                            <div className="kanban-card-agent">
                              <TicketAgentBadge projectId={ticket.projectId} spec={ticket.agentSpec}/>
                            </div>
                          )}
                          {ticket.gitDelivery && (
                            <div className="kanban-card-git">
                              <TicketGitDeliveryBadge
                                delivery={ticket.gitDelivery}
                                onClick={
                                  ticket.status === "done" && projectsById.get(ticket.projectId)?.isGitRepo
                                    ? e => {
                                        e.stopPropagation();
                                        setUploadTarget({ projectId: ticket.projectId, ticketId: ticket.id });
                                      }
                                    : undefined
                                }
                              />
                            </div>
                          )}

                          {linkedDemo && (
                            <div
                              className={"kanban-card-demo" + (linkedDemo.isRemoteRetained ? " is-retained" : "")}
                              title={formatLinkedDemoTooltip(linkedDemo)}
                              data-demo-id={linkedDemo.tempId}
                              data-demo-branch={linkedDemo.displayBranch ?? ""}
                            >
                              <span className="kanban-demo-badge">
                                <Link2 size={10}/>
                                <span>Demo · {linkedDemo.tempId}</span>
                              </span>
                              {linkedDemo.displayBranch && (
                                <code className="kanban-demo-branch truncate">{linkedDemo.displayBranch}</code>
                              )}
                            </div>
                          )}

                          {(semanticWtLabel || ticket.branch) && (
                            <div
                              className="kanban-card-workspace"
                              title={[
                                semanticWtLabel ? `工作区：${semanticWtLabel}` : "",
                                ticket.branch ? `分支：${ticket.branch}` : "",
                              ].filter(Boolean).join("\n")}
                            >
                              <GitBranch size={11}/>
                              {semanticWtLabel && (
                                <span className="kanban-workspace-name truncate">{semanticWtLabel}</span>
                              )}
                              {ticket.branch && ticket.branch !== semanticWtLabel && (
                                <code className="kanban-workspace-branch truncate">{ticket.branch}</code>
                              )}
                            </div>
                          )}

                          <div className="kanban-card-people">
                            <span
                              className="kanban-person-meta"
                              data-mine={isAssignedTo(reporter, hub.self)}
                              title={`提单人：${reporter || "未记录"}`}
                            >
                              提单：{reporter || "未记录"}
                            </span>
                            <span
                              className="kanban-person-meta"
                              data-mine={isAssignedTo(reviewer, hub.self)}
                              title={`验收人：${reviewer || "未指定"}`}
                            >
                              验收：{reviewer || "未指定"}
                            </span>
                          </div>

                          <div className="kanban-card-foot">
                            <span className="kanban-assignee" data-mine={mine} title={`负责人：${ticket.assignee || "未指派"}`}>
                              <span className="person-avatar">{(ticket.assignee || "?").slice(0, 1).toUpperCase()}</span>
                              <span className="truncate">{ticket.assignee || "未指派"}</span>
                            </span>
                            <span
                              className="bitable-check-pill"
                              data-complete={checkedCount === ticket.acceptance.length && ticket.acceptance.length > 0}
                            >
                              <CheckSquare size={11}/>{checkedCount}/{ticket.acceptance.length}
                            </span>
                            {!!ticket.attachments?.length && (
                              <span className="bitable-meta-tag"><Paperclip size={11}/>{ticket.attachments.length}</span>
                            )}
                            <span className="spacer"/>
                            {renderPrimaryAction(ticket, siblings)}
                          </div>
                        </article>;
                      })}

                      {!colTickets.length && (
                        <div className="kanban-col-empty">
                          拖拽卡片至此流转状态
                        </div>
                      )}
                    </div>
                      </>
                    )}
                  </section>;
                })}
              </div>
              </>
            )}
          </>
        )}
      </div>

      {/* Feishu-style Right Details Side Drawer */}
      {activeTicket && (
        <TicketDrawer
          key={ticketKey(activeTicket)}
          ticket={activeTicket}
          epic={activeEpic}
          siblings={activeSiblings}
          wt={wt}
          onUploadGit={t => setUploadTarget({ projectId: t.projectId, ticketId: t.id })}
          onRevealDemo={revealDemoTicket}
          onClose={() => setSelectedRef(null)}
        />
      )}
    </div>

    {/* Feishu-style Bottom Floating Batch Action Bar */}
    {preset !== "temp" && selectedTickets.length > 0 && (
      <FloatingBatchBar
        selectedTickets={selectedTickets}
        selectedClaimableTickets={selectedClaimableTickets}
        totalSelectableCount={selectableTickets.length}
        busy={batchBusy || busyTicketKey !== null}
        claiming={batchClaiming}
        members={hub.members}
        self={hub.self}
        knownPeople={[
          ...assigneeOptions.filter(o => o.value !== "__unassigned__").map(o => o.value),
          ...reviewerOptions.map(o => o.value),
          ...reporterOptions.map(o => o.value),
        ]}
        knownTags={tagOptions}
        onSelectAll={selectAllVisible}
        onClear={clearBatchSelection}
        onBatchClaim={() => report(runBatchClaim())}
        onBatchUpdate={runBatchUpdate}
        onRequestDelete={() => setConfirmBatchDelete(true)}
      />
    )}

    {/* Batch Delete Confirmation Modal */}
    {confirmBatchDelete && selectedTickets.length > 0 && (
      <Modal
        title="确认批量删除单子"
        close={() => !batchBusy && setConfirmBatchDelete(false)}
        width={440}
      >
        <div className="form-body ticket-batch-delete-modal">
          <p className="ticket-batch-delete-warn">
            确定要永久删除已选的 <strong>{selectedTickets.length}</strong> 张单子吗？此操作无法撤销。
          </p>
          <ul className="ticket-batch-delete-list" aria-label="待删除单子列表">
            {selectedTickets.slice(0, 8).map(t => (
              <li key={ticketKey(t)}>
                <code>{t.id}</code>
                <span className="truncate">{t.title}</span>
              </li>
            ))}
            {selectedTickets.length > 8 && (
              <li className="is-more">…以及其余 {selectedTickets.length - 8} 张单子</li>
            )}
          </ul>
          <p className="ticket-batch-delete-note">
            其他单子指向所删单子的前置依赖将自动清理；正在自动连跑或验收命令执行中的单子将被安全跳过。
          </p>
          <footer>
            <button
              type="button"
              className="secondary"
              disabled={batchBusy}
              onClick={() => setConfirmBatchDelete(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="primary is-danger-solid"
              disabled={batchBusy}
              onClick={() => report(runBatchDelete())}
            >
              {batchMutating ? "删除中…" : `确认删除 (${selectedTickets.length})`}
            </button>
          </footer>
        </div>
      </Modal>
    )}

    {/* Row Context Menu */}
    {rowContextMenu && (() => {
      const ctxTicket = tickets.find(
        t => t.projectId === rowContextMenu.ticket.projectId && t.id === rowContextMenu.ticket.id
      ) ?? rowContextMenu.ticket;
      return (
        <Popup
          label={`单子 ${ctxTicket.id} 快捷菜单`}
          trigger={null}
          width={212}
          context={{
            x: rowContextMenu.x,
            y: rowContextMenu.y,
            target: rowContextMenu.target,
            close: () => setRowContextMenu(null),
          }}
        >
          <Action
            icon={<Copy size={13}/>}
            onClick={() => copyToClipboard(`${ctxTicket.id} ${ctxTicket.title}`, `已复制 ${ctxTicket.id} 与标题`)}
          >
            复制单号与标题
          </Action>
          <Action
            icon={<PencilLine size={13}/>}
            onClick={() => startInlineTitleEdit(ctxTicket)}
          >
            行内编辑标题
          </Action>
          <Action
            icon={<CopyPlus size={13}/>}
            onClick={() => report(runTicketAction(ctxTicket, () => cloneTicket(ctxTicket)))}
          >
            克隆为新子单
          </Action>
          <Action
            icon={<FolderOpen size={13}/>}
            onClick={() => enterTicket(ctxTicket, wt)}
          >
            进入工作区
          </Action>
          <div className="menu-sep" role="separator"/>
          <Action
            icon={<Trash2 size={13}/>}
            danger
            onClick={() => setDeletingTicket({ ticket: ctxTicket, busy: false, error: "" })}
          >
            删除
          </Action>
        </Popup>
      );
    })()}

    {/* Edit Epic Lightweight Modal */}
    {editingEpic && (
      <Modal
        title={`编辑母单 · ${editingEpic.epic.id}`}
        close={() => !editingEpic.busy && setEditingEpic(null)}
        width={460}
      >
        <form
          className="form-body epic-edit-modal"
          onSubmit={e => {
            e.preventDefault();
            void submitEditEpic();
          }}
        >
          <label>
            <span>母单标题</span>
            <input
              data-autofocus
              aria-label="母单标题"
              value={editingEpic.title}
              disabled={editingEpic.busy}
              placeholder="输入母单标题"
              onChange={e => setEditingEpic(prev => (prev ? { ...prev, title: e.target.value, error: "" } : null))}
            />
          </label>
          <label>
            <span>母单总目标</span>
            <textarea
              aria-label="母单总目标"
              rows={3}
              value={editingEpic.summary}
              disabled={editingEpic.busy}
              placeholder="简述该母单要达成的核心目标与验收边界"
              onChange={e => setEditingEpic(prev => (prev ? { ...prev, summary: e.target.value, error: "" } : null))}
              onKeyDown={e => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void submitEditEpic();
                }
              }}
            />
          </label>
          {editingEpic.error && (
            <span role="alert" className="error-text">{editingEpic.error}</span>
          )}
          <footer>
            <button
              type="button"
              className="secondary"
              disabled={editingEpic.busy}
              onClick={() => setEditingEpic(null)}
            >
              取消
            </button>
            <button
              type="submit"
              className="primary"
              disabled={editingEpic.busy || !editingEpic.title.trim() || !editingEpic.summary.trim()}
            >
              {editingEpic.busy ? "保存中…" : "保存母单"}
            </button>
          </footer>
        </form>
      </Modal>
    )}

    {/* Delete Epic Confirmation Modal (Empty or Cascade) */}
    {deletingEpic && (() => {
      const targetEpic = deletingEpic.epic;
      const childTickets = siblingsByEpic.get(ticketKey(targetEpic)) ?? [];
      const isEmpty = childTickets.length === 0;
      const unfinishedCount = childTickets.filter(t => t.status !== "done").length;
      return (
        <Modal
          title={isEmpty ? `删除空母单 · ${targetEpic.id}` : `删除母单 · ${targetEpic.id}`}
          close={() => !deletingEpic.busy && setDeletingEpic(null)}
          width={460}
        >
          <div className="form-body ticket-batch-delete-modal">
            {isEmpty ? (
              <p className="ticket-batch-delete-warn">
                确定要删除空母单 <strong>{targetEpic.id} · {targetEpic.title}</strong> 吗？此操作无法撤销。
              </p>
            ) : (
              <>
                <p className="ticket-batch-delete-warn">
                  母单 <strong>{targetEpic.id} · {targetEpic.title}</strong> 下仍有 <strong>{childTickets.length}</strong> 张子单
                  {unfinishedCount > 0 ? `（其中 ${unfinishedCount} 张未完成）` : ""}。删除母单将级联删除所有子单，此操作无法撤销。
                </p>
                <ul className="ticket-batch-delete-list" aria-label="待级联删除子单列表">
                  {childTickets.slice(0, 8).map(t => (
                    <li key={ticketKey(t)}>
                      <code>{t.id}</code>
                      <span className="truncate">{t.title}</span>
                      <span className="ticket-status" data-status={t.status}>{STATUS_LABELS[t.status]}</span>
                    </li>
                  ))}
                  {childTickets.length > 8 && (
                    <li className="is-more">…以及其余 {childTickets.length - 8} 张子单</li>
                  )}
                </ul>
                <label className="epic-delete-cascade-check">
                  <input
                    type="checkbox"
                    className="bitable-checkbox"
                    checked={deletingEpic.cascadeConfirmed}
                    disabled={deletingEpic.busy}
                    onChange={e => setDeletingEpic(prev => (prev ? { ...prev, cascadeConfirmed: e.target.checked, error: "" } : null))}
                  />
                  <span>确认级联删除该母单及其全部 {childTickets.length} 张子单</span>
                </label>
                <p className="ticket-batch-delete-note">
                  若母单正在自动连跑、合入列车中、验收命令运行中，或关联隔离工作树存在未提交/未合入代码，后端将自动拦截保护。
                </p>
              </>
            )}
            {deletingEpic.error && (
              <span role="alert" className="error-text">{deletingEpic.error}</span>
            )}
            <footer>
              <button
                type="button"
                className="secondary"
                disabled={deletingEpic.busy}
                onClick={() => setDeletingEpic(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="primary is-danger-solid"
                disabled={deletingEpic.busy || (!isEmpty && !deletingEpic.cascadeConfirmed)}
                onClick={() => void submitDeleteEpic()}
              >
                {deletingEpic.busy
                  ? "删除中…"
                  : isEmpty
                    ? "删除空母单"
                    : `确认级联删除 (${childTickets.length} 张子单)`}
              </button>
            </footer>
          </div>
        </Modal>
      );
    })()}

    {/* Single Ticket Delete Confirmation Modal (from Row Context Menu) */}
    {deletingTicket && (
      <Modal
        title={`删除单子 · ${deletingTicket.ticket.id}`}
        close={() => !deletingTicket.busy && setDeletingTicket(null)}
        width={420}
      >
        <div className="form-body ticket-batch-delete-modal">
          <p className="ticket-batch-delete-warn">
            确定要永久删除 <strong>{deletingTicket.ticket.id} · {deletingTicket.ticket.title}</strong> 吗？
          </p>
          <p className="ticket-batch-delete-note">
            同时解除其他子单对此单的依赖，保留工作区和聊天记录。
          </p>
          {deletingTicket.error && (
            <span role="alert" className="error-text">{deletingTicket.error}</span>
          )}
          <footer>
            <button
              type="button"
              className="secondary"
              disabled={deletingTicket.busy}
              onClick={() => setDeletingTicket(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="primary is-danger-solid"
              disabled={deletingTicket.busy}
              onClick={() => void submitDeleteTicket()}
            >
              {deletingTicket.busy ? "删除中…" : "确认删除"}
            </button>
          </footer>
        </div>
      </Modal>
    )}
  </div>;
}
