"""FastAPI HTTP 层：扫码登录、取流、直连择优、MPD 与分片代理。

说明：取流缓存、单飞锁、启动 token 与分片代理会话均在进程内维护，
部署时请保持单 worker 运行（uvicorn 默认即单 worker）。
"""

import hashlib
import secrets
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import auth, bili, config, mpd, probe, proxy

app = FastAPI(
    title="Bili 4K Service",
    version=config.VERSION,
    description="B 站高画质取流 + 节点择优 + DASH MPD 生成，供浏览器扩展拉起 mpv / PotPlayer。",
)

if config.CORS_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=config.CORS_ORIGINS,
        allow_methods=["*"],
        allow_headers=["*"],
        allow_private_network=True,
    )


@app.middleware("http")
async def private_network_access(request, call_next):
    # 网页内嵌播放：https 页面请求局域网/本机后端时，Chrome 的
    # Private Network Access 要求预检响应带此头，否则直接拦截。
    response = await call_next(request)
    if request.headers.get("access-control-request-private-network") == "true":
        response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response

# 统一复用 TTLCache（不再单独维护 PlayCache）
play_cache = bili.TTLCache(max_items=256)

# 固定桶分段单飞锁，避免按 key 无限新增 Lock 对象造成内存增长
_play_lock_stripes: List[threading.Lock] = [
    threading.Lock() for _ in range(config.PLAY_LOCK_STRIPES)
]


def _play_lock(key: str) -> threading.Lock:
    digest = hashlib.blake2b(key.encode("utf-8"), digest_size=4).digest()
    idx = int.from_bytes(digest, "big") % len(_play_lock_stripes)
    return _play_lock_stripes[idx]


# 启动会话：扩展已经请求过 /api/play/direct，pili:// 拉起播放器时不必再完整取流。
# token 在进程内按 LAUNCH_TTL（默认 120s）过期，TTL 内可重复读取以兼容兜底链接重试。
_launch_tokens: Dict[str, Dict[str, Any]] = {}
_launch_lock = threading.Lock()


def _issue_launch_token(payload: Dict[str, Any]) -> str:
    now = time.time()
    token = secrets.token_urlsafe(18)
    with _launch_lock:
        for key in [k for k, v in _launch_tokens.items() if v["expires_at"] <= now]:
            _launch_tokens.pop(key, None)
        if len(_launch_tokens) >= config.LAUNCH_MAX:
            oldest = min(_launch_tokens, key=lambda k: _launch_tokens[k]["expires_at"])
            _launch_tokens.pop(oldest, None)
        _launch_tokens[token] = {
            "expires_at": now + config.LAUNCH_TTL,
            "payload": payload,
        }
    return token


def _get_launch_payload(token: str) -> Optional[Dict[str, Any]]:
    if not token:
        return None
    with _launch_lock:
        item = _launch_tokens.get(token)
        if not item:
            return None
        if item["expires_at"] <= time.time():
            _launch_tokens.pop(token, None)
            return None
        return item["payload"]


def _require_api_token(request: Request) -> None:
    """配置了 BILI4K_API_TOKEN 时，要求敏感接口携带 X-Bili4k-Token。"""
    if not config.API_TOKEN:
        return
    provided = request.headers.get("X-Bili4k-Token", "")
    if not secrets.compare_digest(provided, config.API_TOKEN):
        raise bili.BiliError("unauthorized", "缺少或无效的 X-Bili4k-Token")


def ok(data: Any) -> Dict[str, Any]:
    return {"ok": True, "data": data}


def _status_for(code: str) -> int:
    if code == "unauthorized":
        return 401
    if code in (
        "session_not_found",
        "video_info_failed",
        "page_out_of_range",
        "launch_token_invalid",
    ):
        return 404
    if code in ("stream_unavailable", "quality_unavailable", "login_required"):
        return 409
    return 400


@app.exception_handler(bili.BiliError)
def handle_bili_error(request: Request, exc: bili.BiliError):
    return JSONResponse(
        status_code=_status_for(exc.code),
        content={
            "ok": False,
            "error": {
                "code": exc.code,
                "message": exc.message,
                "path": request.url.path,
                "method": request.method,
            },
        },
    )


_HTTP_CODES = {404: "not_found", 405: "method_not_allowed"}


@app.exception_handler(StarletteHTTPException)
def handle_http_error(request: Request, exc: StarletteHTTPException):
    code = _HTTP_CODES.get(exc.status_code, "http_error")
    if exc.status_code == 404:
        message = "接口不存在：%s %s（后端镜像可能是旧版本，缺少该路由）" % (
            request.method,
            request.url.path,
        )
    elif exc.status_code == 405:
        message = "请求方法不允许：%s %s（该路由只接受其他方法）" % (
            request.method,
            request.url.path,
        )
    else:
        message = str(exc.detail)
    return JSONResponse(
        status_code=exc.status_code,
        content={
            "ok": False,
            "error": {
                "code": code,
                "message": message,
                "path": request.url.path,
                "method": request.method,
            },
        },
    )


@app.exception_handler(RequestValidationError)
def handle_validation_error(request: Request, exc: RequestValidationError):
    errors = exc.errors()
    first = errors[0] if errors else {}
    loc = ".".join(str(item) for item in first.get("loc", ()) if item != "body")
    message = "参数校验失败（%s）：%s" % (
        loc or "-",
        first.get("msg") or "invalid",
    )
    return JSONResponse(
        status_code=422,
        content={
            "ok": False,
            "error": {
                "code": "bad_request",
                "message": message,
                "path": request.url.path,
                "method": request.method,
            },
        },
    )


# ---------------------------------------------------------------------------
# 基础
# ---------------------------------------------------------------------------

@app.get("/api/health")
def health():
    status = auth.current_account()
    return ok(
        {
            "status": "ok",
            "version": config.VERSION,
            "logged_in": status["logged_in"],
            "time": int(time.time()),
        }
    )


@app.get("/")
def index():
    return ok(
        {
            "service": "bili-4k-service",
            "version": config.VERSION,
            "endpoints": [
                "POST /api/auth/qr",
                "GET  /api/auth/qr/{session_id}",
                "GET  /api/auth/status",
                "POST /api/auth/logout",
                "GET  /api/video/info?bvid=...&page=1",
                "POST /api/play/resolve",
                "GET  /api/play/mpd?bvid=...&qn=120",
                "GET  /api/play/direct?bvid=...&qn=120",
                "GET  /api/play/launch?token=...",
                "GET  /api/play/potplayer.mpd?bvid=...&qn=120",
                "GET  /api/play/seg/{token}/{name}",
                "GET  /api/health",
            ],
        }
    )


# ---------------------------------------------------------------------------
# 登录
# ---------------------------------------------------------------------------

@app.post("/api/auth/qr")
def auth_qr_start():
    return ok(auth.login_manager.start())


@app.get("/api/auth/qr/{session_id}")
def auth_qr_poll(session_id: str):
    return ok(auth.login_manager.poll(session_id))


@app.get("/api/auth/status")
def auth_status():
    return ok(auth.current_account())


@app.post("/api/auth/logout")
def auth_logout(request: Request):
    _require_api_token(request)
    return ok(auth.logout())


# ---------------------------------------------------------------------------
# 视频信息
# ---------------------------------------------------------------------------

@app.get("/api/video/info")
def video_info(
    bvid: Optional[str] = Query(None),
    aid: Optional[int] = Query(None),
    page: int = Query(1, ge=1),
):
    return ok(bili.fetch_video_info(bvid=bvid, aid=aid, page=page))


# ---------------------------------------------------------------------------
# 取流
# ---------------------------------------------------------------------------

class ResolveBody(BaseModel):
    bvid: Optional[str] = None
    aid: Optional[int] = None
    cid: Optional[int] = None
    page: int = 1
    qn: Optional[int] = None
    codec: str = "avc"


def _get_play(
    aid: int,
    cid: int,
    qn: int,
    codec: str = "avc",
    metrics: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    codec_pref = bili.normalize_codec_pref(codec)
    access_key = auth.access_key()
    key = "%s:%s:%s:%s:%s" % (
        aid,
        cid,
        qn,
        codec_pref,
        hashlib.sha1(access_key.encode()).hexdigest()[:12],
    )
    cached = play_cache.get(key)
    if cached is not None:
        if metrics is not None:
            metrics["cache_hit"] = True
        return cached

    with _play_lock(key):
        cached = play_cache.get(key)
        if cached is not None:
            if metrics is not None:
                metrics["cache_hit"] = True
            return cached
        grpc_started = time.perf_counter()
        try:
            reply = bili.call_playview(aid, cid, qn, access_key, bili.fetch_buvid())
        except bili.BiliError as exc:
            if exc.code != "grpc_error":
                raise
            bili.invalidate_buvid()
            reply = bili.call_playview(
                aid, cid, qn, access_key, bili.fetch_buvid(force=True)
            )
        if metrics is not None:
            metrics["cache_hit"] = False
            metrics["grpc_calls"] = metrics.get("grpc_calls", 0) + 1
            metrics["grpc_ms"] = metrics.get("grpc_ms", 0) + int(
                (time.perf_counter() - grpc_started) * 1000
            )
        play = bili.parse_playview(reply, codec_pref=codec_pref)
        play_cache.put(key, play, config.PLAY_CACHE_TTL)
        return play


def _find_quality(play: Dict[str, Any], qn: int) -> Optional[Dict[str, Any]]:
    for item in play["qualities"]:
        if item["qn"] == qn:
            return item
    return None


def _best_quality(play: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    for item in play["qualities"]:
        if item.get("video"):
            return item
    return play["qualities"][0] if play["qualities"] else None


def _resolve(
    bvid: Optional[str],
    aid: Optional[int],
    cid: Optional[int],
    page: int,
    qn: Optional[int],
    base_url: str,
    codec: str = "avc",
) -> Dict[str, Any]:
    if not bvid and not aid:
        raise bili.BiliError("bad_request", "必须提供 bvid 或 aid")

    codec_pref = bili.normalize_codec_pref(codec)
    resolve_started = time.perf_counter()
    timings: Dict[str, Any] = {"cache_hit": None, "grpc_calls": 0, "grpc_ms": 0}

    # 视频信息与 buvid 并行预取：buvid 有 1 小时缓存，热路径几乎零成本
    pool = ThreadPoolExecutor(max_workers=2)
    try:
        info_future = pool.submit(bili.fetch_video_info, bvid=bvid, aid=aid, page=page)
        pool.submit(bili.fetch_buvid)
        info = info_future.result()
    finally:
        pool.shutdown(wait=False)
    aid_v = info["aid"]
    cid_v = int(cid) if cid else info["cid"]
    if not cid_v:
        raise bili.BiliError("bad_request", "无法解析 cid，请显式传入")

    qn = max(1, int(qn or config.DEFAULT_QN))
    requested_qn = qn
    probe_qn = max(qn, config.DEFAULT_QN)

    play = _get_play(aid_v, cid_v, probe_qn, codec=codec_pref, metrics=timings)
    selected = _find_quality(play, qn)

    if (selected is None or not selected.get("video")) and probe_qn != qn:
        retry = _get_play(aid_v, cid_v, qn, codec=codec_pref, metrics=timings)
        if _find_quality(retry, qn) is not None:
            play = retry
            selected = _find_quality(play, qn)

    fallback_from = None
    if selected is None:
        selected = _best_quality(play)
        if selected is None:
            raise bili.BiliError("quality_unavailable", "该视频没有可用清晰度")
        fallback_from = requested_qn
        qn = selected["qn"]

    video = selected.get("video")
    audio = bili.pick_audio(play, video)

    notice = ""
    trial = play.get("trial")
    if not video:
        reason = selected.get("limit_msg") or ""
        if selected.get("need_login"):
            notice = "该清晰度需要登录，请先扫码登录。"
        elif selected.get("need_vip"):
            notice = "该清晰度需要大会员，当前账号未下发视频流。"
        elif reason:
            notice = reason
        else:
            notice = "服务端未下发该清晰度的视频流。"
    elif trial and trial.get("trial_able") and selected.get("need_vip"):
        # is_need_trial 通道下发的是完整流（非片段），官方播放器的
        # 试看时长/次数提示不适用于本工具取到的直链，可长期使用。
        notice = "该档位经试看通道下发完整流，可长期获取使用。"

    if fallback_from:
        notice = "该视频未提供 qn=%d，已自动选择 qn=%d。%s" % (
            fallback_from,
            qn,
            notice,
        )

    mpd_query = urllib.parse.urlencode(
        {"bvid": info["bvid"], "cid": cid_v, "qn": qn, "codec": codec_pref}
    )
    mpd_url = "%s/api/play/mpd?%s" % (base_url.rstrip("/"), mpd_query)
    pot_url = "%s/api/play/potplayer.mpd?%s" % (base_url.rstrip("/"), mpd_query)

    quality_list = []
    for item in play["qualities"]:
        row = {k: v for k, v in item.items() if k != "video"}
        stream = item.get("video") or {}
        row.update(
            {
                "codecid": stream.get("codecid"),
                "width": stream.get("width"),
                "height": stream.get("height"),
                "frame_rate": stream.get("frame_rate"),
                "bandwidth": stream.get("bandwidth"),
            }
        )
        quality_list.append(row)

    timings["resolve_ms"] = int((time.perf_counter() - resolve_started) * 1000)

    return {
        "video": info,
        "requested_qn": requested_qn,
        "effective_qn": qn,
        "probe_qn": probe_qn,
        "codec_pref": codec_pref,
        "actual_qn": play.get("quality"),
        "format": play.get("format"),
        "duration_ms": play.get("duration_ms", 0),
        "timings": timings,
        "selected": {
            "qn": selected["qn"],
            "label": selected["label"],
            "description": selected["description"],
            "new_description": selected["new_description"],
            "display_desc": selected["display_desc"],
            "superscript": selected["superscript"],
            "need_vip": selected["need_vip"],
            "need_login": selected["need_login"],
            "available": bool(video),
            "err_code": selected["err_code"],
            "limit_msg": selected.get("limit_msg", ""),
            "video": video,
            "audio": audio,
        },
        "qualities": quality_list,
        "trial": trial,
        "mpd_url": mpd_url,
        "potplayer_url": pot_url,
        "notice": notice,
        "logged_in": auth.current_account()["logged_in"],
    }


def _base_url(request: Request) -> str:
    return config.PUBLIC_BASE_URL or str(request.base_url).rstrip("/")


@app.post("/api/play/resolve")
def play_resolve(body: ResolveBody, request: Request):
    return ok(
        _resolve(
            bvid=body.bvid,
            aid=body.aid,
            cid=body.cid,
            page=body.page,
            qn=body.qn,
            base_url=_base_url(request),
            codec=body.codec,
        )
    )


def _playurl_track(stream, qn, is_video):
    """把后端 dash 流拼成 B 站 playurl 的 dash.video/audio 条目（直连 CDN）。"""
    hit = mpd._ranges_for(stream)
    url, ranges = hit if hit else (stream.get("url"), None)
    # 审查修复: ranges 缺失直接报错，segment_base 为 null 会被 DashPlayer 拒播
    if not ranges:
        raise bili.BiliError(
            "stream_unavailable",
            "无法获取分片索引 ranges，伪 playurl 不可用，请稍后重试",
        )
    # 非 https 直链改 https（CDN 均支持），避免 Mixed Content
    def _https(u):
        return ("https://" + u[7:]) if u and u.startswith("http://") else u
    url = _https(url)
    if not url or not url.startswith("https://"):
        raise bili.BiliError("stream_unavailable", "分片直链非 https，伪 playurl 不可用")
    backups = [_https(u) for u in (stream.get("backup_urls") or [])
               if u and _https(u) != url and _https(u).startswith("https://")]
    init_end, index_start, index_end = ranges
    seg = {
        "initialization": "0-%d" % init_end,
        "index_range": "%d-%d" % (index_start, index_end),
    }
    track = {
        "id": int(qn),
        "baseUrl": url,
        "base_url": url,
        "backupUrl": backups,
        "backup_url": backups,
        "bandwidth": int(stream.get("bandwidth") or 0),
        "mimeType": "video/mp4" if is_video else "audio/mp4",
        "mime_type": "video/mp4" if is_video else "audio/mp4",
        "codecs": (
            mpd._codec_string(
                int(stream.get("codecid") or 7),
                int(stream.get("height") or 0),
                str(stream.get("frame_rate") or ""),
            )
            if is_video
            else "mp4a.40.2"
        ),
        "codecid": int(stream.get("codecid") or (7 if is_video else 0)),
        "sar": "1:1",
        "startWithSap": 1,
        "start_with_sap": 1,
        "segment_base": seg,
        "SegmentBase": {
            "Initialization": seg["initialization"],
            "indexRange": seg["index_range"],
        },
    }
    if is_video:
        track.update(
            {
                "width": int(stream.get("width") or 0),
                "height": int(stream.get("height") or 0),
                "frameRate": str(stream.get("frame_rate") or ""),
                "frame_rate": str(stream.get("frame_rate") or ""),
            }
        )
    return track


@app.get("/api/play/playurl")
def play_playurl(
    request: Request,
    bvid: Optional[str] = Query(None),
    aid: Optional[int] = Query(None),
    cid: Optional[int] = Query(None),
    page: int = Query(1),
    qn: int = Query(120),
    codec: str = Query("avc"),
):
    """V10 实验：返回 B 站 playurl 格式 JSON，分片直连 B 站 HTTPS CDN。

    扩展 hook 住页面 playurl 请求后用这份响应替换，DashPlayer 自己拉流，
    不再经飞牛转发 / SW Base64 搬运。注意不走 ok() 包装，格式须与
    B 站原始响应一致。
    """
    data = _resolve(
        bvid=bvid,
        aid=aid,
        cid=cid,
        page=page,
        qn=qn,
        base_url=_base_url(request),
        codec=codec,
    )
    selected = data["selected"]
    video = selected.get("video")
    if not video:
        raise bili.BiliError(
            "stream_unavailable", data.get("notice") or "该清晰度未下发视频流"
        )
    eff_qn = int(selected["qn"])
    audio = selected.get("audio")
    duration_ms = int(data.get("duration_ms") or 0)
    label = selected.get("new_description") or selected.get("label") or "4K 超高清"
    return {
        "code": 0,
        "message": "0",
        "ttl": 1,
        "data": {
            "quality": eff_qn,
            "timelength": duration_ms,
            "format": "dash",
            "video_codecid": int(video.get("codecid") or 7),
            "accept_format": "dash",
            "accept_quality": [eff_qn],
            "accept_description": [label],
            "support_formats": [
                {
                    "quality": eff_qn,
                    "format": "dash",
                    "new_description": label,
                    "display_desc": selected.get("display_desc") or label,
                    "superscript": selected.get("superscript") or "",
                    "codecs": [mpd._codec_string(
                        int(video.get("codecid") or 7),
                        int(video.get("height") or 0),
                        str(video.get("frame_rate") or ""),
                    )],
                }
            ],
            "dash": {
                "duration": duration_ms // 1000,
                "minBufferTime": 1.5,
                "min_buffer_time": 1.5,
                "video": [_playurl_track(video, eff_qn, True)],
                "audio": (
                    [_playurl_track(audio, int(audio.get("id") or 30280), False)]
                    if audio
                    else []
                ),
            },
        },
    }


@app.get("/api/play/mpd")
def play_mpd(
    request: Request,
    bvid: Optional[str] = Query(None),
    aid: Optional[int] = Query(None),
    cid: Optional[int] = Query(None),
    page: int = Query(1, ge=1),
    qn: int = Query(config.DEFAULT_QN),
    codec: str = Query("avc"),
):
    data = _resolve(
        bvid=bvid,
        aid=aid,
        cid=cid,
        page=page,
        qn=qn,
        base_url=_base_url(request),
        codec=codec,
    )
    selected = data["selected"]
    if not selected.get("available") or not selected.get("video"):
        raise bili.BiliError(
            "stream_unavailable",
            data.get("notice") or "该清晰度未下发视频流，无法生成 MPD",
        )

    try:
        xml = mpd.build_mpd(
            selected["video"],
            selected.get("audio"),
            data.get("duration_ms", 0),
            qn=selected["qn"],
        )
    except RuntimeError as exc:
        raise bili.BiliError("stream_unavailable", str(exc))
    return Response(
        content=xml,
        media_type="application/dash+xml; charset=utf-8",
        headers={"Cache-Control": "no-store"},
    )


# ---------------------------------------------------------------------------
# PotPlayer 兼容：分片式 MPD + 分片代理
# ---------------------------------------------------------------------------

@app.get("/api/play/potplayer.mpd")
def play_pot_mpd(
    request: Request,
    bvid: Optional[str] = Query(None),
    aid: Optional[int] = Query(None),
    cid: Optional[int] = Query(None),
    page: int = Query(1, ge=1),
    qn: int = Query(config.DEFAULT_QN),
    codec: str = Query("avc"),
):
    data = _resolve(
        bvid=bvid,
        aid=aid,
        cid=cid,
        page=page,
        qn=qn,
        base_url=_base_url(request),
        codec=codec,
    )
    selected = data["selected"]
    if not selected.get("available") or not selected.get("video"):
        raise bili.BiliError(
            "stream_unavailable",
            data.get("notice") or "该清晰度未下发视频流，无法生成 MPD",
        )

    video_table = mpd.fetch_segment_table(selected["video"])
    if not video_table:
        raise bili.BiliError(
            "stream_unavailable",
            "无法解析视频分片索引（CDN 可能拒绝或超时），请稍后重试",
        )
    audio_table = None
    if selected.get("audio"):
        audio_table = mpd.fetch_segment_table(selected["audio"])

    token = proxy.put_session(
        {
            "video": video_table,
            "audio": audio_table,
            "created": time.time(),
        }
    )
    xml = mpd.build_pot_mpd(
        selected["video"],
        selected.get("audio"),
        video_table,
        audio_table,
        data.get("duration_ms", 0),
        _base_url(request),
        token,
    )
    return Response(
        content=xml,
        media_type="application/dash+xml; charset=utf-8",
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/play/seg/{token}/{name}")
def play_seg(token: str, name: str):
    session = proxy.get_session(token)
    if not session:
        raise bili.BiliError("session_not_found", "播放会话不存在或已过期，请重新取流")

    if name.endswith("-init.mp4"):
        table = session["video"] if name.startswith("v") else session["audio"]
        if not table:
            raise bili.BiliError("session_not_found", "该播放会话没有对应音轨")
        return proxy.proxy_range(table, 0, int(table["init_end"]))

    match = proxy.SEG_NAME_RE.match(name)
    if not match:
        raise bili.BiliError("bad_request", "未知分片名称")
    key, index = match.group(1), int(match.group(2)) - 1
    table = session["video"] if key == "v" else session["audio"]
    if not table or index < 0 or index >= len(table["segments"]):
        raise bili.BiliError("bad_request", "分片序号越界")
    start, end, _ = table["segments"][index]
    return proxy.proxy_range(table, start, end)


# ---------------------------------------------------------------------------
# 直连模式：只下发 CDN 直链，播放器（mpv）直连
# ---------------------------------------------------------------------------

def _edl(video_url: str, audio_url: str) -> str:
    """mpv 的 edl:// 多流写法，%N% 里的 N 是 URL 的 UTF-8 字节长度。"""

    def part(url: str) -> str:
        return "%%%d%%%s" % (len(url.encode("utf-8")), url)

    return "edl://!no_chapters;%s;!new_stream;!no_chapters;%s" % (
        part(video_url),
        part(audio_url),
    )


def _mpv_args(edl: str, url: str) -> list:
    """App 流不传 --referrer：upos-sz 带 B 站 Referer 会判成网页盗链而 403。"""
    args = []
    if not mpd.is_app_stream(url):
        args.append("--referrer=%s" % mpd.WEB_REFERER)
    args.extend(
        [
            "--user-agent=%s" % mpd.APP_UA,
            "--cache=yes",
            "--demuxer-max-bytes=512MiB",
            "--audio-file-auto=no",
            edl,
        ]
    )
    return args


@app.get("/api/play/launch")
def play_launch(token: str = Query("")):
    """pili:// 启动器专用：直接返回刚才 /api/play/direct 的结果，不再取流/探测。"""
    payload = _get_launch_payload(token)
    if not payload:
        raise bili.BiliError(
            "launch_token_invalid", "启动会话已过期，请回到页面重新点击播放"
        )
    return ok(payload)


@app.get("/api/play/direct")
def play_direct(
    request: Request,
    bvid: Optional[str] = Query(None),
    aid: Optional[int] = Query(None),
    cid: Optional[int] = Query(None),
    page: int = Query(1, ge=1),
    qn: int = Query(config.DEFAULT_QN),
    codec: str = Query("avc"),
    retest: bool = Query(False),
):
    direct_started = time.perf_counter()
    base_url = _base_url(request)
    codec_pref = bili.normalize_codec_pref(codec)
    data = _resolve(
        bvid=bvid,
        aid=aid,
        cid=cid,
        page=page,
        qn=qn,
        base_url=base_url,
        codec=codec_pref,
    )
    selected = data["selected"]
    video = selected.get("video")
    audio = selected.get("audio")
    if not selected.get("available") or not video:
        raise bili.BiliError(
            "stream_unavailable",
            data.get("notice") or "该清晰度未下发视频流，无法直连播放",
        )
    if not audio:
        raise bili.BiliError(
            "stream_unavailable", "服务端未下发音频流，无法拼出完整直连播放"
        )

    video_bw = int(video.get("bandwidth") or 0)
    audio_bw = int(audio.get("bandwidth") or 0)
    probe_started = time.perf_counter()
    with ThreadPoolExecutor(max_workers=2) as pool:
        video_future = pool.submit(
            probe.pick_urls, mpd.candidate_urls(video), video_bw, retest
        )
        audio_future = pool.submit(
            probe.pick_urls, mpd.candidate_urls(audio), audio_bw, retest
        )
        video_urls, video_ok, video_probe, video_sel = video_future.result()
        audio_urls, audio_ok, audio_probe, audio_sel = audio_future.result()
    probe_ms = int((time.perf_counter() - probe_started) * 1000)

    if not video_urls:
        raise bili.BiliError(
            "stream_unavailable",
            "该档位（qn=%d %s）没有可用的视频 CDN 地址。"
            % (selected["qn"], selected.get("label") or ""),
        )
    if not audio_urls:
        raise bili.BiliError("stream_unavailable", "该档位没有可用的音频 CDN 地址")

    # 按最终择优命中的直链计算过期时间，而非原始首选 URL
    deadlines = [
        d
        for d in (
            probe.url_deadline(video_urls[0]),
            probe.url_deadline(audio_urls[0]),
        )
        if d
    ]
    expires_at = min(deadlines) if deadlines else 0
    now = int(time.time())

    edl = _edl(video_urls[0], audio_urls[0])
    args = _mpv_args(edl, video_urls[0])

    notice = data.get("notice", "")
    hints = []
    blocked = [d for d in video_probe + audio_probe if not d["ok"]]
    if blocked:
        hints.append("部分 CDN 节点探测失败（%s）。" % probe.probe_summary(blocked))
    degraded = [s for s in (video_sel, audio_sel) if s.get("degraded")]
    if degraded:
        hosts = "、".join(
            "%s %.1fx" % (s.get("host", ""), s.get("ratio") or 0) for s in degraded
        )
        hints.append(
            "没有节点达到 %.1f 倍码率门槛，已选择相对最快的 %s，可能仍需缓冲。"
            % (config.PROBE_MIN_RATIO, hosts)
        )
    if not video_ok or not audio_ok:
        hints.append(
            "CDN 探测全部失败，已回退首选地址，可能无法播放（%s）。"
            % probe.probe_summary(video_probe + audio_probe)
        )
    if hints:
        notice = ("%s %s" % (notice, "".join(hints))).strip()
    direct_ok = True

    query = urllib.parse.urlencode(
        {
            "bvid": data["video"]["bvid"],
            "cid": data["video"]["cid"],
            "qn": selected["qn"],
            "codec": codec_pref,
        }
    )
    api_url = "%s/api/play/direct?%s" % (base_url.rstrip("/"), query)
    proxy_url = "%s/api/play/potplayer.mpd?%s" % (base_url.rstrip("/"), query)

    payload = {
        "video": data["video"],
        "selected": selected,
        "duration_ms": data.get("duration_ms", 0),
        "timings": {
            **(data.get("timings") or {}),
            "probe_ms": probe_ms,
            "total_ms": int((time.perf_counter() - direct_started) * 1000),
        },
        "qualities": data["qualities"],
        "trial": data.get("trial"),
        "notice": notice,
        "direct": {
            "ok": direct_ok,
            "video_url": video_urls[0],
            "video_backup_urls": video_urls[1:],
            "audio_url": audio_urls[0],
            "audio_backup_urls": audio_urls[1:],
            "user_agent": mpd.APP_UA,
            "referer": "" if mpd.is_app_stream(video_urls[0]) else mpd.WEB_REFERER,
            "codecid": video.get("codecid"),
            "codecs": mpd._codec_string(
                int(video.get("codecid") or 7),
                int(video.get("height") or 0),
                str(video.get("frame_rate") or ""),
            ),
            "width": video.get("width"),
            "height": video.get("height"),
            "frame_rate": video.get("frame_rate"),
            "bandwidth": video.get("bandwidth"),
            "audio_id": audio.get("id"),
            "audio_bandwidth": audio.get("bandwidth"),
            "expires_at": expires_at,
            "expires_in": max(0, expires_at - now) if expires_at else 0,
            "probe": {
                "video": [{k: v for k, v in d.items() if k != "url"} for d in video_probe],
                "audio": [{k: v for k, v in d.items() if k != "url"} for d in audio_probe],
            },
            "selection": {
                "quality_qn": selected["qn"],
                "threshold": config.PROBE_MIN_RATIO,
                "budget": config.PROBE_BUDGET,
                "video": video_sel,
                "audio": audio_sel,
            },
        },
        "mpv": {
            "available": direct_ok,
            "edl": edl,
            "args": args,
            "command": "mpv " + " ".join('"%s"' % a if " " in a else a for a in args),
        },
        "launch_url": "",
        "proxy_url": proxy_url,
        "api_url": api_url,
    }
    launch_token = _issue_launch_token(payload)
    launch_api = "%s/api/play/launch?token=%s" % (base_url.rstrip("/"), launch_token)
    payload["launch_url"] = (
        "pili://play?mode=mpv&launch=%s" % urllib.parse.quote(launch_api, safe="")
        if direct_ok
        else ""
    )
    return ok(payload)
