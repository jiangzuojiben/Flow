// Shared with Electron's preview input filter. Keep these rules independent of
// the DOM and the store. Bind physical codes so Shift and keyboard layouts do
// not change the identity of a shortcut.
export const scopeNames = { global: "全局", terminal: "终端", editor: "编辑器", browser: "网页", selection: "消息选区" };
export type ShortcutScope = keyof typeof scopeNames;
export const shortcutScopes = Object.keys(scopeNames) as ShortcutScope[];

const define = (scope: ShortcutScope, label: string, ...keys: string[]) => ({ scope, label, keys });
export const shortcuts = {
  newAgent: define("global", "新建智能体", "Ctrl+Shift+KeyU"),
  settings: define("global", "设置", "Ctrl+Comma"),
  search: define("global", "搜索所有内容", "Ctrl+KeyK"),
  openFile: define("global", "按名称打开文件", "Ctrl+KeyP"),
  newWorkspace: define("global", "新建工作区", "Ctrl+KeyN", "Ctrl+Shift+KeyN"),
  workspaceBoard: define("global", "切换工作区看板"),
  sessionCenter: define("global", "切换会话中心"),
  workspaceByIndex: define("global", "按序切换工作区", "Ctrl+Digit1"),
  previousWorkspace: define("global", "上一个工作区", "Ctrl+Shift+ArrowUp"),
  nextWorkspace: define("global", "下一个工作区", "Ctrl+Shift+ArrowDown"),
  focusProjects: define("global", "聚焦项目列表", "Ctrl+Shift+Digit0"),
  removeWorkspace: define("global", "移除独立工作区（需确认）", "Ctrl+Shift+Backspace"),
  back: define("global", "工作区返回", "Ctrl+Alt+ArrowLeft", "Ctrl+Alt+Minus"),
  forward: define("global", "工作区前进", "Ctrl+Alt+ArrowRight", "Ctrl+Alt+Equal"),
  toggleLeft: define("global", "切换侧边栏", "Ctrl+KeyB"),
  toggleRight: define("global", "切换右侧边栏", "Ctrl+KeyL"),
  files: define("global", "资源管理器", "Ctrl+Shift+KeyE"),
  searchFiles: define("global", "搜索文件内容", "Ctrl+Shift+KeyF"),
  sourceControl: define("global", "源代码管理", "Ctrl+Shift+KeyG"),
  toggleProjects: define("global", "折叠或展开所有项目", "Ctrl+Shift+KeyH"),
  newTerminal: define("global", "新建终端", "Ctrl+KeyT"),
  switchSurface: define("global", "聊天与 CLI 互换", "Ctrl+Shift+KeyJ", "Ctrl+Shift+F11"),
  newBrowser: define("global", "新建浏览器标签", "Ctrl+Shift+KeyB"),
  floating: define("global", "显示或隐藏浮动终端", "Ctrl+Alt+KeyA"),
  splitRight: define("global", "向右拆分", "Ctrl+Shift+KeyD"),
  splitDown: define("global", "向下拆分", "Alt+Shift+KeyD"),
  tabByIndex: define("global", "按序切换标签", "Alt+Digit1"),
  switchPane: define("global", "切换窗格", "Ctrl+BracketLeft", "Ctrl+BracketRight"),
  expandPane: define("global", "展开或还原窗格", "Ctrl+Shift+Enter"),
  previousTab: define("global", "上一个标签", "Ctrl+Shift+BracketLeft", "Ctrl+PageUp"),
  nextTab: define("global", "下一个标签", "Ctrl+Shift+BracketRight", "Ctrl+PageDown"),
  recentTab: define("global", "最近标签", "Ctrl+Tab"),
  reverseRecentTab: define("global", "反向切换最近标签", "Ctrl+Shift+Tab"),
  closeTab: define("global", "关闭标签", "Ctrl+KeyW"),
  reopen: define("global", "恢复已关闭标签", "Ctrl+Shift+KeyT"),
  newMarkdown: define("global", "新建 Markdown", "Ctrl+Shift+KeyM"),
  openMarkdown: define("global", "打开 Markdown", "Ctrl+Shift+KeyO"),
  find: define("global", "查找", "Ctrl+KeyF"),
  zoomIn: define("global", "放大", "Ctrl+Equal", "Ctrl+Shift+Equal", "Ctrl+NumpadAdd"),
  zoomOut: define("global", "缩小", "Ctrl+Minus", "Ctrl+NumpadSubtract"),
  zoomReset: define("global", "重置缩放", "Ctrl+Digit0"),
  help: define("global", "键盘快捷键", "Ctrl+Slash"),
  selectAll: define("terminal", "终端全选", "Ctrl+Shift+KeyA"),
  copy: define("terminal", "复制终端选区", "Ctrl+Shift+KeyC"),
  paste: define("terminal", "粘贴到终端", "Ctrl+Shift+KeyV"),
  save: define("editor", "保存文件", "Ctrl+KeyS"),
  replace: define("editor", "查找与替换", "Ctrl+KeyH"),
  preview: define("editor", "预览 Markdown", "Ctrl+Shift+KeyV"),
  wrap: define("editor", "自动换行", "Alt+KeyZ"),
  copyContext: define("editor", "复制代码上下文", "Ctrl+Alt+KeyC"),
  review: define("editor", "添加评审意见", "Ctrl+Shift+KeyA"),
  address: define("browser", "聚焦浏览器地址栏", "Ctrl+KeyL"),
  reload: define("browser", "重新加载网页", "Ctrl+KeyR"),
  browserBack: define("browser", "网页后退", "Alt+ArrowLeft"),
  browserForward: define("browser", "网页前进", "Alt+ArrowRight"),
  quote: define("selection", "Quote 引用回复", "Ctrl+KeyL"),
  sideQuestion: define("selection", "Side Question 只读追问", "Ctrl+KeyE"),
};
export type ShortcutId = keyof typeof shortcuts;
export const shortcutIds = Object.keys(shortcuts) as ShortcutId[];
// Missing uses all built-in bindings. A recorded key replaces them, null clears them.
export type ShortcutOverrides = Partial<Record<ShortcutId, string | null>>;

type KeyInput = {
  code: string; key?: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean;
  isComposing?: boolean; keyCode?: number; getModifierState?: (key: string) => boolean;
};

export function composingKey(e: Pick<KeyInput, "isComposing" | "keyCode" | "key">) {
  return !!e.isComposing || e.keyCode === 229 || e.key === "Process" || e.key === "Dead" || e.key === "Unidentified";
}

export function shortcutFromEvent(e: KeyInput) {
  if (composingKey(e) || e.getModifierState?.("AltGraph") || e.ctrlKey && e.metaKey ||
      !e.code || /^(Control|Alt|Shift|Meta)(Left|Right)$/.test(e.code)) return;
  return (e.ctrlKey || e.metaKey ? "Ctrl+" : "") + (e.altKey ? "Alt+" : "") + (e.shiftKey ? "Shift+" : "") + e.code;
}

export function shortcutCandidate(e: KeyInput) {
  return e.ctrlKey || e.metaKey || e.altKey || /^F\d+$/.test(e.code);
}

const names: Record<string, string> = {
  BracketLeft: "[", BracketRight: "]", Minus: "-", Equal: "=", Comma: ",", Period: ".", Slash: "/",
  Semicolon: ";", Quote: "'", Backslash: "\\", Backquote: "\u0060", ArrowUp: "↑", ArrowDown: "↓",
  ArrowLeft: "←", ArrowRight: "→", NumpadAdd: "小键盘＋", NumpadSubtract: "小键盘－",
};
const indexed = (id: ShortcutId) => id === "workspaceByIndex" || id === "tabByIndex";
const digit = /Digit[1-9]$/;
const normalize = (id: ShortcutId, key: string) => indexed(id) ? key.replace(digit, "Digit1") : key;

export function shortcutKeys(id: ShortcutId, overrides: ShortcutOverrides) {
  const key = overrides[id];
  return key === undefined ? shortcuts[id].keys : key === null ? [] : [key];
}

export function formatKey(key: string, compact = false) {
  return key.split("+").map(part => compact && part === "Shift" ? "⇧" :
    names[part] ?? part.replace(/^(Key|Digit)/, "")).join(compact ? " " : "+");
}

export function shortcutLabel(id: ShortcutId, overrides: ShortcutOverrides, compact = false) {
  const key = shortcutKeys(id, overrides)[0];
  return key ? formatKey(key, compact) + (indexed(id) ? "–9" : "") : "";
}

export function shortcutTitle(label: string, id: ShortcutId, overrides: ShortcutOverrides) {
  const key = shortcutLabel(id, overrides);
  return key ? label + " (" + key + ")" : label;
}

export function shortcutListLabel(id: ShortcutId, overrides: ShortcutOverrides) {
  return indexed(id) ? shortcutLabel(id, overrides) : shortcutKeys(id, overrides).map(key => formatKey(key)).join(" / ");
}

function activeIn(id: ShortcutId, key: string, scope: ShortcutScope) {
  // These defaults intentionally yield to the address bar and to the editor
  // or shell. Clearing a local binding must not activate a different command.
  if (id === "toggleRight" && key === "Ctrl+KeyL" && (scope === "browser" || scope === "selection")) return false;
  if (id === "help" && key === "Ctrl+Slash" && (scope === "editor" || scope === "terminal")) return false;
  return shortcuts[id].scope === "global" || shortcuts[id].scope === scope;
}

function owner(key: string, scope: ShortcutScope, overrides: ShortcutOverrides, except?: ShortcutId) {
  return shortcutIds.find(id => id !== except && activeIn(id, key, scope) &&
    shortcutKeys(id, overrides).includes(normalize(id, key)));
}

export function matchShortcut(e: KeyInput, scope: ShortcutScope, overrides: ShortcutOverrides) {
  if (!shortcutCandidate(e)) return;
  const key = shortcutFromEvent(e);
  return key ? owner(key, scope, overrides) : undefined;
}

function validationError(id: ShortcutId, key: string) {
  if (key === "Ctrl+Enter" && shortcuts[id].scope === "global") return "Ctrl+Enter 已用于「发送消息或继续队列」。";
  if (key === "F2" && shortcuts[id].scope === "global") return "F2 已用于「编辑工作区名称和备注」。";
  if (["Alt+F4", "Alt+Tab", "Alt+Shift+Tab", "Ctrl+Alt+Delete"].includes(key)) return "这是系统保留的快捷键。";
  const code = key.split("+").at(-1)!;
  const fn = /^F([1-9]|1\d|2[0-4])$/.test(code);
  if (!/^(Ctrl\+)?(Alt\+)?(Shift\+)?[^+]+$/.test(key) || !fn && !/^(Ctrl|Alt)\+/.test(key)) {
    return "请同时按下 Ctrl 或 Alt，或使用功能键 F1–F24。";
  }
  if (!fn && !Object.hasOwn(names, code) &&
      !/^(Key[A-Z]|Digit\d|Numpad(\d|Multiply|Divide|Decimal|Enter)|Enter|Space|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown)$/.test(code)) {
    return "不支持这个按键，请换一个组合。";
  }
  if (indexed(id) && !digit.test(key)) return "请使用修饰键和数字 1–9 中的任一个，整组数字会一起更新。";
}

function conflict(id: ShortcutId, overrides: ShortcutOverrides) {
  for (const key of shortcutKeys(id, overrides)) {
    const keys = indexed(id) ? Array.from("123456789", n => key.replace(digit, "Digit" + n)) : [key];
    for (const candidate of keys) {
      const owners = new Set<ShortcutId>();
      for (const scope of shortcutScopes) {
        if (!activeIn(id, candidate, scope)) continue;
        const other = owner(candidate, scope, overrides, id);
        if (other) owners.add(other);
      }
      if (owners.size) {
        const actions = [...owners].map(other => {
          const { label, scope } = shortcuts[other];
          return "「" + label + "」（" + scopeNames[scope] + "）";
        });
        return formatKey(candidate) + " 已用于" + actions.join("、") + "，请先更改或清除该快捷键。";
      }
    }
  }
}

export function editShortcut(current: ShortcutOverrides, id: ShortcutId, key: string | null | undefined) {
  const next = { ...current };
  if (typeof key === "string") {
    const error = validationError(id, key);
    if (error) return { error };
    key = normalize(id, key);
  }
  if (key === undefined || key === shortcuts[id].keys[0]) delete next[id];
  else next[id] = key;
  const error = conflict(id, next);
  return error ? { error } : { next };
}

export function readShortcuts(value: unknown): ShortcutOverrides {
  const overrides: ShortcutOverrides = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return overrides;
  for (const id of shortcutIds) {
    if (!Object.hasOwn(value, id)) continue;
    const key = (value as Record<string, unknown>)[id];
    if (key === null) overrides[id] = null;
    else if (typeof key === "string" && key.length <= 48 && !validationError(id, key)) overrides[id] = normalize(id, key);
  }
  // Validate the complete map so swapped bindings survive reload. Falling back
  // to one default can in turn invalidate a different override.
  let invalid: ShortcutId | undefined;
  while ((invalid = shortcutIds.find(id => overrides[id] && conflict(id, overrides)))) delete overrides[invalid];
  return overrides;
}
