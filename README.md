# hermes-usage-meter · 费用与上下文

**简体中文** | [English](./README.en.md)

面向 [Hermes Agent](https://github.com/NousResearch/hermes-agent) 桌面端的只读费用、上下文、耗时、历史用量与余额监控插件。参照 DeepSeek Harness 的 `dsh-cost-meter` + `dsh-context` 移植，重点覆盖 OpenRouter 与 DeepSeek 官方渠道，并在多 profile 环境下自动聚合全部本机 profile。

---

## 功能一览

- **界面语言**：默认的 Auto 会跟随 Hermes Desktop 的语言。在页面顶部的语言菜单中选择 EN 或中文，可以手动切换；页面、右侧面板和状态栏会立即更新，选择会自动保存。
- **状态栏指标**：显示 `本会话估算 · 今日合计`（默认合计本机全部 profile），点击直达完整页面。
- **右侧「用量」面板**：当前会话估算 / 实扣 / 缓存命中率、上下文窗口占用条、最近 80 次请求的输入规模趋势、最贵的 5 次调用。
- **侧栏「费用与上下文」独立页面（5 个标签）**：
  - **本会话费用**：估算、OpenRouter `/generation` 实扣核对、调用次数、Token 拆解、缓存命中率与缓存节省金额；费用构成环图；每次调用费用柱状图；**按模型统计（实扣优先，含辅助任务、图像/视频生成与子代理）**；任务类型拆分（主循环 / 后台复盘 / 标题生成 / 压缩 / 子代理等）；逐次调用明细。
  - **上下文**：当前上下文构成（网关 `session.context_breakdown`）、窗口内消息角色构成、逐次请求上下文趋势（总量 / 增量，标记压缩与切模型节点）、上下文事件、工具调用 Token 占用、文件活动统计。
  - **耗时**：用户等待总时长、每轮等待拆分为「模型生成 / 工具执行 / 等你回复 / 其他」、单次调用延迟（中位 / P90 / 最长、TTFT 与纯生成速度 tok/s）、工具耗时排行、**空闲导致的缓存重建开销**（动态按实际缓存命中率推算 TTL，不硬编码）。后台复盘与系统轮次单独标出，不计入用户等待。
  - **历史**：自动发现本机所有已配置的 Hermes profile（多 profile 时提供「全部」及各 profile 切换）；今日 / 7 天 / N 天汇总；**近一年 Token / 花费贡献热力图**（12px 方格、7 行按星期排列、五档配色、零延迟悬浮明细）；**最近会话（合并压缩链，逐行展示各模型花费与合计）**；每日费用按模型堆叠柱状图；按模型 / 来源 / 最贵会话排行，支持点击钻取完整会话明细。
  - **余额**：OpenRouter 账户余额、Key 今日 / 本周 / 本月用量与限额进度条、DeepSeek 官方余额、ECB USD→CNY 参考汇率折算。
- **命令面板（⌘K / Ctrl+K）**：「打开 费用与上下文」「费用与上下文：核对近 2 天 OpenRouter 实扣」。

---

## 数据口径与只读保证

- **严格只读**：以 `mode=ro` 读取各 profile 的 `state.db` 与 `logs/agent.log*`，不修改任何 Hermes 状态。插件仅在 `<profile_home>/cache/usage-meter/` 下写入自身缓存（`generations.json`、`fx.json`）；API Key 仅在后端进程内读取，不暴露给前端渲染进程。
- **估算口径（实服务端点价）**：解析 `agent.log` 中每条 `API call #` 记录，按实际服务该请求的上游端点费率（OpenRouter `/models/{id}/endpoints` 的 `provider_name` + `overrides` 时段加价与长上下文分档）分别计价未缓存输入、缓存读、缓存写与输出；结合已核对记录做日内调价校准；取不到上游时才回退到 Hermes 目录价。辅助任务与子代理费用取自 `state.db`。
- **实扣核对**：按需（以及每轮对话结束后自动）查询 OpenRouter `/api/v1/generation?id=` 获取 `total_cost`、`latency`（TTFT）与 `generation_time`。该查询不收费。
- **实扣优先合并**：单次调用已核对时采用实扣，未核对时回退估算；标题生成、压缩、视觉等辅助任务按 `state.db` 估算并入对应模型。最近会话沿 `parent_session_id` 合并压缩链，最多展示 30 条。
- **多 profile 隔离与自动发现**：后端扫描 `<HERMES_ROOT>`（`default`）及 `<HERMES_ROOT>/profiles/*` 中存在 `config.yaml` 与 `state.db` 的 profile；每个请求显式携带 `p=<profile>`，隔离各自的日志、数据库与 `.env` 密钥。
- **日界说明**：本机日志按本地自然日统计；OpenRouter Key 用量按 UTC 零点切日。
- **热重载架构**：后端入口 `plugin/dashboard/plugin_api.py` 为轻量稳定转发层，核心逻辑位于 `meter_impl.py`（mtime/size 变更时自动重载，语法出错时保留上一可用版本）；桌面端 `desktop-plugin/plugin.js` 为无构建纯 ESM，保存即热重载。

---

## 目录结构

```text
hermes-usage-meter/
├── plugin/                     # 后端插件 -> 复制到 <HERMES_HOME>/plugins/usage-meter/
│   ├── plugin.yaml
│   ├── __init__.py             # 空注册桩，使 plugins.enabled 可识别插件名
│   └── dashboard/
│       ├── manifest.json       # tab.hidden=true（不在 Web 仪表盘占额外标签）
│       ├── plugin_api.py       # 稳定 FastAPI 路由转发层
│       └── meter_impl.py       # 核心统计、对账、上下文、耗时与余额逻辑
├── desktop-plugin/             # 桌面 UI 插件 -> 复制到 <HERMES_HOME>/desktop-plugins/usage-meter/
│   └── plugin.js               # 纯 ESM React 插件（依赖 @hermes/plugin-sdk）
├── scripts/
│   ├── install.ps1             # Windows 安装脚本
│   └── install.sh              # macOS / Linux 安装脚本
└── tests/                      # 后端单测、真实 FastAPI 路由测试与无头 SSR 测试
```

> 说明：后端与前端目录刻意分开存放，避免同时把 `desktop/plugin.js` 放在 `plugins/usage-meter/` 与 `desktop-plugins/usage-meter/` 两处而触发桌面端 `duplicate-id` 冲突。

---

## 安装与启用

### 1. 复制插件文件

先克隆仓库：

```bash
git clone https://github.com/3123445165g-bit/hermes-usage-meter.git
cd hermes-usage-meter
```

**Windows (PowerShell)：**

```powershell
.\scripts\install.ps1
# 如 Hermes 安装在自定义路径：
# .\scripts\install.ps1 -HermesHome "C:\path\to\hermes"
```

**macOS / Linux：**

```bash
bash ./scripts/install.sh
# 如 Hermes 安装在自定义路径：
# bash ./scripts/install.sh /path/to/.hermes
```

或手动复制：
- 将 `plugin/` 下所有内容复制到 `<HERMES_HOME>/plugins/usage-meter/`
- 将 `desktop-plugin/plugin.js` 复制到 `<HERMES_HOME>/desktop-plugins/usage-meter/plugin.js`

（Windows 默认 `<HERMES_HOME>` 为 `%LOCALAPPDATA%\hermes`，macOS / Linux 默认为 `~/.hermes`。）

### 2. 启用后端插件

在默认 profile 上启用：

```bash
hermes plugins enable usage-meter
```

**多 profile 注意事项**：Hermes 桌面端所有窗口共用一个 `hermes serve` 后端进程，插件后端路由是否挂载取决于**桌面端启动时激活的 profile** 的 `plugins.enabled`（可在 `logs/desktop.log` 中搜索 `active key=` 查看）。若你在其他 profile 下启动桌面端，也需把 `usage-meter` 加入对应 profile 的 `plugins.enabled` 列表：

```bash
# 先查看现有列表，再写回完整列表（不要丢掉原有插件）
hermes -p <profile> config get plugins.enabled
hermes -p <profile> config set plugins.enabled '["existing-plugin", "usage-meter"]'
```

桌面 UI 插件放在 `desktop-plugins/usage-meter/plugin.js` 时默认启用，无需手动开关。

---

## 运行测试

所有测试依赖本机已安装的 Hermes Agent 运行时（默认从 `HERMES_HOME`、`%LOCALAPPDATA%\hermes` 或 `~/.hermes` 定位 `hermes-agent`）：

```bash
# 纯逻辑单测（无需真实日志/网络）
python tests/pricing_test.py
python tests/cache_merge_test.py
python tests/media_costs_test.py

# 使用本机真实 profile 数据对账 + FastAPI 路由与热重载测试
python tests/profile_summary_test.py
python tests/recent_sessions_test.py
python tests/calendar_backend_test.py
python tests/shim_test.py

# 前端组件无头 SSR 测试（Node.js）
node tests/calendar_test.mjs

# 完整界面无头渲染测试（先用本机某会话 ID 导出本地临时 fixture，勿提交 data.json）
python tests/dump.py <session_id> tests/data.json
UM_SID=<session_id> node tests/render.mjs
```

---

## 卸载

1. 删除 `<HERMES_HOME>/plugins/usage-meter/` 和 `<HERMES_HOME>/desktop-plugins/usage-meter/`；
2. 对启用过该插件的 profile 移除 `usage-meter`（default 可用 `hermes plugins disable usage-meter`）；
3. 如需清理缓存，删除各 profile 下的 `cache/usage-meter/`。

---

## 致谢与协议

- 界面与功能设计参照 DeepSeek Harness 的 `dsh-cost-meter` 与 `dsh-context`。
- 基于 [MIT License](./LICENSE) 开源。
