"""PotPlayer 兼容的分片会话管理与 Range 转发代理。

仅作为直连模式（mpv）不可用时的兜底路径；注意单进程内存会话表需配合单 worker 运行。
"""

import re
import threading
import time
import urllib.error
import urllib.request
import uuid
from typing import Any, Dict, Optional

from fastapi.responses import StreamingResponse

from . import bili, config, mpd

SEG_NAME_RE = re.compile(r"^([va])-(\d+)\.m4s$")

_seg_sessions: Dict[str, Dict[str, Any]] = {}
_seg_lock = threading.Lock()


def put_session(session: Dict[str, Any]) -> str:
    token = uuid.uuid4().hex
    now = time.time()
    with _seg_lock:
        expired = [
            k for k, v in _seg_sessions.items() if now - v["created"] > config.SEG_TTL
        ]
        for key in expired:
            _seg_sessions.pop(key, None)
        while len(_seg_sessions) >= config.SEG_MAX:
            oldest = min(_seg_sessions, key=lambda k: _seg_sessions[k]["created"])
            _seg_sessions.pop(oldest, None)
        session["created"] = now
        _seg_sessions[token] = session
    return token


def get_session(token: str) -> Optional[Dict[str, Any]]:
    with _seg_lock:
        session = _seg_sessions.get(token)
    if not session:
        return None
    if time.time() - session["created"] > config.SEG_TTL:
        return None
    return session


def proxy_range(table: Dict[str, Any], start: int, end: int) -> StreamingResponse:
    last_error = None
    for url in [table["url"]] + list(table.get("backup_urls") or []):
        req = urllib.request.Request(
            url, headers=mpd.stream_headers(url, "bytes=%d-%d" % (start, end))
        )
        try:
            upstream = urllib.request.urlopen(req, timeout=30)
        except urllib.error.HTTPError as exc:
            last_error = "HTTP %s" % exc.code
            continue
        except Exception as exc:  # noqa: BLE001
            last_error = "%s: %s" % (type(exc).__name__, exc)
            continue

        def iterator(resp=upstream):
            try:
                while True:
                    chunk = resp.read(1048576)
                    if not chunk:
                        break
                    yield chunk
            finally:
                resp.close()

        return StreamingResponse(
            iterator(),
            status_code=200,
            media_type="video/mp4",
            headers={
                # 每个分片对播放器来说都是独立资源，必须按整段返回；
                # 若回 206 + Content-Range（带原文件绝对偏移），ffmpeg/PotPlayer
                # 会报 "Unexpected offset: expected 0" 并拒绝解析。
                "Content-Length": str(end - start + 1),
                "Cache-Control": "no-store",
            },
        )
    raise bili.BiliError(
        "stream_unavailable", "CDN 拒绝分片请求（%s），请稍后重试" % last_error
    )
