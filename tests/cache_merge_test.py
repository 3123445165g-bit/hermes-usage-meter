"""Concurrent writers must not drop each other's records in generations.json.

The desktop backend keeps the cache in memory; a one-off backfill (or a second profile's backend)
writes the same file. The mtime reload and merge-on-write in meter_impl keep both sides alive.
"""
import json
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _bootstrap import load_impl  # noqa: E402

m = load_impl("impl_cache_merge")

tmp = Path(tempfile.mkdtemp(prefix="usage-meter-merge-"))
m._OWNER_HOME.set(tmp)
m._GEN_CACHE.clear()
m._GEN_MTIME.clear()

assert m._gen_cache() == {}
path = m._gen_path()

# 1) an external write becomes visible on the next read (mtime reload)
path.write_text(json.dumps({"a": {"cost": 1}}), encoding="utf-8")
time.sleep(0.01)
assert m._gen_cache().get("a") == {"cost": 1}, "mtime reload missed an external record"

# 2) this process's in-memory record and an external one both survive a save
cache = m._gen_cache()
cache["c"] = {"cost": 3}
path.write_text(json.dumps({"a": {"cost": 1}, "d": {"cost": 4}}), encoding="utf-8")
time.sleep(0.01)
m._save_gen_cache()
saved = json.loads(path.read_text(encoding="utf-8"))
assert saved.get("c") == {"cost": 3}, saved
assert saved.get("d") == {"cost": 4}, "merge-on-write dropped the external record"
assert saved.get("a") == {"cost": 1}, saved

print("cache merge: PASS", sorted(saved))
