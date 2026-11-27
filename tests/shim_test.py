"""Exercise usage-meter: impl.timing on real sessions + the reloadable shim via FastAPI."""
import shutil
import sqlite3
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _bootstrap import DASHBOARD_DIR, ensure_hermes_on_path, load_module  # noqa: E402

home = ensure_hermes_on_path()

# Copy the dashboard files into a temporary directory so hot-reload assertions never dirty the repo.
tmp_dash = Path(tempfile.mkdtemp(prefix="usage-meter-shim-"))
for name in ("plugin_api.py", "meter_impl.py"):
    shutil.copy2(DASHBOARD_DIR / name, tmp_dash / name)

shim = load_module("shim_under_test", tmp_dash / "plugin_api.py")

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

app = FastAPI()
app.include_router(shim.router, prefix="/api/plugins/usage-meter")
cli = TestClient(app)
fmt = lambda s: f"{s / 60:.1f}m" if s is not None else "-"  # noqa: E731

r = cli.get("/api/plugins/usage-meter/health", params={"p": "default", "profile": "ignored", "evil": "x"})
assert r.status_code == 200, r.text
print("health", r.status_code, {k: r.json()[k] for k in ("ok", "home", "profiles", "log_calls")})

assert cli.get("/api/plugins/usage-meter/nope").status_code == 404
assert cli.get("/api/plugins/usage-meter/timing", params={"sid": "../x"}).status_code == 400
assert cli.get("/api/plugins/usage-meter/timing", params={"sid": "a", "p": "../x"}).status_code == 400
print("validation checks: PASS")

db_path = home / "state.db"
if db_path.exists():
    con = sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)
    sids = [r[0] for r in con.execute(
        "select id from sessions where started_at > ? and api_call_count > 0 "
        "order by started_at desc limit 3", (time.time() - 30 * 86400,))]
    con.close()
    for sid in sids:
        t0 = time.time()
        r = cli.get("/api/plugins/usage-meter/timing", params={"sid": sid, "p": "default"})
        assert r.status_code == 200, r.text
        d = r.json()
        print(f"== {sid} status={r.status_code} {time.time() - t0:.2f}s turns={len(d['turns'])} bg={d['background']}")
        tot = d["totals"]
        parts = tot["model"] + tot["tools"] + tot["wait_user"] + tot["other"]
        print(f"  totals wall {fmt(tot['wall'])} parts-sum {fmt(parts)} | p50={d['latency']['p50']} tps={d['latency']['tps']}")

# Hot reload: append a harmless comment, next request must load the new build.
impl = tmp_dash / "meter_impl.py"
before = cli.get("/api/plugins/usage-meter/health").json()["impl_loaded"]
text = impl.read_text(encoding="utf-8")
time.sleep(1.1)
impl.write_text(text + "\n# reload-probe\n", encoding="utf-8")
after = cli.get("/api/plugins/usage-meter/health").json()["impl_loaded"]
assert after > before, (before, after)

# Broken edit keeps serving the previous build.
impl.write_text(text + "\nthis is not python\n", encoding="utf-8")
broken = cli.get("/api/plugins/usage-meter/health")
assert broken.status_code == 200 and broken.json().get("impl_loaded") == after

# Restoring valid code reloads cleanly.
time.sleep(0.05)
impl.write_text(text, encoding="utf-8")
restored = cli.get("/api/plugins/usage-meter/health").json()["impl_loaded"]
assert restored > after, (after, restored)
shutil.rmtree(tmp_dash, ignore_errors=True)
print("shim + hot-reload: PASS")
