// V9.4 分片拉取代理：扩展页面凭 host_permissions 直连本地后端，
// ArrayBuffer 以可转移对象回传，绕开页面 PNA 拦截与 Base64 中转。
window.addEventListener("message", async (ev) => {
  const d = ev.data;
  if (!d || d.source !== "bili4k-content" || d.type !== "proxy-fetch") return;
  try {
    const r = await fetch(d.url);
    if (!r.ok) throw new Error("HTTP " + r.status);
    const buf = await r.arrayBuffer();
    ev.source.postMessage(
      { source: "bili4k-proxy", type: "proxy-result", id: d.id, ok: true, buf },
      ev.origin, [buf]);
  } catch (err) {
    ev.source.postMessage(
      { source: "bili4k-proxy", type: "proxy-result", id: d.id, ok: false,
        error: String(err && err.message || err) }, ev.origin);
  }
});
parent.postMessage({ source: "bili4k-proxy", type: "proxy-ready" }, "*");
