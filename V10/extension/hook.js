/* V10 实验：主世界 hook playurl + __playinfo__，让 DashPlayer 直连 B 站 CDN 播 4K。
   由 hook-bridge.js 在开关开启时 document_start 注入。 */
(() => {
  "use strict";
  if (window.__bili4kHookInstalled) return;
  window.__bili4kHookInstalled = true;

  const PLAYURL_RE = /\/x\/player\/(wbi\/)?playurl/;
  let enabled = null; // null=未知(等 bridge 回复)，false=关不拦截
  let enabledWaiters = [];
  function queryEnabled() {
    if (enabled !== null) return Promise.resolve(enabled);
    return new Promise((resolve) => {
      enabledWaiters.push(resolve);
      window.postMessage({ source: "bili4k-hook", type: "state-query" }, "*");
      setTimeout(() => {
        if (enabled === null) { enabled = false; }
        enabledWaiters.splice(0).forEach((r) => r(enabled));
      }, 3000);
    });
  }
  queryEnabled();
  let seq = 0;
  const pending = new Map();
  let cached = null; // {key, promise, at}

  function pageKey() {
    const m = location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
    const av = location.pathname.match(/\/video\/av(\d+)/i);
    const p = new URLSearchParams(location.search).get("p") || "1";
    return (m ? m[1] : av ? "av" + av[1] : "") + ":" + p;
  }

  function requestPlayurl() {
    const key = pageKey();
    if (!key.startsWith("BV") && !key.startsWith("av")) return Promise.reject(new Error("no video"));
    if (cached && cached.key === key && Date.now() - cached.at < 600000) return cached.promise;
    const promise = new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      window.postMessage(
        { source: "bili4k-hook", type: "playurl-request", id, key },
        "*"
      );
      setTimeout(() => {
        if (pending.delete(id)) reject(new Error("playurl hook timeout"));
      }, 30000);
    });
    cached = { key, promise, at: Date.now() };
    promise.catch(() => { if (cached && cached.promise === promise) cached = null; });
    return promise;
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.source !== "bili4k-bridge") return;
    if (d.type === "state-result") {
      enabled = !!d.enabled;
      enabledWaiters.splice(0).forEach((r) => r(enabled));
      return;
    }
    if (d.type !== "playurl-result") return;
    const p = pending.get(d.id);
    if (!p) return;
    pending.delete(d.id);
    if (d.ok) p.resolve(d.json);
    else p.reject(new Error(d.error || "playurl failed"));
  });

  // ---- fetch hook ----
  const origFetch = window.fetch;
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : input && input.url;
    if (url && PLAYURL_RE.test(url) && (await queryEnabled())) {
      try {
        const json = await requestPlayurl();
        console.log("[bili4k] playurl hijacked (fetch), quality=" +
          (json && json.data && json.data.quality));
        return new Response(JSON.stringify(json), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (e) {
        console.warn("[bili4k] playurl hook failed, passthrough:", e);
      }
    }
    return origFetch.apply(this, arguments);
  };

  // ---- XHR hook ----
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__bili4kUrl = url;
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const xhr = this;
    const sendArgs = arguments;
    if (xhr.__bili4kUrl && PLAYURL_RE.test(String(xhr.__bili4kUrl))) {
      queryEnabled().then((on) => {
        if (!on) { origSend.apply(xhr, sendArgs); return; }
        return requestPlayurl()
        .then((json) => {
          const text = JSON.stringify(json);
          Object.defineProperty(xhr, "responseText", { configurable: true, get: () => text });
          Object.defineProperty(xhr, "response", {
            configurable: true,
            get: () => (xhr.responseType === "json" ? json : text),
          });
          Object.defineProperty(xhr, "status", { configurable: true, get: () => 200 });
          Object.defineProperty(xhr, "readyState", { configurable: true, get: () => 4 });
          console.log("[bili4k] playurl hijacked (XHR)");
          // 只 dispatchEvent，on* 处理器会被事件自动触发，避免重复回调
          xhr.dispatchEvent(new Event("readystatechange"));
          xhr.dispatchEvent(new Event("load"));
          xhr.dispatchEvent(new Event("loadend"));
        })
        .catch((e) => {
          console.warn("[bili4k] playurl XHR hook failed, passthrough:", e);
          origSend.apply(xhr, sendArgs);
        });
      });
      return;
    }
    return origSend.apply(this, arguments);
  };

  // ---- __playinfo__ 覆盖：首屏常直接读 SSR 内联数据，不发 playurl 请求 ----
  let playinfo = window.__playinfo__ || null; // 保留已有初值不抹零
  try {
    Object.defineProperty(window, "__playinfo__", {
      configurable: true,
      get() { return playinfo; },
      set(v) {
        playinfo = v;
        if (v && v.data) {
          queryEnabled().then((on) => { if (!on) return null; return requestPlayurl(); })
            .then((json) => {
              if (json && json.data && json.data.dash) {
                playinfo = json;
                console.log("[bili4k] __playinfo__ replaced with 4K dash");
              }
            })
            .catch((e) => console.warn("[bili4k] __playinfo__ replace failed:", e));
        }
      },
    });
  } catch (e) {
    console.warn("[bili4k] __playinfo__ defineProperty failed:", e);
  }
})();
