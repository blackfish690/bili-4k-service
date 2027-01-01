"""CDN 节点并发探测与择优模块。

按实测吞吐折算为相对档位 bandwidth 的倍数进行排序：
- 达标节点（>= PROBE_MIN_RATIO）优先；
- 有节点达到 PROBE_FAST_RATIO 时提前收敛；
- 对慢节点和失败节点分别使用短时缓存，避免每次播放重复撞坏节点。
"""

import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from typing import Any, Dict, List, Tuple

from . import bili, config, mpd

PROBE_CHUNK = 64 * 1024
_probe_cache = bili.TTLCache(512)


def url_deadline(url: str) -> int:
    """从直链的 deadline 参数取过期时间戳（秒），取不到返回 0。"""
    try:
        query = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        return int(query.get("deadline", ["0"])[0])
    except (ValueError, TypeError):
        return 0


def probe_key(url: str) -> str:
    """node+path 作为测量缓存键：签名 query 与 deadline 不影响吞吐。"""
    parts = urllib.parse.urlsplit(url)
    return "%s%s" % (parts.netloc, parts.path)


def _probe_url(
    url: str,
    bandwidth: int,
    budget: float,
    stop_event: threading.Event,
    partial: Dict[str, Tuple[int, float]],
    partial_lock: threading.Lock,
    force_retest: bool = False,
) -> Dict[str, Any]:
    """读一段数据测吞吐，并折算成相对该档位 bandwidth 的倍数。"""
    host = urllib.parse.urlsplit(url).netloc or url
    key = probe_key(url)
    if not force_retest:
        cached = _probe_cache.get(key)
        if cached is not None:
            return {
                "host": cached["host"],
                "url": url,
                "ok": cached["ok"],
                "bytes": cached["bytes"],
                "ms": cached["ms"],
                "bps": cached["bps"],
                "error": cached["error"],
                "cached": True,
                "budget_hit": False,
            }

    started = time.monotonic()
    deadline = started + budget
    got = 0
    error = ""
    req = urllib.request.Request(
        url,
        headers=mpd.stream_headers(url, "bytes=0-%d" % (config.PROBE_MAX_BYTES - 1)),
    )
    try:
        with urllib.request.urlopen(req, timeout=config.PROBE_SOCKET_TIMEOUT) as resp:
            while got < config.PROBE_MAX_BYTES:
                if stop_event.is_set() or time.monotonic() >= deadline:
                    break
                chunk = resp.read(min(PROBE_CHUNK, config.PROBE_MAX_BYTES - got))
                if not chunk:
                    break
                got += len(chunk)
                with partial_lock:
                    partial[key] = (got, started)
    except urllib.error.HTTPError as exc:
        error = "HTTP %d" % exc.code
    except Exception as exc:
        error = "%s: %s" % (type(exc).__name__, str(exc)[:120])

    elapsed = max(time.monotonic() - started, 0.001)
    if not error and got == 0:
        error = "no_data"
    bps = round(got * 8 / elapsed, 1) if got else 0.0
    budget_hit = bool(got) and time.monotonic() >= deadline
    result = {
        "host": host,
        "url": url,
        "ok": got > 0,
        "bytes": got,
        "ms": int(elapsed * 1000),
        "bps": bps,
        "error": error,
        "cached": False,
        "budget_hit": budget_hit,
    }
    cache_entry = {
        "host": host,
        "ok": bool(got),
        "bytes": got,
        "ms": result["ms"],
        "bps": bps,
        "error": error,
    }
    if got:
        ratio = bps / bandwidth if bandwidth > 0 else None
        ttl = config.PROBE_CACHE_TTL
        if ratio is None or ratio < config.PROBE_MIN_RATIO:
            ttl = config.PROBE_CACHE_TTL_SLOW
        _probe_cache.put(key, cache_entry, ttl)
    elif not stop_event.is_set():
        # 仅在未被提前取消的情况下记录短时负缓存，避免误伤被 stop_event 中断的正常节点
        _probe_cache.put(key, cache_entry, config.PROBE_CACHE_TTL_FAIL)
    return result


def _probe_detail(detail: Dict[str, Any], bandwidth: int) -> Dict[str, Any]:
    """补上相对码率的倍数、Mbps、是否达标，供排序与展示。"""
    bps = float(detail.get("bps") or 0)
    ratio = bps / bandwidth if bandwidth > 0 and bps > 0 else None
    detail["ratio"] = round(ratio, 2) if ratio is not None else None
    detail["speed_mbps"] = round(bps / 1e6, 2)
    detail["meets_threshold"] = bool(
        ratio is not None and ratio >= config.PROBE_MIN_RATIO
    )
    return detail


def pick_urls(urls: List[str], bandwidth: int, force_retest: bool = False):
    """并发探测候选节点，按实测吞吐择优。

    返回 (候选顺序, 是否至少一个可用, 探活明细, 择优摘要)。
    """
    urls = [u for u in urls if u]
    if not urls:
        return [], False, [], {}

    stop_event = threading.Event()
    partial: Dict[str, Tuple[int, float]] = {}
    partial_lock = threading.Lock()
    started = time.monotonic()
    deadline = started + config.PROBE_BUDGET
    results: Dict[str, Dict[str, Any]] = {}

    pool = ThreadPoolExecutor(max_workers=len(urls))
    try:
        futures = {
            pool.submit(
                _probe_url,
                url,
                bandwidth,
                config.PROBE_BUDGET,
                stop_event,
                partial,
                partial_lock,
                force_retest,
            ): url
            for url in urls
        }
        pending = set(futures)
        while pending:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            done, pending = wait(
                pending, timeout=remaining, return_when=FIRST_COMPLETED
            )
            fast = False
            for future in done:
                try:
                    raw = future.result()
                except Exception as exc:
                    url = futures[future]
                    raw = {
                        "host": urllib.parse.urlsplit(url).netloc or url,
                        "url": url,
                        "ok": False,
                        "bytes": 0,
                        "ms": int((time.monotonic() - started) * 1000),
                        "bps": 0.0,
                        "error": "%s: %s" % (type(exc).__name__, str(exc)[:120]),
                        "cached": False,
                        "budget_hit": False,
                    }
                detail = _probe_detail(raw, bandwidth)
                results[detail["url"]] = detail
                if detail["ok"] and (
                    detail["ratio"] is not None
                    and detail["ratio"] >= config.PROBE_FAST_RATIO
                ):
                    fast = True
            if fast:
                stop_event.set()
                break

        if pending:
            stop_event.set()
            wait(pending, timeout=0.2)
            for future in pending:
                if future.done() and not future.cancelled():
                    try:
                        detail = _probe_detail(future.result(), bandwidth)
                        results[detail["url"]] = detail
                    except Exception:
                        pass

        with partial_lock:
            partial_snapshot = dict(partial)

        for url in urls:
            if url in results:
                continue
            key = probe_key(url)
            got, begin = partial_snapshot.get(key, (0, started))
            elapsed = max(time.monotonic() - begin, 0.001) if got else 1
            bps = round(got * 8 / elapsed, 1) if got else 0.0
            detail = _probe_detail(
                {
                    "host": urllib.parse.urlsplit(url).netloc or url,
                    "url": url,
                    "ok": got > 0,
                    "bytes": got,
                    "ms": int((time.monotonic() - started) * 1000),
                    "bps": bps,
                    "error": "" if got else "budget_exhausted",
                    "cached": False,
                    "budget_hit": True,
                },
                bandwidth,
            )
            results[url] = detail
    finally:
        pool.shutdown(wait=False)

    index = {url: i for i, url in enumerate(urls)}
    details = [results[url] for url in urls]
    ordered_details = sorted(
        details,
        key=lambda d: (
            0 if d["meets_threshold"] else (1 if d["ok"] else 2),
            -(d["ratio"] or 0),
            index.get(d["url"], 0),
        ),
    )
    alive = any(d["ok"] for d in details)
    best = ordered_details[0] if ordered_details else {}
    selection = {
        "host": best.get("host", ""),
        "ratio": best.get("ratio"),
        "meets_threshold": bool(best.get("meets_threshold")),
        "threshold": config.PROBE_MIN_RATIO,
        "budget": config.PROBE_BUDGET,
        "budget_hit": any(d.get("budget_hit") for d in details),
        "cached": bool(details) and all(d.get("cached") for d in details),
        "degraded": alive and not any(d["meets_threshold"] for d in details),
    }
    return [d["url"] for d in ordered_details], alive, details, selection


def probe_summary(details: List[Dict[str, Any]]) -> str:
    """把探活明细压成一行，例如 upos-sz-mirrorcoso1 134.5Mbps 9.8x ✓。"""
    if not details:
        return "无候选地址"
    parts = []
    for d in details:
        if d["ok"]:
            speed = d.get("speed_mbps") or 0
            text = "%s %.1fMbps" % (d["host"], speed)
            if d.get("ratio") is not None:
                text += " %.1fx" % d["ratio"]
            if d.get("meets_threshold"):
                text += " ✓"
            if d.get("budget_hit"):
                text += " ~"
            if d.get("cached"):
                text += " cache"
            parts.append(text)
        else:
            parts.append("%s(%s)" % (d["host"], d["error"] or "fail"))
    return "、".join(parts)
