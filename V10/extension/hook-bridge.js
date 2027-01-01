/* V10 实验 bridge（隔离世界，document_start）：
   同步注入主世界 hook.js（不等 storage，避免错过 __playinfo__/首个 playurl）；
   开关状态由 hook 通过 postMessage 查询，关时 hook 不拦截。
   playurl 请求转发给 background 拉后端伪造 JSON。 */
(() => {
  "use strict";
  const script = document.createElement("script");
  script.src = chrome.runtime.getURL("hook.js");
  (document.head || document.documentElement).appendChild(script);
  script.remove();

  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.source !== "bili4k-hook") return;
    if (d.type === "state-query") {
      chrome.storage.sync.get(["direct4k"], (value) => {
        window.postMessage(
          { source: "bili4k-bridge", type: "state-result",
            enabled: !!(value && value.direct4k) },
          "*"
        );
      });
      return;
    }
    if (d.type !== "playurl-request") return;
    chrome.storage.sync.get(["defaultQn", "codecPref"], (value) => {
      const [vid, page] = String(d.key || "").split(":");
      const params = new URLSearchParams({
        qn: String(Number(value && value.defaultQn) || 120),
        codec: (value && value.codecPref) || "avc",
        page: page || "1",
      });
      if (vid.startsWith("BV")) params.set("bvid", vid);
      else if (vid.startsWith("av")) params.set("aid", vid.slice(2));
      chrome.runtime.sendMessage(
        { type: "playurl", path: "/api/play/playurl?" + params.toString() },
        (resp) => {
          const err = chrome.runtime.lastError;
          window.postMessage(
            {
              source: "bili4k-bridge",
              type: "playurl-result",
              id: d.id,
              ok: !err && !!(resp && resp.ok),
              json: resp && resp.json,
              error: err ? err.message : resp && resp.error,
            },
            "*"
          );
        }
      );
    });
  });
})();
