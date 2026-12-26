import { ArrowRight, ArrowUp, Check, ChevronDown, ChevronRight, Eye, Hand, Plus, X } from "lucide-react";
import type { SessionSurfaceMode } from "@flow/shared";
import { AgentIcon } from "../ui";

const prompt = "梳理一下登录是怎么工作的";
const reply = "登录从 auth.ts 开始：浏览器提交到 /login，服务器检查密码并创建会话，然后将你重定向到应用。流程如下：";

// These miniatures are presentation-only, so the only focusable element
// inside either tile is the native radio for the launch surface.
function ChatExample() {
  return <div className="mini-chat">
    <div className="mini-conversation">
      <span className="mini-user">{prompt}</span>
      <div className="mini-tool"><Eye size={11}/>读取了 <b>auth.ts</b></div>
      <p>{reply}</p>
      <div className="mini-diagram">
        <span>浏览器</span><i><small>密码</small><ArrowRight/></i>
        <span>/login</span><i><ArrowRight/></i>
        <span>会话</span><i><small>Cookie</small><ArrowRight/></i><span>应用</span>
      </div>
    </div>
    <div className="mini-editor">
      <span>随心输入，@ 引用文件，/ 使用命令</span>
      <div><Plus size={11}/><Hand size={9}/>请求批准<ChevronDown size={9}/><span className="spacer"/>
        Opus<ChevronDown size={9}/><i><ArrowUp size={9}/></i></div>
    </div>
  </div>;
}

function TerminalExample() {
  return <div className="mini-terminal">
    <div className="mini-terminal-head">
      <svg viewBox="0 0 9 5" width={27} height={15} fill="#d97757" shapeRendering="crispEdges">
        <path fillRule="evenodd" d="M1 0H8V2H9V3H8V5H7V4H6V5H5V4H4V5H3V4H2V5H1V3H0V2H1ZM2 1V2H3V1ZM6 1V2H7V1Z"/>
      </svg>
      <div><b>Claude Code</b><p>Opus · ~/projects/acme-web</p></div>
    </div>
    <p>&gt; {prompt}</p>
    <div><i className="mini-dot"/>Read(src/auth.ts)</div>
    <p className="mini-indent">└ Read 84 lines</p>
    <div className="mini-output"><i className="mini-dot"/>{reply}</div>
    <div className="mini-prompt">❯ <span/></div>
  </div>;
}

function Preview({ chat }: { chat: boolean }) {
  return <div className="surface-mat" aria-hidden="true">
    <div className="mini-window">
      <div className="mini-tabs">
        <span><AgentIcon id="claude" size={12}/>{chat ? "解释登录流程" : "Claude"}<X size={10}/></span>
        <Plus size={12}/>
      </div>
      {chat ? <ChatExample/> : <TerminalExample/>}
    </div>
  </div>;
}

export function SurfaceTiles({ value, set, reveal }: {
  value: SessionSurfaceMode; set: (mode: SessionSurfaceMode) => void; reveal: () => void;
}) {
  return <section className="pref-section" data-setting="surface">
    <h2>智能体打开方式</h2>
    <p>这台电脑上智能体的默认打开方式</p>
    <div className="pref-card surface-options">
      <div role="radiogroup" aria-label="智能体打开方式" className="surface-tiles">
        {(["chat", "cli"] as const).map(mode => {
          const chat = mode === "chat";
          return <label key={mode} className="surface-tile">
            <input type="radio" name="agent-surface" className="sr-only" aria-label={chat ? "聊天" : "终端"}
              value={mode} checked={mode === value} onChange={() => set(mode)}/>
            <Preview chat={chat}/>
            <div className="surface-caption"><span>{mode === value && <Check size={12} strokeWidth={3}/>}</span>
              {chat ? "聊天" : "终端"}</div>
            <p>{chat ? "富文本消息、可视化内容和图片" : "每个智能体自己的 CLI"}</p>
          </label>;
        })}
      </div>
      <button className="reveal-agents" onClick={reveal}>按智能体选择<ChevronRight size={13}/></button>
    </div>
  </section>;
}
