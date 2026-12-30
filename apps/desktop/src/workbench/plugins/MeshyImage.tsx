import { useEffect, useState } from "react";
import type { MeshyPreview } from "@flow/shared";
import { flow } from "../actions";

export function MeshyImage({ image, useImage }: { image: MeshyPreview; useImage?(): void }) {
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let src: string | undefined;
    const controller = new AbortController();
    setFailed(false);
    setUrl("");
    void (async () => {
      try {
        const response = await fetch(flow().serverUrl + "/api/plugins/image", {
          method: "POST", redirect: "error", signal: controller.signal,
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reference: image.reference }),
        });
        if (!response.ok) throw new Error();
        const blob = await response.blob();
        if (!controller.signal.aborted) {
          src = URL.createObjectURL(blob);
          setUrl(src);
        }
      } catch { if (!controller.signal.aborted) setFailed(true); }
    })();
    return () => { controller.abort(); if (src) URL.revokeObjectURL(src); };
  }, [image.reference]);
  const label = image.kind === "image" ? "参考图" : "任务缩略图";
  return <figure className="plugin-image">
    {failed ? <p className="plugin-error">无法预览，请重新查询任务。</p> :
      !url ? <p>正在加载{label}…</p> :
        <img src={url} alt={label + " · " + image.taskId} onError={() => setFailed(true)}/>}
    {useImage && !failed && url && <button type="button" className="secondary" onClick={useImage}>用此图建模</button>}
  </figure>;
}
