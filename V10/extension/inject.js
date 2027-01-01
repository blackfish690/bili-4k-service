// Bili 4K 拉流助手 V9：接管原播放器 <video> 元素（主世界脚本）
// content.js 通过 postMessage 把 MPD 文本发进来，分片数据也由 content.js
// 代为 fetch 后以 ArrayBuffer 传回（绕开 https 页面直连 http 后端的
// Private Network Access 拦截）。这里用原生 MSE 把 4K 流喂给原 video，
// 弹幕层、控制条、全屏都还是 B 站原播放器的。
(function () {
  if (window.__bili4kInjected) return;
  window.__bili4kInjected = true;

  let session = null; // 当前接管会话
  let fetchSeq = 0;
  const pending = new Map(); // id -> {resolve, reject}

  function post(msg, transfer) {
    window.postMessage(Object.assign({ source: "bili4k-inject" }, msg),
      location.origin, transfer || []);
  }

  function fetchViaContent(url) {
    return new Promise((resolve, reject) => {
      const id = ++fetchSeq;
      pending.set(id, { resolve, reject });
      post({ type: "fetch", id, url });
    });
  }

  function parseMpd(text) {
    const doc = new DOMParser().parseFromString(text, "text/xml");
    const base = doc.querySelector("BaseURL")?.textContent || "";
    const durAttr = doc.querySelector("MPD")?.getAttribute("mediaPresentationDuration") || "";
    const m = /PT(?:([\d.]+)H)?(?:([\d.]+)M)?([\d.]+)S/.exec(durAttr);
    const duration = m ? (+(m[1] || 0)) * 3600 + (+(m[2] || 0)) * 60 + (+m[3]) : 0;
    const tracks = [];
    doc.querySelectorAll("AdaptationSet").forEach((as) => {
      const mime = as.getAttribute("mimeType");
      const tpl = as.querySelector("SegmentTemplate");
      const rep = as.querySelector("Representation");
      if (!mime || !tpl || !rep) return;
      const timescale = +tpl.getAttribute("timescale") || 1;
      tracks.push({
        mime,
        codecs: rep.getAttribute("codecs"),
        init: tpl.getAttribute("initialization"),
        media: tpl.getAttribute("media"),
        startNumber: +tpl.getAttribute("startNumber") || 1,
        segDur: (+tpl.getAttribute("duration")) / timescale,
      });
    });
    return { base, duration, tracks };
  }

  function findVideo() {
    // 只挑可见的 video，优先播放器容器内的，避免接管到小窗/预览等隐藏元素
    const vids = Array.from(document.querySelectorAll("video")).filter((v) => {
      const r = v.getBoundingClientRect();
      const cs = getComputedStyle(v);
      return r.width > 200 && r.height > 100 &&
        cs.display !== "none" && cs.visibility !== "hidden" &&
        Number(cs.opacity) > 0;
    });
    const inPlayer = vids.filter((v) =>
      v.closest("#bilibili-player,.bpx-player-container,#playerWrap,.player-wrap,.bilibili-player"));
    const pool = inPlayer.length ? inPlayer : vids;
    pool.sort((a, b) =>
      b.getBoundingClientRect().width - a.getBoundingClientRect().width);
    return pool[0] || null;
  }

  async function appendBuf(sb, buf) {
    // V9.7 (Codex): MSE 异步失败也触发 updateend，必须同时监听 error/abort，
    // 否则坏片被当成功、next 误增、缓冲永远 0。
    if (sb.updating) {
      await new Promise((r) => sb.addEventListener("updateend", r, { once: true }));
    }
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        sb.removeEventListener("updateend", onEnd);
        sb.removeEventListener("error", onErr);
        sb.removeEventListener("abort", onErr);
      };
      const onEnd = () => { cleanup(); resolve(); };
      const onErr = (e) => {
        cleanup();
        const err = new Error("SourceBuffer " + e.type);
        err.name = e.type === "abort" ? "AbortError" : "SourceBufferError";
        reject(err);
      };
      sb.addEventListener("updateend", onEnd);
      sb.addEventListener("error", onErr);
      sb.addEventListener("abort", onErr);
      try { sb.appendBuffer(buf); }
      catch (e) { cleanup(); reject(e); }
    });
  }

  async function runTrack(sess, track, sb) {
    const total = track.startNumber + Math.ceil(sess.duration / track.segDur) - 1; // 末片号
    const initBuf = await fetchViaContent(sess.base + track.init);
    if (sess.dead) return;
    await appendBuf(sb, initBuf);
    let next = track.startNumber +
      Math.floor((sess.startAt || 0) / track.segDur);
    let localSeek = sess.seekSeq || 0;
    // V9.3: 并行预取窗口。单片中转耗时接近片长时串行喂流只能勉强实时，
    // 缓冲永远攒不起来；提前并发拉后面几片，按序 append。
    const WINDOW = 2; // V9.5: 音视频各2，总并发4，避免撞HTTP/1.1同源6连接上限与队头阻塞
    let gen = 0;
    const inflight = new Map(); // segNo -> Promise<ArrayBuffer>
    const segUrl = (n) => sess.base + track.media.replace("$Number$", String(n));
    const kick = () => {
      for (let n = next; n < next + WINDOW && n <= total; n++) {
        if (!inflight.has(n)) {
          const g = gen;
          inflight.set(n, fetchViaContent(segUrl(n)).catch((e) => {
            if (g === gen) inflight.delete(n);
            throw e;
          }));
        }
      }
    };
    while (!sess.dead) {
      if ((sess.seekSeq || 0) !== localSeek) {
        localSeek = sess.seekSeq;
        next = track.startNumber + Math.floor(sess.seekTarget / track.segDur);
        gen++; inflight.clear();
      }
      const bufferedEnd = sb.buffered.length
        ? sb.buffered.end(sb.buffered.length - 1) : 0;
      const ahead = bufferedEnd - sess.video.currentTime;
      if (next > total) {
        if (ahead < 1 && sess.video.currentTime >= sess.duration - 1) {
          try { sess.ms.endOfStream(); } catch (e) {}
        }
        await sleep(1000);
        continue;
      }
      if (ahead > 40) { await sleep(500); continue; }
      kick();
      let buf;
      try {
        buf = await inflight.get(next);
      } catch (e) {
        post({ type: "diag", message: track.mime + " 分片" + next + " 拉取失败: " + e.message });
        await sleep(1000);
        continue;
      }
      inflight.delete(next);
      if (sess.dead) return;
      if ((sess.seekSeq || 0) === localSeek) {
        // V9.6: append 失败不丢片、不重拉，报错到面板；配额错误先回收再用同一片重试
        for (let attempt = 0; ; attempt++) {
          try { await appendBuf(sb, buf); break; }
          catch (e) {
            post({ type: "diag", message: track.mime + " 分片" + next +
              " append失败(" + e.name + "): " + e.message });
            if (sess.dead || sess.ms.readyState !== "open") return;
            if (e.name === "QuotaExceededError" && attempt < 3) {
              try {
                const ct = sess.video.currentTime;
                if (!sb.updating && sb.buffered.length) {
                  sb.remove(0, Math.max(0, ct - 5));
                  await new Promise((r) => sb.addEventListener("updateend", r, { once: true }));
                }
              } catch (_) {}
              continue;
            }
            if (attempt >= 3) {
              post({ type: "error", message: track.mime + " 分片" + next +
                " append连续失败: " + e.name + " " + e.message });
              stop(true); return;
            }
            await sleep(1000);
          }
        }
      }
      next++;
      try {
        const ct = sess.video.currentTime;
        if (sb.buffered.length && sb.buffered.start(0) < ct - 20 && !sb.updating) {
          sb.remove(0, Math.max(0, ct - 10));
        }
      } catch (e) {}
    }
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  function bufferedAhead(video) {
    const t = video.currentTime, buf = video.buffered;
    for (let i = 0; i < buf.length; i++) {
      if (t >= buf.start(i) - 0.25 && t <= buf.end(i)) return Math.max(0, buf.end(i) - Math.max(t, buf.start(i)));
    }
    return 0;
  }

  async function start(msg) {
    stop(true);
    const video = findVideo();
    if (!video) { post({ type: "error", message: "没找到原播放器 video 元素" }); return; }
    const { base, duration, tracks } = parseMpd(msg.mpdText);
    if (!tracks.length) { post({ type: "error", message: "MPD 解析失败" }); return; }

    const sess = {
      dead: false, video, base, duration,
      startAt: msg.startSec || 0, seekSeq: 0, seekTarget: 0, ms: new MediaSource(),
      origSrc: video.currentSrc || video.src,
    };
    session = sess;

    video.pause();
    // B 站播放器可能用 srcObject（MSE）挂流，其优先级高于 src 属性，
    // 不清掉的话换 src 画面窗口根本不理。先清 srcObject 再换源。
    try { video.srcObject = null; } catch (e) {}
    video.removeAttribute("src");
    sess.blobUrl = URL.createObjectURL(sess.ms);
    video.src = sess.blobUrl;
    // V9.2: 不再反复重设 src 抢元素——每次重设都会重载 MediaSource，
    // 造成无限缓冲。B 站 DashPlayer 若抢回 src/srcObject，如实报错停下。
    const reclaimed = (how) => {
      if (sess.dead) return;
      post({ type: "error", message: "原播放器已被 B 站抢回（" + how + "），接管停止" });
      stop(true);
    };
    sess.observer = new MutationObserver(() => {
      if (!sess.dead && video.src !== sess.blobUrl) reclaimed("src 被改");
    });
    sess.observer.observe(video, { attributes: true, attributeFilter: ["src"] });
    sess.guardTimer = setInterval(() => {
      if (!sess.dead && video.srcObject) reclaimed("srcObject 被设");
    }, 500);

    // V9.5: 接管期间拦截 DashPlayer 自己的 bilivideo .m4s 拉流，停它抢带宽
    if (!window.__bili4kOrigFetch) {
      window.__bili4kOrigFetch = window.fetch;
      const origFetch = window.fetch;
      window.fetch = function (input, init) {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        if (session && !session.dead && /bilivideo\.[a-z]+\/.*\.m4s/.test(url)) {
          return Promise.reject(new TypeError("bili4k: dashplayer segment blocked"));
        }
        return origFetch.apply(this, arguments);
      };
    }
    sess.onSeeking = () => {
      const t = video.currentTime;
      const buf = video.buffered;
      for (let i = 0; i < buf.length; i++) {
        if (t >= buf.start(i) && t <= buf.end(i)) return; // 已缓冲
      }
      sess.seekTarget = t; sess.seekSeq = (sess.seekSeq || 0) + 1;
    };
    video.addEventListener("seeking", sess.onSeeking);

    await new Promise((r) => sess.ms.addEventListener("sourceopen", r, { once: true }));
    if (sess.dead) return;
    try { sess.ms.duration = duration; } catch (e) {}
    const jobs = tracks.map((track) => {
      const sb = sess.ms.addSourceBuffer(`${track.mime}; codecs="${track.codecs}"`);
      sb.mode = "segments";
      return runTrack(sess, track, sb);
    });
    if (sess.startAt > 0) video.currentTime = sess.startAt;
    post({ type: "started", width: video.videoWidth });
    // V9.2: 预缓冲够 15 秒（或等满 25 秒）再播，避免一上来就饿死
    (async () => {
      const t0 = Date.now();
      while (!sess.dead) {
        const ahead = bufferedAhead(video);
        post({ type: "heartbeat", width: video.videoWidth, height: video.videoHeight,
          currentTime: video.currentTime, paused: video.paused, ahead });
        if (ahead >= 15 || Date.now() - t0 > 25000) break;
        await sleep(1000);
      }
      if (!sess.dead) video.play().catch(() => {});
    })();
    // V9.2: 心跳回报真实状态，面板据此判定，不再凭 loadedmetadata 报成功
    sess.heartbeatTimer = setInterval(() => {
      if (sess.dead) return;
      post({ type: "heartbeat", width: video.videoWidth, height: video.videoHeight,
        currentTime: video.currentTime, paused: video.paused,
        ahead: bufferedAhead(video),
        ranges: Array.from({length: video.buffered.length}, (_, i) =>
          [Math.round(video.buffered.start(i)), Math.round(video.buffered.end(i))]) });
    }, 2000);
    // 分辨率就绪后回报
    video.addEventListener("loadedmetadata", function h() {
      video.removeEventListener("loadedmetadata", h);
      post({ type: "meta", width: video.videoWidth, height: video.videoHeight,
        displayWidth: Math.round(video.getBoundingClientRect().width),
        hasSrcObject: !!video.srcObject });
    });
    Promise.all(jobs).catch((e) =>
      post({ type: "error", message: "轨道任务失败: " + (e && e.message || e) }));
  }

  function stop(silent) {
    if (!session) return;
    const sess = session;
    session = null;
    sess.dead = true;
    try { sess.observer?.disconnect(); } catch (e) {}
    try { clearInterval(sess.guardTimer); } catch (e) {}
    try { clearInterval(sess.heartbeatTimer); } catch (e) {}
    try { if (sess.blobUrl) URL.revokeObjectURL(sess.blobUrl); } catch (e) {}
    try { sess.video.removeEventListener("seeking", sess.onSeeking); } catch (e) {}
    try {
      sess.video.pause();
      sess.video.removeAttribute("src");
      sess.video.load();
    } catch (e) {}
    if (!silent) post({ type: "stopped" });
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.source !== "bili4k-content") return;
    if (d.type === "fetch-result") {
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      if (d.ok) p.resolve(d.buf); else p.reject(new Error(d.error || "fetch failed"));
    } else if (d.type === "start") {
      start(d).catch((e) => post({ type: "error", message: String(e && e.message || e) }));
    } else if (d.type === "stop") {
      stop(false);
    }
  });

  post({ type: "ready" });
})();
