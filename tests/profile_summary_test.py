"""Cross-profile usage summary: p='all' must equal the sum of all discovered profiles."""
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _bootstrap import load_impl  # noqa: E402

impl = load_impl("impl_profile_summary")

profiles = impl._discover_profiles(require_db=True)
parts = {p: impl.summary(days=30, p=p) for p in profiles}
# Freeze one snapshot per agent: this chat can append new calls while the test is running.
real_summary = impl.summary
impl.summary = lambda days=30, p=None: parts[p]
try:
    total = real_summary(days=30, p="all")
finally:
    impl.summary = real_summary
assert total["profile"] == "all"
assert [r["profile"] for r in total["by_profile"]] == list(profiles)
assert len(total["daily"]) == 30


def close(actual, expected, label):
    assert math.isclose(actual, expected, rel_tol=1e-10, abs_tol=1e-9), (
        f"{label}: {actual} != {expected}"
    )


for period in ("today", "week", "range"):
    for field in ("est", "calls", "aux", "used", "actual", "actual_known"):
        close(total[period][field], sum(parts[p][period][field] for p in profiles), f"{period}.{field}")

for i, row in enumerate(total["daily"]):
    rows = [parts[p]["daily"][i] for p in profiles]
    assert all(r["day"] == row["day"] for r in rows)
    for field in ("calls", "est", "actual", "actual_known", "est_unknown", "used", "prompt", "out", "cr", "aux"):
        close(row[field], sum(r[field] for r in rows), f"{row['day']}.{field}")
    models = set(row["models"]) | {m for r in rows for m in r["models"]}
    for model in models:
        close(row["models"].get(model, 0), sum(r["models"].get(model, 0) for r in rows), f"{row['day']}.{model}")
    models_used = set(row["models_used"]) | {m for r in rows for m in r["models_used"]}
    for model in models_used:
        close(row["models_used"].get(model, 0), sum(r["models_used"].get(model, 0) for r in rows),
              f"{row['day']}.models_used.{model}")

for row in total["by_model"]:
    rows = [m for p in profiles for m in parts[p]["by_model"] if m["model"] == row["model"]]
    for field in ("calls", "est", "used", "prompt", "out", "cr", "actual", "actual_known", "unpriced", "lat"):
        close(row[field], sum(r[field] for r in rows), f"by_model.{row['model']}.{field}")

assert all(r.get("profile") in profiles for r in total["top_sessions"])
print("cross-profile summary: PASS")
for p in profiles:
    s = parts[p]
    print(f"  {p:7} 30d est+aux=${s['range']['est'] + s['range']['aux']:.6f}, calls={s['range']['calls']}")
print(f"  all     30d est+aux=${total['range']['est'] + total['range']['aux']:.6f}, calls={total['range']['calls']}")
print(f"  all     tokens={sum(d['prompt'] + d['out'] for d in total['daily'])}")
