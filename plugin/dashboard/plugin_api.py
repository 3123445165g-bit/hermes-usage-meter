"""usage-meter backend — the mounted router (a deliberately tiny, stable shim).

`hermes serve` imports this file once, when the routes are first mounted, and never re-imports it.
All logic therefore lives in ``meter_impl.py`` next to it: this shim re-executes that module
whenever its file changes (mtime + size), so backend edits go live on the next request without
restarting the backend. A broken edit keeps serving the last good build until it's fixed.

Only the ops listed in ``meter_impl.GET`` / ``meter_impl.POST`` are reachable, and only the
query parameters each op's signature declares are passed through.
"""

import importlib.util
import inspect
import logging
import sys
import threading
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, HTTPException, Request

router = APIRouter()
log = logging.getLogger(__name__)

_IMPL = Path(__file__).with_name("meter_impl.py")
_MOD_NAME = "hermes_usage_meter_impl"
_LOCK = threading.Lock()
_STATE: dict = {"sig": None, "mod": None, "bad": None}


def _impl():
    st = _IMPL.stat()
    sig = (st.st_mtime_ns, st.st_size)
    with _LOCK:
        if _STATE["mod"] is not None and sig in (_STATE["sig"], _STATE["bad"]):
            return _STATE["mod"]
        spec = importlib.util.spec_from_file_location(_MOD_NAME, _IMPL)
        mod = importlib.util.module_from_spec(spec)
        sys.modules[_MOD_NAME] = mod
        try:
            spec.loader.exec_module(mod)
        except Exception:  # health: allow BLE001 -- a broken edit must not take the plugin down
            log.exception("usage-meter: reloading meter_impl.py failed; keeping the previous build")
            if _STATE["mod"] is None:
                sys.modules.pop(_MOD_NAME, None)
                raise
            sys.modules[_MOD_NAME] = _STATE["mod"]
            _STATE["bad"] = sig
            return _STATE["mod"]
        _STATE.update(sig=sig, mod=mod, bad=None)
        log.info("usage-meter: loaded meter_impl.py")
        return mod


def _call(fn, params: dict) -> Any:
    accepted = inspect.signature(fn).parameters
    return fn(**{k: v for k, v in params.items() if k in accepted})


@router.get("/{op}")
def get_op(op: str, request: Request) -> Any:
    fn = _impl().GET.get(op)
    if fn is None:
        raise HTTPException(404, f"unknown op {op}")
    return _call(fn, dict(request.query_params))


@router.post("/{op}")
def post_op(op: str, body: dict = Body(default={})) -> Any:
    fn = _impl().POST.get(op)
    if fn is None:
        raise HTTPException(404, f"unknown op {op}")
    return fn(body)
