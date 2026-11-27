"""The compact contribution graph needs one year of daily buckets."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _bootstrap import load_impl  # noqa: E402

impl = load_impl("impl_calendar_year")

result = impl.summary(days=365, p="default")
assert result["days"] == 365, f"summary clamped the requested year to {result['days']} days"
assert len(result["daily"]) == 365
assert result["daily"][0]["day"] < result["daily"][-1]["day"]
assert {"prompt", "out", "cr", "est", "used", "actual_known", "aux"} <= result["daily"][-1].keys()
print("year summary: PASS", result["daily"][0]["day"], "→", result["daily"][-1]["day"])
