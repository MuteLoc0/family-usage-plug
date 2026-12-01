# Antigravity Family Usage Tracker

轻量级 **Antigravity 家庭组共享周额度追踪插件 + 极简 Rust 服务端**，同时覆盖 **Antigravity IDE / 2.0** 与 **`agy` CLI**，仅做用量统计与透明反馈，**绝不拦截或限制任何成员使用**。

---

## 核心特性

- **周额度唯一基准（双池独立）**：区分 `Gemini Models`（`gemini-weekly`）与 `Claude & GPT`（`3p-weekly`）两个独立周额度池，彻底忽略 5h 窗口与历史 `argon` 桶。
- **UTC 全链路与重置共识**：以 Antigravity CLI 状态栏提供的 `reset_time`（UTC）作为滚动主锚点；首次周期按前一整周推算，连续跨周自动首尾相接；同周期内按 ±10 分钟容差对多成员上报时间做置信度共识。除支持 **Google 周中临时提前重置**外，还支持**周中仅补满额度（不改变 `reset_time`）**：当官方周重置时间保持未来原值不变、但剩余额度跳升 ≥15% 或从 ≤95% 补满至 100% 时，客户端以观测时刻作为新周期 `last_reset_at` 锚点并保留原 `next_reset_at`，服务端将旧周期截断归档为 `[原起点, 补满时刻]`、立即开启 `[补满时刻, 原周重置时间]` 的新周期并切分事件，同时过滤补满前的过期快照、防止多成员重复切分，待到达原周重置时间后再正常跨周衔接。
- **模型 API 价值同步与服务端本机配置接口**：服务端维护权威**模型 API 单价表**（`USD / 1M Tokens`、USD→CNY 汇率）与**各池周满额基准**（如 Google AI Pro 默认 `$120`），提供仅限服务端本机环回地址调用的写入 API（`PUT /api/v1/config/pricing`、`PUT /api/v1/config/quota-budget`、`PUT /api/v1/config`；远程客户端请求返回 `403 Forbidden`），并在每次同步时下发给客户端做只读展示与统一口径计算。
- **成员归因与未归因损耗**：统计每位成员自上次周重置以来的 API 等价价值（USD / CNY）、基于周基准的反推百分比（允许超过 100%）、成员在各池已追踪总用量中的占比（**已追踪占比**，所有已追踪成员总和为 `100%`），以及未装插件设备产生的未归因损耗。
- **非阻塞采集与克制通信**：Lifecycle Hooks（3s 超时）仅做本地毫秒级增量扫描与出队写入，不阻塞主对话；默认每 **5 分钟（300s，可配置）** 自动同步一次，启动时自动同步一次，UI / CLI / MCP 均支持无视冷却的**手动立即刷新**。
- **脱敏隐私边界**：绝不上传对话正文、Prompt、模型回复、本地文件路径或原始邮箱；仅上传可选成员展示名、加盐哈希 `member_id` / `conv_id_hash`、模型名、Token 数值与额度快照。
- **跨平台极致轻量服务端**：单二进制 Rust 服务端（`axum` + `tokio` 最小特性 + `rusqlite` bundled WAL），支持 **macOS** 与 **Linux**，无需外部数据库，空闲 CPU ≈ 0%，常驻内存约 **5–6 MiB**，热缓存查询响应 `< 1 ms`。
- **高效且可读的历史留档**：每轮周重置自动归档到 SQLite，并在 `<data_dir>/history/` 生成人类直接可读的 JSON 与 Markdown 周报表格；断网延迟补传的旧周期记录自动落入对应历史周报并更新留档，不污染新周期。

---

## 目录结构

```text
family-usage-plug/
├── README.md                           # 本说明文档
├── docs/
│   └── DESIGN_CONTRACT.md              # 统一通信协议、SQLite Schema 与归档契约
├── server/                             # 极简 Rust 服务端（macOS + Linux 单二进制）
│   ├── Cargo.toml
│   ├── src/
│   │   ├── main.rs                     # 入口、单线程 Tokio 运行时与优雅退出
│   │   ├── config.rs                   # CLI / 环境变量解析
│   │   ├── db.rs                       # SQLite WAL 初始化、幂等 UPSERT 与事件入库
│   │   ├── cycle.rs                    # 周重置共识对齐、连续滚动与周中提前重置处理
│   │   ├── pricing.rs                  # 权威模型 API 单价表与校验逻辑
│   │   ├── summary.rs                  # 内存热缓存与双池归因计算
│   │   ├── archive.rs                  # SQLite 历史归档与 history/*.json + *.md 导出
│   │   ├── api.rs                      # HTTP API 路由与常量时间 Bearer 鉴权
│   │   └── dashboard.html              # 内嵌只读 Web 看板（include_str!）
│   └── tests/
│       └── integration_tests.rs        # 单元与 HTTP 集成测试
└── plugin/                             # Antigravity 零依赖 Node.js ESM 插件
    ├── plugin.json                     # 插件元数据
    ├── hooks.json                      # SessionStart / PreInvocation / PostInvocation / Stop
    ├── mcp_config.json                 # agy CLI Stdio MCP 注册
    ├── hooks/
    │   ├── run.sh
    │   └── tracker.mjs                 # 毫秒级非阻塞本地采集与后台同步触发器
    ├── shared/
    │   ├── config.mjs                  # 域名 / ip:port 规范化、连通性测试与配置存储
    │   ├── identity.mjs                # 邮箱哈希与展示名
    │   ├── account_state.mjs           # 状态栏快照、账号绑定和会话归属
    │   ├── pricing.mjs                 # 模型 API 单价同步与计算
    │   ├── quota_parser.mjs            # 仅周额度解析与重置跃迁检测
    │   ├── store.mjs                   # 跨根目录日志发现、原子文件读写与进程锁
    │   ├── collector.mjs               # 增量 transcript.jsonl 解析与脱敏事件构造
    │   └── sync_client.mjs             # 5 分钟节流、启动即同步、手动刷新与离线队列
    ├── bin/
    │   ├── sync_worker.mjs             # detached 后台同步进程
    │   ├── mcp_server.mjs              # 零依赖 JSON-RPC 2.0 Stdio MCP 服务
    │   ├── run_mcp.sh
    │   └── family_usage_cli.mjs        # 终端查询/配置/手动同步命令
    ├── sidecars/
    │   └── family_monitor/             # IDE / Antigravity 2.0 Sidecar Web 看板
    └── test/
        └── plugin.test.mjs             # node:test 单元与集成测试套件
```

---

## 一、Rust 服务端编译与部署（macOS & Linux）

### 1. 编译发布版本

需要 Rust 1.85+（2024 edition，`rusqlite` 已启用 `bundled`，无需系统安装 SQLite 开发库）：

```bash
cd server
cargo build --release
```

产物位于 `server/target/release/agy-family-usage-server`（体积约 3.8 MB）。

### 2. 启动服务端

```bash
# macOS / Linux 直接启动
FAMILY_USAGE_TOKEN="replace-with-a-strong-family-token" \
./server/target/release/agy-family-usage-server \
  --bind 0.0.0.0:8787 \
  --data-dir ./data \
  --gemini-weekly-usd 120 \
  --claude-weekly-usd 120 \
  --usd-to-cny 6.66 \
  --reset-tolerance-sec 600
```

全部可用参数（CLI 参数优先级高于环境变量）：

| CLI 参数 | 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `--bind` | `FAMILY_USAGE_BIND` | `0.0.0.0:8787` | 监听地址与端口 |
| `--data-dir` | `FAMILY_USAGE_DATA_DIR` | `./data` | SQLite 与 `history/` 留档目录 |
| `--token` | `FAMILY_USAGE_TOKEN` | *(必填)* | 家庭组共享 Bearer Token |
| `--gemini-weekly-usd` | `FAMILY_USAGE_GEMINI_WEEKLY_USD` | `120.0` | 首次初始化 `Gemini Models` 周满额基准（USD） |
| `--claude-weekly-usd` | `FAMILY_USAGE_CLAUDE_WEEKLY_USD` | `120.0` | 首次初始化 `Claude & GPT` 周满额基准（USD） |
| `--usd-to-cny` | `FAMILY_USAGE_USD_TO_CNY` | `6.66` | 首次初始化 USD→CNY 汇率 |
| `--reset-tolerance-sec` | `FAMILY_USAGE_RESET_TOLERANCE_SEC` | `600` | 家庭组成员周重置时间共识容差（秒，范围 `60..=7200`） |

> 浏览器直接访问 `http://<server-host>:8787/` 即可打开内嵌只读 Web 看板，输入群组 Token 查看本周汇总、模型单价表与历史周报。

### 3. Linux systemd 示例

```ini
[Unit]
Description=Antigravity Family Usage Server
After=network-online.target

[Service]
Type=simple
Environment=FAMILY_USAGE_BIND=0.0.0.0:8787
Environment=FAMILY_USAGE_DATA_DIR=/var/lib/agy-family-usage
Environment=FAMILY_USAGE_TOKEN=replace-with-a-strong-family-token
ExecStart=/usr/local/bin/agy-family-usage-server
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

---

## 二、Antigravity 插件安装与配置（IDE / 2.0 + `agy` CLI）

### 1. 安装插件到全局插件目录

```bash
mkdir -p ~/.gemini/config/plugins
ln -sfn /Users/loc0/New/family-usage-plug/plugin ~/.gemini/config/plugins/agy-family-usage
```

可使用官方校验命令确认插件合法性：

```bash
agy plugin validate ./plugin --strict
```

### 2. 配置服务端地址（支持域名或 `ip:port`）

#### 方式 A：在 Sidecar 面板配置（Antigravity IDE / 2.0）
1. 打开 **「家庭组周额度」** Sidecar 面板，切到 **「设置」**。
2. 填写 **服务器地址**（支持域名或 `ip:port`，无需手动补协议）：
   - 域名示例：`quota.example.com`（自动补全为 `https://quota.example.com`）或 `https://quota.example.com`
   - 局域网 / IP 示例：`192.168.1.10:8787`（自动补全为 `http://192.168.1.10:8787`）或 `http://192.168.1.10:8787`
   - 本地示例：`127.0.0.1:8787`、`localhost:8787`、`[::1]:8787`
3. 填写 **家庭组令牌（`groupToken`）**与 **同步间隔**（默认 `300` 秒）。**成员识别**锁定为**按账户**，**昵称**只读显示已绑定的展示名。
4. 点击 **「测试连接」** 确认连通性与鉴权通过后，点击 **「保存设置」**。

#### 方式 B：通过 CLI 配置（适合 `agy` CLI 或无界面环境）

```bash
# 使用域名
node ./plugin/bin/family_usage_cli.mjs config \
  --server quota.example.com \
  --token "replace-with-a-strong-family-token" \
  --interval 300

# 或使用 ip:port
node ./plugin/bin/family_usage_cli.mjs config \
  --server 192.168.1.10:8787 \
  --token "replace-with-a-strong-family-token" \
  --interval 300

# 立即触发一次手动同步（无视 5 分钟冷却）
node ./plugin/bin/family_usage_cli.mjs sync

# 查看当前汇总 / 历史周报 / 当前同步的模型单价表
node ./plugin/bin/family_usage_cli.mjs status
node ./plugin/bin/family_usage_cli.mjs history
node ./plugin/bin/family_usage_cli.mjs pricing
```

### 3. 确认用量归属

交互式 CLI 在自己的 `~/.gemini/antigravity-cli/settings.json` 中配置以下状态栏命令。已有自定义状态栏时，可以在自己的脚本中把同一份 stdin JSON 转给插件脚本。

```json
{
  "statusLine": {
    "type": "command",
    "command": "~/.gemini/config/plugins/agy-family-usage/bin/run_statusline.sh",
    "stack_with_default": true
  }
}
```

按 [Google CLI 状态栏契约](https://antigravity.google/docs/cli/statusline/) 读取 `email`、`conversation_id`、`plan_tier` 和 `quota`。邮箱在本机规范化并哈希。交互式 CLI `statusLine` 仍是自动带账号邮箱识别与周额度更新的首选通道，签入方式和额度桶由 Antigravity 决定。账号信息不完整时，用量保留在本机队列。

使用 App 或无界面 CLI 的单账号机器，可在终端显式绑定。命令从输入读取邮箱，设置适用于尚无归属的本机用量，包括本机已收集的待归属记录。已有明确归属的对话及待传事件继续使用原账号。共用设备上有多个账号时，交互式 CLI 可分别标识各自的对话；若同一会话被多个账号先后触碰，会标记为冲突，不再让未归属事件滞留在本地队列。本地扫描窗口优先采用 `accounts.json` 中各账号最新的周额度快照（而非历史遗留的 `weekly_quota.json`），同步时优先发送带额度快照的账号批次。

```bash
node ./plugin/bin/family_usage_cli.mjs bind-account --name "我的展示名"
```

**Headless CLI 合规官方额度刷新（`agy -p /usage --output-format json`）**：
- **0 Token 消耗、不创建会话**：通过官方 Headless CLI 按需查询当前周额度。
- **仅在同步阶段调用**：仅在 Sidecar 启动 / 定时 / 手动「立即刷新」、CLI `sync` 及 MCP `family_usage_refresh` 时触发——常规同步带 **60 秒**节流，手动刷新强制拉取；绝不在 3 秒 Lifecycle Hook 内调用；未安装 `agy` CLI 或调用失败时静默降级，不影响正常同步。
- **安全归因边界**：因 `/usage` 输出不包含邮箱，仅在本机存在明确单一账号（已执行 `bind-account` 绑定，或 `accounts.profiles` 仅 1 个账号）时才将快照写入该账号；多账号无绑定共用机仍仅以带 `email` 的交互式 CLI `statusLine` 为准。
- **App 使用体验**：Antigravity App 用户在配置好 `bind-account` 并安装 `agy` CLI 后，直接在 Sidecar 点击 **「立即刷新」** 即可拉取最新官方额度（各池卡片底部会独立显示官方「额度快照」采样时间，方便与顶部服务端「上次同步」时间区分），无需每次切到交互式终端；交互式 CLI 的 `statusLine` 仍是自动带邮箱识别的首选通道。

插件使用 [Lifecycle Hooks](https://antigravity.google/docs/hooks) 提供的会话和日志路径、[插件 MCP 配置](https://antigravity.google/docs/build-plugins#plugin-path-variables) 与 [Sidecar](https://antigravity.google/docs/sidecars)。日志内部的模型和 token 字段，以及 App 附带的 Sidecar 网页桥接，受客户端版本影响。项目通过 Google CLI 的严格校验检查插件清单。

### 4. 在 `agy` CLI 对话中直接查询（MCP 工具）

插件内置零依赖 Stdio MCP 服务（`mcp_config.json`），安装后可在 `agy` CLI 中直接使用：
- `family_usage_summary`：查看家庭组本周汇总（支持 `pool: all | gemini | claude_gpt`）
- `family_usage_refresh`：立即强制同步本地增量并返回最新家庭组汇总
- `family_usage_history`：查询已归档的历史周报
- `family_usage_pricing`：查看服务端当前下发的模型 API 单价表与周基准配置

---

## 迁移旧的设备成员

确认旧设备成员的全部事件都归同一个账号，并备份 SQLite 后，在服务端使用 `merge-member`。下面的命令先只读预览。复核事件数、重复数和受影响周期后，加 `--apply` 执行，再重启服务以重载内存汇总。

```bash
agy-family-usage-server merge-member --data-dir ./data \
  --device-id 'dev_…' --account-id 'usr_…' --expect-events 14
```

迁移会合并周期报告、刷新涉及的历史归档，并保留完全相同的事件一份。发现内容冲突或事件数与预期不符时停止。新版服务端的同步写入接受邮箱哈希身份，既有的其他历史成员仍可查询。

## 三、服务端本机配置写入接口（模型单价表 & 周额度基准）

所有 `/api/v1/*` 接口均需携带请求头 `Authorization: Bearer <token>`。**出于权限边界保护，`PUT /api/v1/config*` 仅允许在服务端本机通过环回地址（`127.0.0.1` / `::1`，且无反向代理转发头）直接调用**；来自远程客户端或代理转发的写请求将返回 `403 Forbidden`。客户端插件（Sidecar / CLI / MCP）仅对单价与周基准做只读展示。

### 1. 写入各池周满额基准（如 Google AI Pro 默认 `$120`）

```bash
curl -X PUT http://127.0.0.1:8787/api/v1/config/quota-budget \
  -H "Authorization: Bearer $FAMILY_USAGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "weekly_quota_usd": { "gemini": 120.0, "claude_gpt": 120.0 },
    "plan_hint": "Google AI Pro"
  }'
```

### 2. 更新已有部署的模型单价和汇率

SQLite 中已有的 `pricing_config` 在服务重启后继续生效。部署新版后，在 `loc0-mac-mini` 上进入新版仓库根目录，将 `FAMILY_USAGE_TOKEN` 设为运行中服务使用的家庭组令牌，然后执行以下命令。若服务监听其他端口，替换命令中的 `8787`。

```bash
node --input-type=module -e '
  import { DEFAULT_PRICING_CONFIG } from "./plugin/shared/pricing.mjs";
  const { usd_to_cny, models } = DEFAULT_PRICING_CONFIG;
  console.log(JSON.stringify({ usd_to_cny, models }));
' | curl --fail-with-body -sS -X PUT http://127.0.0.1:8787/api/v1/config/pricing \
  -H "Authorization: Bearer $FAMILY_USAGE_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @-
```

接口以请求中的 `models` 整表替换现有模型规则。上面的命令提交完整默认表和 `6.66` 汇率，保留现有周额度基准、套餐名称与重置容差。写入成功后，服务端递增 `pricing_config.version`，持久化到 SQLite，立即重算当前周期，并在客户端下次同步时下发新配置。可用同一令牌调用 `GET /api/v1/config` 核对版本、汇率和模型顺序。

---

## 四、历史周记录查看方式

1. **人类直接可读的磁盘归档**：每轮周重置归档后，服务端自动在 `<data_dir>/history/` 生成结构清晰的周报文件：
   - `<pool_id>_YYYY-MM-DD_to_YYYY-MM-DD_c<cycle_id>.md`（紧凑 Markdown 表格，含各成员 API USD/CNY、周基准占比、已追踪占比、Token 统计与未归因损耗）
   - `<pool_id>_YYYY-MM-DD_to_YYYY-MM-DD_c<cycle_id>.json`（完整结构化周报，含按模型明细）
   - 支持按需导出：`POST /api/v1/history/:cycle_id/export`
2. **Sidecar 面板**：切至 **「历史周报」** 标签，按额度池筛选并展开任意历史周期明细。
3. **内嵌 Web 看板**：访问 `http://<server>:8787/` 展开底部 **「历史周记录」**。
4. **CLI / MCP**：执行 `node ./plugin/bin/family_usage_cli.mjs history` 或在 `agy` CLI 中调用 `family_usage_history`。

---

## 五、测试与实测结果

```bash
# Rust 服务端测试（macOS & Linux）
cd server && cargo test

# Antigravity 插件测试与严格校验
cd plugin && npm test
agy plugin validate ./plugin --strict
```

- **自动化测试**：Rust 服务端单元测试与集成测试通过，插件 `node:test` **15/15** 通过，`agy plugin validate ./plugin --strict` 通过。
- **端到端联调**：启动真实 Release 二进制验证多成员跨池同步、±4 分钟重置时间共识归一、5 分钟节流与手动刷新、周基准与模型单价写入及重算、Google 周中提前重置自动归档与延迟事件回填、以及无敏感对话正文/邮箱泄露。
- **资源占用与性能实测**：
  - Hook 本地执行耗时：**~15 ms**（远低于 3s 限制，不阻塞对话）
  - 热缓存 `/api/v1/summary` 响应延迟：本机 p95 **0.07–0.31 ms**
  - 服务端常驻内存（RSS）：空闲 **~4.84 MiB**（macOS）/ **~4.91 MiB**（Linux），高负载压测后约 **~6.08 MiB**；空闲 CPU 增长 **0%**
  - 发布单二进制体积：**~3.85 MB**
