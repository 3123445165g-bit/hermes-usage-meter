"""usage-meter backend — read-only cost / context views for the desktop half.

Data sources (all local and read-only unless noted):
  * ``state.db``           sessions, per-task model usage, messages (tool / file activity)
  * ``logs/agent.log*``    one line per main-loop API call: prompt/cache/output tokens, latency,
                           OpenRouter generation id, upstream provider
  * OpenRouter REST        ``/generation`` (actual billed cost per call), ``/key`` and ``/credits``
                           (account balance + key usage) — network, key read in-process only
  * DeepSeek REST          ``/user/balance``
  * frankfurter.dev        USD→CNY reference rate (ECB)

Nothing here writes to Hermes state; the only file written is this plugin's own cache under
``<HERMES_HOME>/cache/usage-meter/``. API keys never leave this process.
"""

from __future__ import annotations

import contextvars
import hashlib
import json
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator, Optional

from fastapi import HTTPException

# Loaded and hot-reloaded by plugin_api.py (the mounted shim). Public entry points are the GET/POST
# tables at the bottom; each takes the raw query/body values as strings and validates them itself.

PLUGIN_ID = "usage-meter"
_LOCK = threading.RLock()
_LOADED_AT = time.time()


# ── paths ─────────────────────────────────────────────────────────────────────────────────────

# Owner profile of the data being viewed. The desktop's shared backend may have launched under a
# different profile than the focused chat (one `serve` multiplexes multiple profiles), so every
# route takes an explicit `p=<profile>` and reads THAT profile's files.
_OWNER_HOME: contextvars.ContextVar[Optional[Path]] = contextvars.ContextVar("usage_meter_home", default=None)
_PROFILE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def _discover_profiles(require_db: bool = False) -> tuple[str, ...]:
    """Discover configured local Hermes profiles (default first, then profiles/*)."""
    from hermes_constants import get_default_hermes_root
    root = Path(get_default_hermes_root())
    found: list[str] = []

    def ok(home: Path) -> bool:
        if not (home / "config.yaml").exists():
            return False
        return (home / "state.db").exists() if require_db else True

    if ok(root):
        found.append("default")
    profiles_dir = root / "profiles"
    if profiles_dir.is_dir():
        for child in sorted(profiles_dir.iterdir(), key=lambda x: x.name):
            if child.is_dir() and _PROFILE_RE.match(child.name) and ok(child):
                found.append(child.name)
    return tuple(found) or ("default",)


def _bind_profile(p: Optional[str]) -> None:
    if not p:
        return
    if not _PROFILE_RE.match(p):
        raise HTTPException(400, "bad profile")
    from hermes_constants import get_default_hermes_root
    root = Path(get_default_hermes_root())
    home = root if p == "default" else root / "profiles" / p
    if not (home / "config.yaml").exists():
        raise HTTPException(404, f"profile {p} not found")
    _OWNER_HOME.set(home)


def _home() -> Path:
    bound = _OWNER_HOME.get()
    if bound is not None:
        return bound
    from hermes_constants import get_hermes_home
    return Path(get_hermes_home())


def _cache_dir() -> Path:
    d = _home() / "cache" / PLUGIN_ID
    d.mkdir(parents=True, exist_ok=True)
    return d


@contextmanager
def _db() -> Iterator[sqlite3.Connection]:
    path = _home() / "state.db"
    if not path.exists():
        raise HTTPException(503, "state.db not found")
    con = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=5)
    con.row_factory = sqlite3.Row
    try:
        yield con
    finally:
        con.close()


def _secret(name: str) -> Optional[str]:
    """The owner profile's own ``.env`` first (bound via ``p=``), then the request's secret scope."""
    val = None
    if _OWNER_HOME.get() is not None:
        try:
            from agent.secret_scope import load_env_file
            val = load_env_file(_home() / ".env").get(name)
        except Exception:  # health: allow BLE001 -- fall through to the scoped lookup
            val = None
    if not val:
        try:
            from agent.secret_scope import get_secret
            val = get_secret(name)
        except Exception:  # health: allow BLE001 -- older runtimes without secret_scope fall back to env
            val = os.environ.get(name)
    return (val or "").strip() or None


# ── agent.log parsing (incremental, cached per file content) ──────────────────────────────────

_CALL_RE = re.compile(
    r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d),(\d{3}) \w+ \[([^\]]+)\] agent\.conversation_loop: "
    r"API call #(\d+): model=(\S+) provider=(\S+) in=(\d+) out=(\d+) total=\d+ latency=([\d.]+)s"
    r"(?: cache=(\d+)/\d+ \(\d+%\))?(?: write=(\d+))?(?: id=(\S+))?(?: upstream=(.*))?$"
)
_COMP_START_RE = re.compile(
    r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d),\d{3} \w+ (?:\[[^\]]+\] )?agent\.conversation_compression: "
    r"context compression started: session=(\S+) messages=(\d+) tokens=~([\d,]+)"
)
_COMP_DONE_RE = re.compile(
    r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d),\d{3} \w+ (?:\[[^\]]+\] )?agent\.conversation_compression: "
    r"context compression done: session=(\S+) messages=(\d+)->(\d+) rough_tokens=~([\d,]+)"
)
# Timing lines (all tagged with the session id). Tool lines are logged at completion with the
# duration, API call lines likewise, so each gives an interval [ts - duration, ts].
_PFX = r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d),(\d{3}) \w+ \[([^\]]+)\] "
_TOOL_OK_RE = re.compile(_PFX + r"agent\.tool_executor: tool (\S+) completed \(([\d.]+)s, (\d+) chars\)")
_TOOL_ERR_RE = re.compile(_PFX + r"agent\.tool_executor: Tool (\S+) returned error \(([\d.]+)s\)")
_TURN_START_RE = re.compile(_PFX + r"agent\.turn_context: conversation turn: session=\S+ model=(\S+) provider=\S+ "
                            r"platform=(\S+) history=(\d+) msg='(.*)$")
_TURN_END_RE = re.compile(_PFX + r"agent\.conversation_loop: Turn ended: reason=([a-z_]+)(?:\([^)]*\))?.*? "
                          r"api_calls=(\d+)/\d+.*?(?: origin=(\S+))?$")
_TUI_DONE_RE = re.compile(_PFX + r"tui_gateway\.server: tui turn finished: .*? status=(\S+) .*?duration=([\d.]+)s")
_BG_DONE_RE = re.compile(_PFX + r"agent\.background_review: Background review complete: thread=\S+ calls=(\d+)")

# head-hash -> {"size": bytes parsed, "calls": [...], "events": [...]}
_LOG_INDEX: dict[str, dict[str, dict[str, Any]]] = {}


def _ts(stamp: str, ms: str | None = None) -> float:
    base = time.mktime(time.strptime(stamp, "%Y-%m-%d %H:%M:%S"))
    return base + (int(ms) / 1000 if ms else 0.0)


def _parse_timing(line: str, timing: list) -> None:
    if "agent.tool_executor:" in line:
        m = _TOOL_OK_RE.match(line)
        if m:
            stamp, ms, sid, name, dur, chars = m.groups()
            timing.append({"ts": _ts(stamp, ms), "sid": sid, "kind": "tool", "name": name, "dur": float(dur),
                           "chars": int(chars), "error": False})
            return
        m = _TOOL_ERR_RE.match(line)
        if m:
            stamp, ms, sid, name, dur = m.groups()
            timing.append({"ts": _ts(stamp, ms), "sid": sid, "kind": "tool", "name": name, "dur": float(dur),
                           "chars": 0, "error": True})
    elif "conversation turn:" in line:
        m = _TURN_START_RE.match(line)
        if m:
            stamp, ms, sid, model, platform, history, msg = m.groups()
            timing.append({"ts": _ts(stamp, ms), "sid": sid, "kind": "turn_start", "model": model,
                           "platform": platform, "history": int(history), "msg": msg.rstrip("'")[:120]})
    elif "Turn ended:" in line:
        m = _TURN_END_RE.match(line)
        if m:
            stamp, ms, sid, reason, api_calls, origin = m.groups()
            timing.append({"ts": _ts(stamp, ms), "sid": sid, "kind": "turn_end", "reason": reason,
                           "api_calls": int(api_calls), "origin": origin or ""})
    elif "tui turn finished:" in line:
        m = _TUI_DONE_RE.match(line)
        if m:
            stamp, ms, sid, status, dur = m.groups()
            timing.append({"ts": _ts(stamp, ms), "sid": sid, "kind": "tui_done", "status": status, "dur": float(dur)})
    elif "Background review complete" in line:
        m = _BG_DONE_RE.match(line)
        if m:
            stamp, ms, sid, calls = m.groups()
            timing.append({"ts": _ts(stamp, ms), "sid": sid, "kind": "bg_done", "calls": int(calls)})


def _parse_chunk(text: str, ent: dict[str, Any]) -> None:
    calls, events, timing = ent["calls"], ent["events"], ent["timing"]
    for line in text.splitlines():
        # Every matcher is anchored at the line start, so a tool line whose logged OUTPUT happens to
        # contain "API call #" falls through to the timing parser instead of being misread or lost.
        if "agent.conversation_loop: API call #" in line:
            m = _CALL_RE.match(line)
            if m:
                stamp, ms, sid, n, model, provider, prompt, out, lat, cr, cw, gen, up = m.groups()
                calls.append({
                    "ts": _ts(stamp, ms), "sid": sid, "n": int(n), "model": model, "provider": provider,
                    "prompt": int(prompt), "out": int(out), "lat": float(lat),
                    "cr": int(cr or 0), "cw": int(cw or 0), "gen": gen or None, "up": (up or "").strip() or None,
                })
                continue
        if "agent.conversation_compression: context compression" in line:
            m = _COMP_START_RE.match(line)
            if m:
                events.append({"ts": _ts(m.group(1)), "kind": "compress_start", "sid": m.group(2),
                               "messages": int(m.group(3)), "tokens": int(m.group(4).replace(",", ""))})
                continue
            m = _COMP_DONE_RE.match(line)
            if m:
                events.append({"ts": _ts(m.group(1)), "kind": "compress_done", "sid": m.group(2),
                               "before": int(m.group(3)), "after": int(m.group(4)),
                               "tokens": int(m.group(5).replace(",", ""))})
                continue
        if "] agent." in line or "] tui_gateway." in line:
            _parse_timing(line, timing)


def _log_files(log_dir: Path) -> list[Path]:
    def order(p: Path) -> int:
        suffix = p.name[len("agent.log"):]
        return -int(suffix[1:]) if suffix.startswith(".") and suffix[1:].isdigit() else 0
    files = [p for p in log_dir.glob("agent.log*") if p.is_file() and (p.name == "agent.log" or p.name[10:].isdigit())]
    return sorted(files, key=order)  # oldest rotation first, live file last


def _scan_all() -> tuple[list[dict], list[dict], list[dict]]:
    home_key = str(_home())
    log_dir = _home() / "logs"
    with _LOCK:
        idx = _LOG_INDEX.setdefault(home_key, {})
        live: set[str] = set()
        calls: list[dict] = []
        events: list[dict] = []
        timing: list[dict] = []
        for f in _log_files(log_dir):
            try:
                size = f.stat().st_size
                with open(f, "rb") as fh:
                    head = fh.read(256)
                    if len(head) < 256:
                        continue
                    key = hashlib.sha1(head).hexdigest()
                    ent = idx.get(key)
                    if ent is None or ent["size"] > size:
                        ent = {"size": 0, "calls": [], "events": [], "timing": []}
                    if size > ent["size"]:
                        fh.seek(ent["size"])
                        chunk = fh.read(size - ent["size"])
                        cut = chunk.rfind(b"\n") + 1
                        if cut:
                            _parse_chunk(chunk[:cut].decode("utf-8", errors="replace"), ent)
                            ent["size"] += cut
            except OSError:
                continue
            idx[key] = ent
            live.add(key)
            calls.extend(ent["calls"])
            events.extend(ent["events"])
            timing.extend(ent["timing"])
        for stale in [k for k in idx if k not in live]:
            del idx[stale]
    calls.sort(key=lambda c: c["ts"])
    events.sort(key=lambda e: e["ts"])
    timing.sort(key=lambda e: e["ts"])
    return calls, events, timing


def _scan_logs() -> tuple[list[dict], list[dict]]:
    calls, events, _ = _scan_all()
    return calls, events


# ── pricing (Hermes' own resolver, cached) ────────────────────────────────────────────────────

_PRICE_CACHE: dict[tuple[str, str], tuple[float, Optional[dict]]] = {}
_PRICE_TTL = 6 * 3600


def _entry_to_rates(e: Any) -> Optional[dict]:
    if e is None:
        return None
    f = lambda v: float(v) if v is not None else None  # noqa: E731
    return {
        "input": f(e.input_cost_per_million), "output": f(e.output_cost_per_million),
        "cache_read": f(e.cache_read_cost_per_million), "cache_write": f(e.cache_write_cost_per_million),
        "request": f(e.request_cost), "source": e.source, "tier": e.tier_threshold_tokens,
        "input_above": f(e.input_cost_per_million_above), "output_above": f(e.output_cost_per_million_above),
        "cache_read_above": f(e.cache_read_cost_per_million_above),
        "cache_write_above": f(e.cache_write_cost_per_million_above),
    }


def _rates(model: str, provider: str, upstream: Optional[str] = None, ts: Optional[float] = None) -> Optional[dict]:
    """Rates for one call. For OpenRouter the model-catalog price is only a headline: it describes
    the cheapest listed endpoint, while each call is billed at the endpoint that actually served it
    (``upstream=`` on the log line / ``provider`` on the generation record) — often 1.5–6x higher,
    and cache reads differ by up to 30x across endpoints. Prefer that endpoint's price."""
    if provider == "openrouter" and upstream:
        r = _endpoint_rates(model, upstream, ts)
        if r:
            return r
    key = (model, provider)
    now = time.time()
    hit = _PRICE_CACHE.get(key)
    if hit and hit[0] > now:
        return hit[1]
    rates = None
    try:
        from agent.usage_pricing import get_pricing_entry
        rates = _entry_to_rates(get_pricing_entry(model, provider=provider))
        if rates is None and ":" in model:  # OpenRouter routing suffixes (:nitro / :floor) share base pricing
            rates = _entry_to_rates(get_pricing_entry(model.split(":", 1)[0], provider=provider))
            if rates:
                rates["source"] = f"{rates['source']} (base model)"
    except Exception:  # health: allow BLE001 -- pricing lookups touch the network; a miss means "unknown", not a 500
        rates = None
    _PRICE_CACHE[key] = (now + (_PRICE_TTL if rates else 600), rates)
    return rates


# ── OpenRouter per-endpoint pricing (the price the served upstream actually bills) ────────────

_EP_CACHE: dict[str, dict[str, dict]] = {}
# Short TTL on purpose: upstream endpoints can reprice intra-day (sometimes shifting >10% within a
# few hours), so a multi-hour snapshot lags actual billing. The endpoints API needs no auth, so
# refetching hourly is free. `_cal_rates` below covers the gap that remains inside the TTL.
_EP_TTL = 3600
_DAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")


def _ep_store() -> dict[str, dict]:
    key = str(_home())
    with _LOCK:
        if key not in _EP_CACHE:
            path = _cache_dir() / "endpoints.json"
            try:
                _EP_CACHE[key] = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                _EP_CACHE[key] = {}
        return _EP_CACHE[key]


def _endpoints(model: str) -> dict[str, dict]:
    """``{provider_name: pricing}`` for one OpenRouter model, cached 6h on disk. The endpoints API
    needs no auth, so this works for every profile (no key read)."""
    store = _ep_store()
    hit = store.get(model)
    now = time.time()
    if hit and now - hit.get("fetched", 0) < _EP_TTL:
        return hit.get("eps") or {}
    try:
        body = _http_json(f"https://openrouter.ai/api/v1/models/{model}/endpoints", timeout=12)
        eps = {(ep.get("provider_name") or ""): (ep.get("pricing") or {})
               for ep in ((body.get("data") or {}).get("endpoints") or [])}
        if not eps:
            raise ValueError("no endpoints")
    except Exception:  # health: allow BLE001 -- keep the last good table; a miss just falls back to catalog price
        return (hit or {}).get("eps") or {}
    with _LOCK:
        store[model] = {"fetched": now, "eps": eps}
    try:
        path = _cache_dir() / "endpoints.json"
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(store, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass
    return eps


def _window(pricing: dict, ts: Optional[float]) -> dict:
    """Pricing with the request's time-window override applied. OpenRouter publishes `overrides`
    bands as utc_days + utc_start/utc_end in hundredths of an hour since UTC midnight (``100`` =
    01:00 UTC; ``utc_end: 0`` = end of day) — e.g. this model doubled between 01:00–04:00 and
    06:00–10:00 UTC on weekdays. A band may patch only some buckets, so merge over the base."""
    ovs = pricing.get("overrides") or []
    if not ovs or ts is None:
        return pricing
    t = datetime.fromtimestamp(ts, timezone.utc)  # ts is a local epoch; parse it as UTC wall time
    day = _DAYS[t.weekday()]
    ch = (t.hour * 60 + t.minute) * 100 / 60.0
    for ov in ovs:
        # `min_prompt_tokens` is a long-context tier, not a time band; treating it as a time window
        # would apply the higher rate around the clock. Tier pricing is handled below.
        if not any(k in ov for k in ("utc_days", "utc_start", "utc_end")):
            continue
        days = [str(d).lower() for d in (ov.get("utc_days") or [])]
        if days and day not in days:
            continue
        lo = float(ov.get("utc_start") or 0)
        hi = float(ov.get("utc_end") or 0) or 2400.0
        if lo <= ch < hi:
            return {**pricing, **{k: v for k, v in ov.items()
                                  if k not in ("utc_days", "utc_start", "utc_end")}}
    return pricing


def _rates_from_pricing(pricing: dict, ts: Optional[float], label: str) -> Optional[dict]:
    def per_million(src: dict, *keys: str) -> Optional[float]:
        # OpenRouter quotes USD per token as a string; the estimate works in USD per million.
        for k in keys:
            raw = src.get(k)
            if raw not in (None, ""):
                try:
                    return float(raw) * 1e6
                except (TypeError, ValueError):
                    return None
        return None

    def to_rates(src: dict) -> Optional[dict]:
        inp, out = per_million(src, "prompt", "input"), per_million(src, "completion", "output")
        if inp is None and out is None:
            return None
        return {"input": inp, "output": out, "cache_read": per_million(src, "input_cache_read", "cache_read"),
                "cache_write": per_million(src, "input_cache_write", "cache_write"),
                "request": None, "source": label, "tier": None, "input_above": None, "output_above": None,
                "cache_read_above": None, "cache_write_above": None}

    p = _window(pricing, ts)
    rates = to_rates(p)
    if rates is None:
        return None
    # Long-context tiers (`min_prompt_tokens`) keep the base rates below the threshold and expose the
    # surcharge as *_above; _estimate switches to them when the prompt exceeds `tier`.
    tiers = []
    for ov in pricing.get("overrides") or []:
        try:
            threshold = int(ov.get("min_prompt_tokens"))
        except (TypeError, ValueError):
            continue
        above = to_rates({**p, **{k: v for k, v in ov.items() if k != "min_prompt_tokens"}})
        if above is not None:
            tiers.append((threshold, above))
    if tiers:
        threshold, above = min(tiers, key=lambda item: item[0])
        rates["tier"] = threshold
        for key in ("input", "output", "cache_read", "cache_write"):
            rates[f"{key}_above"] = above[key]
    return rates


def _endpoint_rates(model: str, upstream: str, ts: Optional[float]) -> Optional[dict]:
    """Rates for the endpoint that served the call, plus the effective local time window."""
    for name in (model, model.split(":", 1)[0]):
        eps = _endpoints(name)
        if not eps:
            continue
        pricing = eps.get(upstream)
        if pricing:
            r = _rates_from_pricing(pricing, ts, f"endpoints:{upstream}")
            if r:
                return r
        # Provider names differ in case/spacing between log lines and the catalog.
        want = upstream.strip().lower()
        for prov, pr in eps.items():
            if prov.strip().lower() == want:
                r = _rates_from_pricing(pr, ts, f"endpoints:{prov}")
                if r:
                    return r
        break
    return None


def _fit3(rows: list[tuple[int, int, int, float]]) -> Optional[tuple[float, float, float, float]]:
    """Least squares ``cost = a*uncached + b*cached + c*out`` (USD per token, solve in per-M).

    Returns ``(a, b, c, median_abs_pct_error)`` or None when the system is degenerate (e.g. every
    sample has zero real output, which makes ``c`` unidentifiable)."""
    n = 3
    ata = [[sum(r[i] * r[j] for r in rows) for j in range(n)] for i in range(n)]
    aty = [sum(r[i] * r[3] for r in rows) for i in range(n)]
    m = [ata[i] + [aty[i]] for i in range(n)]
    for i in range(n):
        p = max(range(i, n), key=lambda q: abs(m[q][i]))
        m[i], m[p] = m[p], m[i]
        if abs(m[i][i]) < 1e-6:
            return None
        for q in range(n):
            if q != i:
                f = m[q][i] / m[i][i]
                for k in range(i, n + 1):
                    m[q][k] -= f * m[i][k]
    sol = [m[i][n] / m[i][i] for i in range(n)]
    if any(v < 0 for v in sol):  # a negative rate means the samples are too uniform to separate
        return None
    errs = []
    for r in rows:
        pred = sum(r[i] * sol[i] for i in range(n))
        if r[3]:
            errs.append(abs(pred - r[3]) / r[3] * 100)
    errs.sort()
    return (*sol, errs[len(errs) // 2] if errs else 999.0)


_CAL_CACHE: dict[tuple, dict] = {}
_CAL_TTL = 600.0            # re-fit every 10 min: new generations land continuously
_CAL_WINDOW = 3 * 3600.0    # only calls made +/-3 h from the one being estimated
_CAL_MIN_N = 4              # below this the fit is not worth trusting
_CAL_MAX_ERR = 6.0          # reject a fit whose median per-call error is worse than this (%)
_GEN_TS: dict[str, tuple[dict[str, float], float]] = {}


def _gen_ts_map() -> dict[str, float]:
    """``generation id -> call timestamp`` from agent.log. A record's ``checked`` field is when it
    was reconciled, not when the call ran — a backfill today of yesterday's calls would otherwise
    look like it happened now and land in the wrong fit window."""
    key = str(_home())
    now = time.time()
    hit = _GEN_TS.get(key)
    if hit and hit[1] > now:
        return hit[0]
    try:
        calls, _ = _scan_logs()
    except Exception:  # health: allow BLE001 -- no log index just means "fall back to checked"
        return hit[0] if hit else {}
    m = {c["gen"]: c["ts"] for c in calls if c.get("gen")}
    with _LOCK:
        _GEN_TS[key] = (m, now + _CAL_TTL)
    return m


def _model_family(model: str) -> str:
    """``deepseek/deepseek-v4.1-flash-1017`` and ``deepseek/deepseek-v4.1-flash-20261017`` are the
    same weights under an alias and its dated name, and /generation reports the dated one while
    agent.log carries the alias — so match on the family, not the exact string."""
    s = (model or "").split(":", 1)[0].strip().lower()
    s = re.sub(r"-(?:19|20)\d{6}$", "", s)
    return re.sub(r"-\d{4}$", "", s)


def _cal_rates(model: str, upstream: Optional[str], ts: Optional[float]) -> Optional[dict]:
    """Rates implied by the calls around `ts` whose real charge OpenRouter already reported.

    The endpoint table is only a snapshot: endpoints can reprice intra-day, so billing a call at a
    price fetched later drifts in either direction. Every reconciled ``/generation`` record carries
    native token counts and ``total_cost``, so a 3-parameter least-squares fit of nearby records
    recovers the rate that was actually billed at that moment — no price history needed."""
    if not upstream or ts is None:
        return None
    want_model = _model_family(model)
    want_prov = upstream.strip().lower()
    key = (want_model, want_prov, int(ts // 1800))
    now = time.time()
    hit = _CAL_CACHE.get(key)
    if hit is not None and hit["until"] > now:
        return hit["val"]
    ts_map = _gen_ts_map()
    rows: list[tuple[int, int, int, float]] = []
    for gen, rec in _gen_cache().items():
        if rec.get("cost") is None or not rec.get("cost"):
            continue
        if _model_family(rec.get("model") or "") != want_model:
            continue
        if (rec.get("provider") or "").strip().lower() != want_prov:
            continue
        when = ts_map.get(gen) or rec.get("cts") or rec.get("checked") or 0
        if abs(when - ts) > _CAL_WINDOW:
            continue
        np_ = rec.get("np") or 0
        if np_ <= 0:
            continue
        rows.append((max(0, np_ - (rec.get("ncached") or 0)), rec.get("ncached") or 0,
                     rec.get("nc") or 0, float(rec["cost"])))
    val = None
    if len(rows) >= _CAL_MIN_N:
        if len(rows) > 400:
            rows.sort(key=lambda r: -r[3])
            rows = rows[:400]
        fit = _fit3(rows)
        if fit and fit[3] <= _CAL_MAX_ERR:
            val = {"input": fit[0] * 1e6, "cache_read": fit[1] * 1e6, "output": fit[2] * 1e6,
                   "n": len(rows), "err": fit[3], "src": f"cal:{upstream}(n={len(rows)})"}
    with _LOCK:
        if len(_CAL_CACHE) > 512:
            _CAL_CACHE.clear()
        _CAL_CACHE[key] = {"until": now + _CAL_TTL, "val": val}
    return val


def _estimate(call: dict) -> Optional[dict]:
    upstream = call.get("up")
    if not upstream and call.get("gen"):
        upstream = (_actual(call["gen"]) or {}).get("provider")
    r = _rates(call["model"], call["provider"], upstream, call.get("ts"))
    if not r:
        return None
    if call.get("provider") == "openrouter":
        cal = _cal_rates(call["model"], upstream, call.get("ts"))
        if cal:
            # The fit solves cost = input*(native_prompt - native_cached) + cache_read*native_cached
            # + output*native, so its `input` coefficient already contains whatever cache-write
            # billing applied (writes are inside the uncached bucket). Billing the log's cache-write
            # tokens again at the endpoint list price would double-count them. Use the fitted rate
            # for writes too.
            r = {**r, "input": cal["input"], "cache_read": cal["cache_read"], "output": cal["output"],
                 "cache_write": cal["input"],
                 "input_above": None, "cache_read_above": None, "output_above": None, "cache_write_above": None,
                 "source": f"{r.get('source')}+{cal['src']}"}
    above = bool(r["tier"]) and call["prompt"] > r["tier"]
    uncached = max(0, call["prompt"] - call["cr"] - call["cw"])
    approx = False

    def rate(name: str) -> float:
        nonlocal approx
        val = r.get(f"{name}_above") if above and r.get(f"{name}_above") is not None else r.get(name)
        if val is None:
            approx = True
            val = r.get("input") or 0.0
        return val

    parts = {
        "input": uncached * rate("input") / 1e6,
        "cache_read": call["cr"] * rate("cache_read") / 1e6 if call["cr"] else 0.0,
        "cache_write": call["cw"] * rate("cache_write") / 1e6 if call["cw"] else 0.0,
        "output": call["out"] * rate("output") / 1e6,
    }
    total = sum(parts.values()) + (r.get("request") or 0.0)
    # What the same prompt would have cost with no cache at all (cache reads/writes at input rate).
    no_cache = (call["prompt"] * (r.get("input") or 0.0) + call["out"] * rate("output")) / 1e6
    return {**{k: round(v, 8) for k, v in parts.items()}, "total": round(total, 8),
            "no_cache": round(no_cache, 8), "approx": approx, "src": r.get("source")}


# ── actual cost cache (OpenRouter /generation) ────────────────────────────────────────────────

_GEN_CACHE: dict[str, dict[str, dict]] = {}
_GEN_MTIME: dict[str, int] = {}


def _gen_path() -> Path:
    return _cache_dir() / "generations.json"


def _gen_cache() -> dict[str, dict]:
    """Per-profile generation cache, reloaded when another writer touched the file.

    The desktop backend, one-off backfills and the tests can all write this cache; the backend used
    to keep its in-memory snapshot forever and silently overwrite records added elsewhere. The mtime
    check (plus merge-on-write below) keeps a long-running backend and external writers coherent.
    """
    key = str(_home())
    path = _gen_path()
    with _LOCK:
        try:
            mtime = path.stat().st_mtime_ns if path.exists() else 0
        except OSError:
            mtime = 0
        loaded = _GEN_CACHE.get(key)
        if loaded is None or _GEN_MTIME.get(key) != mtime:
            disk: dict[str, dict] = {}
            try:
                disk = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                disk = {}
            if loaded is None:
                merged = disk
            else:
                merged = {**loaded, **disk}  # disk wins on conflict; both sides' new records survive
            _GEN_CACHE[key] = merged
            _GEN_MTIME[key] = mtime
        return _GEN_CACHE[key]


def _save_gen_cache() -> None:
    with _LOCK:
        data = _gen_cache()
        path = _gen_path()
        disk: dict[str, dict] = {}
        try:
            disk = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
        merged = {**disk, **data}  # merge-on-write: never drop a record written by another process
        if merged != data:
            data.clear()
            data.update(merged)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, path)
        try:
            _GEN_MTIME[str(_home())] = path.stat().st_mtime_ns
        except OSError:
            pass


# ── actual cost cache (OpenRouter /videos asynchronous jobs) ─────────────────────────────────

_MEDIA_CACHE: dict[str, dict[str, dict]] = {}
_MEDIA_MTIME: dict[str, int] = {}


def _media_path() -> Path:
    return _cache_dir() / "media.json"


def _media_cache() -> dict[str, dict]:
    """Per-profile video-job cache with the same multi-writer guarantees as generations.json."""
    key = str(_home())
    path = _media_path()
    with _LOCK:
        try:
            mtime = path.stat().st_mtime_ns if path.exists() else 0
        except OSError:
            mtime = 0
        loaded = _MEDIA_CACHE.get(key)
        if loaded is None or _MEDIA_MTIME.get(key) != mtime:
            try:
                disk = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                disk = {}
            _MEDIA_CACHE[key] = disk if loaded is None else {**loaded, **disk}
            _MEDIA_MTIME[key] = mtime
        return _MEDIA_CACHE[key]


def _save_media_cache() -> None:
    with _LOCK:
        data = _media_cache()
        path = _media_path()
        try:
            disk = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            disk = {}
        merged = {**disk, **data}
        if merged != data:
            data.clear()
            data.update(merged)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, path)
        try:
            _MEDIA_MTIME[str(_home())] = path.stat().st_mtime_ns
        except OSError:
            pass


def _fetch_video(job_id: str, key: str) -> tuple[str, Optional[dict]]:
    try:
        body = _http_json(f"https://openrouter.ai/api/v1/videos/{job_id}", key)
        data = body.get("data") if isinstance(body, dict) and isinstance(body.get("data"), dict) else body
        usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
        cost = usage.get("cost") if usage.get("cost") is not None else data.get("total_cost")
        rec = {"cost": cost, "model": data.get("model"), "provider": "openrouter",
               "status": data.get("status"), "generation_id": data.get("generation_id"),
               "checked": time.time()}
    except urllib.error.HTTPError as exc:
        return job_id, {"missing": exc.code, "checked": time.time()}
    except Exception:
        return job_id, None
    return job_id, rec


def _reconcile_videos(jobs: list[tuple[str, float]], limit: int) -> dict:
    unique = {job: ts for job, ts in jobs if job and not job.startswith("message:")}
    key = _secret("OPENROUTER_API_KEY")
    if not key:
        return {"video_fetched": 0, "video_missing": 0, "video_remaining": len(unique),
                "video_error": "OPENROUTER_API_KEY 未配置"}
    cache = _media_cache()
    now = time.time()
    todo = []
    for job, ts in unique.items():
        hit = cache.get(job)
        if hit is None or (hit.get("cost") is None and not hit.get("missing")):
            todo.append(job)
        elif hit.get("missing") and now - ts < 3600 and now - hit.get("checked", 0) > 120:
            todo.append(job)
    # Newest jobs first, matching text-generation reconciliation.
    todo.sort(key=lambda job: -unique[job])
    batch = todo[:limit]
    fetched = missing = 0
    if batch:
        with ThreadPoolExecutor(max_workers=8) as pool:
            for job, rec in pool.map(lambda j: _fetch_video(j, key), batch):
                if rec is None:
                    continue
                with _LOCK:
                    old = cache.get(job)
                    if rec.get("cost") is None and old and old.get("cost") is not None:
                        continue
                    cache[job] = rec
                if rec.get("cost") is not None:
                    fetched += 1
                else:
                    missing += 1
        _save_media_cache()
    return {"video_fetched": fetched, "video_missing": missing,
            "video_remaining": max(0, len(todo) - len(batch))}


def _http_json(url: str, key: Optional[str] = None, timeout: float = 15) -> Any:
    headers = {"Accept": "application/json", "User-Agent": "hermes-usage-meter/1.0"}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _fetch_generation(gen_id: str, key: str) -> tuple[str, Optional[dict]]:
    try:
        data = _http_json(f"https://openrouter.ai/api/v1/generation?id={gen_id}", key).get("data") or {}
    except urllib.error.HTTPError as exc:
        return gen_id, {"missing": exc.code, "checked": time.time()}
    except Exception:  # health: allow BLE001 -- transient network failure: retry on the next reconcile
        return gen_id, None
    return gen_id, {
        "cost": data.get("total_cost"), "provider": data.get("provider_name"), "model": data.get("model"),
        "np": data.get("native_tokens_prompt"), "nc": data.get("native_tokens_completion"),
        "ncached": data.get("native_tokens_cached"), "nr": data.get("native_tokens_reasoning"),
        "discount": data.get("cache_discount"), "gt": data.get("generation_time"),
        # Server-side timing. `latency` is documented as "total latency" but measures ≈ time to first
        # token (3–8 s regardless of output length on this machine); `generation_time` runs from
        # dispatching upstream until the body ended, so it includes that first-token wait.
        "ttft": data.get("latency"),
        "tier": data.get("service_tier"), "checked": time.time(),
    }


def _actual(gen: Optional[str]) -> Optional[dict]:
    if not gen:
        return None
    hit = _gen_cache().get(gen)
    return hit if hit and hit.get("cost") is not None else None


def _reconcile(gens: list[tuple[str, float]], limit: int) -> dict:
    key = _secret("OPENROUTER_API_KEY")
    if not key:
        return {"ok": False, "error": "OPENROUTER_API_KEY 未配置", "fetched": 0, "remaining": len(gens)}
    cache = _gen_cache()
    now = time.time()
    todo = []
    for gen, ts in gens:
        hit = cache.get(gen)
        if hit is None or (hit.get("cost") is None and not hit.get("missing")):
            todo.append(gen)
        elif hit.get("cost") is not None and "ttft" not in hit:
            todo.append(gen)  # cached before timing fields were kept: backfill once
        elif hit.get("missing") and now - ts < 3600 and now - hit.get("checked", 0) > 120:
            todo.append(gen)  # a fresh call can 404 until OpenRouter finishes accounting it
    batch = todo[:limit]
    fetched = missing = 0
    if batch:
        with ThreadPoolExecutor(max_workers=8) as pool:
            for gen, rec in pool.map(lambda g: _fetch_generation(g, key), batch):
                if rec is None:
                    continue
                with _LOCK:
                    old = cache.get(gen)
                    if rec.get("cost") is None and old and old.get("cost") is not None:
                        old["ttft"] = None  # backfill failed: keep the known cost, don't retry forever
                        continue
                    cache[gen] = rec
                if rec.get("cost") is not None:
                    fetched += 1
                else:
                    missing += 1
        _save_gen_cache()
    return {"ok": True, "fetched": fetched, "missing": missing, "remaining": max(0, len(todo) - len(batch))}


# ── session helpers ───────────────────────────────────────────────────────────────────────────

def _lineage(con: sqlite3.Connection, sid: str) -> list[str]:
    """Compression segments of one conversation, oldest first (compression rotates the session id)."""
    chain = [sid]
    cur = sid
    for _ in range(64):
        row = con.execute("SELECT parent_session_id FROM sessions WHERE id=?", (cur,)).fetchone()
        parent = row and row[0]
        if not parent:
            break
        prow = con.execute("SELECT end_reason FROM sessions WHERE id=?", (parent,)).fetchone()
        if not prow or prow[0] != "compression":
            break
        chain.insert(0, parent)
        cur = parent
    cur = sid
    for _ in range(64):
        row = con.execute("SELECT end_reason FROM sessions WHERE id=?", (cur,)).fetchone()
        if not row or row[0] != "compression":
            break
        child = con.execute(
            "SELECT id FROM sessions WHERE parent_session_id=? AND source!='subagent' ORDER BY started_at LIMIT 1",
            (cur,)).fetchone()
        if not child:
            break
        chain.append(child[0])
        cur = child[0]
    return chain


def _subagents(con: sqlite3.Connection, roots: list[str]) -> list[dict]:
    out, frontier, seen = [], list(roots), set(roots)
    while frontier:
        marks = ",".join("?" * len(frontier))
        rows = con.execute(
            f"SELECT id, title, model, parent_session_id, started_at, api_call_count, estimated_cost_usd, "
            f"input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM sessions "
            f"WHERE parent_session_id IN ({marks}) AND source='subagent' ORDER BY started_at", frontier).fetchall()
        frontier = []
        for r in rows:
            if r["id"] in seen:
                continue
            seen.add(r["id"])
            frontier.append(r["id"])
            out.append({"id": r["id"], "title": (r["title"] or "").removeprefix("Subagent: "), "model": r["model"],
                        "parent": r["parent_session_id"], "started_at": r["started_at"],
                        "calls": r["api_call_count"] or 0, "est": r["estimated_cost_usd"] or 0.0,
                        "tokens": sum((r[k] or 0) for k in ("input_tokens", "output_tokens",
                                                            "cache_read_tokens", "cache_write_tokens"))})
    return out


def _session_row(con: sqlite3.Connection, sid: str) -> Optional[dict]:
    r = con.execute("SELECT * FROM sessions WHERE id=?", (sid,)).fetchone()
    if not r:
        return None
    keys = ("id", "source", "title", "model", "billing_provider", "started_at", "ended_at", "end_reason",
            "last_activity_at", "message_count", "tool_call_count", "api_call_count", "input_tokens",
            "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens",
            "estimated_cost_usd", "actual_cost_usd", "cost_status", "cost_source", "cwd", "parent_session_id")
    return {k: r[k] for k in keys if k in r.keys()}


def _call_view(c: dict, i: int) -> dict:
    est = _estimate(c)
    act = _actual(c.get("gen"))
    return {"i": i, "ts": c["ts"], "sid": c["sid"], "n": c["n"], "model": c["model"], "provider": c["provider"],
            "up": (act or {}).get("provider") or c["up"], "prompt": c["prompt"], "out": c["out"], "cr": c["cr"],
            "cw": c["cw"], "uncached": max(0, c["prompt"] - c["cr"] - c["cw"]), "lat": c["lat"], "gen": c["gen"],
            "est": est, "est_src": (est or {}).get("src"), "actual": (act or {}).get("cost"),
            "reasoning": (act or {}).get("nr")}


def _sum_calls(views: list[dict]) -> dict:
    t = {"calls": len(views), "prompt": 0, "out": 0, "cr": 0, "cw": 0, "uncached": 0, "lat": 0.0,
         "est": 0.0, "est_input": 0.0, "est_cache_read": 0.0, "est_cache_write": 0.0, "est_output": 0.0,
         "no_cache": 0.0, "est_unknown": 0, "actual": 0.0, "actual_known": 0, "actual_est_twin": 0.0,
         "with_gen": 0}
    for v in views:
        for k in ("prompt", "out", "cr", "cw", "uncached", "lat"):
            t[k] += v[k]
        if v["est"]:
            t["est"] += v["est"]["total"]
            t["no_cache"] += v["est"]["no_cache"]
            for part in ("input", "cache_read", "cache_write", "output"):
                t[f"est_{part}"] += v["est"][part]
        else:
            t["est_unknown"] += 1
        if v["gen"]:
            t["with_gen"] += 1
        if v["actual"] is not None:
            t["actual"] += v["actual"]
            t["actual_known"] += 1
            t["actual_est_twin"] += (v["est"] or {}).get("total", 0.0)
    t["cache_hit_pct"] = round(100 * t["cr"] / t["prompt"], 1) if t["prompt"] else None
    return t


def _model_bucket(model: str) -> dict:
    """One model's actual-first cost, with enough provenance for session and history views."""
    return {"model": model, "calls": 0, "log_calls": 0, "est": 0.0, "used": 0.0,
            "tokens": 0, "prompt": 0, "out": 0, "cr": 0, "actual": 0.0,
            "actual_known": 0, "unpriced": 0, "lat": 0.0, "aux_est": 0.0, "sub_est": 0.0,
            "media_est": 0.0}


def _model_add_call(m: dict, c: dict, est: Optional[dict], real: Optional[float]) -> None:
    cost = (est or {}).get("total", 0.0)
    m["calls"] += 1
    m["log_calls"] += 1
    m["est"] += cost
    m["used"] += real if real is not None else cost
    m["tokens"] += c["prompt"] + c["out"]
    m["prompt"] += c["prompt"]
    m["out"] += c["out"]
    m["cr"] += c["cr"]
    m["lat"] += c["lat"]
    if est is None:
        m["unpriced"] += 1
    if real is not None:
        m["actual"] += real
        m["actual_known"] += 1


def _model_add_aux(m: dict, tokens: int, calls: int, est: float, field: str = "aux_est") -> None:
    """Auxiliary tasks and subagents only have DB estimates, never pretend they are actuals."""
    m["calls"] += calls
    m["tokens"] += tokens
    m["est"] += est
    m["used"] += est
    m[field] += est


def _model_add_media(m: dict, row: dict) -> None:
    """Media generation has no chat-log tokens; its provider charge replaces any residual estimate."""
    m["calls"] += row["calls"]
    m["tokens"] += row["tokens"]
    m["est"] += row["est"]
    m["used"] += row["used"]
    m["actual"] += row["actual"]
    m["actual_known"] += row["actual_known"]
    m["unpriced"] += row["unpriced"]
    m["media_est"] += row["est"]


def _session_models(views: list[dict], tasks: list[dict], subs: list[dict], media: Optional[list[dict]] = None) -> list[dict]:
    """Per-model spend for the whole session view: logs + auxiliary tasks + media + subagents."""
    models: dict[str, dict] = {}
    for v in views:
        m = models.setdefault(v["model"], _model_bucket(v["model"]))
        _model_add_call(m, v, v["est"], v["actual"])
    for t in tasks:
        if t["task"] in ("main", "background_review", "image_generation"):
            continue
        m = models.setdefault(t["model"], _model_bucket(t["model"]))
        _model_add_aux(m, t["tokens"], t["calls"], t["est"])
    for row in media or []:
        m = models.setdefault(row["model"], _model_bucket(row["model"]))
        _model_add_media(m, row)
    for s in subs:
        m = models.setdefault(s["model"], _model_bucket(s["model"]))
        _model_add_aux(m, s["tokens"], s["calls"], s["est"], "sub_est")
    return sorted(models.values(), key=lambda m: -m["used"])


def _tasks(con: sqlite3.Connection, ids: list[str]) -> list[dict]:
    marks = ",".join("?" * len(ids))
    rows = con.execute(
        f"SELECT task, model, SUM(api_call_count) calls, SUM(input_tokens) i, SUM(output_tokens) o, "
        f"SUM(cache_read_tokens) cr, SUM(cache_write_tokens) cw, SUM(estimated_cost_usd) est, "
        f"SUM(actual_cost_usd) act FROM session_model_usage WHERE session_id IN ({marks}) "
        f"GROUP BY task, model ORDER BY est DESC", ids).fetchall()
    return [{"task": r["task"] or "main", "model": r["model"], "calls": r["calls"] or 0,
             "tokens": (r["i"] or 0) + (r["o"] or 0) + (r["cr"] or 0) + (r["cw"] or 0),
             "est": r["est"] or 0.0, "actual": r["act"] or 0.0} for r in rows]


def _media_cost(payload: dict) -> Optional[float]:
    """Provider-reported USD charge from a media tool result; zero is a real, known charge."""
    usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else {}
    for value in (payload.get("cost_usd"), payload.get("cost"), payload.get("total_cost"), usage.get("cost")):
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return float(value)
    return None


def _terminal_video_jobs(content: str) -> list[tuple[str, Optional[float], tuple[str, ...]]]:
    """OpenRouter jobs actually submitted by ``or_video_generate.py`` in a terminal result.

    Merely reading or searching an old transcript is not enough: require a submit marker (or the
    original submit JSON). Inline cost is attributed only when the result names exactly one job;
    multi-job logs are reconciled through the API instead of guessing which DONE line owns a cost.
    Legacy responses have a 20-char video ``id`` plus a ``gen-vid-...`` alias; query the real id.
    """
    try:
        outer = json.loads(content or "{}")
    except ValueError:
        outer = None
    text = str(outer.get("output") or "") if isinstance(outer, dict) else content
    if "submitted" not in text and "generation_id" not in text:
        return []
    pairs = re.findall(
        r"[\"']id[\"']\s*:\s*[\"']([A-Za-z0-9_-]{20})[\"']\s*,\s*"
        r"[\"']generation_id[\"']\s*:\s*[\"'](gen-vid-[A-Za-z0-9_-]+)[\"']", text)
    jobs: list[tuple[str, tuple[str, ...]]] = [(job, (job, gen)) for job, gen in pairs]
    aliased = {gen for _, gen in pairs}
    jobs.extend((gen, (gen,)) for gen in dict.fromkeys(re.findall(r"gen-vid-[A-Za-z0-9_-]+", text))
                if gen not in aliased)
    if not jobs:
        return []
    # Preserve first appearance while deduplicating canonical ids.
    jobs = list({job: aliases for job, aliases in jobs}.items())
    cost = None
    if len(jobs) == 1:
        matches = re.findall(r"[\"']cost[\"']\s*:\s*([0-9]+(?:\.[0-9]+)?)", text)
        if matches:
            cost = float(matches[-1])
    return [(job, cost, aliases) for job, aliases in jobs]


def _media_usage(con: sqlite3.Connection, ids: Optional[list[str]] = None) -> list[dict]:
    """Actual-first image/video charges, reconciled with token-billed image rows.

    ``image_generation`` usage rows contain aggregate estimates, while tool results may carry the
    provider's real charge. Keep the estimate for provenance but replace its covered portion with
    actuals instead of adding both. Video jobs are deduplicated by job id within a session.
    """
    where = ""
    params: list[Any] = []
    if ids is not None:
        if not ids:
            return []
        where = " WHERE session_id IN (" + ",".join("?" * len(ids)) + ")"
        params.extend(ids)
    buckets: dict[tuple[str, str, str], dict] = {}

    def bucket(sid: str, model: str, kind: str, provider: str = "") -> dict:
        key = (sid, model or "unknown", kind)
        if key not in buckets:
            buckets[key] = {
                "sid": sid, "model": model or "unknown", "kind": kind, "provider": provider,
                "task": f"{kind}_generation", "ts": 0.0, "calls": 0, "tokens": 0,
                "est": 0.0, "used": 0.0, "actual": 0.0, "actual_known": 0,
                "unpriced": 0, "base_calls": 0, "results": 0, "jobs": set(), "pending_jobs": set(),
            }
        if provider and not buckets[key].get("provider"):
            buckets[key]["provider"] = provider
        return buckets[key]

    rows = con.execute(
        "SELECT session_id, model, billing_provider, SUM(api_call_count) calls, "
        "SUM(input_tokens) i, SUM(output_tokens) o, SUM(cache_read_tokens) cr, "
        "SUM(cache_write_tokens) cw, SUM(estimated_cost_usd) est, MAX(last_seen) last "
        "FROM session_model_usage" + where +
        (" AND" if where else " WHERE") + " task='image_generation' "
        "GROUP BY session_id, model, billing_provider", params).fetchall()
    for r in rows:
        b = bucket(r["session_id"], r["model"], "image", r["billing_provider"] or "")
        b["base_calls"] = r["calls"] or 0
        b["tokens"] = sum((r[k] or 0) for k in ("i", "o", "cr", "cw"))
        b["est"] = r["est"] or 0.0
        b["ts"] = max(b["ts"], r["last"] or 0.0)

    # Scan video candidates globally so a --resume in another session cannot bill the same job twice.
    # Image rows remain scoped to the requested conversation.
    sql = ("SELECT session_id, tool_name, content, timestamp FROM messages "
           "WHERE role='tool' AND tool_name IN ('image_generate','video_generate','terminal') "
           "ORDER BY timestamp, id")
    wanted = set(ids) if ids is not None else None
    video_jobs: dict[str, dict] = {}
    video_aliases: dict[str, str] = {}

    def video_job(sid: str, job: str, ts: float, model: str = "", provider: str = "",
                  cost: Optional[float] = None, aliases: tuple[str, ...] = ()) -> None:
        names = tuple(dict.fromkeys((job, *aliases)))
        key = next((video_aliases[name] for name in names if name in video_aliases), job)
        rec = video_jobs.setdefault(key, {"sid": sid, "job": key, "ts": ts, "cost": None,
                                          "model": "unknown/video", "provider": provider,
                                          "aliases": set()})
        rec["aliases"].update(names)
        for name in names:
            video_aliases[name] = key
        rec["ts"] = max(rec["ts"], ts)
        if model and rec["model"] in ("", "unknown", "unknown/video"):
            rec["model"] = model
        if provider and not rec.get("provider"):
            rec["provider"] = provider
        if cost is not None and rec["cost"] is None:
            rec["cost"] = cost

    for r in con.execute(sql):
        sid = r["session_id"]
        ts = r["timestamp"] or 0.0
        if r["tool_name"] == "terminal":
            for job, cost, aliases in _terminal_video_jobs(r["content"] or ""):
                video_job(sid, job, ts, provider="openrouter", cost=cost, aliases=aliases)
            continue
        try:
            payload = json.loads(r["content"] or "{}")
        except ValueError:
            continue
        if not isinstance(payload, dict) or not payload.get("success"):
            continue
        kind = "image" if r["tool_name"] == "image_generate" else "video"
        cost = _media_cost(payload)
        if kind == "video":
            job = str(payload.get("job_id") or payload.get("id") or "").strip() or f"message:{sid}:{r['timestamp']}"
            video_job(sid, job, ts, model=str(payload.get("model") or ""),
                      provider=str(payload.get("provider") or ""), cost=cost)
            continue
        if wanted is not None and sid not in wanted:
            continue
        b = bucket(sid, str(payload.get("model") or "unknown"), kind,
                   str(payload.get("provider") or ""))
        b["ts"] = max(b["ts"], ts)
        b["results"] += 1
        if cost is not None:
            b["actual"] += cost
            b["actual_known"] += 1

    video_cache = _media_cache()
    for rec in video_jobs.values():
        if wanted is not None and rec["sid"] not in wanted:
            continue
        cached = next((video_cache[name] for name in rec["aliases"] if video_cache.get(name)), {})
        if not cached:
            cached = next((v for v in video_cache.values()
                           if v.get("generation_id") and v["generation_id"] in rec["aliases"]), {})
        if cached.get("model") and rec["model"] in ("", "unknown", "unknown/video"):
            rec["model"] = cached["model"]
        if rec["cost"] is None and cached.get("cost") is not None:
            rec["cost"] = cached["cost"]
        b = bucket(rec["sid"], rec["model"], "video", rec["provider"])
        b["ts"] = max(b["ts"], rec["ts"])
        b["jobs"].add(rec["job"])
        b["calls"] += 1
        if rec["cost"] is None:
            b["unpriced"] += 1
            b["pending_jobs"].add(rec["job"])
        else:
            b["actual"] += rec["cost"]
            b["actual_known"] += 1

    for b in buckets.values():
        if b["kind"] == "image":
            base, known = b["base_calls"], b["actual_known"]
            b["calls"] = max(base, b["results"])
            residual = b["est"] * max(0, base - known) / base if base else 0.0
            b["used"] = b["actual"] + residual
            b["unpriced"] = max(0, b["results"] - max(base, known))
        else:
            b["used"] = b["actual"]
        b["jobs"] = sorted(b["jobs"])
        b["pending_jobs"] = sorted(b["pending_jobs"])
    return sorted(buckets.values(), key=lambda b: (b["ts"], b["sid"], b["model"], b["kind"]))


def _calls_for(ids: list[str]) -> tuple[list[dict], list[dict], Optional[float]]:
    calls, events = _scan_logs()
    wanted = set(ids)
    mine = [c for c in calls if c["sid"] in wanted]
    evs = [e for e in events if e["sid"] in wanted]
    return mine, evs, (calls[0]["ts"] if calls else None)


# ── routes ────────────────────────────────────────────────────────────────────────────────────

_SID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")


def _check_sid(sid: str) -> str:
    if not _SID_RE.match(sid or ""):
        raise HTTPException(400, "bad session id")
    return sid


def _int(v: Any, default: int, lo: int, hi: int) -> int:
    try:
        n = int(v)
    except (TypeError, ValueError):
        n = default
    return max(lo, min(hi, n))


def health(p: Optional[str] = None) -> dict:
    _bind_profile(p)
    calls, _ = _scan_logs()
    return {"ok": True, "home": _home().name, "profiles": list(_discover_profiles()), "log_calls": len(calls),
            "impl_loaded": _LOADED_AT, "log_start": calls[0]["ts"] if calls else None,
            "generations_cached": len(_gen_cache())}


def session(sid: str = "", p: Optional[str] = None) -> dict:
    _bind_profile(p)
    sid = _check_sid(sid)
    with _db() as con:
        row = _session_row(con, sid)
        if row is None:
            raise HTTPException(404, "session not found")
        ids = _lineage(con, sid)
        segments = [_session_row(con, i) for i in ids]
        tasks = _tasks(con, ids)
        subs = _subagents(con, ids)
        media = _media_usage(con, ids)
    raw, events, log_start = _calls_for(ids)
    views = [_call_view(c, i + 1) for i, c in enumerate(raw)]
    rates = {}
    for c in raw:
        rates.setdefault(f"{c['provider']}|{c['model']}", _rates(c["model"], c["provider"]))
    db_total = sum(t["est"] for t in tasks)
    aux = [t for t in tasks if t["task"] not in ("main", "background_review", "image_generation")]
    return {
        "session": row, "lineage": ids, "segments": segments, "tasks": tasks, "subagents": subs,
        "calls": views, "events": events, "totals": _sum_calls(views), "rates": rates,
        "by_model": _session_models(views, tasks, subs, media),
        "media": media,
        "media_est_total": sum(x["est"] for x in media),
        "media_used_total": sum(x["used"] for x in media),
        "media_actual_total": sum(x["actual"] for x in media),
        "media_actual_known": sum(x["actual_known"] for x in media),
        "media_calls": sum(x["calls"] for x in media),
        "media_unpriced": sum(x["unpriced"] for x in media),
        "db_est_total": db_total, "aux_est_total": sum(t["est"] for t in aux),
        "sub_est_total": sum(s["est"] for s in subs), "log_start": log_start,
        "log_covers_session": bool(log_start and row["started_at"] and row["started_at"] >= log_start),
    }


def reconcile(body: Optional[dict] = None) -> dict:
    body = body or {}
    _bind_profile(body.get("p"))
    limit = _int(body.get("limit"), 400, 1, 2000)
    sid = body.get("sid")
    calls, _ = _scan_logs()
    if sid:
        sid = _check_sid(str(sid))
        with _db() as con:
            ids = set(_lineage(con, sid))
            ids.update(s["id"] for s in _subagents(con, list(ids)))
            media = _media_usage(con, sorted(ids))
        pool = [c for c in calls if c["sid"] in ids]
    else:
        days = _int(body.get("days"), 1, 1, 60)
        cutoff = time.time() - days * 86400
        pool = [c for c in calls if c["ts"] >= cutoff]
        with _db() as con:
            media = [x for x in _media_usage(con) if x["ts"] >= cutoff]
    gens = [(c["gen"], c["ts"]) for c in pool
            if c.get("gen") and c["gen"].startswith("gen-") and c["provider"] == "openrouter"]
    gens.sort(key=lambda g: -g[1])  # newest first
    jobs = [(job, x["ts"]) for x in media if x["kind"] == "video" for job in x["pending_jobs"]]
    text = _reconcile(gens, limit)
    video = _reconcile_videos(jobs, limit)
    return {**text, **video}


def context(sid: str = "", p: Optional[str] = None) -> dict:
    _bind_profile(p)
    sid = _check_sid(sid)
    from agent.model_metadata import estimate_tokens_rough as est_tokens
    with _db() as con:
        ids = _lineage(con, sid)
        marks = ",".join("?" * len(ids))
        rows = con.execute(
            f"SELECT session_id, role, content, tool_calls, tool_name, timestamp, active, compacted, reasoning "
            f"FROM messages WHERE session_id IN ({marks}) ORDER BY timestamp, id", ids).fetchall()
    tip = ids[-1]
    tools: dict[str, dict] = {}
    files: dict[str, dict] = {}
    roles = {"user": 0, "assistant": 0, "reasoning": 0, "tool_args": 0, "tool_result": 0}
    turns = 0
    pending: dict[str, str] = {}

    def touch(path: str, kind: str, ts: float, tool: str) -> None:
        path = (path or "").strip()
        if not path:
            return
        f = files.setdefault(path, {"path": path, "read": 0, "write": 0, "edit": 0, "search": 0, "view": 0,
                                    "first": ts, "last": ts, "tools": set()})
        f[kind] += 1
        f["last"] = max(f["last"], ts)
        f["tools"].add(tool)

    for r in rows:
        live = r["session_id"] == tip and r["active"] == 1 and not r["compacted"]
        content = r["content"] or ""
        if r["role"] == "user":
            turns += 1
            if live:
                roles["user"] += est_tokens(content)
        elif r["role"] == "assistant":
            if live:
                roles["assistant"] += est_tokens(content)
                roles["reasoning"] += est_tokens(r["reasoning"] or "")
            try:
                tcs = json.loads(r["tool_calls"]) if r["tool_calls"] else []
            except ValueError:
                tcs = []
            for tc in tcs if isinstance(tcs, list) else []:
                fn = (tc or {}).get("function") or {}
                name, raw = fn.get("name") or "?", fn.get("arguments") or ""
                if live:
                    roles["tool_args"] += est_tokens(raw)
                t = tools.setdefault(name, {"name": name, "calls": 0, "result_tokens": 0, "arg_tokens": 0,
                                            "live_tokens": 0, "errors": 0})
                t["calls"] += 1
                t["arg_tokens"] += est_tokens(raw)
                pending[tc.get("id") or ""] = name
                try:
                    args = json.loads(raw) if raw else {}
                except ValueError:
                    args = {}
                if not isinstance(args, dict):
                    continue
                ts = r["timestamp"]
                if name == "read_file":
                    touch(args.get("path"), "read", ts, name)
                elif name == "write_file":
                    touch(args.get("path"), "write", ts, name)
                elif name == "patch":
                    touch(args.get("path"), "edit", ts, name)
                elif name == "search_files":
                    touch(args.get("path") or ".", "search", ts, name)
                elif name in ("vision_analyze",):
                    touch(args.get("image_url"), "view", ts, name)
        elif r["role"] == "tool":
            name = r["tool_name"] or "?"
            t = tools.setdefault(name, {"name": name, "calls": 0, "result_tokens": 0, "arg_tokens": 0,
                                        "live_tokens": 0, "errors": 0})
            n = est_tokens(content)
            t["result_tokens"] += n
            if live:
                t["live_tokens"] += n
                roles["tool_result"] += n
            head = content[:200]
            if '"error"' in head and ('"success": false' in head or head.lstrip().startswith('{"error"')):
                t["errors"] += 1
    file_rows = sorted(files.values(), key=lambda f: -f["last"])
    for f in file_rows:
        f["tools"] = sorted(f["tools"])
    return {"lineage": ids, "turns": turns, "messages": len(rows), "roles": roles,
            "tools": sorted(tools.values(), key=lambda t: -(t["result_tokens"] + t["arg_tokens"])),
            "files": file_rows[:400]}


def _local_day(ts: float) -> str:
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d")


_DAILY_SUM_FIELDS = ("calls", "est", "actual", "actual_known", "est_unknown", "used", "prompt", "out", "cr", "aux",
                     "media_est", "media_used", "media_actual", "media_actual_known", "media_calls")
_MODEL_SUM_FIELDS = ("calls", "log_calls", "est", "used", "tokens", "prompt", "out", "cr", "actual",
                     "actual_known", "unpriced", "lat", "aux_est", "sub_est", "media_est")


def _summary_all(days: Any) -> dict:
    """Merge all discovered local profiles without mixing their logs, DBs, or actual-cost caches."""
    days = _int(days, 30, 1, 370)
    profiles = _discover_profiles(require_db=True)
    parts = [(p, summary(days=days, p=p)) for p in profiles]
    first = parts[0][1]

    daily = []
    for i, base in enumerate(first["daily"]):
        row = {"day": base["day"]}
        for field in _DAILY_SUM_FIELDS:
            row[field] = sum(s["daily"][i][field] for _, s in parts)
        models_today: dict[str, float] = {}
        models_used: dict[str, float] = {}
        for _, s in parts:
            for model, cost in s["daily"][i]["models"].items():
                models_today[model] = models_today.get(model, 0.0) + cost
            for model, cost in s["daily"][i].get("models_used", {}).items():
                models_used[model] = models_used.get(model, 0.0) + cost
        row["models"] = models_today
        row["models_used"] = models_used
        daily.append(row)

    def total(key: str) -> dict:
        return {
            "days": first[key]["days"],
            **{field: sum(s[key][field] for _, s in parts)
               for field in ("est", "calls", "aux", "used", "actual", "actual_known",
                             "media_est", "media_used", "media_actual", "media_actual_known", "media_calls")},
        }

    models: dict[str, dict] = {}
    for _, s in parts:
        for src in s["by_model"]:
            dst = models.setdefault(src["model"], {"model": src["model"], **{k: 0 for k in _MODEL_SUM_FIELDS}})
            for field in _MODEL_SUM_FIELDS:
                dst[field] += src[field]

    sources: dict[str, dict] = {}
    for _, s in parts:
        for src in s["by_source"]:
            dst = sources.setdefault(src["source"], {"source": src["source"], "calls": 0, "est": 0.0, "used": 0.0, "sessions": 0})
            for field in ("calls", "est", "used", "sessions"):
                dst[field] += src[field]

    top_sessions = [
        {**row, "profile": profile}
        for profile, s in parts
        for row in s["top_sessions"]
    ]
    recent_sessions = [
        {**row, "profile": profile}
        for profile, s in parts
        for row in s.get("recent_sessions", [])
    ]
    log_starts = [s["log_start"] for _, s in parts if s["log_start"] is not None]
    return {
        "profile": "all",
        "profiles": list(profiles),
        "days": days,
        "daily": daily,
        "today": total("today"),
        "week": total("week"),
        "range": total("range"),
        "aux_total": sum(s["aux_total"] for _, s in parts),
        "media_total": sum(s["media_total"] for _, s in parts),
        "media_est_total": sum(s["media_est_total"] for _, s in parts),
        "by_model": sorted(models.values(), key=lambda m: -m["used"]),
        "by_source": sorted(sources.values(), key=lambda s: -s["est"]),
        "by_profile": [
            {"profile": profile, **{k: s[k] for k in ("today", "week", "range", "aux_total", "media_total", "media_est_total", "log_start")}}
            for profile, s in parts
        ],
        "top_sessions": sorted(top_sessions, key=lambda s: -s["used"])[:30],
        "recent_sessions": sorted(recent_sessions, key=lambda s: -s["last"])[:30],
        "compressions": sum(s["compressions"] for _, s in parts),
        "log_start": min(log_starts) if log_starts else None,
    }


def summary(days: Any = 30, p: Optional[str] = None) -> dict:
    if p == "all":
        return _summary_all(days)
    _bind_profile(p)
    days = _int(days, 30, 1, 370)
    calls, events = _scan_logs()
    today = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0)
    start = today - timedelta(days=days - 1)
    cutoff = start.timestamp()
    window = [c for c in calls if c["ts"] >= cutoff]
    with _db() as con:
        sids = sorted({c["sid"] for c in window})
        meta: dict[str, dict] = {}

        def load_meta(ids: list[str]) -> None:
            for i in range(0, len(ids), 400):
                chunk = ids[i:i + 400]
                if not chunk:
                    continue
                marks = ",".join("?" * len(chunk))
                for r in con.execute(f"SELECT id, source, title, model, started_at FROM sessions WHERE id IN ({marks})",
                                     chunk):
                    meta[r["id"]] = dict(r)

        load_meta(sids)
        aux_rows = con.execute(
            "SELECT session_id, task, model, last_seen, estimated_cost_usd est, api_call_count calls, "
            "input_tokens i, output_tokens o, cache_read_tokens cr, cache_write_tokens cw "
            "FROM session_model_usage WHERE last_seen >= ? "
            "AND task NOT IN ('', 'background_review', 'image_generation')", (cutoff,)).fetchall()
        media_rows = [x for x in _media_usage(con) if x["ts"] >= cutoff]
        extra_sids = {r["session_id"] for r in aux_rows if r["session_id"]}
        extra_sids.update(x["sid"] for x in media_rows)
        load_meta(sorted(extra_sids - meta.keys()))
        # A compression rotates the stored session id. Show one conversation, not one row per segment;
        # subagents have a parent too but are not compression continuations, so keep them independent.
        canonical: dict[str, str] = {}
        for sid in set(sids) | extra_sids:
            if (meta.get(sid) or {}).get("source") == "subagent":
                canonical[sid] = sid
            else:
                canonical[sid] = _lineage(con, sid)[-1]
        load_meta(sorted({sid for sid in canonical.values() if sid not in meta}))
    day_keys = [(start + timedelta(days=i)).strftime("%Y-%m-%d") for i in range(days)]
    daily = {d: {"day": d, "calls": 0, "est": 0.0, "actual": 0.0, "actual_known": 0, "est_unknown": 0.0,
                 "used": 0.0, "prompt": 0, "out": 0, "cr": 0, "models": {}, "models_used": {}, "aux": 0.0,
                 "media_est": 0.0, "media_used": 0.0, "media_actual": 0.0,
                 "media_actual_known": 0, "media_calls": 0}
             for d in day_keys}
    by_model: dict[str, dict] = {}
    by_source: dict[str, dict] = {}
    by_session: dict[str, dict] = {}

    def session_bucket(sid: str) -> dict:
        md = meta.get(sid) or {}
        return {"id": sid, "calls": 0, "est": 0.0, "used": 0.0, "actual": 0.0,
                "actual_known": 0, "last": 0.0, "aux": 0.0, "media": 0.0, "media_est": 0.0,
                "by_model": {}, **{k: md.get(k) for k in ("source", "title", "started_at")}}

    for c in window:
        est = _estimate(c)
        act = _actual(c.get("gen"))
        cost = (est or {}).get("total", 0.0)
        real = act["cost"] if act else None
        d = daily.get(_local_day(c["ts"]))
        if d is None:
            continue
        d["calls"] += 1
        d["est"] += cost
        d["prompt"] += c["prompt"]
        d["out"] += c["out"]
        d["cr"] += c["cr"]
        if real is None:
            d["est_unknown"] += cost
            used = cost
        else:
            d["actual"] += real
            d["actual_known"] += 1
            used = real
        d["used"] += used
        d["models"][c["model"]] = d["models"].get(c["model"], 0.0) + cost
        d["models_used"][c["model"]] = d["models_used"].get(c["model"], 0.0) + used
        m = by_model.setdefault(c["model"], _model_bucket(c["model"]))
        _model_add_call(m, c, est, real)
        src = (meta.get(c["sid"]) or {}).get("source") or "unknown"
        conversation_id = canonical.get(c["sid"], c["sid"])
        s = by_source.setdefault(src, {"source": src, "calls": 0, "est": 0.0, "used": 0.0, "sessions": set()})
        s["calls"] += 1
        s["est"] += cost
        s["used"] += used
        s["sessions"].add(conversation_id)
        ss = by_session.setdefault(conversation_id, session_bucket(conversation_id))
        ss["calls"] += 1
        ss["est"] += cost
        ss["used"] += used
        if real is not None:
            ss["actual"] += real
            ss["actual_known"] += 1
        ss["last"] = max(ss["last"], c["ts"])
        sm = ss["by_model"].setdefault(c["model"], _model_bucket(c["model"]))
        _model_add_call(sm, c, est, real)
    aux_total = 0.0
    for r in aux_rows:
        cost = r["est"] or 0.0
        d = daily.get(_local_day(r["last_seen"] or 0))
        if d is not None:
            d["aux"] += cost
            aux_total += cost
        sid = r["session_id"]
        if not sid:
            continue
        conversation_id = canonical.get(sid, sid)
        tokens = sum((r[k] or 0) for k in ("i", "o", "cr", "cw"))
        m = by_model.setdefault(r["model"], _model_bucket(r["model"]))
        _model_add_aux(m, tokens, r["calls"] or 0, cost)
        ss = by_session.setdefault(conversation_id, session_bucket(conversation_id))
        ss["calls"] += r["calls"] or 0
        ss["est"] += cost
        ss["used"] += cost
        ss["aux"] += cost
        ss["last"] = max(ss["last"], r["last_seen"] or 0.0)
        sm = ss["by_model"].setdefault(r["model"], _model_bucket(r["model"]))
        _model_add_aux(sm, tokens, r["calls"] or 0, cost)
    media_total = 0.0
    media_est_total = 0.0
    for row in media_rows:
        d = daily.get(_local_day(row["ts"]))
        if d is None:
            continue
        media_total += row["used"]
        media_est_total += row["est"]
        d["media_est"] += row["est"]
        d["media_used"] += row["used"]
        d["media_actual"] += row["actual"]
        d["media_actual_known"] += row["actual_known"]
        d["media_calls"] += row["calls"]
        d["models"][row["model"]] = d["models"].get(row["model"], 0.0) + row["est"]
        d["models_used"][row["model"]] = d["models_used"].get(row["model"], 0.0) + row["used"]
        m = by_model.setdefault(row["model"], _model_bucket(row["model"]))
        _model_add_media(m, row)
        src = (meta.get(row["sid"]) or {}).get("source") or "unknown"
        conversation_id = canonical.get(row["sid"], row["sid"])
        source = by_source.setdefault(src, {"source": src, "calls": 0, "est": 0.0, "used": 0.0, "sessions": set()})
        source["calls"] += row["calls"]
        source["est"] += row["est"]
        source["used"] += row["used"]
        source["sessions"].add(conversation_id)
        ss = by_session.setdefault(conversation_id, session_bucket(conversation_id))
        ss["calls"] += row["calls"]
        ss["est"] += row["est"]
        ss["used"] += row["used"]
        ss["actual"] += row["actual"]
        ss["actual_known"] += row["actual_known"]
        ss["media"] += row["used"]
        ss["media_est"] += row["est"]
        ss["last"] = max(ss["last"], row["ts"])
        sm = ss["by_model"].setdefault(row["model"], _model_bucket(row["model"]))
        _model_add_media(sm, row)
    for s in by_source.values():
        s["sessions"] = len(s["sessions"])

    def total(n: int) -> dict:
        keys = day_keys[-n:]
        return {"days": n, "est": sum(daily[k]["est"] for k in keys), "calls": sum(daily[k]["calls"] for k in keys),
                "aux": sum(daily[k]["aux"] for k in keys), "used": sum(daily[k]["used"] for k in keys),
                "actual": sum(daily[k]["actual"] for k in keys),
                "actual_known": sum(daily[k]["actual_known"] for k in keys),
                "media_est": sum(daily[k]["media_est"] for k in keys),
                "media_used": sum(daily[k]["media_used"] for k in keys),
                "media_actual": sum(daily[k]["media_actual"] for k in keys),
                "media_actual_known": sum(daily[k]["media_actual_known"] for k in keys),
                "media_calls": sum(daily[k]["media_calls"] for k in keys)}

    session_rows = []
    for s in by_session.values():
        s["by_model"] = sorted(s["by_model"].values(), key=lambda m: -m["used"])
        session_rows.append(s)

    return {
        "profile": p or "default",
        "profiles": list(_discover_profiles(require_db=True)),
        "days": days, "daily": [daily[k] for k in day_keys], "today": total(1), "week": total(min(7, days)),
        "range": total(days), "aux_total": aux_total,
        "media_total": media_total, "media_est_total": media_est_total,
        "by_model": sorted(by_model.values(), key=lambda m: -m["used"]),
        "by_source": sorted(by_source.values(), key=lambda s: -s["est"]),
        "top_sessions": sorted(session_rows, key=lambda s: -s["used"])[:30],
        "recent_sessions": sorted(session_rows, key=lambda s: -s["last"])[:30],
        "compressions": sum(1 for e in events if e["kind"] == "compress_done" and e["ts"] >= cutoff),
        "log_start": calls[0]["ts"] if calls else None,
    }


_ACCOUNT_CACHE: dict[str, tuple[float, dict]] = {}


def _fx() -> dict:
    path = _cache_dir() / "fx.json"
    try:
        cached = json.loads(path.read_text(encoding="utf-8"))
        if time.time() - cached.get("fetched", 0) < 12 * 3600:
            return cached
    except (OSError, ValueError):
        cached = None
    try:
        body = _http_json("https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY", timeout=10)
        fx = {"usd_cny": body["rates"]["CNY"], "date": body.get("date"), "source": "frankfurter.dev (ECB)",
              "fetched": time.time()}
        path.write_text(json.dumps(fx), encoding="utf-8")
        return fx
    except Exception:  # health: allow BLE001 -- reference rate only; keep the last good one
        return cached or {"usd_cny": None, "date": None, "source": None, "fetched": None}


def account(force: Any = 0, p: Optional[str] = None) -> dict:
    _bind_profile(p)
    force = _int(force, 0, 0, 1)
    key = str(_home())
    hit = _ACCOUNT_CACHE.get(key)
    if hit and not force and time.time() - hit[0] < 60:
        return hit[1]
    out: dict[str, Any] = {"fetched": time.time()}
    ork = _secret("OPENROUTER_API_KEY")
    if ork:
        o: dict[str, Any] = {"ok": True}
        try:
            k = _http_json("https://openrouter.ai/api/v1/key", ork).get("data") or {}
            o["key"] = {f: k.get(f) for f in ("usage", "usage_daily", "usage_weekly", "usage_monthly", "limit",
                                             "limit_remaining", "limit_reset", "is_free_tier", "expires_at")}
        except Exception as exc:  # health: allow BLE001 -- surfaced to the UI as an error string
            o["ok"] = False
            o["key_error"] = f"{type(exc).__name__}: {exc}"[:200]
        try:
            c = _http_json("https://openrouter.ai/api/v1/credits", ork).get("data") or {}
            o["credits"] = {"total": c.get("total_credits"), "usage": c.get("total_usage"),
                            "balance": (c.get("total_credits") or 0) - (c.get("total_usage") or 0)}
        except Exception as exc:  # health: allow BLE001 -- surfaced to the UI as an error string
            o["credits_error"] = f"{type(exc).__name__}: {exc}"[:200]
        out["openrouter"] = o
    dsk = _secret("DEEPSEEK_API_KEY")
    if dsk:
        try:
            b = _http_json("https://api.deepseek.com/user/balance", dsk)
            out["deepseek"] = {"ok": True, "available": b.get("is_available"), "balances": b.get("balance_infos") or []}
        except Exception as exc:  # health: allow BLE001 -- surfaced to the UI as an error string
            out["deepseek"] = {"ok": False, "error": f"{type(exc).__name__}: {exc}"[:200]}
    out["fx"] = _fx()
    _ACCOUNT_CACHE[key] = (time.time(), out)
    return out


# ── timing (等待时间) ─────────────────────────────────────────────────────────────────────────

_WAIT_FOR_USER_TOOLS = {"clarify"}  # the agent is blocked on the user, not working
# Turn-start prompts that are not the user typing: the post-turn self-review agent (runs in the
# background, nobody waits on it) and gateway-injected notifications that wake the agent up.
_REVIEW_PREFIXES = ("Review the conversation above",)
_SYSTEM_PREFIXES = ("[IMPORTANT: Background proc", "[IMPORTANT: ", "[System note:")


def _turn_kind(msg: str) -> str:
    if msg.startswith(_REVIEW_PREFIXES):
        return "review"
    if msg.startswith("[IMPORTANT: The user has invoked"):  # a /skill invocation the user typed
        return "user"
    if msg.startswith(_SYSTEM_PREFIXES):
        return "system"
    return "user"


def _union(intervals: list[tuple[float, float]]) -> float:
    total, cur_a, cur_b = 0.0, None, None
    for a, b in sorted(i for i in intervals if i[1] > i[0]):
        if cur_b is None or a > cur_b:
            if cur_b is not None:
                total += cur_b - cur_a
            cur_a, cur_b = a, b
        else:
            cur_b = max(cur_b, b)
    if cur_b is not None:
        total += cur_b - cur_a
    return total


def _pctl(values: list[float], q: float) -> Optional[float]:
    if not values:
        return None
    s = sorted(values)
    k = (len(s) - 1) * q
    lo, hi = int(k), min(int(k) + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (k - lo)


_MISS_MIN_PROMPT = 20_000  # tiny prompts aren't cached at all; only big re-writes matter
_IDLE_TTL = 300.0          # Anthropic's default prompt-cache lifetime; confirmed by _cache_ttl_evidence


def _idle_gap(prev: dict, cur: dict) -> float:
    """Seconds between the previous response finishing and this request being sent."""
    return (cur["ts"] - cur["lat"]) - prev["ts"]


def _is_full_miss(c: dict) -> bool:
    return c["prompt"] >= _MISS_MIN_PROMPT and c["cr"] < 0.2 * c["prompt"] and c["cw"] > 0.5 * c["prompt"]


def _cache_misses(calls: list[dict], in_turn) -> list[dict]:
    """Calls that re-wrote (almost) the whole prompt cache, with what a cache hit would have cost."""
    out = []
    for prev, c in zip(calls, calls[1:]):
        if not _is_full_miss(c):
            continue
        est = _estimate(c)
        hit = _estimate({**c, "cr": c["cr"] + c["cw"], "cw": 0})
        gap = _idle_gap(prev, c)
        out.append({
            "ts": c["ts"], "gap": gap, "prompt": c["prompt"], "cw": c["cw"], "model": c["model"], "up": c["up"],
            "turn": in_turn(c["ts"]), "cost": (est or {}).get("total"),
            "extra": (est["total"] - hit["total"]) if est and hit else None,
            "reason": "idle" if gap >= _IDLE_TTL else ("model_switch" if prev["model"] != c["model"] else "other"),
        })
    return out


def _cache_ttl_evidence(calls: list[dict]) -> dict:
    """Hit/miss rate by idle gap across every logged Claude call in this profile — the measured
    basis for the "idle > 5 min re-writes the cache" note, not an assumption."""
    by_sid: dict[str, list[dict]] = {}
    for c in calls:
        by_sid.setdefault(c["sid"], []).append(c)
    short = [0, 0]
    long_ = [0, 0]
    for cs in by_sid.values():
        for prev, c in zip(cs, cs[1:]):
            if not c["model"].startswith("anthropic/") or c["prompt"] < _MISS_MIN_PROMPT:
                continue
            gap = _idle_gap(prev, c)
            bucket = short if gap < 280 else long_ if gap >= 330 else None
            if bucket is not None:
                bucket[0] += 1
                bucket[1] += 1 if c["cr"] < 0.2 * c["prompt"] else 0
    return {"under_n": short[0], "under_miss_pct": (100 * short[1] / short[0]) if short[0] else None,
            "over_n": long_[0], "over_miss_pct": (100 * long_[1] / long_[0]) if long_[0] else None}


def timing(sid: str = "", p: Optional[str] = None) -> dict:
    """Where each turn's wall time went: model generation / tool execution / waiting on the user /
    everything else (prompt build, retries, streaming tail, gateway). Intervals come from log lines
    stamped at completion with their duration; overlaps are attributed model > user-wait > tools."""
    _bind_profile(p)
    sid = _check_sid(sid)
    with _db() as con:
        ids = _lineage(con, sid)
    all_calls, _, tim = _scan_all()
    wanted = set(ids)
    calls = [c for c in all_calls if c["sid"] in wanted]
    tim = [e for e in tim if e["sid"] in wanted]
    starts = [e for e in tim if e["kind"] == "turn_start"]
    fg_starts = [e for e in starts if _turn_kind(e["msg"]) != "review"]
    ends = [e for e in tim if e["kind"] == "turn_end" and e["origin"] != "background_review"]
    bg_ends = [e for e in tim if e["kind"] == "turn_end" and e["origin"] == "background_review"]
    tuis = [e for e in tim if e["kind"] == "tui_done"]
    tools = [e for e in tim if e["kind"] == "tool"]
    now = time.time()
    # Background self-review windows: start line → its own origin=background_review end line.
    review_windows = []
    for s in (e for e in starts if _turn_kind(e["msg"]) == "review"):
        end_ev = next((e for e in bg_ends if e["ts"] > s["ts"]), None)
        review_windows.append((s["ts"], end_ev["ts"] + 0.5 if end_ev else s["ts"] + 1800))
    turns, windows = [], []
    for i, s in enumerate(fg_starts):
        nxt = fg_starts[i + 1]["ts"] if i + 1 < len(fg_starts) else float("inf")
        end_ev = next((e for e in ends if s["ts"] < e["ts"] <= nxt), None)
        ongoing = False
        if end_ev is not None:
            end = end_ev["ts"]
        else:
            acts = [c["ts"] for c in calls if s["ts"] < c["ts"] < nxt] + [t["ts"] for t in tools if s["ts"] < t["ts"] < nxt]
            last = max(acts, default=s["ts"])
            ongoing = nxt == float("inf") and now - last < 1800
            end = now if ongoing else last
        tui = next((e for e in tuis if end_ev and end_ev["ts"] - 1 <= e["ts"] <= end_ev["ts"] + 30), None)
        # The gateway's duration is what the user waited (submit → done); it starts a little before
        # the agent's own turn line (agent build / prompt assembly).
        begin = min(s["ts"], tui["ts"] - tui["dur"]) if tui else s["ts"]
        lo, hi = begin, end
        clip = lambda a, b: (max(a, lo), min(b, hi))  # noqa: E731
        mine_calls = [c for c in calls if lo < c["ts"] <= hi + 0.5]
        mine_tools = [t for t in tools if lo < t["ts"] <= hi + 0.5]
        model_iv = [clip(c["ts"] - c["lat"], c["ts"]) for c in mine_calls]
        wait_iv = [clip(t["ts"] - t["dur"], t["ts"]) for t in mine_tools if t["name"] in _WAIT_FOR_USER_TOOLS]
        tool_iv = [clip(t["ts"] - t["dur"], t["ts"]) for t in mine_tools if t["name"] not in _WAIT_FOR_USER_TOOLS]
        wall = hi - lo
        model_t = _union(model_iv)
        mw = _union(model_iv + wait_iv)
        covered = _union(model_iv + wait_iv + tool_iv)
        per_tool: dict[str, float] = {}
        for t in mine_tools:
            per_tool[t["name"]] = per_tool.get(t["name"], 0.0) + t["dur"]
        turns.append({
            "i": i + 1, "kind": _turn_kind(s["msg"]), "start": lo, "end": hi, "wall": wall, "model": model_t,
            "wait_user": mw - model_t,
            "tools": covered - mw, "other": max(0.0, wall - covered), "calls": len(mine_calls),
            "tool_calls": len(mine_tools), "tool_serial": sum(t["dur"] for t in mine_tools),
            "reason": end_ev["reason"] if end_ev else ("running" if ongoing else "no_end_logged"),
            "status": tui["status"] if tui else None, "ongoing": ongoing, "msg": s["msg"], "platform": s["platform"],
            "out": sum(c["out"] for c in mine_calls),
            "top_tools": sorted(per_tool.items(), key=lambda kv: -kv[1])[:3],
        })
        windows.append((lo, hi + 0.5))

    def in_turn(ts: float) -> Optional[int]:
        for k, (a, b) in enumerate(windows):
            if a < ts <= b:
                return k + 1
        return None

    def in_review(ts: float) -> bool:
        return any(a < ts <= b for a, b in review_windows)

    call_rows = []
    bg = {"calls": 0, "model": 0.0, "out": 0, "runs": len(review_windows)}
    unattributed = 0
    main_lat, main_out = [], 0
    ttfts, overheads, pure_out, pure_time, with_gen, timed = [], [], 0, 0.0, 0, 0
    gcache = _gen_cache()
    for i, c in enumerate(calls):
        t = in_turn(c["ts"])
        review = t is None and in_review(c["ts"])
        g = gcache.get(c["gen"]) if c.get("gen") else None
        ttft = g["ttft"] / 1000 if g and isinstance(g.get("ttft"), (int, float)) else None
        gen_s = g["gt"] / 1000 if g and isinstance(g.get("gt"), (int, float)) else None
        overhead = max(0.0, c["lat"] - gen_s) if gen_s is not None else None
        call_rows.append({"i": i + 1, "ts": c["ts"], "lat": c["lat"], "out": c["out"], "prompt": c["prompt"],
                          "turn": t, "review": review, "model": c["model"],
                          "ttft": ttft, "gen": gen_s, "overhead": overhead})
        if review:  # post-turn self-review: runs after the reply, nobody is waiting on it
            bg["calls"] += 1
            bg["model"] += c["lat"]
            bg["out"] += c["out"]
        elif t is None:
            unattributed += 1
        else:
            main_lat.append(c["lat"])
            main_out += c["out"]
            if c.get("gen") and c["provider"] == "openrouter":
                with_gen += 1
            if ttft is not None and gen_s is not None:
                timed += 1
                ttfts.append(ttft)
                overheads.append(overhead)
                if gen_s - ttft > 1.0:  # enough streaming time to measure throughput
                    pure_out += c["out"]
                    pure_time += gen_s - ttft
    tool_stats: dict[str, dict] = {}
    for t in tools:
        if in_turn(t["ts"]) is None:
            continue
        st = tool_stats.setdefault(t["name"], {"name": t["name"], "calls": 0, "total": 0.0, "max": 0.0, "errors": 0})
        st["calls"] += 1
        st["total"] += t["dur"]
        st["max"] = max(st["max"], t["dur"])
        st["errors"] += 1 if t["error"] else 0
    for st in tool_stats.values():
        st["avg"] = st["total"] / st["calls"]
    keys = ("wall", "model", "wait_user", "tools", "other", "calls", "tool_calls")
    user_turns = [t for t in turns if t["kind"] == "user"]
    tot = {k: sum(t[k] for t in user_turns) for k in keys}
    sys_tot = {k: sum(t[k] for t in turns if t["kind"] == "system") for k in keys}
    done = [t["wall"] for t in user_turns if not t["ongoing"]]
    misses = _cache_misses(calls, in_turn)
    return {
        "lineage": ids, "turns": turns, "totals": tot, "system_totals": sys_tot, "calls": call_rows,
        "background": bg, "unattributed_calls": unattributed,
        "cache_misses": misses, "cache_miss_extra": sum(m["extra"] or 0.0 for m in misses),
        "cache_ttl_evidence": _cache_ttl_evidence(all_calls),
        "tools": sorted(tool_stats.values(), key=lambda s: -s["total"]),
        "latency": {"avg": (sum(main_lat) / len(main_lat)) if main_lat else None, "p50": _pctl(main_lat, 0.5),
                    "p90": _pctl(main_lat, 0.9), "max": max(main_lat, default=None),
                    "tps": (main_out / sum(main_lat)) if main_lat and sum(main_lat) else None},
        "turn_wall": {"avg": (sum(done) / len(done)) if done else None, "p50": _pctl(done, 0.5),
                      "max": max(done, default=None)},
        "split": {"timed": timed, "with_gen": with_gen,
                  "ttft_p50": _pctl(ttfts, 0.5), "ttft_p90": _pctl(ttfts, 0.9), "ttft_max": max(ttfts, default=None),
                  "overhead_p50": _pctl(overheads, 0.5), "overhead_p90": _pctl(overheads, 0.9),
                  "gen_tps": (pure_out / pure_time) if pure_time else None},
        "now": now,
    }


# ── dispatch tables (read by plugin_api.py) ───────────────────────────────────────────────────

GET = {"health": health, "session": session, "context": context, "summary": summary, "account": account,
       "timing": timing}
POST = {"reconcile": reconcile}
