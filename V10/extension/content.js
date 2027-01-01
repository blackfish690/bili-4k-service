/* B 站视频页入口：右下角 4K 悬浮按钮 + 面板（扫码登录 / 清晰度 / 拉起 mpv）。 */
(() => {
  "use strict";

  if (window.__bili4kLoaded) {
    return;
  }
  window.__bili4kLoaded = true;

  const BV_RE = /\/video\/(BV[0-9A-Za-z]+)/;
  const AV_RE = /\/video\/av(\d+)/i;

  const state = {
    target: null,
    page: 1,
    data: null,
    qn: null,
    account: null,
    busy: false,
    loading: false,
    loadSeq: 0,
    retried: false,
    retryTimer: null,
    qrSession: null,
    pollTimer: null,
    launchUrl: "",
    debugLog: false,
    defaultQn: 120,
    codecPref: "avc",
    resumeProgress: true,
    dockPos: null,
    lastApi: null
  };

  // 偏好与调试开关从 storage 同步，设置页修改后即时生效，无需刷新视频页
  try {
    chrome.storage.sync.get(
      ["debugLog", "defaultQn", "codecPref", "resumeProgress", "dockPos", "direct4k"],
      (value) => {
        if (!value) {
          return;
        }
        state.debugLog = !!value.debugLog;
        state.defaultQn = Number(value.defaultQn) || 120;
        state.codecPref = value.codecPref || "avc";
        state.resumeProgress = value.resumeProgress !== false;
        state.dockPos = value.dockPos || null;
        state.direct4k = !!value.direct4k;
        renderDirect4k();
        applyDockPosition();
      }
    );
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "sync") {
        return;
      }
      if (changes.debugLog) {
        state.debugLog = !!changes.debugLog.newValue;
      }
      if (changes.defaultQn) {
        state.defaultQn = Number(changes.defaultQn.newValue) || 120;
      }
      if (changes.codecPref) {
        state.codecPref = changes.codecPref.newValue || "avc";
        if (state.target) {
          loadVideo({ force: true });
        }
      }
      if (changes.resumeProgress) {
        state.resumeProgress = changes.resumeProgress.newValue !== false;
      }
      if (changes.direct4k) {
        state.direct4k = !!changes.direct4k.newValue;
        renderDirect4k();
      }
      if (changes.dockPos) {
        state.dockPos = changes.dockPos.newValue || null;
        applyDockPosition();
      }
    });
  } catch (err) {
    state.debugLog = false;
  }

  // ------------------------------------------------------------------ utils

  function parseTarget() {
    const match = location.pathname.match(BV_RE);
    if (match) {
      return { bvid: match[1] };
    }
    const av = location.pathname.match(AV_RE);
    if (av) {
      return { aid: Number(av[1]) };
    }
    return null;
  }

  function currentPage() {
    const value = Number(new URLSearchParams(location.search).get("p") || 1);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 1;
  }

  function send(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, (resp) => {
          const err = chrome.runtime.lastError;
          if (err) {
            reject(new Error(err.message));
            return;
          }
          resolve(resp || { ok: false, error: "扩展后台无响应" });
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  async function api(path, options) {
    const started = performance.now();
    const resp = await send({ type: "api", path, options });
    const ms = Math.round(performance.now() - started);
    const timings = (resp && resp.data && resp.data.timings) || null;
    state.lastApi = { path, ms, timings };
    if (state.debugLog) {
      console.log(`[bili4k] API ${path} ${ms}ms`, timings || "");
    }
    if (!resp.ok) {
      throw new Error(resp.error || "请求失败");
    }
    return resp.data;
  }

  // 调试日志默认关闭；开启后记录接口往返时间与后端 gRPC/探测耗时
  function logLaunch(entry) {
    if (!state.debugLog) {
      return;
    }
    const payload = { kind: "launch", ...entry };
    console.log("[bili4k]", payload);
    send({ type: "log", entry: payload }).catch(() => {});
  }

  function timingSuffix(timings) {
    if (!state.debugLog || !timings) {
      return "";
    }
    const parts = [];
    if (timings.grpc_ms != null) {
      parts.push(`gRPC ${timings.grpc_ms}ms`);
    }
    if (timings.cache_hit) {
      parts.push("取流缓存");
    }
    if (timings.probe_ms != null) {
      parts.push(`探测 ${timings.probe_ms}ms`);
    }
    if (timings.total_ms != null) {
      parts.push(`后端 ${timings.total_ms}ms`);
    }
    return parts.length ? `（${parts.join(" · ")}）` : "";
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
      document.body.appendChild(area);
      area.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch (e) {
        ok = false;
      }
      area.remove();
      return ok;
    }
  }

  // --------------------------------------------------------------------- UI

  const host = document.createElement("div");
  host.id = "bili4k-host";
  const shadow = host.attachShadow({ mode: "open" });

  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; }
      .hidden { display: none !important; }

      /* 收起态：常驻胶囊，「打开 mpv 播放」一步直达；支持拖拽避开 BewlyCat 等 Dock 栏 */
      .dock {
        position: fixed; right: 24px; bottom: 24px; z-index: 2147483000;
        display: flex; align-items: stretch; overflow: hidden; border-radius: 999px;
        background: rgba(24, 26, 31, .93); border: 1px solid rgba(251, 114, 153, .5);
        box-shadow: 0 10px 28px rgba(0, 0, 0, .45);
        backdrop-filter: blur(14px) saturate(130%);
        font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        touch-action: none;
      }
      .dock.dragging { opacity: .88; cursor: grabbing !important; }
      .dock.dragging button { cursor: grabbing !important; }
      .dock-main {
        display: flex; align-items: center; gap: 6px; height: 40px; padding: 0 14px;
        border: 0; background: transparent; color: #f7f8fa; cursor: pointer;
        font-size: 12.5px; font-weight: 600; line-height: 1; white-space: nowrap;
      }
      .dock-main:hover { background: rgba(251, 114, 153, .2); }
      .dock-main svg { width: 13px; height: 13px; flex: none; }
      /* 请求进行中：禁用两个入口，给出「请求中…」反馈 */
      .dock-main:disabled { opacity: .65; cursor: default; }
      .dock-main:disabled:hover { background: transparent; }
      .dock-main.busy svg { animation: bili4k-pulse .9s ease-in-out infinite; }
      @keyframes bili4k-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
      .primary:disabled { opacity: .7; cursor: default; }
      .dock-more {
        height: 40px; padding: 0 13px; border: 0;
        border-left: 1px solid rgba(255, 255, 255, .14);
        background: transparent; color: #ff9db5; cursor: pointer;
        font-size: 12px; font-weight: 700; letter-spacing: .5px;
        /* 画质文案动态变化（4K / 1080P60 / 杜比视界），限制宽度避免撑坏胶囊 */
        min-width: 46px; max-width: 88px; text-align: center;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .dock-more:hover { background: rgba(251, 114, 153, .2); color: #fff; }

      /* 收起状态下的即时反馈 */
      .toast {
        position: fixed; right: 24px; bottom: 80px; z-index: 2147483002;
        max-width: 300px; max-height: 180px; overflow: auto;
        padding: 9px 12px; border-radius: 10px;
        background: rgba(25, 27, 32, .96); border: 1px solid rgba(255, 255, 255, .1);
        box-shadow: 0 12px 30px rgba(0, 0, 0, .5); color: #e9ebee;
        font: 12px/1.5 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        opacity: 0; transform: translateY(6px); pointer-events: none;
        transition: opacity .18s ease, transform .18s ease;
      }
      .toast.show { opacity: 1; transform: none; }
      .toast.error { border-color: rgba(255, 125, 132, .5); color: #ffb3b7; }

      .panel {
        --fg: #f2f3f5; --muted: #a6abb5; --line: rgba(255, 255, 255, .1);
        --chip: rgba(255, 255, 255, .06); --accent: #fb7299;
        --accent-soft: rgba(251, 114, 153, .14); --amber: #f0b53a;
        position: fixed; right: 24px; bottom: 92px; z-index: 2147483001;
        width: 360px; max-height: 74vh; overflow: auto;
        color: var(--fg); border: 1px solid rgba(255, 255, 255, .09);
        border-radius: 16px;
        background:
          radial-gradient(130% 70% at 50% -10%, rgba(251, 114, 153, .17), transparent 62%),
          rgba(25, 27, 32, .95);
        backdrop-filter: blur(18px) saturate(140%);
        box-shadow: 0 18px 48px rgba(0, 0, 0, .55);
        padding: 14px;
        font: 13px/1.5 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
      }
      .panel::-webkit-scrollbar { width: 6px; }
      .panel::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, .14); border-radius: 3px; }

      header { display: flex; align-items: center; gap: 6px; margin-bottom: 10px; }
      .badge {
        background: var(--accent); color: #fff; font-weight: 700; font-size: 11px;
        padding: 2px 7px; border-radius: 5px; letter-spacing: .5px;
      }
      .head-title { font-weight: 600; flex: 1; }
      .icon {
        border: 0; background: transparent; color: var(--muted); font-size: 15px;
        cursor: pointer; line-height: 1; padding: 3px 5px; border-radius: 6px;
      }
      .icon:hover { color: var(--fg); background: var(--chip); }

      .account {
        display: flex; align-items: center; gap: 8px; background: var(--chip);
        border: 1px solid var(--line); border-radius: 10px;
        padding: 8px 10px; margin-bottom: 10px;
      }
      .avatar {
        width: 28px; height: 28px; border-radius: 50%; flex: none;
        display: flex; align-items: center; justify-content: center;
        background: linear-gradient(135deg, #fb7299, #7b61ff);
        background-size: cover; background-position: center;
        color: #fff; font-weight: 700; font-size: 13px;
      }
      .account-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
      .account-name { display: flex; align-items: center; gap: 5px; min-width: 0; }
      .account-text {
        font-size: 12px; font-weight: 600; color: var(--fg);
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .uid {
        font: 10px/1.4 ui-monospace, SFMono-Regular, Consolas, "Courier New", monospace;
        color: var(--muted); letter-spacing: .2px;
      }
      .vip {
        flex: none; font-size: 9px; font-weight: 700; line-height: 1; padding: 2px 4px;
        border-radius: 4px; color: #402b00;
        background: linear-gradient(135deg, #ffe08a, #f0b53a);
      }
      .dot { width: 6px; height: 6px; border-radius: 50%; background: #6b7280; flex: none; }
      .dot.on { background: #34d399; box-shadow: 0 0 0 3px rgba(52, 211, 153, .16); }
      .mini {
        border: 1px solid var(--line); background: transparent; color: var(--fg);
        border-radius: 6px; font-size: 11px; padding: 4px 8px; cursor: pointer;
        white-space: nowrap;
      }
      .mini:hover { border-color: var(--accent); color: #ffc0d2; }

      .help {
        background: var(--chip); border: 1px solid var(--line); border-radius: 9px;
        padding: 8px 10px; margin-bottom: 10px; font-size: 11px; line-height: 1.55;
        color: var(--muted);
      }
      .help p { margin: 0 0 4px; }
      .help p:last-child { margin-bottom: 0; }
      .help b { color: var(--fg); font-weight: 600; }

      .video-title {
        font-size: 12px; color: var(--muted); margin-bottom: 8px;
        display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
        overflow: hidden;
      }
      .section-label { font-size: 11px; color: var(--muted); margin-bottom: 6px; }
      .login-hint { font-size: 11px; color: #ffb27a; margin-bottom: 6px; }

      /* 3 列 × 2 行，减少面板高度 */
      .qualities {
        display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 7px; margin-bottom: 10px;
      }
      .q {
        position: relative; display: flex; flex-direction: column; gap: 2px;
        min-width: 0; padding: 8px 8px 7px; border: 1px solid var(--line);
        border-radius: 9px; background: rgba(255, 255, 255, .03); cursor: pointer;
        user-select: none;
        transition: border-color .15s ease, box-shadow .15s ease, background .15s ease;
      }
      .q:hover { border-color: rgba(251, 114, 153, .5); }
      .q input { display: none; }
      .q.on {
        border-color: var(--accent); background: var(--accent-soft);
        box-shadow: 0 0 0 1px rgba(251, 114, 153, .5), 0 0 16px rgba(251, 114, 153, .3);
      }
      .q.on::after {
        content: "✓"; position: absolute; top: 3px; right: 5px;
        font-size: 10px; font-weight: 700; line-height: 1; color: var(--accent);
      }
      .q.off { opacity: .4; cursor: not-allowed; }
      .qmain {
        font-size: 12px; font-weight: 600; padding-right: 10px;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .qmeta {
        font-size: 9.5px; line-height: 1.35; color: var(--muted);
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }

      /* 试看提示：细边框 + 浅琥珀文字，不再用大色块抢主按钮 */
      .notice {
        display: none; align-items: flex-start; gap: 6px; margin-bottom: 10px;
        padding: 6px 8px; border: 1px solid rgba(240, 181, 58, .34);
        border-radius: 8px; background: rgba(240, 181, 58, .07);
        color: #f2c078; font-size: 11px; line-height: 1.45;
      }
      .notice.show { display: flex; }
      .notice::before {
        content: "!"; flex: none; width: 13px; height: 13px; margin-top: 1px;
        border: 1px solid rgba(240, 181, 58, .65); border-radius: 50%;
        color: var(--amber); font: 700 9px/13px ui-monospace, monospace;
        text-align: center;
      }

      .actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
      .actions button {
        display: inline-flex; align-items: center; justify-content: center; gap: 4px;
        height: 32px; padding: 0 6px; border: 1px solid var(--line); border-radius: 8px;
        background: rgba(255, 255, 255, .04); color: var(--fg);
        font-size: 11.5px; cursor: pointer; white-space: nowrap; overflow: hidden;
      }
      .actions button:hover { border-color: rgba(251, 114, 153, .6); color: #ffc0d2; }
      .actions button.primary {
        grid-column: 1 / -1; height: 38px; border: 0;
        background: linear-gradient(135deg, #e2507c, #cf3f6e); color: #fff;
        font-size: 13px; font-weight: 700;
        box-shadow: 0 8px 20px rgba(207, 63, 110, .38);
      }
      .actions button.primary:hover {
        background: linear-gradient(135deg, #ea5f89, #d94a78); color: #fff;
      }
      .actions button:disabled { opacity: .45; cursor: not-allowed; }
      .actions svg {
        width: 12px; height: 12px; flex: none; fill: none; stroke: currentColor;
        stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
      }

      .status {
        margin-top: 9px; min-height: 14px; font-size: 11px; color: #9aa1ad;
        word-break: break-all;
      }
      .status.error { color: #ff8a90; }
      .fallback { display: none; align-items: center; gap: 8px; flex-wrap: wrap;
                  margin-top: 8px; }
      .fallback.show { display: flex; }
      .fallback a { color: #ff9db5; font-size: 11.5px; text-decoration: underline;
                    cursor: pointer; }

      .qr {
        position: absolute; inset: 0; z-index: 3; border-radius: 16px;
        display: flex; flex-direction: column; align-items: center; justify-content: center;
        gap: 8px; padding: 16px; background: rgba(23, 25, 29, .98);
      }
      .qr-title { font-weight: 600; }
      .qr-img { width: 190px; height: 190px; image-rendering: pixelated;
                border: 1px solid var(--line); border-radius: 8px; background: #fff; }
      .qr-status { font-size: 12px; color: var(--muted); text-align: center; }
      .qr-actions { display: flex; gap: 8px; }
    </style>

    <div class="dock">
      <button class="dock-main" data-act="quick-direct" title="用当前页面视频直连播放（mpv）">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10-6.5z" fill="currentColor"/></svg>
        <span class="dock-label">打开 mpv 播放</span>
      </button>
      <button class="dock-more" data-act="toggle" title="清晰度 / 登录 / 设置">画质</button>
    </div>

    <div class="toast"></div>

    <section class="panel hidden">
      <header>
        <span class="badge">4K</span>
        <span class="head-title">Bili 4K 拉流</span>
        <button class="icon" data-act="help" title="直连与代理的区别">?</button>
        <button class="icon" data-act="settings" title="扩展设置">⚙</button>
        <button class="icon" data-act="close" title="收起">×</button>
      </header>

      <div class="account">
        <span class="avatar"><span class="avatar-text">?</span></span>
        <span class="account-main">
          <span class="account-name">
            <span class="dot"></span>
            <span class="account-text">检查登录状态…</span>
            <span class="vip hidden">大会员</span>
          </span>
          <span class="uid hidden"></span>
        </span>
        <button class="mini" data-act="login">扫码登录</button>
      </div>

      <div class="help hidden">
        <p><b>直连</b>：mpv 直接播 B 站 CDN 直链（视频 + 音频），不经过 NAS，带宽最省。</p>
        <p>「复制链接」「下载 MPD」给出的是后端代理地址，可交给其他播放器或工具使用。</p>
        <p>灰色档位表示服务端未下发，换相邻档位或稍后重试即可。</p>
      </div>

      <div class="video-title"></div>
      <div class="section-label">清晰度</div>
      <div class="login-hint hidden">未登录：4K / 1080P60 需要大会员账号</div>
      <div class="qualities"></div>
      <div class="notice"></div>

      <div class="actions">
        <button class="primary" data-act="direct">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10-6.5z" fill="currentColor" stroke="none"/></svg>
          直连播放（mpv）
        </button>
        <button data-act="copy" title="复制代理播放地址">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M6 15H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v1"/></svg>
          复制链接
        </button>
        <button data-act="download" title="下载分片 MPD">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v10"/><path d="M8 10.5l4 4 4-4"/><path d="M5 19h14"/></svg>
          下载 MPD
        </button>
        <button data-act="takeover" title="接管 B 站原播放器 video 元素直接播 4K，弹幕和控制条照常" style="grid-column:1 / -1">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9.5v5l4.5-2.5z" fill="currentColor" stroke="none"/></svg>
          原播放器播放（4K）
        </button>
        <button data-act="direct4k" title="实验：劫持 playurl 让原播放器直连 B 站 CDN 播 4K，开启后刷新页面生效" style="grid-column:1 / -1">
          原播放器直连4K（实验）：<span data-role="direct4k-state">关</span>
        </button>
        <button data-act="inline" title="在网页原播放器位置覆盖一层播放（不拉起 mpv）" style="grid-column:1 / -1">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9.5v5l4.5-2.5z" fill="currentColor" stroke="none"/></svg>
          网页内嵌播放（4K）
        </button>
        <button data-act="retest" title="跳过探测缓存，重新测速并拉起 mpv" style="grid-column:1 / -1">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
          重新测速并播放
        </button>
      </div>

      <div class="status"></div>
      <div class="fallback">
        <a data-role="launch-link" href="#">播放器没启动？点这里手动打开</a>
        <button class="mini" data-act="copy-launch">复制 pili:// 链接</button>
      </div>

      <div class="qr hidden">
        <div class="qr-title">B 站 App 扫码登录</div>
        <img class="qr-img" alt="登录二维码">
        <div class="qr-status">等待扫码…</div>
        <div class="qr-actions">
          <button class="mini" data-act="qr-refresh">刷新二维码</button>
          <button class="mini" data-act="qr-cancel">取消</button>
        </div>
      </div>
    </section>
  `;

  const ui = {
    dock: shadow.querySelector(".dock"),
    panel: shadow.querySelector(".panel"),
    toast: shadow.querySelector(".toast"),
    dockMain: shadow.querySelector(".dock-main"),
    dockLabel: shadow.querySelector(".dock-label"),
    dockMore: shadow.querySelector(".dock-more"),
    dot: shadow.querySelector(".dot"),
    avatar: shadow.querySelector(".avatar"),
    avatarText: shadow.querySelector(".avatar-text"),
    accountText: shadow.querySelector(".account-text"),
    uid: shadow.querySelector(".uid"),
    vip: shadow.querySelector(".vip"),
    help: shadow.querySelector(".help"),
    loginHint: shadow.querySelector(".login-hint"),
    loginBtn: shadow.querySelector('[data-act="login"]'),
    videoTitle: shadow.querySelector(".video-title"),
    qualities: shadow.querySelector(".qualities"),
    notice: shadow.querySelector(".notice"),
    directBtn: shadow.querySelector('[data-act="direct"]'),
    status: shadow.querySelector(".status"),
    fallback: shadow.querySelector(".fallback"),
    launchLink: shadow.querySelector('[data-role="launch-link"]'),
    qr: shadow.querySelector(".qr"),
    qrImg: shadow.querySelector(".qr-img"),
    qrStatus: shadow.querySelector(".qr-status")
  };

  (document.documentElement || document.body).appendChild(host);

  // ------------------------------------------------------- 拖拽定位 & 全屏隐藏

  const DEFAULT_RIGHT = 24;
  const DEFAULT_BOTTOM = 24;
  let suppressClickUntil = 0;

  function clampPos(right, bottom) {
    const margin = 8;
    const w = ui.dock ? ui.dock.offsetWidth || 180 : 180;
    const h = ui.dock ? ui.dock.offsetHeight || 40 : 40;
    const maxRight = Math.max(margin, window.innerWidth - w - margin);
    const maxBottom = Math.max(margin, window.innerHeight - h - margin);
    return {
      right: Math.round(Math.min(maxRight, Math.max(margin, right))),
      bottom: Math.round(Math.min(maxBottom, Math.max(margin, bottom)))
    };
  }

  function applyDockPosition() {
    if (!ui.dock) {
      return;
    }
    const raw = state.dockPos;
    const pos =
      raw && Number.isFinite(raw.right) && Number.isFinite(raw.bottom)
        ? clampPos(raw.right, raw.bottom)
        : clampPos(DEFAULT_RIGHT, DEFAULT_BOTTOM);
    ui.dock.style.right = pos.right + "px";
    ui.dock.style.bottom = pos.bottom + "px";
    if (ui.toast) {
      ui.toast.style.right = pos.right + "px";
      ui.toast.style.bottom = Math.min(window.innerHeight - 80, pos.bottom + 54) + "px";
    }
    if (ui.panel) {
      const panelRight = Math.min(Math.max(8, pos.right), Math.max(8, window.innerWidth - 368));
      const panelBottom = Math.min(Math.max(8, pos.bottom + 54), Math.max(8, window.innerHeight - 160));
      ui.panel.style.right = panelRight + "px";
      ui.panel.style.bottom = panelBottom + "px";
    }
  }

  function initDockDrag() {
    if (!ui.dock) {
      return;
    }
    let dragging = false;
    let moved = false;
    let activePointerId = null;
    let startX = 0;
    let startY = 0;
    let origRight = DEFAULT_RIGHT;
    let origBottom = DEFAULT_BOTTOM;

    ui.dock.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) {
        return;
      }
      dragging = true;
      moved = false;
      activePointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      origRight = parseFloat(ui.dock.style.right) || DEFAULT_RIGHT;
      origBottom = parseFloat(ui.dock.style.bottom) || DEFAULT_BOTTOM;
      // 注意：不要在 pointerdown 就调用 setPointerCapture，否则会把后续 click 的 target
      // 重定向到 .dock，导致子按钮（打开 mpv / 画质档位）点不开
    });

    ui.dock.addEventListener("pointermove", (event) => {
      if (!dragging) {
        return;
      }
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 6) {
        return;
      }
      if (!moved) {
        moved = true;
        ui.dock.classList.add("dragging");
        try {
          ui.dock.setPointerCapture(activePointerId);
        } catch (err) {
          // 忽略
        }
      }
      const pos = clampPos(origRight - dx, origBottom - dy);
      state.dockPos = pos;
      applyDockPosition();
    });

    const endDrag = () => {
      if (!dragging) {
        return;
      }
      dragging = false;
      activePointerId = null;
      ui.dock.classList.remove("dragging");
      if (moved) {
        suppressClickUntil = Date.now() + 280;
        try {
          chrome.storage.sync.set({ dockPos: state.dockPos });
        } catch (err) {
          // 忽略
        }
      }
    };

    ui.dock.addEventListener("pointerup", endDrag);
    ui.dock.addEventListener("pointercancel", endDrag);
    window.addEventListener("resize", applyDockPosition);
  }

  function syncFullscreenVisibility() {
    if (!state.target) {
      host.style.display = "none";
      return;
    }
    const isFs = Boolean(
      document.fullscreenElement ||
        document.webkitFullscreenElement
    );
    host.style.display = isFs ? "none" : "";
  }

  initDockDrag();
  applyDockPosition();
  document.addEventListener("fullscreenchange", syncFullscreenVisibility);
  document.addEventListener("webkitfullscreenchange", syncFullscreenVisibility);

  // ------------------------------------------------------------------ render

  let toastTimer = null;

  function flash(text, isError) {
    if (!text) {
      return;
    }
    ui.toast.textContent = text;
    ui.toast.classList.toggle("error", Boolean(isError));
    ui.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(
      () => ui.toast.classList.remove("show"),
      isError ? 9000 : 5000
    );
  }

  function setStatus(text, isError) {
    ui.status.textContent = text || "";
    ui.status.classList.toggle("error", Boolean(isError));
    // 面板收起时用浮层反馈，保证「打开 mpv 播放」这一步也有结果可看
    if (text && ui.panel.classList.contains("hidden")) {
      flash(text, isError);
    }
  }

  function loggedIn() {
    return Boolean(state.account && state.account.logged_in);
  }

  function qualityText(item) {
    const parts = [];
    if (item.width && item.height) {
      parts.push(`${item.width}x${item.height}`);
    }
    if (item.need_vip) {
      parts.push("大会员");
    }
    // 已登录时不再逐卡重复「需登录」，改由顶部账号栏统一表达
    if (item.need_login && !loggedIn()) {
      parts.push("需登录");
    }
    if (!item.available) {
      parts.push("未下发");
    }
    return parts.join(" · ") || item.format || "";
  }

  function renderQualities() {
    ui.qualities.textContent = "";
    const items = (state.data && state.data.qualities) || [];
    const selected = state.qn;

    items.forEach((item) => {
      const label = document.createElement("label");
      label.className = "q" + (item.available ? "" : " off") + (item.qn === selected ? " on" : "");

      const input = document.createElement("input");
      input.type = "radio";
      input.name = "b4k-qn";
      input.value = String(item.qn);
      input.checked = item.qn === selected;
      input.disabled = !item.available;

      const main = document.createElement("span");
      main.className = "qmain";
      main.textContent = item.label || `qn${item.qn}`;

      const metaText = qualityText(item);
      const meta = document.createElement("span");
      meta.className = "qmeta";
      meta.textContent = metaText;

      // 3 列布局会截断文字，悬停时给出完整信息
      label.title = [item.label || `qn${item.qn}`, metaText].filter(Boolean).join(" · ");

      label.append(input, main, meta);
      ui.qualities.appendChild(label);
    });
  }

  function anyAvailable() {
    return Boolean(state.data && (state.data.qualities || []).some((item) => item.available));
  }

  // 当前视频下发了视频流的最高档；不依赖后端排序，按 qn 取最大值
  function bestQuality() {
    let best = null;
    ((state.data && state.data.qualities) || []).forEach((item) => {
      if (!item.available) {
        return;
      }
      if (!best || Number(item.qn) > Number(best.qn)) {
        best = item;
      }
    });
    return best;
  }

  function dockQualityLabel(item) {
    if (!item) {
      return "";
    }
    return String(item.label || item.display_desc || `qn${item.qn}`);
  }

  // 收起态胶囊上的画质与 quick-direct 实际请求的 qn 同源，避免「显示 1080P60 却请求 4K」
  function renderDockQuality() {
    const best = bestQuality();
    ui.dockMore.textContent = best ? dockQualityLabel(best) : "画质";
    ui.dockMore.title = best
      ? `当前最高可用：${dockQualityLabel(best)}；点击展开清晰度 / 登录 / 设置`
      : "清晰度 / 登录 / 设置";
  }

  // 收起态胶囊与展开态主按钮共用 state.busy 这一把锁：
  // 请求期间两者都禁用并显示「请求中…」，避免用户以为没生效又去点
  function renderBusyChrome() {
    const busy = state.busy;
    ui.dockMain.disabled = busy;
    ui.dockMain.classList.toggle("busy", busy);
    ui.dockLabel.textContent = busy ? "请求中…" : "打开 mpv 播放";
    ui.directBtn.disabled = busy || !anyAvailable();
    ui.directBtn.textContent = busy ? "正在获取播放地址…" : "▶ 直连播放（mpv）";
  }

  function setBusy(value) {
    state.busy = value;
    renderBusyChrome();
    if (state.data) {
      renderAll();
    }
  }

  function renderAll() {
    if (!state.data) {
      return;
    }
    const video = state.data.video || {};
    const part = state.page > 1 && video.page_title ? ` · P${state.page} ${video.page_title}` : "";
    ui.videoTitle.textContent = (video.title || "未知视频") + part;

    renderQualities();
    renderDockQuality();
    // 未登录时统一提示一次，登录后各卡片不再重复「需登录」
    ui.loginHint.classList.toggle("hidden", loggedIn());
    const notice = state.data.notice || "";
    ui.notice.textContent = notice;
    ui.notice.classList.toggle("show", Boolean(notice));

    renderBusyChrome();
  }

  // ----------------------------------------------------------------- actions

  async function refreshAccount() {
    try {
      const account = await api("/api/auth/status");
      state.account = account;
      const logged = Boolean(account.logged_in);
      ui.dot.classList.toggle("on", logged);
      ui.accountText.textContent = logged
        ? account.uname || "已登录"
        : "未登录（4K 需要大会员账号）";
      ui.uid.textContent = logged && account.mid ? `UID ${account.mid}` : "";
      ui.uid.classList.toggle("hidden", !(logged && account.mid));
      const vip = Boolean(account.vip || account.vip_status || account.is_vip);
      ui.vip.classList.toggle("hidden", !(logged && vip));

      // /api/auth/status 目前不返回头像地址：有 face 用图，否则用首字母占位
      if (logged && account.face) {
        ui.avatar.style.backgroundImage = `url("${account.face}")`;
        ui.avatarText.style.display = "none";
      } else {
        ui.avatar.style.backgroundImage = "";
        ui.avatarText.style.display = "";
        ui.avatarText.textContent = logged
          ? (String(account.uname || "B").trim().charAt(0) || "B").toUpperCase()
          : "?";
      }

      ui.loginBtn.textContent = logged ? "退出" : "扫码登录";
      ui.loginBtn.dataset.act = logged ? "logout" : "login";
      ui.loginHint.classList.toggle("hidden", logged);
      // 登录态影响「需登录」标注，刷新一次卡片
      renderQualities();
    } catch (err) {
      state.account = null;
      ui.accountText.textContent = "后端未连接，请打开扩展设置";
      ui.dot.classList.remove("on");
      ui.uid.classList.add("hidden");
      ui.vip.classList.add("hidden");
      ui.avatar.style.backgroundImage = "";
      ui.avatarText.style.display = "";
      ui.avatarText.textContent = "?";
      ui.loginBtn.textContent = "扫码登录";
      ui.loginBtn.dataset.act = "login";
      ui.loginHint.classList.add("hidden");
    }
  }

  // 进入视频页时静默预取一次档位：不弹面板、不拉播放器、失败不刷红色提示。
  // 面板展开时直接复用这次结果；silent 失败只补一次，之后由展开或点按重试。
  async function loadVideo(options) {
    const opts = options || {};
    const force = Boolean(opts.force);
    const silent = Boolean(opts.silent) && !force;
    if (!state.target) {
      return null;
    }
    if (!force && state.data) {
      // 已有档位数据，面板展开/重复调用都不再打接口
      renderAll();
      return state.data;
    }
    if (!force && state.loading) {
      // 预取或展开触发的请求还在路上，复用同一个结果
      return null;
    }
    const token = ++state.loadSeq;
    state.loading = true;
    if (!silent) {
      setStatus("正在向服务端取流…");
    }
    try {
      const data = await api("/api/play/resolve", {
        method: "POST",
        body: {
          ...state.target,
          page: state.page,
          qn: state.defaultQn || 120,
          codec: state.codecPref || "avc"
        }
      });
      if (token !== state.loadSeq) {
        // 期间切换了视频 / 分 P，丢弃上一个视频的过期响应
        return null;
      }
      state.data = data;
      state.qn = data.selected ? data.selected.qn : null;
      state.retried = false;
      renderAll();
      if (!silent) {
        setStatus("");
      }
      return data;
    } catch (err) {
      if (token !== state.loadSeq) {
        return null;
      }
      state.data = null;
      renderQualities();
      renderDockQuality();
      if (silent) {
        scheduleSilentRetry();
      } else {
        setStatus(err.message, true);
      }
      return null;
    } finally {
      if (token === state.loadSeq) {
        state.loading = false;
      }
    }
  }

  // 静默预取失败（含 15 秒超时）后只补一次，避免后端持续不可用时反复请求
  function scheduleSilentRetry() {
    if (state.retried) {
      return;
    }
    state.retried = true;
    clearTimeout(state.retryTimer);
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      if (!state.data && !state.loading && state.target) {
        loadVideo({ silent: true });
      }
    }, 8000);
  }

  async function resolveSelected() {
    const qn =
      state.qn ||
      (state.data && state.data.selected && state.data.selected.qn) ||
      state.defaultQn ||
      120;
    const data = await api("/api/play/resolve", {
      method: "POST",
      body: {
        ...state.target,
        page: state.page,
        qn,
        codec: state.codecPref || "avc"
      }
    });
    state.data = data;
    if (data.selected) {
      state.qn = data.selected.qn;
    }
    renderAll();
    return data;
  }

  // 拉起外部播放器前先暂停页面里的视频：只暂停、不关闭，用户回来自己点继续。
  // B 站部分播放器把 <video> 包在 bwp-video 等自定义元素的 shadow root 里，
  // 页面也可能同时存在多个 video，因此统一收集去重后再暂停。
  function collectVideos(root, videos, seenRoots) {
    if (!root || seenRoots.has(root) || !root.querySelectorAll) {
      return;
    }
    seenRoots.add(root);
    root.querySelectorAll("video").forEach((video) => videos.add(video));
    root.querySelectorAll("bwp-video").forEach((player) => {
      if (player.shadowRoot) {
        collectVideos(player.shadowRoot, videos, seenRoots);
      }
    });
    root.querySelectorAll("iframe").forEach((frame) => {
      try {
        const doc = frame.contentDocument;
        if (doc) {
          collectVideos(doc, videos, seenRoots);
        }
      } catch (err) {
        // 跨域 iframe 无法访问，忽略
      }
    });
  }

  function pausePageVideos() {
    const videos = new Set();
    collectVideos(document, videos, new Set());
    let paused = 0;
    let currentTime = 0;
    videos.forEach((video) => {
      const t = Number(video.currentTime);
      if (Number.isFinite(t) && t > currentTime) {
        currentTime = t;
      }
      if (!video.paused) {
        try {
          video.pause();
          paused += 1;
        } catch (err) {
          // 个别播放器覆盖了 pause，失败不影响拉起外部播放器
        }
      }
    });
    return { total: videos.size, paused, currentTime };
  }

  function formatSec(sec) {
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function pauseHint(paused, startSec) {
    const parts = [];
    if (paused) {
      parts.push(`已暂停页面视频 ${paused} 个`);
    }
    if (startSec > 0) {
      parts.push(`从 ${formatSec(startSec)} 续播`);
    }
    return parts.length ? `（${parts.join(" · ")}）` : "";
  }

  function launchProtocol(url) {
    const frame = document.createElement("iframe");
    frame.style.cssText = "display:none;width:0;height:0;border:0";
    frame.src = url;
    (document.documentElement || document.body).appendChild(frame);
    setTimeout(() => frame.remove(), 5000);
  }

  // 浏览器可能静默拦截 iframe 里的 pili:// 跳转（无弹窗、无报错），
  // 因此每次都给出可点击的真实链接 + 可复制的 URI，让失败可见、可自查。
  function armFallback(url, hint) {
    state.launchUrl = url;
    ui.launchLink.href = url;
    ui.fallback.classList.add("show");
    setStatus(hint);
  }

  function clearFallback() {
    state.launchUrl = "";
    ui.fallback.classList.remove("show");
    ui.launchLink.removeAttribute("href");
  }

  // Windows ShellExecute 传递 pili:// 的整串上限约 2048 字符，留出余量
  const MAX_PROTOCOL_URL = 1900;

  // 标题取自后端 resolve/direct 的 video.title，分 P 追加 page_title
  function mediaTitle(video, page) {
    if (!video) {
      return "";
    }
    const base = String(video.title || "").trim();
    if (!base) {
      return "";
    }
    if (page > 1) {
      const part = String(video.page_title || "").trim();
      if (part) {
        return `${base} - P${page} ${part}`;
      }
    }
    return base;
  }

  // 把标题/续播进度插到 launch/api 参数之前（启动器按参数解析），超长时按字符截断标题
  function withLaunchParams(launchUrl, title, startSec) {
    const text = String(title || "").trim();
    const launchMarker = "?mode=mpv&launch=";
    const apiMarker = "?mode=mpv&api=";
    const marker = launchUrl && launchUrl.indexOf(launchMarker) >= 0 ? launchMarker : apiMarker;
    const param = marker === launchMarker ? "launch" : "api";
    const idx = launchUrl ? launchUrl.indexOf(marker) : -1;
    if (idx < 0) {
      return launchUrl;
    }
    const startPart =
      Number.isFinite(startSec) && startSec >= 1
        ? "&start=" + encodeURIComponent(startSec.toFixed(1))
        : "";
    const suffix = startPart + "&" + param + "=" + launchUrl.slice(idx + marker.length);
    if (!text) {
      return launchUrl.slice(0, idx) + "?mode=mpv" + suffix;
    }
    const prefix = launchUrl.slice(0, idx) + "?mode=mpv&title=";
    const budget = MAX_PROTOCOL_URL - prefix.length - suffix.length;
    if (budget <= 0) {
      return launchUrl.slice(0, idx) + "?mode=mpv" + suffix;
    }
    let encoded = encodeURIComponent(text);
    if (encoded.length > budget) {
      const chars = Array.from(text);
      while (chars.length && encodeURIComponent(chars.join("") + "…").length > budget) {
        chars.pop();
      }
      encoded = chars.length ? encodeURIComponent(chars.join("") + "…") : "";
    }
    return encoded ? prefix + encoded + suffix : launchUrl.slice(0, idx) + "?mode=mpv" + suffix;
  }

  async function doDirect(preferBest, forceRetest) {
    if (state.busy) {
      return;
    }
    const clickStarted = performance.now();
    setBusy(true);
    clearFallback();
    setStatus(forceRetest ? "正在重新测速并获取直链…" : "正在获取 CDN 直链…");
    try {
      const best = preferBest ? bestQuality() : null;
      const qn =
        (best && best.qn) ||
        state.qn ||
        (state.data && state.data.selected && state.data.selected.qn) ||
        state.defaultQn ||
        120;
      const params = new URLSearchParams({
        page: String(state.page),
        qn: String(qn),
        codec: state.codecPref || "avc"
      });
      if (forceRetest) {
        params.set("retest", "1");
      }
      if (state.target.bvid) {
        params.set("bvid", state.target.bvid);
      }
      if (state.target.aid) {
        params.set("aid", String(state.target.aid));
      }
      const data = await api("/api/play/direct?" + params.toString());
      if (!data.selected || !data.selected.available) {
        setStatus(data.notice || "该清晰度未下发视频流", true);
        return;
      }
      if (!data.direct || data.direct.ok === false || !data.launch_url) {
        setStatus(data.notice || "该档位的 CDN 节点不可用，请换档位或改用代理模式", true);
        return;
      }
      // 先暂停页面里正在播放的视频，并读取当前播放进度用于续播
      const pauseInfo = pausePageVideos();
      const startSec = state.resumeProgress && pauseInfo.currentTime >= 1 ? pauseInfo.currentTime : 0;
      const launchUrl = withLaunchParams(
        data.launch_url,
        mediaTitle(data.video || (state.data && state.data.video), state.page),
        startSec
      );
      logLaunch({
        player: "mpv",
        qn,
        api_ms: state.lastApi ? state.lastApi.ms : null,
        launch_ms: Math.round(performance.now() - clickStarted),
        timings: data.timings || (state.lastApi && state.lastApi.timings) || null
      });
      launchProtocol(launchUrl);
      armFallback(
        launchUrl,
        "✓ 已请求 mpv 播放；没反应就展开面板手动打开" +
          pauseHint(pauseInfo.paused, startSec) +
          timingSuffix(data.timings)
      );
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      setBusy(false);
    }
  }


  // ------------------------------------------------------- 网页内嵌播放 (V8)
  // 用 dash.js + MSE 在原播放器区域覆盖播放后端代理的 DASH 流，不拉起 mpv。
  let inlinePlayer = null;
  let inlineWrap = null;

  function stopInline() {
    if (inlinePlayer) {
      try { inlinePlayer.reset(); } catch (err) {}
      inlinePlayer = null;
    }
    if (inlineWrap) {
      inlineWrap.remove();
      inlineWrap = null;
    }
  }

  function findPlayerAnchor() {
    const selectors = [
      "#bilibili-player", ".bpx-player-container", "#playerWrap",
      ".player-wrap", ".bilibili-player", "video"
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.getBoundingClientRect().width > 200) {
        return el;
      }
    }
    return null;
  }

  async function doInline() {
    if (state.busy) {
      return;
    }
    setBusy(true);
    setStatus("正在获取播放清单…");
    try {
      const data = await resolveSelected();
      if (!data.selected || !data.selected.available) {
        setStatus(data.notice || "该清晰度未下发视频流", true);
        return;
      }
      const mpdUrl = data.potplayer_url || data.mpd_url;
      const anchor = findPlayerAnchor();
      if (!anchor) {
        setStatus("没找到页面播放器区域", true);
        return;
      }
      const pauseInfo = pausePageVideos();
      stopInline();
      const rect = anchor.getBoundingClientRect();
      inlineWrap = document.createElement("div");
      inlineWrap.id = "bili4k-inline-wrap";
      inlineWrap.style.cssText =
        "position:absolute;z-index:2147483001;background:#000;" +
        "left:" + (rect.left + window.scrollX) + "px;" +
        "top:" + (rect.top + window.scrollY) + "px;" +
        "width:" + rect.width + "px;height:" + rect.height + "px;";
      // 用扩展页 iframe 播放：https 页面直连 http 后端会被 Chrome 的
      // Private Network Access / 混合内容拦截，扩展页有 host_permissions 可绕过。
      const frame = document.createElement("iframe");
      const startSec = state.resumeProgress ? pauseInfo.currentTime : 0;
      frame.src = chrome.runtime.getURL("player.html") +
        "?mpd=" + encodeURIComponent(mpdUrl) + "&t=" + startSec;
      frame.style.cssText = "width:100%;height:100%;border:0;background:#000;";
      frame.allow = "autoplay; fullscreen";
      const closeBtn = document.createElement("button");
      closeBtn.textContent = "✕ 关闭4K";
      closeBtn.style.cssText =
        "position:absolute;top:8px;right:8px;z-index:2;background:rgba(0,0,0,.6);" +
        "color:#fff;border:1px solid #888;border-radius:6px;padding:4px 10px;cursor:pointer;";
      closeBtn.addEventListener("click", stopInline);
      inlineWrap.appendChild(frame);
      inlineWrap.appendChild(closeBtn);
      document.body.appendChild(inlineWrap);
      inlineWrap.scrollIntoView({ block: "center" });
      setStatus("✓ 网页内嵌播放中（qn=" + data.selected.qn + "）");
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  // ------------------------------------------------- 原播放器接管播放 (V9)
  // 注入主世界脚本 inject.js，用 MSE 把后端 4K 流喂给 B 站原 <video>，
  // 弹幕/控制条/全屏都是原播放器的。分片由 content 代 fetch 后传回，
  // 绕开 https 页面直连 http 后端的 Private Network Access 拦截。
  let takeoverOn = false;
  let injectReady = false;
  let lastHeartbeat = null;

  function postToInject(msg, transfer) {
    window.postMessage(Object.assign({ source: "bili4k-content" }, msg),
      location.origin, transfer || []);
  }

  // V9.4: 隐藏扩展页面 iframe 作分片拉取代理（直连后端，无 Base64）
  let proxyFrame = null, proxyReady = null, proxySeq = 0;
  const proxyPending = new Map();
  function ensureProxy() {
    if (proxyReady) return proxyReady;
    proxyReady = new Promise((resolve) => {
      proxyFrame = document.createElement("iframe");
      proxyFrame.style.cssText = "display:none;width:0;height:0;border:0";
      proxyFrame.src = chrome.runtime.getURL("fetch-proxy.html");
      const onReady = (ev) => {
        if (ev.data && ev.data.source === "bili4k-proxy" &&
            ev.data.type === "proxy-ready") {
          window.removeEventListener("message", onReady);
          resolve();
        }
      };
      window.addEventListener("message", onReady);
      (document.body || document.documentElement).appendChild(proxyFrame);
      setTimeout(resolve, 2000);
    });
    return proxyReady;
  }
  window.addEventListener("message", (ev) => {
    const d = ev.data;
    if (!d || d.source !== "bili4k-proxy" || d.type !== "proxy-result") return;
    const p = proxyPending.get(d.id);
    if (!p) return;
    proxyPending.delete(d.id);
    if (d.ok) p.resolve(d.buf); else p.reject(new Error(d.error || "proxy fetch failed"));
  });
  let segPort = null, segSeq = 0, lastDiag = null;
  const segPending = new Map();
  function portFetch(url) {
    if (!segPort) {
      segPort = chrome.runtime.connect({ name: "bili4k-seg" });
      segPort.onMessage.addListener((m) => {
       try {
        const p = segPending.get(m.id);
        if (!p) return;
        if (m.type === "chunk") {
          // V9.9: 原生 Base64 解码，逐字节 charCodeAt 是吞吐瓶颈
          const bytes = Uint8Array.fromBase64
            ? Uint8Array.fromBase64(m.b64)
            : (() => { const bin = atob(m.b64); const b = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i); return b; })();
          p.chunks.push(bytes); p.total += bytes.length;
        } else if (m.type === "done") {
          segPending.delete(m.id);
          const out = new Uint8Array(p.total);
          let off = 0;
          for (const c of p.chunks) { out.set(c, off); off += c.length; }
          p.resolve(out.buffer);
        } else if (m.type === "error") {
          segPending.delete(m.id);
          lastDiag = { text: "SW拉取失败: " + (m.error || "?"), at: Date.now() };
          setStatus("诊断: " + lastDiag.text, true);
          p.reject(new Error(m.error || "SW fetch failed"));
        }
       } catch (e) {
        const p = segPending.get(m.id);
        if (p) { segPending.delete(m.id); p.reject(e); }
       }
      });
      segPort.onDisconnect.addListener(() => {
        segPort = null;
        for (const p of segPending.values()) p.reject(new Error("SW port disconnected"));
        segPending.clear();
      });
    }
    return new Promise((resolve, reject) => {
      const id = ++segSeq;
      segPending.set(id, { resolve, reject, chunks: [], total: 0 });
      segPort.postMessage({ id, url });
      setTimeout(() => {
        if (segPending.delete(id)) {
          try { segPort && segPort.postMessage({ type: "cancel", id }); } catch (e) {}
          reject(new Error("SW port fetch timeout"));
        }
      }, 60000);
    });
  }
  async function proxyFetch(url) {
    await ensureProxy();
    return new Promise((resolve, reject) => {
      const id = ++proxySeq;
      proxyPending.set(id, { resolve, reject });
      proxyFrame.contentWindow.postMessage(
        { source: "bili4k-content", type: "proxy-fetch", id, url }, "*");
      setTimeout(() => {
        if (proxyPending.delete(id)) reject(new Error("proxy fetch timeout"));
      }, 30000);
    });
  }

  window.addEventListener("message", async (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.source !== "bili4k-inject") return;
    if (d.type === "ready") {
      injectReady = true;
    } else if (d.type === "fetch") {
      try {
        // V9.2: 内容脚本凭 host_permissions 直连后端拉分片，
        // ArrayBuffer 直接转移，去掉后台中转 + Base64 的吞吐损耗。
        let buf = null;
        // V9.8: 只有 https 或本机地址能走 proxy iframe 直传；
        // 飞牛等非本机 http 会被 Mixed Content 拦，直接走 SW Port 分块。
        const u = new URL(d.url);
        const canDirect = u.protocol === "https:" ||
          ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
        if (canDirect) {
          try { buf = await proxyFetch(d.url); }
          catch (e) { console.warn("[bili4k] proxyFetch failed, SW port:", e); }
        }
        if (!buf) buf = await portFetch(d.url);
        postToInject({ type: "fetch-result", id: d.id, ok: true, buf }, [buf]);
      } catch (err) {
        postToInject({ type: "fetch-result", id: d.id, ok: false, error: err.message });
      }
    } else if (d.type === "heartbeat") {
      // V9.2 真判定：解码尺寸达标 + 播放头在推进，才报 ✓
      const advancing = lastHeartbeat &&
        d.currentTime > lastHeartbeat.currentTime + 0.5;
      lastHeartbeat = d;
      if (!takeoverOn) return;
      if (lastDiag && Date.now() - lastDiag.at < 10000) return; // 诊断不被心跳覆盖
      if (d.width >= 3840 && advancing && !d.paused) {
        setStatus("✓ 原播放器 4K 播放中（" + d.width + "x" + d.height +
          "，缓冲 " + Math.round(d.ahead) + "s）");
      } else if (d.paused && d.ahead < 15) {
        setStatus("预缓冲中…已缓冲 " + Math.round(d.ahead) + "s / 15s");
      } else {
        setStatus("接管中但未确认播放（解码 " + d.width + "x" + d.height +
          "，缓冲 " + Math.round(d.ahead) + "s）", true);
      }
    } else if (d.type === "diag") {
      lastDiag = { text: d.message, at: Date.now() };
      setStatus("诊断: " + d.message, true);
    } else if (d.type === "meta") {
      // 仅记录，不再凭 loadedmetadata 报成功（V9.2）
    } else if (d.type === "error") {
      takeoverOn = false;
      setStatus("接管失败：" + d.message, true);
    } else if (d.type === "stopped") {
      takeoverOn = false;
    }
  });

  function ensureInjected() {
    if (injectReady) return Promise.resolve();
    return new Promise((resolve) => {
      const s = document.createElement("script");
      s.src = chrome.runtime.getURL("inject.js");
      s.onload = () => { s.remove(); resolve(); };
      s.onerror = () => resolve();
      (document.head || document.documentElement).appendChild(s);
      setTimeout(resolve, 1500);
    });
  }

  async function doTakeover() {
    if (state.busy) return;
    if (takeoverOn) {
      postToInject({ type: "stop" });
      takeoverOn = false;
      setStatus("已停止接管，刷新页面恢复原播放器");
      return;
    }
    setBusy(true);
    setStatus("正在获取播放清单…");
    try {
      const data = await resolveSelected();
      if (!data.selected || !data.selected.available) {
        setStatus(data.notice || "该清晰度未下发视频流", true);
        return;
      }
      const mpdUrl = data.potplayer_url || data.mpd_url;
      const resp = await send({ type: "fetchBinary", url: mpdUrl, asText: true });
      if (!resp.ok) throw new Error("MPD 获取失败：" + (resp.error || ""));
      const mpdText = resp.text;
      const pauseInfo = pausePageVideos();
      await ensureInjected();
      stopInline();
      postToInject({
        type: "start",
        mpdText,
        startSec: state.resumeProgress ? pauseInfo.currentTime : 0,
      });
      takeoverOn = true;
      lastHeartbeat = null;
      setStatus("已发起接管（qn=" + data.selected.qn + "），预缓冲中…再点一次停止");
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  async function doCopy() {
    if (state.busy) {
      return;
    }
    setBusy(true);
    setStatus("正在获取播放地址…");
    try {
      const data = await resolveSelected();
      if (!data.selected || !data.selected.available) {
        setStatus(data.notice || "该清晰度未下发视频流", true);
        return;
      }
      const ok = await copyText(data.potplayer_url || data.mpd_url);
      setStatus(ok ? "✓ 播放地址已复制" : data.mpd_url, !ok);
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  async function doDownload() {
    if (state.busy) {
      return;
    }
    setBusy(true);
    setStatus("正在获取播放清单…");
    try {
      const data = await resolveSelected();
      if (!data.selected || !data.selected.available) {
        setStatus(data.notice || "该清晰度未下发视频流", true);
        return;
      }
      const name = `bili-${data.video.bvid || data.video.aid}-qn${data.selected.qn}.mpd`;
      const resp = await send({ type: "download", url: data.potplayer_url || data.mpd_url, filename: name });
      if (!resp.ok) {
        throw new Error(resp.error || "下载失败");
      }
      setStatus("✓ 已开始下载 .mpd");
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  // ---------------------------------------------------------------- QR login

  function stopPolling() {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }

  function hideQr() {
    state.qrSession = null;
    stopPolling();
    ui.qr.classList.add("hidden");
  }

  async function startQr() {
    stopPolling();
    ui.qr.classList.remove("hidden");
    ui.qrImg.removeAttribute("src");
    ui.qrStatus.textContent = "正在申请二维码…";
    try {
      const data = await api("/api/auth/qr", { method: "POST" });
      state.qrSession = data.session_id;
      ui.qrImg.src = data.qr_image;
      ui.qrStatus.textContent = "请用 B 站 App 扫码并在手机上确认";
      pollQr();
    } catch (err) {
      ui.qrStatus.textContent = err.message;
    }
  }

  function pollQr() {
    stopPolling();
    if (!state.qrSession) {
      return;
    }
    state.pollTimer = setTimeout(async () => {
      if (!state.qrSession) {
        return;
      }
      try {
        const result = await api("/api/auth/qr/" + state.qrSession);
        ui.qrStatus.textContent = result.message || result.status;
        if (result.status === "confirmed") {
          hideQr();
          await refreshAccount();
          await loadVideo({ force: true });
          return;
        }
        if (result.status === "expired" || result.status === "error") {
          state.qrSession = null;
          stopPolling();
          ui.qrStatus.textContent = (result.message || "二维码已失效") + "，请刷新";
          return;
        }
      } catch (err) {
        ui.qrStatus.textContent = err.message;
      }
      pollQr();
    }, 2000);
  }

  async function doLogout() {
    try {
      await api("/api/auth/logout", { method: "POST" });
      await refreshAccount();
      await loadVideo({ force: true });
      setStatus("已清除服务端凭证。");
    } catch (err) {
      setStatus(err.message, true);
    }
  }

  // --------------------------------------------------------------- lifecycle

  function togglePanel(show) {
    const visible = typeof show === "boolean" ? show : ui.panel.classList.contains("hidden");
    ui.panel.classList.toggle("hidden", !visible);
    if (visible) {
      // 面板里能看到完整状态，撤掉收起态的浮层反馈
      ui.toast.classList.remove("show");
      refreshAccount();
      loadVideo();
    } else {
      hideQr();
    }
  }

  shadow.addEventListener("click", (event) => {
    if (Date.now() < suppressClickUntil) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const el = event.target.closest("[data-act]");
    if (!el) {
      return;
    }
    const act = el.dataset.act;
    if (act === "toggle") {
      togglePanel();
    } else if (act === "close") {
      togglePanel(false);
    } else if (act === "settings") {
      send({ type: "openOptions" });
    } else if (act === "help") {
      ui.help.classList.toggle("hidden");
    } else if (act === "quick-direct") {
      // 收起态直接播放：无需先展开面板，按胶囊上显示的最高可用档请求
      doDirect(true);
    } else if (act === "login") {
      startQr();
    } else if (act === "logout") {
      doLogout();
    } else if (act === "direct") {
      doDirect();
    } else if (act === "inline") {
      doInline();
    } else if (act === "direct4k") {
      state.direct4k = !state.direct4k;
      chrome.storage.sync.set({ direct4k: state.direct4k });
      renderDirect4k();
      setStatus(state.direct4k
        ? "直连4K已开启，刷新页面后原播放器将直连 CDN 播 4K"
        : "直连4K已关闭，刷新页面恢复");
    } else if (act === "takeover") {
      doTakeover();
    } else if (act === "retest") {
      doDirect(false, true);
    } else if (act === "copy") {
      doCopy();
    } else if (act === "copy-launch") {
      if (!state.launchUrl) {
        setStatus("还没有可复制的 pili:// 链接，请先点播放。", true);
        return;
      }
      copyText(state.launchUrl).then((ok) => {
        setStatus(ok ? "pili:// 链接已复制，可粘贴到 Win+R 或地址栏执行。" : state.launchUrl, !ok);
      });
    } else if (act === "download") {
      doDownload();
    } else if (act === "qr-refresh") {
      startQr();
    } else if (act === "qr-cancel") {
      hideQr();
    }
  });

  function renderDirect4k() {
    const el = shadow.querySelector('[data-role="direct4k-state"]');
    if (el) el.textContent = state.direct4k ? "开" : "关";
  }

  ui.qualities.addEventListener("change", (event) => {
    if (event.target.name !== "b4k-qn") {
      return;
    }
    state.qn = Number(event.target.value);
    renderQualities();
  });

  // 切换视频 / 分 P：丢弃上一个视频的数据、在途响应与重试计时，避免残留旧档位
  function resetVideoState() {
    state.data = null;
    state.qn = null;
    state.loading = false;
    state.loadSeq += 1;
    state.retried = false;
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
    renderQualities();
    renderDockQuality();
    renderBusyChrome();
    ui.videoTitle.textContent = "正在加载视频信息…";
    ui.notice.textContent = "";
    ui.notice.classList.remove("show");
    setStatus("");
  }

  function syncTarget() {
    const target = parseTarget();
    if (!target) {
      host.style.display = "none";
      return;
    }
    syncFullscreenVisibility();
    const page = currentPage();
    const changed =
      !state.target ||
      target.bvid !== state.target.bvid ||
      target.aid !== state.target.aid ||
      page !== state.page;
    if (changed) {
      state.target = target;
      state.page = page;
      resetVideoState();
      // 进入视频页就静默取一次档位，收起态胶囊无需展开面板即可显示最高可用档
      loadVideo({ silent: true });
    }
  }

  syncTarget();

  // 优先监听 SPA 导航事件，低频定时器仅作兜底
  const scheduleSync = () => setTimeout(syncTarget, 60);
  if (window.navigation && typeof window.navigation.addEventListener === "function") {
    window.navigation.addEventListener("navigatesuccess", scheduleSync);
  }
  window.addEventListener("popstate", scheduleSync);
  window.addEventListener("hashchange", scheduleSync);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      syncTarget();
    }
  });
  setInterval(syncTarget, window.navigation ? 5000 : 1200);

  // 接收后台转发的快捷键 / 右键菜单消息
  try {
    chrome.runtime.onMessage.addListener((message) => {
      if (!message || !message.type) {
        return;
      }
      if (message.type === "triggerDirect") {
        doDirect(Boolean(message.preferBest));
      } else if (message.type === "launchExternalUrl" && message.url) {
        const launchUrl = withLaunchParams(message.url, message.title || "", 0);
        launchProtocol(launchUrl);
        flash("✓ 已请求 mpv 播放");
      } else if (message.type === "notifyError" && message.message) {
        flash(message.message, true);
      }
    });
  } catch (err) {
    // 忽略
  }
})();
