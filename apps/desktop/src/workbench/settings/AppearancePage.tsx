import { useRef, useState } from "react";
import { Check, Monitor, Moon, RotateCcw, Sun, X } from "lucide-react";
import { defaultFonts, fontName, fontSizes, fontStack } from "../appearance";
import { useDesk } from "../desk";
import { IconButton } from "../ui";
import { useColorScheme } from "../useAppearance";
import { ToggleRow } from "./AgentsPage";
import "./appearancePage.css";

const modes = [
  ["light", "浅色", Sun], ["dark", "深色", Moon], ["system", "跟随系统", Monitor],
] as const;
const families = {
  uiFontFamily: ["界面字体", "默认 · Geist", "工作区 Flow 123"],
  chatFontFamily: ["聊天字体", "跟随界面", "你好，Flow！Aa"],
  codeFontFamily: ["代码字体", "默认 · Cascadia Mono", "const sum = 1 + 2"],
  terminalFontFamily: ["终端字体", "默认 · Cascadia Mono", "$ git status"],
};
const textFonts = ["Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", "Arial", "Georgia"];
const monoFonts = ["Consolas", "Cascadia Code", "JetBrains Mono", "Fira Code", "Menlo", "Courier New"];

export function FontRow({ field }: { field: keyof typeof families }) {
  const value = useDesk(s => s.prefs[field]);
  const [label, fallback, sample] = families[field];
  const mono = field === "codeFontFamily" || field === "terminalFontFamily";
  const fonts = mono ? monoFonts : textFonts;
  const [draft, setDraft] = useState<string>();
  const select = useRef<HTMLSelectElement>(null);
  const save = (name: string) => {
    useDesk.getState().configure({ [field]: name });
    setDraft(undefined);
    select.current?.focus({ preventScroll: true });
  };
  const size = useDesk(s => field === "uiFontFamily" ? 13 : field === "chatFontFamily" ? s.prefs.chatFont :
    field === "codeFontFamily" ? s.prefs.editorFont : s.prefs.terminalFont);
  return <div className="pref-row font-row">
    <h3>{label}</h3>
    <span className="font-sample" aria-hidden style={{
      fontFamily: !value && field === "chatFontFamily" ? "var(--font-sans)" : fontStack(value, mono), fontSize: size,
    }}>{sample}</span>
    <select ref={select} aria-label={label} value={draft === undefined ? value : "custom:"}
      onChange={e => e.target.value === "custom:" ? setDraft(value) : save(e.target.value)}>
      <option value="">{fallback}</option>
      {fonts.map(font => <option key={font}>{font}</option>)}
      {value && !fonts.includes(value) && <option>{value}</option>}
      <option value="custom:">自定义字体…</option>
    </select>
    {draft !== undefined && <form className="custom-font" onSubmit={e => {
      e.preventDefault();
      if (fontName(draft)) save(fontName(draft));
    }}>
      <input autoFocus aria-label={"自定义" + label} placeholder="输入一个本机字体名称" maxLength={80}
        value={draft} onChange={e => setDraft(e.target.value)} onKeyDown={e => {
          if (e.key === "Escape" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            setDraft(undefined);
            select.current?.focus();
          }
        }}/>
      <IconButton label="应用字体" type="submit" disabled={!fontName(draft)}><Check/></IconButton>
      <IconButton label="取消编辑字体" type="button" onClick={() => { setDraft(undefined); select.current?.focus(); }}><X/></IconButton>
      {draft && !fontName(draft) && <span role="alert" className="danger">请输入单个字体名称，不能包含引号或逗号。</span>}
    </form>}
  </div>;
}

export function SizeRow({ field }: { field: "zoom" | keyof typeof fontSizes }) {
  const value = useDesk(s => s.prefs[field]);
  const label = { zoom: "窗口缩放", chatFont: "聊天字号", editorFont: "编辑器字号", terminalFont: "终端字号" }[field];
  const zoom = field === "zoom";
  const display = zoom ? Math.round(value * 100) + "%" : value + " px";
  return <label className="pref-row"><h3>{label}</h3><span>{display}</span>
    <input type="range" aria-label={label} aria-valuetext={display}
      {...(zoom ? { min: 0.8, max: 1.5 } : fontSizes[field])}
      step={zoom ? 0.1 : 1} value={value} onChange={e => useDesk.getState().configure({ [field]: Number(e.target.value) })}/>
  </label>;
}

export function AppearancePage() {
  const prefs = useDesk(s => s.prefs);
  const configure = useDesk(s => s.configure);
  const [reset, setReset] = useState(0);
  const scheme = useColorScheme();
  return <>
    <div className="pref-card">
      <div className="pref-row theme-row">
        <div><h3>主题</h3><p>{prefs.theme === "system" ? "当前为" + (scheme === "dark" ? "深色" : "浅色") + "，随系统自动切换" :
          "同步应用到聊天、编辑器和终端"}</p></div>
        <div className="theme-modes" role="radiogroup" aria-label="主题">
          {modes.map(([mode, title, Icon]) => <label key={mode}>
            <input type="radio" name="theme" value={mode} checked={prefs.theme === mode}
              onChange={() => configure({ theme: mode })}/>
            <Icon size={14}/>{title}
          </label>)}
        </div>
      </div>
      <SizeRow field="zoom"/>
      <ToggleRow title="显示导航栏" value={prefs.rail} onChange={rail => configure({ rail })}/>
      <ToggleRow title="编辑器自动换行" value={prefs.wrapLines} onChange={wrapLines => configure({ wrapLines })}/>
    </div>
    <section className="pref-section font-section">
      <div className="pref-line"><h2>字体与字号</h2>
        <button className="subtle-action" onClick={() => { configure(defaultFonts); setReset(n => n + 1); }}>
          <RotateCcw size={13}/>恢复默认字体与字号
        </button>
      </div>
      <p>使用本机字体，缺失时自动回退。代码字体用于编辑器、代码块和差异对照。终端建议使用等宽字体。</p>
      <div className="pref-card" key={reset}>
        <FontRow field="uiFontFamily"/>
        <FontRow field="chatFontFamily"/>
        <SizeRow field="chatFont"/>
        <FontRow field="codeFontFamily"/>
        <SizeRow field="editorFont"/>
        <FontRow field="terminalFontFamily"/>
        <SizeRow field="terminalFont"/>
      </div>
    </section>
  </>;
}
