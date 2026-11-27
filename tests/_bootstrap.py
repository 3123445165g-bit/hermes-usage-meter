"""Cross-platform path helper for usage-meter tests."""
from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
DASHBOARD_DIR = REPO_ROOT / "plugin" / "dashboard"
DESKTOP_PLUGIN_JS = REPO_ROOT / "desktop-plugin" / "plugin.js"


def hermes_home() -> Path:
    env = os.environ.get("HERMES_HOME")
    if env:
        return Path(env)
    if os.name == "nt" and os.environ.get("LOCALAPPDATA"):
        return Path(os.environ["LOCALAPPDATA"]) / "hermes"
    return Path.home() / ".hermes"


def ensure_hermes_on_path() -> Path:
    home = hermes_home()
    os.environ.setdefault("HERMES_HOME", str(home))
    agent_dir = home / "hermes-agent"
    if agent_dir.is_dir() and str(agent_dir) not in sys.path:
        sys.path.insert(0, str(agent_dir))
    return home


def load_module(mod_name: str, file_path: Path):
    ensure_hermes_on_path()
    spec = importlib.util.spec_from_file_location(mod_name, file_path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)
    return mod


def load_impl(mod_name: str = "usage_meter_impl_test"):
    return load_module(mod_name, DASHBOARD_DIR / "meter_impl.py")
