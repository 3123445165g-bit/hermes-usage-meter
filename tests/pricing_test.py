"""Pricing tests: the estimate must bill each call at the endpoint that served it.

Regression guard against catalog-vs-endpoint price drift: a model's catalog price reflects the
cheapest listed endpoint while a call may be served by a pricier upstream (e.g., cache reads can
differ by 6x+). No network here: the endpoint table is injected.
"""
import calendar
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _bootstrap import load_impl  # noqa: E402

m = load_impl("meter_impl_pricing_test")

MODEL = "deepseek/deepseek-v4.1-flash-1017"
EPS = {
    "Morph": {"prompt": "0.000000217", "completion": "0.0000006", "input_cache_read": "0.000000019",
              "discount": 0,
              "overrides": [{"utc_days": ["monday", "tuesday", "wednesday", "thursday", "friday"],
                             "utc_start": 100, "utc_end": 400,
                             "prompt": "0.000000434", "completion": "0.0000012",
                             "input_cache_read": "0.000000038"}]},
    "DeepSeek": {"prompt": "0.00000015", "completion": "0.0000006", "input_cache_read": "0.000000003"},
}
m._endpoints = lambda model: EPS if model == MODEL else {}
# Endpoint-table cases below must not silently pick up whatever the on-disk generation cache holds.
_CAL = m._cal_rates            # the real fit, restored for the calibration cases at the bottom
m._cal_rates = lambda *a, **k: None

# ── per-token strings → USD per million ──────────────────────────────────────────────────────
r = m._rates_from_pricing(EPS["Morph"], None, "endpoints:Morph")
near = lambda a, b: abs(a - b) < 1e-9  # noqa: E731
assert near(r["input"], 0.217) and near(r["output"], 0.6) and near(r["cache_read"], 0.019), r

# ── utc time-window overrides ────────────────────────────────────────────────────────────────
def at_utc(iso):  # UTC wall clock → epoch (timezone-independent across hosts)
    return float(calendar.timegm(time.strptime(iso, "%Y-%m-%d %H:%M:%S")))


# 2026-10-21 is a Wednesday. 02:00 UTC is inside the 01:00–04:00 surge band.
surge = m._rates_from_pricing(EPS["Morph"], at_utc("2026-10-21 02:00:00"), "endpoints:Morph")
assert near(surge["input"], 0.434) and near(surge["cache_read"], 0.038), surge
# 12:00 UTC is outside every band.
calm = m._rates_from_pricing(EPS["Morph"], at_utc("2026-10-21 12:00:00"), "endpoints:Morph")
assert near(calm["input"], 0.217) and near(calm["cache_read"], 0.019), calm
# Saturday is excluded even inside the hour window (02:00 UTC Sat).
sat = m._rates_from_pricing(EPS["Morph"], at_utc("2026-10-24 02:00:00"), "endpoints:Morph")
assert near(sat["input"], 0.217) and near(sat["cache_read"], 0.019), sat

# ── min_prompt_tokens is a long-context tier, not an all-day time window ─────────────────────
# Regression guard: an override without utc_* fields must not be applied as an all-day time window.
EPS_TIER = {"OpenAI": {"prompt": "0.00006", "completion": "0.0003", "input_cache_read": "0.000006",
                       "input_cache_write": "0.000075",
                       "overrides": [{"min_prompt_tokens": 272_000, "prompt": "0.00012",
                                      "completion": "0.00045", "input_cache_read": "0.000012",
                                      "input_cache_write": "0.00015"}]}}
tier = m._rates_from_pricing(EPS_TIER["OpenAI"], at_utc("2026-10-21 12:00:00"), "endpoints:OpenAI")
assert near(tier["input"], 60.0) and near(tier["cache_write"], 75.0), tier
assert tier["tier"] == 272_000 and near(tier["input_above"], 120.0) \
    and near(tier["cache_write_above"], 150.0), tier
_saved_endpoints, _saved_cal = m._endpoints, m._cal_rates
m._endpoints = lambda model: EPS_TIER if model == "openai/tiered" else {}
m._cal_rates = lambda *a, **k: None
_tcall = {"model": "openai/tiered", "provider": "openrouter", "up": "OpenAI",
          "ts": at_utc("2026-10-21 12:00:00"), "cw": 0}
below = m._estimate({**_tcall, "prompt": 100_000, "cr": 90_000, "out": 1_000})
above = m._estimate({**_tcall, "prompt": 300_000, "cr": 290_000, "out": 1_000})
assert abs(below["input"] - 10_000 * 60 / 1e6) < 1e-8, below
assert abs(below["cache_read"] - 90_000 * 6 / 1e6) < 1e-8, below
assert abs(above["input"] - 10_000 * 120 / 1e6) < 1e-8, above
assert abs(above["cache_read"] - 290_000 * 12 / 1e6) < 1e-8, above
m._endpoints, m._cal_rates = _saved_endpoints, _saved_cal

# ── a call is priced at its served endpoint, not the catalog headline ────────────────────────
call = {"model": MODEL, "provider": "openrouter", "up": "Morph", "ts": at_utc("2026-10-21 12:00:00"),
        "prompt": 100_000, "cr": 90_000, "cw": 0, "out": 1_000}
est = m._estimate(call)
assert est["src"] == "endpoints:Morph", est
assert abs(est["cache_read"] - 90_000 * 0.019 / 1e6) < 1e-9, est
assert abs(est["input"] - 10_000 * 0.217 / 1e6) < 1e-9, est
assert abs(est["total"] - (10_000 * 0.217 + 90_000 * 0.019 + 1_000 * 0.6) / 1e6) < 1e-9, est

# an unknown upstream falls back to the catalog price (never a zero estimate)
fallback = m._estimate({**call, "up": "Nonexistent"})
assert fallback is not None and fallback["total"] > 0, fallback

# a direct (non-OpenRouter) route never consults the endpoint table
eps_calls = []
m._endpoints = lambda model: (eps_calls.append(model), {})[1]
m._estimate({**call, "provider": "deepseek", "up": ""})
assert eps_calls == [], eps_calls

# ── intra-day repricing: fit the billed rate from reconciled generations ─────────────────────
# Morph moved 0.217 -> 0.240 -> 0.266 $/M prompt (0.019 -> 0.023 cache-read) within one day, so a
# table snapshot is stale within hours. The /generation records carry native tokens + total_cost,
# which is enough to recover the rate that was actually billed at that moment.

fam = m._model_family
assert fam("deepseek/deepseek-v4.1-flash-1017") == fam("deepseek/deepseek-v4.1-flash-20261017") \
    == "deepseek/deepseek-v4.1-flash", fam("deepseek/deepseek-v4.1-flash-1017")
assert fam("anthropic/claude-opus-5.5-20260921") == "anthropic/claude-opus-5.5"

t0 = at_utc("2026-10-22 05:00:00")
IN, CR, OUT = 0.266, 0.023, 0.60
import random  # noqa: E402 -- decoration of the calibration cases only

rng = random.Random(7)  # sizes must not be collinear, or the 3-parameter fit is unidentifiable
rows = [(rng.randrange(1_000, 9_000), rng.randrange(0, 120_000), rng.randrange(50, 2_000))
        for _ in range(8)]
m._cal_rates = _CAL  # back to the real fit
gen = {f"gen-{i}": {"cost": (u * IN + c * CR + o * OUT) / 1e6, "np": u + c, "ncached": c, "nc": o,
                    "model": "deepseek/deepseek-v4.1-flash-20261017",  # dated name, not the alias
                    "provider": "Morph", "checked": t0}
       for i, (u, c, o) in enumerate(rows)}
m._gen_cache = lambda: gen
m._gen_ts_map = lambda: {g: t0 for g in gen}
m._CAL_CACHE.clear()
cal = m._cal_rates(MODEL, "Morph", t0)
assert cal, "no calibration fit"
assert abs(cal["input"] - IN) < 5e-3 and abs(cal["cache_read"] - CR) < 5e-4 and abs(cal["output"] - OUT) < 5e-3, cal
assert cal["src"].startswith("cal:Morph(n=8)"), cal

# three samples are not enough to trust — the endpoint table stays in charge
thin = dict(list(gen.items())[:3])
m._gen_cache = lambda: thin
m._CAL_CACHE.clear()
assert m._cal_rates(MODEL, "Morph", t0) is None

# a wrong-endpoint neighbourhood must not leak into this endpoint's fit
other = {g: {**r, "provider": "DeepInfra"} for g, r in gen.items()}
m._gen_cache = lambda: other
m._CAL_CACHE.clear()
assert m._cal_rates(MODEL, "Morph", t0) is None

# with a fit in hand the estimate uses the billed rate, not the stale table (0.217) price
m._gen_cache = lambda: gen
m._CAL_CACHE.clear()
est_cal = m._estimate({**call, "ts": t0})
want = (10_000 * IN + 90_000 * CR + 1_000 * OUT) / 1e6
assert abs(est_cal["total"] - want) < 1e-8, (est_cal, want)
assert "cal:Morph" in est_cal["src"], est_cal

# cache-write tokens are already inside the fit's uncached coefficient; charging them again at the
# endpoint list price would severely double-count cache rebuilds.
m._CAL_CACHE.clear()
u, c, o = 150_000, 24_000, 1_000
est_cw = m._estimate({**call, "ts": t0, "prompt": u + c, "cr": c, "cw": u, "out": o})
want_cw = (u * IN + c * CR + o * OUT) / 1e6
assert abs(est_cw["cache_write"] - u * IN / 1e6) < 1e-8, est_cw
assert abs(est_cw["total"] - want_cw) < 1e-8, (est_cw, want_cw)

print("pricing ok:",
      {k: round(v, 6) for k, v in est.items() if k in ("input", "cache_read", "output", "total")},
      "| surge", surge["input"], "| fallback total", round(fallback["total"], 6),
      "| calibrated total", round(est_cal["total"], 6), "(want", round(want, 6), ")")
