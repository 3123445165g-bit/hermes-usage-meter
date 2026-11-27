"""Image/video generation costs join the session's actual-first model totals exactly once."""
import json
import math
import sqlite3
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _bootstrap import load_impl  # noqa: E402

m = load_impl("impl_media_costs")


def close(actual, expected, label):
    assert math.isclose(actual, expected, rel_tol=1e-10, abs_tol=1e-9), (
        f"{label}: {actual} != {expected}")


def make_session():
    tmp = Path(tempfile.mkdtemp(prefix="usage-meter-media-"))
    con = sqlite3.connect(tmp / "state.db")
    con.row_factory = sqlite3.Row
    con.executescript("""
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, source TEXT, title TEXT, model TEXT, billing_provider TEXT,
      started_at REAL, ended_at REAL, end_reason TEXT, last_activity_at REAL,
      message_count INTEGER, tool_call_count INTEGER, api_call_count INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
      cache_write_tokens INTEGER, reasoning_tokens INTEGER, estimated_cost_usd REAL,
      actual_cost_usd REAL, cost_status TEXT, cost_source TEXT, cwd TEXT, parent_session_id TEXT
    );
    CREATE TABLE session_model_usage (
      session_id TEXT, model TEXT, billing_provider TEXT, task TEXT,
      api_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER,
      cache_read_tokens INTEGER, cache_write_tokens INTEGER, estimated_cost_usd REAL,
      actual_cost_usd REAL, first_seen REAL, last_seen REAL
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT,
      tool_name TEXT, tool_call_id TEXT, tool_calls TEXT, timestamp REAL
    );
    """)
    con.execute("""INSERT INTO sessions VALUES (
      's1', 'desktop', 'media test', 'chat/model', 'openrouter',
      1000, NULL, NULL, 1005, 1, 3, 0,
      0, 0, 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL
    )""")
    con.execute("""INSERT INTO session_model_usage VALUES (
      's1', 'openai/gpt-image-2', 'openrouter', 'image_generation',
      1, 80, 20, 0, 0, 0.20, 0, 1001, 1001
    )""")
    con.execute("""INSERT INTO messages VALUES (
      1, 's1', 'tool', ?, 'image_generate', 'img1', NULL, 1001
    )""", (json.dumps({
        "success": True, "model": "openai/gpt-image-2", "provider": "openrouter",
        "cost_usd": 0.25, "image": "C:/tmp/image.png"
    }),))
    con.execute("""INSERT INTO messages VALUES (
      2, 's1', 'tool', ?, 'video_generate', 'vid1', NULL, 1002
    )""", (json.dumps({
        "success": True, "model": "bytedance/seedance-2.5", "provider": "openrouter",
        "job_id": "gen-vid-1000-abcdefghijklmnopqrstuv", "cost": 0.40,
        "video": "C:/tmp/video.mp4"
    }),))
    con.commit()
    return tmp, con


tmp, con = make_session()
con.close()
m._OWNER_HOME.set(tmp)
m._scan_logs = lambda: ([], [])
result = m.session(sid="s1")
close(result["media_est_total"], 0.20, "media estimate")
close(result["media_used_total"], 0.65, "media actual-first total")
close(result["media_actual_total"], 0.65, "media actual total")
assert result["media_calls"] == 2, result["media_calls"]
assert result["aux_est_total"] == 0, "image task must move out of ordinary aux to avoid double counting"
models = {row["model"]: row for row in result["by_model"]}
close(models["openai/gpt-image-2"]["used"], 0.25, "image used")
close(models["openai/gpt-image-2"]["est"], 0.20, "image estimate retained")
close(models["bytedance/seedance-2.5"]["used"], 0.40, "video used")
close(sum(row["used"] for row in result["by_model"]), 0.65, "model total")
print("media session costs: PASS")


# Terminal-driven OpenRouter jobs are media too; repeated logs for one job never double bill it.
tmp, con = make_session()
job1 = "gen-vid-1000-abcdefghijklmnopqrstuv"
job2 = "gen-vid-2000-zyxwvutsrqponmlkjihg"
con.execute("""INSERT INTO messages VALUES (
  3, 's1', 'tool', ?, 'terminal', 'term1', NULL, 1003
)""", (json.dumps({"output": f"submitted: id={job1} status=pending\npoll: completed\nusage: {{'cost': 0.40}}"}),))
con.execute("""INSERT INTO messages VALUES (
  4, 's1', 'tool', ?, 'terminal', 'term2', NULL, 1004
)""", (json.dumps({"output": f"submitted: id={job2} status=pending\npoll: completed\nusage: {{'cost': 1.20, 'is_byok': False}} cost: None"}),))
con.commit()
con.close()
m._OWNER_HOME.set(tmp)
result = m.session(sid="s1")
close(result["media_used_total"], 1.85, "terminal and direct video jobs deduplicated")
close(result["media_actual_total"], 1.85, "terminal inline actual costs")
assert result["media_calls"] == 3, result["media_calls"]
videos = [row for row in result["media"] if row["kind"] == "video"]
close(sum(row["actual"] for row in videos), 1.60, "two unique video jobs")
assert len({job for row in videos for job in row["jobs"]}) == 2, videos
print("terminal video extraction + dedupe: PASS")


# A video with no inline usage is filled from GET /videos/{id}, cached, and regrouped by real model.
tmp, con = make_session()
job2 = "gen-vid-2000-zyxwvutsrqponmlkjihg"
con.execute("""INSERT INTO messages VALUES (
  3, 's1', 'tool', ?, 'terminal', 'term2', NULL, 1004
)""", (json.dumps({"output": f"submitted: id={job2} status=pending\npoll: completed"}),))
con.commit()
con.close()
m._OWNER_HOME.set(tmp)
m._MEDIA_CACHE.clear()
m._MEDIA_MTIME.clear()
m._secret = lambda name: "test-key"
http_calls = []
def fake_http(url, key=None, timeout=15):
    http_calls.append(url)
    return {"id": job2, "model": "bytedance/seedance-2.5", "status": "completed",
            "usage": {"cost": 1.20}}
m._http_json = fake_http
reconciled = m.reconcile({"sid": "s1", "limit": 50})
assert reconciled["video_fetched"] == 1, reconciled
result = m.session(sid="s1")
close(result["media_actual_total"], 1.85, "API-filled video actual")
models = {row["model"]: row for row in result["by_model"]}
close(models["bytedance/seedance-2.5"]["actual"], 1.60, "cached job joins its real model")
assert "unknown/video" not in models, models
reconciled = m.reconcile({"sid": "s1", "limit": 50})
assert reconciled["video_fetched"] == 0, reconciled
assert len(http_calls) == 1, http_calls
print("video API reconcile + cache: PASS")


# A resumed job keeps its first session as owner, even when terminal logs repeat it elsewhere.
tmp, con = make_session()
job1 = "gen-vid-1000-abcdefghijklmnopqrstuv"
job2 = "gen-vid-2000-zyxwvutsrqponmlkjihg"
con.execute("""INSERT INTO sessions VALUES (
  's2', 'desktop', 'resume test', 'chat/model', 'openrouter',
  1002, NULL, NULL, 1005, 1, 1, 0,
  0, 0, 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL
)""")
con.execute("""INSERT INTO messages VALUES (
  3, 's2', 'tool', ?, 'terminal', 'resume1', NULL, 1003
)""", (json.dumps({"output": f"submitted: id={job1} status=pending\nusage: {{'cost': 0.40}}\nsubmitted: id={job2} status=pending"}),))
con.execute("""INSERT INTO messages VALUES (
  4, 's2', 'tool', ?, 'terminal', 'resume2', NULL, 1004
)""", (json.dumps({"output": f"submitted: id={job2} status=pending\npoll: completed\nusage: {{'cost': 1.20}}"}),))
con.commit()
media = m._media_usage(con)
close(sum(row["actual"] for row in media), 1.85, "cross-session job dedupe")
s1_videos = [row for row in media if row["sid"] == "s1" and row["kind"] == "video"]
s2_videos = [row for row in media if row["sid"] == "s2" and row["kind"] == "video"]
close(sum(row["actual"] for row in s1_videos), 0.40, "first session retains original job")
close(sum(row["actual"] for row in s2_videos), 1.20, "second session owns only its new job")
assert all(job1 not in row["jobs"] for row in s2_videos), s2_videos
con.close()
print("cross-session video ownership: PASS")


# Legacy submit JSON carries both a 20-char video id and a gen-vid generation alias.
tmp, con = make_session()
old_job = "AbCdEfGhIjKlMnOpQrSt"
old_gen = "gen-vid-1700000000-AbCdEfGhIjKlMnOpQrSt"
con.execute("""INSERT INTO sessions VALUES (
  's2', 'desktop', 'legacy video', 'chat/model', 'openrouter',
  1002, NULL, NULL, 1005, 1, 1, 0,
  0, 0, 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL
)""")
submit = json.dumps({"id": old_job, "generation_id": old_gen,
                     "polling_url": f"https://openrouter.ai/api/v1/videos/{old_job}",
                     "status": "pending"})
con.execute("""INSERT INTO messages VALUES (
  3, 's2', 'tool', ?, 'terminal', 'legacy', NULL, 1003
)""", (json.dumps({"output": submit}),))
con.commit()
con.close()
m._OWNER_HOME.set(tmp)
m._MEDIA_CACHE.clear()
m._MEDIA_MTIME.clear()
http_calls = []
def fake_legacy_http(url, key=None, timeout=15):
    http_calls.append(url)
    return {"id": old_job, "generation_id": old_gen, "model": "bytedance/seedance-2.5",
            "status": "completed", "usage": {"cost": 0.70}}
m._http_json = fake_legacy_http
reconciled = m.reconcile({"sid": "s2", "limit": 10})
assert reconciled["video_fetched"] == 1, reconciled
assert http_calls == [f"https://openrouter.ai/api/v1/videos/{old_job}"], http_calls
result = m.session(sid="s2")
legacy = next(row for row in result["media"] if row["kind"] == "video")
close(legacy["actual"], 0.70, "legacy video cost")
assert legacy["jobs"] == [old_job], legacy["jobs"]
print("legacy video id alias: PASS")


# History/recent-session totals include media exactly once, even with no chat-log calls.
tmp, con = make_session()
now = time.time()
con.execute("UPDATE sessions SET started_at=?, last_activity_at=? WHERE id='s1'", (now - 10, now))
con.execute("UPDATE messages SET timestamp=timestamp+?", (now - 1005,))
con.execute("UPDATE session_model_usage SET first_seen=first_seen+?, last_seen=last_seen+?", (now - 1005, now - 1005))
con.commit()
con.close()
m._OWNER_HOME.set(tmp)
m._MEDIA_CACHE.clear()
m._MEDIA_MTIME.clear()
m._scan_logs = lambda: ([], [])
summary = m.summary(days=30)
close(summary["media_total"], 0.65, "history media total")
close(summary["media_est_total"], 0.20, "history media estimate")
close(summary["range"]["media_used"], 0.65, "range media used")
close(summary["daily"][-1]["media_actual"], 0.65, "daily media actual")
assert summary["daily"][-1]["media_calls"] == 2, summary["daily"][-1]
recent = summary["recent_sessions"][0]
close(recent["used"], 0.65, "media-only recent session")
close(sum(row["used"] for row in recent["by_model"]), recent["used"], "recent model sum")
close(sum(row["used"] for row in summary["by_model"]),
      summary["range"]["used"] + summary["aux_total"] + summary["media_total"], "history model invariant")
print("media history totals: PASS")
