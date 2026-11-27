"""Recent-session and per-model actual-first cost invariants on real local data."""
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _bootstrap import load_impl  # noqa: E402

impl = load_impl("impl_recent_sessions")


def close(actual, expected, label):
    assert math.isclose(actual, expected, rel_tol=1e-10, abs_tol=1e-9), (
        f"{label}: {actual} != {expected}"
    )


def check_summary(s, label):
    recent = s["recent_sessions"]
    assert len(recent) <= 30
    assert [r["last"] for r in recent] == sorted((r["last"] for r in recent), reverse=True)
    close(sum(m["used"] for m in s["by_model"]), s["range"]["used"] + s["aux_total"] + s["media_total"],
          f"{label}.by_model total")
    for row in recent:
        assert row["by_model"], f"{label}.{row['id']} has no model rows"
        assert [m["used"] for m in row["by_model"]] == sorted(
            (m["used"] for m in row["by_model"]), reverse=True
        )
        close(sum(m["used"] for m in row["by_model"]), row["used"], f"{label}.{row['id']}.used")
        close(sum(m["est"] for m in row["by_model"]), row["est"], f"{label}.{row['id']}.est")
        close(sum(m["calls"] for m in row["by_model"]), row["calls"], f"{label}.{row['id']}.calls")
        close(sum(m["aux_est"] for m in row["by_model"]), row["aux"], f"{label}.{row['id']}.aux")
        close(sum(m["media_est"] for m in row["by_model"]), row["media_est"], f"{label}.{row['id']}.media_est")


profiles = impl._discover_profiles(require_db=True)
parts = {p: impl.summary(days=30, p=p) for p in profiles}
for profile, summary in parts.items():
    check_summary(summary, profile)
all_summary = impl.summary(days=30, p="all")
check_summary(all_summary, "all")
assert all(row.get("profile") in parts for row in all_summary["recent_sessions"])

# A single-session view additionally includes subagents, unlike the summary's independent rows.
candidate = next(r for r in parts[profiles[0]]["recent_sessions"] if any(m["log_calls"] for m in r["by_model"]))
d = impl.session(sid=candidate["id"], p=profiles[0])
models = d["by_model"]
t = d["totals"]
aux = [x for x in d["tasks"] if x["task"] not in ("main", "background_review", "image_generation")]
main_used = sum(c["actual"] if c["actual"] is not None else (c["est"] or {}).get("total", 0.0)
                for c in d["calls"])
expected_used = main_used + d["aux_est_total"] + d["sub_est_total"] + d["media_used_total"]
expected_est = t["est"] + d["aux_est_total"] + d["sub_est_total"] + d["media_est_total"]
expected_calls = (t["calls"] + sum(x["calls"] for x in aux) + sum(x["calls"] for x in d["subagents"])
                  + d["media_calls"])
expected_tokens = (t["prompt"] + t["out"] + sum(x["tokens"] for x in aux)
                   + sum(x["tokens"] for x in d["subagents"]) + sum(x["tokens"] for x in d["media"]))
close(sum(m["used"] for m in models), expected_used, "session.by_model.used")
close(sum(m["est"] for m in models), expected_est, "session.by_model.est")
close(sum(m["calls"] for m in models), expected_calls, "session.by_model.calls")
close(sum(m["tokens"] for m in models), expected_tokens, "session.by_model.tokens")
close(sum(m["aux_est"] for m in models), d["aux_est_total"], "session.by_model.aux_est")
close(sum(m["sub_est"] for m in models), d["sub_est_total"], "session.by_model.sub_est")
print(f"recent sessions + per-model costs: PASS ({len(all_summary['recent_sessions'])} recent rows; session={candidate['id']})")
