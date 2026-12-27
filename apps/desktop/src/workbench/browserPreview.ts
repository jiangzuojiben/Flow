// URL normalizes explicit HTTP(S) default ports to an empty string.
function httpPort(url: URL) {
  return url.port || (url.protocol === "http:" ? "80" : url.protocol === "https:" ? "443" : "");
}

export function previewAddress(value: string, serverUrl: string, rendererUrl: string) {
  const typed = value.trim();
  const local = /^(localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)(?=[:/]|$)/i.test(typed);
  const prefixed = /^https?:\/\//i.test(typed);
  if (!prefixed && /^[a-z][\w+.-]*:(?!\d)/i.test(typed)) throw new Error("请输入 HTTP 或 HTTPS 地址");
  const url = new URL(prefixed ? typed : (local ? "http://" : "https://") + typed);
  if (url.username || url.password || !/^https?:$/.test(url.protocol)) throw new Error("不支持此地址");
  const port = httpPort(url);
  if (port === httpPort(new URL(serverUrl)) || port === httpPort(new URL(rendererUrl))) {
    throw new Error("不能在预览标签中打开 Flow 自身的服务。");
  }
  return url.href;
}
