/* 扩展后台：统一代理后端请求，避免页面跨域限制。 */

const DEFAULT_BACKEND = "http://127.0.0.1:8000";
const DEFAULT_SETTINGS = {
  backend: DEFAULT_BACKEND,
  defaultQn: 120,
  codecPref: "avc",
  resumeProgress: true,
  apiToken: "",
  debugLog: false
};
const MAX_PROTOCOL_URL = 1900;

function withTitleParam(launchUrl, title) {
  const text = String(title || "").trim();
  const launchMarker = "?mode=mpv&launch=";
  const apiMarker = "?mode=mpv&api=";
  const marker = launchUrl && launchUrl.indexOf(launchMarker) >= 0 ? launchMarker : apiMarker;
  const param = marker === launchMarker ? "launch" : "api";
  const idx = launchUrl ? launchUrl.indexOf(marker) : -1;
  if (!text || idx < 0) {
    return launchUrl;
  }
  const prefix = launchUrl.slice(0, idx) + "?mode=mpv&title=";
  const suffix = "&" + param + "=" + launchUrl.slice(idx + marker.length);
  const budget = MAX_PROTOCOL_URL - prefix.length - suffix.length;
  if (budget <= 0) {
    return launchUrl;
  }
  let encoded = encodeURIComponent(text);
  if (encoded.length > budget) {
    const chars = Array.from(text);
    while (chars.length && encodeURIComponent(chars.join("") + "…").length > budget) {
      chars.pop();
    }
    encoded = chars.length ? encodeURIComponent(chars.join("") + "…") : "";
  }
  return encoded ? prefix + encoded + suffix : launchUrl;
}

function launchInTabIframe(tabId, url) {
  if (!chrome.scripting || !tabId) {
    return Promise.reject(new Error("scripting unavailable"));
  }
  return chrome.scripting.executeScript({
    target: { tabId },
    func: (protocolUrl) => {
      const frame = document.createElement("iframe");
      frame.style.cssText = "display:none;width:0;height:0;border:0";
      frame.src = protocolUrl;
      (document.documentElement || document.body).appendChild(frame);
      setTimeout(() => frame.remove(), 5000);
    },
    args: [url]
  });
}

function launchViaTempTab(url) {
  chrome.tabs.create({ url, active: false }, (tab) => {
    if (tab && tab.id) {
      setTimeout(() => chrome.tabs.remove(tab.id).catch(() => {}), 2500);
    }
  });
}
const MENU_ID = "bili4k-open-mpv";

function ensureContextMenu() {
  if (!chrome.contextMenus) {
    return;
  }
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "用 mpv 打开该 B 站视频（Bili 4K）",
      contexts: ["page", "link"],
      targetUrlPatterns: ["*://*.bilibili.com/video/*"],
      documentUrlPatterns: ["*://*.bilibili.com/*"]
    });
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.sync.get(Object.keys(DEFAULT_SETTINGS));
  const patch = {};
  for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    if (current[key] === undefined) {
      patch[key] = fallback;
    }
  }
  if (Object.keys(patch).length) {
    await chrome.storage.sync.set(patch);
  }
  ensureContextMenu();
});

chrome.runtime.onStartup.addListener(() => {
  ensureContextMenu();
});

async function getSettings() {
  const data = await chrome.storage.sync.get(Object.keys(DEFAULT_SETTINGS));
  return {
    backend: (data.backend || DEFAULT_BACKEND).replace(/\/+$/, ""),
    defaultQn: Number(data.defaultQn) || 120,
    codecPref: data.codecPref || "avc",
    resumeProgress: data.resumeProgress !== false,
    apiToken: (data.apiToken || "").trim(),
    debugLog: !!data.debugLog
  };
}

async function getBackend() {
  const settings = await getSettings();
  return settings.backend;
}

// ------------------------------------------------------------------ 调试日志

const LOG_LIMIT = 60;

async function debugEnabled() {
  const { debugLog } = await chrome.storage.sync.get("debugLog");
  return !!debugLog;
}

function logLine(entry) {
  const time = new Date(entry.at).toLocaleTimeString("zh-CN", { hour12: false });
  const span =
    entry.start_at && entry.end_at
      ? `${new Date(entry.start_at).toLocaleTimeString("zh-CN", { hour12: false })}→${new Date(
          entry.end_at
        ).toLocaleTimeString("zh-CN", { hour12: false })}`
      : time;
  const t = entry.timings || {};
  if (entry.kind === "launch") {
    const bits = [
      `[bili4k] ${span} 拉起 ${entry.player || "播放器"}`,
      entry.launch_ms != null ? `点击到拉起 ${entry.launch_ms}ms` : "",
      entry.api_ms != null ? `接口 ${entry.api_ms}ms` : "",
      t.grpc_ms != null ? `gRPC ${t.grpc_ms}ms` : "",
      t.probe_ms != null ? `探测 ${t.probe_ms}ms` : ""
    ];
    console.log(bits.filter(Boolean).join(" | "), entry);
    return;
  }
  const bits = [
    `[bili4k] ${span} ${entry.method || "GET"} ${entry.path || ""}`,
    entry.ms != null ? `${entry.ms}ms` : "",
    t.grpc_ms != null ? `gRPC ${t.grpc_ms}ms/${t.grpc_calls || 0}次` : "",
    t.cache_hit ? "取流缓存命中" : "",
    t.resolve_ms != null ? `解析 ${t.resolve_ms}ms` : "",
    t.probe_ms != null ? `节点探测 ${t.probe_ms}ms` : "",
    t.total_ms != null ? `后端总计 ${t.total_ms}ms` : "",
    entry.ok ? "OK" : `失败 ${entry.error || ""}`
  ];
  console.log(bits.filter(Boolean).join(" | "));
}

async function recordLog(entry) {
  if (!(await debugEnabled())) {
    return;
  }
  const full = { at: Date.now(), ...entry };
  logLine(full);
  const { debugLogs = [] } = await chrome.storage.local.get("debugLogs");
  await chrome.storage.local.set({
    debugLogs: [full, ...debugLogs].slice(0, LOG_LIMIT)
  });
}

async function callApi(path, options = {}) {
  const settings = await getSettings();
  const base = (options.base || settings.backend).replace(/\/+$/, "");
  const url = base + path;
  const apiToken =
    options.apiToken !== undefined ? String(options.apiToken || "").trim() : settings.apiToken;
  const headers = { "Content-Type": "application/json" };
  if (apiToken) {
    headers["X-Bili4k-Token"] = apiToken;
  }
  // 后端卡住时不能让扩展的「请求中」永远不释放：默认 15 秒超时并中断
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(url, {
      method: options.method || "GET",
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      cache: "no-store",
      signal: controller.signal
    });
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === "AbortError") {
      throw new Error(
        `请求超时（${Math.round(timeoutMs / 1000)} 秒未响应）：${options.method || "GET"} ${url}`
      );
    }
    // 连不上时 fetch 只抛 TypeError，这里补上真实 URL，避免「Failed to fetch」无法定位
    throw new Error(`无法连接后端（${url}）：${err.message || err}`);
  }

  let text;
  try {
    text = await response.text();
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(
        `请求超时（${Math.round(timeoutMs / 1000)} 秒未读完响应）：${options.method || "GET"} ${url}`
      );
    }
    throw new Error(`读取响应失败（${url}）：${err.message || err}`);
  } finally {
    clearTimeout(timer);
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `后端返回非 JSON（HTTP ${response.status}）：${options.method || "GET"} ${url}，请检查后端地址是否正确`
    );
  }
  if (!response.ok || !payload.ok) {
    // 把 error.code / error.message / 完整 URL 一起带出来：
    // 「接口不存在（not_found）」和「分片会话过期（session_not_found）」都是 404，
    // 只看状态码分不清，也会让人不知道是哪一次调用触发的。
    const error = payload.error || {};
    const code = typeof error === "string" ? error : error.code || "";
    let message = typeof error === "string" ? "" : error.message || "";
    if (!message && payload.detail) {
      message =
        typeof payload.detail === "string"
          ? payload.detail
          : JSON.stringify(payload.detail);
    }
    const head = [`HTTP ${response.status}`, code].filter(Boolean).join(" / ");
    let reason = message || text.slice(0, 160) || "无响应体";
    if (response.status === 404 && (!code || code === "not_found")) {
      reason += "（接口不存在：后端镜像可能未更新，用 /openapi.json 核对路由）";
    }
    throw new Error(
      `请求失败（${head}）：${reason}｜${options.method || "GET"} ${url}`
    );
  }
  return payload.data;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) {
    return false;
  }

  if (message.type === "api") {
    const startedAt = performance.now();
    const startedEpoch = Date.now();
    const method = (message.options && message.options.method) || "GET";
    callApi(message.path, message.options || {})
      .then((data) => {
        recordLog({
          kind: "api",
          method,
          path: message.path,
          start_at: startedEpoch,
          end_at: Date.now(),
          ms: Math.round(performance.now() - startedAt),
          ok: true,
          timings: (data && data.timings) || null
        }).catch(() => {});
        sendResponse({ ok: true, data });
      })
      .catch((err) => {
        recordLog({
          kind: "api",
          method,
          path: message.path,
          start_at: startedEpoch,
          end_at: Date.now(),
          ms: Math.round(performance.now() - startedAt),
          ok: false,
          error: err.message
        }).catch(() => {});
        sendResponse({ ok: false, error: err.message });
      });
    return true;
  }

  if (message.type === "playurl") {
    // V10: 拉后端伪造的 B 站 playurl JSON（原始格式，无 ok 包装）
    (async () => {
      const settings = await getSettings();
      const url = settings.backend.replace(/\/+$/, "") + message.path;
      const headers = {};
      if (settings.apiToken) headers["X-Bili4k-Token"] = settings.apiToken;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000);
      let resp;
      try {
        resp = await fetch(url, { headers, cache: "no-store", signal: ctrl.signal });
      } finally { clearTimeout(timer); }
      const json = await resp.json();
      if (!resp.ok || !json || json.code !== 0) {
        throw new Error("playurl 后端失败 HTTP " + resp.status);
      }
      return json;
    })()
      .then((json) => sendResponse({ ok: true, json }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === "fetchBinary") {
    // V9 原播放器接管：content 在 https 页面直连 http 后端会被 PNA 拦截，
    // 由后台（扩展源 + host_permissions）代 fetch，分片以 base64 回传。
    fetch(message.url)
      .then(async (resp) => {
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        if (message.asText) {
          sendResponse({ ok: true, text: await resp.text() });
          return;
        }
        const buf = new Uint8Array(await resp.arrayBuffer());
        let bin = "";
        const CHUNK = 0x8000;
        for (let i = 0; i < buf.length; i += CHUNK) {
          bin += String.fromCharCode.apply(null, buf.subarray(i, i + CHUNK));
        }
        sendResponse({ ok: true, b64: btoa(bin) });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === "log") {
    recordLog(message.entry || {})
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.type === "download") {
    chrome.downloads.download(
      { url: message.url, filename: message.filename, saveAs: true },
      (downloadId) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          sendResponse({ ok: true, downloadId });
        }
      }
    );
    return true;
  }

  if (message.type === "openOptions") {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

// ------------------------------------------------------------ 快捷键 & 右键菜单

function parseVideoUrl(rawUrl) {
  if (!rawUrl) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    const bv = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
    const av = parsed.pathname.match(/\/video\/av(\d+)/i);
    if (!bv && !av) {
      return null;
    }
    const page = Number(parsed.searchParams.get("p") || 1);
    return {
      bvid: bv ? bv[1] : "",
      aid: av ? Number(av[1]) : 0,
      page: Number.isFinite(page) && page > 0 ? Math.floor(page) : 1
    };
  } catch (err) {
    return null;
  }
}

async function triggerActiveTabDirect(tabId) {
  if (!tabId) {
    return;
  }
  try {
    await chrome.tabs.sendMessage(tabId, { type: "triggerDirect", preferBest: true });
  } catch (err) {
    // 非视频页或内容脚本未就绪时忽略
  }
}

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener(async (command) => {
    if (command !== "launch-mpv") {
      return;
    }
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.id) {
      await triggerActiveTabDirect(tab.id);
    }
  });
}

if (chrome.contextMenus && chrome.contextMenus.onClicked) {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== MENU_ID || !tab || !tab.id) {
      return;
    }
    const linkTarget = parseVideoUrl(info.linkUrl);
    if (!linkTarget) {
      await triggerActiveTabDirect(tab.id);
      return;
    }
    try {
      const settings = await getSettings();
      const params = new URLSearchParams({
        page: String(linkTarget.page),
        qn: String(settings.defaultQn || 120),
        codec: settings.codecPref || "avc"
      });
      if (linkTarget.bvid) {
        params.set("bvid", linkTarget.bvid);
      }
      if (linkTarget.aid) {
        params.set("aid", String(linkTarget.aid));
      }
      const data = await callApi("/api/play/direct?" + params.toString());
      if (data && data.launch_url) {
        const title = (data.video && data.video.title) || "";
        const fullUrl = withTitleParam(data.launch_url, title);
        try {
          await chrome.tabs.sendMessage(tab.id, {
            type: "launchExternalUrl",
            url: data.launch_url,
            title
          });
        } catch (err) {
          // 首页（含 BewlyCat 重构页）等未注入 content.js 时，直接在当前页注入隐藏 iframe 触发 pili://
          // 避免打开空白新标签页，同时保留 bilibili.com 源域名以便 Chrome 记住「始终允许」
          try {
            await launchInTabIframe(tab.id, fullUrl);
          } catch (injectErr) {
            launchViaTempTab(fullUrl);
          }
        }
      }
    } catch (err) {
      try {
        await chrome.tabs.sendMessage(tab.id, {
          type: "notifyError",
          message: err.message || "拉起 mpv 失败"
        });
      } catch (e) {
        // 忽略无 content script 的页面
      }
    }
  });
}

// V9.8: 后端在飞牛等非本机 http 地址时，proxy iframe 被 Mixed Content 拦截；
// SW 属扩展源不受限制，经 Port 流式分块回传（512KB/块 Base64）。
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "bili4k-seg") return;
  const controllers = new Map();
  port.onMessage.addListener(async (msg) => {
    if (msg.type === "cancel") {
      const c = controllers.get(msg.id);
      if (c) c.abort();
      return;
    }
    const { id, url } = msg;
    const ctrl = new AbortController();
    controllers.set(id, ctrl);
    try {
      const resp = await fetch(url, { signal: ctrl.signal });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const reader = resp.body.getReader();
      let bufs = [], len = 0;
      const flush = () => {
        if (!len) return;
        const bytes = new Uint8Array(len);
        let off = 0;
        for (const b of bufs) { bytes.set(b, off); off += b.length; }
        bufs = []; len = 0;
        const b64 = bytes.toBase64 ? bytes.toBase64() : (() => {
          let bin = "";
          for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
          }
          return btoa(bin);
        })();
        port.postMessage({ id, type: "chunk", b64 });
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bufs.push(value); len += value.length;
        if (len >= 524288) flush();
      }
      flush();
      port.postMessage({ id, type: "done" });
    } catch (err) {
      if (err.name !== "AbortError") {
        try { port.postMessage({ id, type: "error", error: err.message }); } catch (e) {}
      }
    } finally {
      controllers.delete(id);
    }
  });
  port.onDisconnect.addListener(() => {
    for (const c of controllers.values()) c.abort();
    controllers.clear();
  });
});

// V10 审查修复: DNR 规则随 direct4k 开关启停，默认关不影响原播放器
async function syncDnrRuleset() {
  try {
    const v = await chrome.storage.sync.get(["direct4k"]);
    await chrome.declarativeNetRequest.updateEnabledRulesets(
      v && v.direct4k
        ? { enableRulesetIds: ["cdn_headers"] }
        : { disableRulesetIds: ["cdn_headers"] }
    );
  } catch (e) { /* DNR 不可用时静默 */ }
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && changes.direct4k) syncDnrRuleset();
});
syncDnrRuleset();
