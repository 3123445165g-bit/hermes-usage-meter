# hermes-usage-meter

[简体中文](./README.md) | **English**

A read-only cost, context, timing, history, and account-balance monitor for the [Hermes Agent](https://github.com/NousResearch/hermes-agent) Desktop app. Modelled on DeepSeek Harness's `dsh-cost-meter` and `dsh-context`, with first-class support for OpenRouter and DeepSeek direct routes and automatic multi-profile aggregation.

---

## Features

- **Interface language**. Auto follows the Hermes Desktop language. Choose EN or 中文 from the language menu in the page header to override it. The page, right pane and status bar update immediately and remember your choice.
- **Status-bar chip**: Displays `session estimate · today's total` (aggregated across all discovered local profiles) and opens the full dashboard on click.
- **Right-hand Usage pane**: Live session estimate / reconciled actuals / cache hit rate, context window usage bar, input-size trend for the last 80 calls, and top 5 most expensive calls.
- **Sidebar Usage Meter page with 5 tabs**:
  - **Session Cost**: Estimated vs. reconciled OpenRouter `/generation` actual cost, call counts, token breakdown, cache hit ratio & savings, cost-composition donut, per-call bar chart, **per-model breakdown (actual-first, including auxiliary tasks, image/video media generation, and subagents)**, task split (main loop / background review / title / compression / subagents), and call-by-call table.
  - **Context**: Live gateway `session.context_breakdown`, role token split of the active window, per-call context growth trend (total & delta, marking compressions and model switches), context events, tool token footprint, and file activity.
  - **Timing**: Total user wait time, per-turn breakdown into Model / Tools / Waiting for User / Other, call latency stats (median / P90 / max, TTFT, pure streaming throughput in tok/s), tool latency ranking, and **idle cache-rebuild overhead** (TTL derived dynamically from actual cache-hit rates rather than hard-coded). Background reviews and system turns are separated from user wait time.
  - **History**: Automatically discovers all local Hermes profiles (with an "All" aggregate selector when multiple profiles exist); today / 7-day / N-day KPIs; **rolling 365-day Token / Cost contribution heatmap** (12px cells, 7 weekday rows, 5 heat levels, zero-delay tooltips); **recent sessions (merging compression lineages, showing per-model and total spend per row)**; daily stacked cost bars by model; model / source / top-session rankings with drill-down.
  - **Account & Balance**: OpenRouter account credits, key daily / weekly / monthly usage and limit progress bar, DeepSeek official balance, and ECB USD→CNY reference conversion.
- **Command Palette (⌘K / Ctrl+K)**: Open Usage Meter and Reconcile last 2 days of OpenRouter actuals.

---

## Methodology & Read-Only Guarantees

- **Strictly read-only**: Reads each profile's `state.db` (`mode=ro`) and `logs/agent.log*` without writing to Hermes state. The only writes go to this plugin's own cache directory (`<profile_home>/cache/usage-meter/generations.json` and `fx.json`). API keys stay strictly inside the backend process and are never returned to the renderer.
- **Endpoint-accurate estimation**: Parses `API call #` lines in `agent.log` and bills uncached input, cache read, cache write, and output tokens at the **actual upstream endpoint rate** from OpenRouter `/models/{id}/endpoints` (including `overrides` time-window surge pricing and long-context tiers), calibrated against reconciled generations when endpoints reprice intra-day. Falls back to Hermes catalog pricing only when endpoint data is unavailable. Auxiliary tasks and subagent estimates come from `state.db`.
- **Actual-cost reconciliation**: Queries OpenRouter `/api/v1/generation?id=` (free, no billing impact) on demand and automatically after each finished turn to record `total_cost`, `latency` (TTFT), and `generation_time`.
- **Actual-first aggregation**: Uses reconciled actuals when available and estimates otherwise; auxiliary tasks (title generation, compression, vision) merge into their respective models as estimates. Recent sessions merge compression chains along `parent_session_id` (up to 30 rows).
- **Multi-profile isolation & auto-discovery**: Scans `<HERMES_ROOT>` (`default`) and `<HERMES_ROOT>/profiles/*` for profiles with `config.yaml` and `state.db`. Every route accepts an explicit `p=<profile>` parameter so logs, databases, and `.env` secrets stay isolated.
- **Day boundaries**: Local logs use local calendar days; OpenRouter key usage resets at 00:00 UTC.
- **Hot-reload architecture**: `plugin/dashboard/plugin_api.py` is a tiny stable FastAPI router shim that reloads `meter_impl.py` whenever its mtime/size changes (falling back to the last good build on errors). `desktop-plugin/plugin.js` is plain zero-build ESM that hot-reloads on save.

---

## Repository Layout

```text
hermes-usage-meter/
├── plugin/                     # Backend plugin -> copy to <HERMES_HOME>/plugins/usage-meter/
│   ├── plugin.yaml
│   ├── __init__.py             # No-op registration stub so plugins.enabled recognizes the id
│   └── dashboard/
│       ├── manifest.json       # tab.hidden=true (keeps web dashboard clean)
│       ├── plugin_api.py       # Stable FastAPI router shim
│       └── meter_impl.py       # Core billing, context, timing, history, and balance logic
├── desktop-plugin/             # Desktop UI plugin -> copy to <HERMES_HOME>/desktop-plugins/usage-meter/
│   └── plugin.js               # Plain ESM React UI (@hermes/plugin-sdk)
├── scripts/
│   ├── install.ps1             # Windows installer
│   └── install.sh              # macOS / Linux installer
└── tests/                      # Unit tests, FastAPI shim tests, and headless SSR tests
```

> Note: `plugin/` and `desktop-plugin/` are intentionally kept separate so you don't end up with both `plugins/usage-meter/desktop/plugin.js` and `desktop-plugins/usage-meter/plugin.js`, which would trigger a duplicate-id conflict in Hermes Desktop.

---

## Installation

### 1. Install plugin files

```bash
git clone https://github.com/3123445165g-bit/hermes-usage-meter.git
cd hermes-usage-meter
```

**Windows (PowerShell):**

```powershell
.\scripts\install.ps1
# Custom Hermes home:
# .\scripts\install.ps1 -HermesHome "C:\path\to\hermes"
```

**macOS / Linux:**

```bash
bash ./scripts/install.sh
# Custom Hermes home:
# bash ./scripts/install.sh /path/to/.hermes
```

Or copy manually:
- Copy contents of `plugin/` into `<HERMES_HOME>/plugins/usage-meter/`
- Copy `desktop-plugin/plugin.js` into `<HERMES_HOME>/desktop-plugins/usage-meter/plugin.js`

(Default `<HERMES_HOME>` is `%LOCALAPPDATA%\hermes` on Windows and `~/.hermes` on macOS/Linux.)

### 2. Enable the backend plugin

```bash
hermes plugins enable usage-meter
```

**Multi-profile note**: Hermes Desktop runs a single shared `hermes serve` process whose mounted plugins come from the **launch profile's** `plugins.enabled` (see `active key=` in `logs/desktop.log`). If you launch the desktop app under another profile, add `usage-meter` to that profile's `plugins.enabled` list as well:

```bash
hermes -p <profile> config get plugins.enabled
hermes -p <profile> config set plugins.enabled '["existing-plugin", "usage-meter"]'
```

The standalone desktop UI in `desktop-plugins/usage-meter/plugin.js` is enabled automatically.

---

## Running Tests

Tests expect a local Hermes Agent installation (resolved via `HERMES_HOME`, `%LOCALAPPDATA%\hermes`, or `~/.hermes`):

```bash
# Pure unit tests (no local logs or network required)
python tests/pricing_test.py
python tests/cache_merge_test.py
python tests/media_costs_test.py

# Local profile reconciliation + FastAPI shim & hot-reload tests
python tests/profile_summary_test.py
python tests/recent_sessions_test.py
python tests/calendar_backend_test.py
python tests/shim_test.py

# Headless UI component tests (Node.js)
node tests/calendar_test.mjs

# Full headless SSR check against a real session (keep tests/data.json untracked)
python tests/dump.py <session_id> tests/data.json
UM_SID=<session_id> node tests/render.mjs
```

---

## Uninstall

1. Delete `<HERMES_HOME>/plugins/usage-meter/` and `<HERMES_HOME>/desktop-plugins/usage-meter/`.
2. Remove `usage-meter` from `plugins.enabled` on every profile where you enabled it (`hermes plugins disable usage-meter` for `default`).
3. Optionally remove `<profile_home>/cache/usage-meter/`.

---

## Acknowledgements & License

- UI and metric design inspired by DeepSeek Harness's `dsh-cost-meter` and `dsh-context`.
- Licensed under the [MIT License](./LICENSE).
