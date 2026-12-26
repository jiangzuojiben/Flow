import Markdown, { defaultUrlTransform } from "react-markdown";
import type { WorktreeRecord } from "@flow/shared";
import remarkGfm from "remark-gfm";
import { Copy } from "lucide-react";
import { IconButton } from "./ui";
import { copyText, openFile } from "./actions";
import { fileLink } from "./fileLink";

export default function Reply({ content, wt, path }: {
  content: string; wt?: Pick<WorktreeRecord, "id" | "path">; path?: string;
}) {
  return <Markdown remarkPlugins={[remarkGfm]}
    urlTransform={(url, key) => key === "href" && wt && fileLink(url, wt.path, path) ? url : defaultUrlTransform(url)}
    components={{
    a: ({ href, children }) => {
      if (href && /^https?:\/\//i.test(href)) return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
      const file = wt && href && fileLink(href, wt.path, path);
      return wt && file ? <button className="file-link" type="button" title={file.path + (file.line ? ":" + file.line : "")}
        onClick={() => openFile(wt.id, file.path, file.line)}>{children}</button> : <span>{children}</span>;
    },
    img: ({ alt }) => <span>{alt}</span>,
    pre: ({ children }) => <div className="code-block">
      <IconButton label="复制代码" onClick={e => copyText(e.currentTarget.nextElementSibling?.textContent ?? "")}><Copy/></IconButton>
      <pre>{children}</pre>
    </div>,
  }}>{content}</Markdown>;
}
