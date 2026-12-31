/* 扩展弹窗：快速查看后端状态、偏好，并在当前视频页一键拉起 mpv。 */

const $ = (id) => document.getElementById(id);

const QN_NAMES = {
  127: "8K",
  126: "杜比视界",
  125: "HDR",
  120: "4K",
  116: "1080P60",
  112: "1080P+",
  80: "1080P",
  64: "720P"
};

function send(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (resp) => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(new Error(err.message));
        return;
      }
      resolve(resp || { ok: false, error: "扩展后台无响应" });
    });
  });
}

async function api(path) {
  const resp = await send({ type: "api", path });
  if (!resp.ok) {
    throw new Error(resp.error || "请求失败");
  }
  return resp.data;
}

async function init() {
  const cfg = await chrome.storage.sync.get([
    "backend",
    "defaultQn",
    "codecPref",
    "resumeProgress"
  ]);
  const backend = (cfg.backend || "http://127.0.0.1:8000").replace(/\/+$/, "");
  const qn = Number(cfg.defaultQn) || 120;
  const codec = String(cfg.codecPref || "avc").toUpperCase();
  const resume = cfg.resumeProgress !== false;

  $("backend-url").textContent = backend;
  $("prefs").textContent = `${QN_NAMES[qn] || "qn" + qn} · ${codec}`;
  $("resume").textContent = resume ? "已开启" : "已关闭";

  try {
    const [health, account] = await Promise.all([
      api("/api/health"),
      api("/api/auth/status")
    ]);
    $("health").textContent = `在线 · v${health.version}`;
    $("health").className = "v ok";
    $("account").textContent = account.logged_in
      ? account.uname || `MID ${account.mid}`
      : "未登录";
    $("account").className = account.logged_in ? "v ok" : "v";
  } catch (err) {
    $("health").textContent = "未连接";
    $("health").className = "v bad";
    $("account").textContent = "-";
    $("msg").textContent = err.message;
  }
}

$("play-tab").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    $("msg").textContent = "未找到当前标签页";
    return;
  }
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "triggerDirect", preferBest: true });
    window.close();
  } catch (err) {
    $("msg").textContent = "当前页面不是 B 站视频页，或请先刷新页面。";
  }
});

$("test-proto").addEventListener("click", () => {
  chrome.tabs.create({ url: "pili://check", active: false }, (tab) => {
    if (tab && tab.id) {
      setTimeout(() => chrome.tabs.remove(tab.id).catch(() => {}), 2500);
    }
  });
  $("msg").textContent = "已发送 pili://check 自检请求";
});

$("open-options").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

init();
