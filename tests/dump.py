"""Dump real backend payloads (meter_impl, read-only) for the headless UI render test."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _bootstrap import load_impl  # noqa: E402

impl = load_impl("impl_dump")
sid = sys.argv[1]
out = {
    "session": impl.session(sid=sid, p="default"),
    "context": impl.context(sid=sid, p="default"),
    "timing": impl.timing(sid=sid, p="default"),
    "summary": impl.summary(days="30", p="all"),
    "year_summary": impl.summary(days="365", p="all"),
    "account": {"fetched": 0, "fx": {"usd_cny": 7.1, "date": "2026-01-01", "source": "test"}},
}
Path(sys.argv[2]).write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
print("ok", {k: len(json.dumps(v)) for k, v in out.items()})
