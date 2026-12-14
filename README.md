# 波次自动化工具

本地运行的 WMS 规划与自动化控制台，由两部分组成：

- **波次规划工具**：单文件 HTML，负责订单导入、渠道/分段规划、Excel 导出；
- **WMS 自动化后端**：FastAPI + Playwright，通过持久化 Chrome 会话执行订单导出、生成波次、打印波次、批量拣货和面单准备。

两者由同一个本机服务提供，默认地址：

```text
http://127.0.0.1:8000/
```

服务默认只监听回环地址，不依赖云端、终端会话或 DSH 会话。

---

## 当前能力

### 规划

- 导入订单 Excel，按渠道和单品单件、单品多件、多品混合分类；
- 支持渠道拆分/归并、固定/降序排序、USPS-H/G 细分；
- 支持爆品容量、单件分段数、SKU 均衡/库位优先、混件吸收档位；
- 导出九张工作表，波次表可回填 WMS 波次号；
- 单文件 HTML 可离线进行规划，但不能使用 WMS 联动和本地库位策略。

### WMS 自动化

1. **全量分析**：导出 WMS 订单并自动导入规划页；
2. **生成波次**：逐段搜索订单、核对数量、生成波次、回填波次号并导出规划；
   - 支持渠道优先和扫描优先两种顺序；
   - 支持跟随打印、自定义拣货单；
   - 生成节点有持久化检查点，失败/部分任务可关联重试；
3. **打印波次**：生成、合并拣货单 PDF；支持本地自定义拣货单；
4. **批量拣货**：对待拣货波次逐波执行拣货；
5. **面单打印**：准备 WMS 面单 PDF，并在本机标签打印机上通过 CUPS 打单。

### 面单打印

当前交互：

- 顶部「标签打印机」列出当前机器支持 100×150mm 的 CUPS 标签打印机（自动探测 + 环境配置），并额外提供 **PDF** 虚拟输出项；
- 打印机状态来自本机 CUPS；调用 CUPS 命令时强制 `LC_ALL=C`，同时解析器支持中文/英文状态词和按队列名匹配；`lpstat -a` 查询失败或输出无法解析时不会把全部打印机误标为不可用，而是保留队列并显示诊断原因；
- 通过 `label-printers.local.json` 显式配置的队列，在状态输出无法判定时默认按可用处理（`reason` 说明不确定性），不会再被本地化解析结果否决；
- 其他环境部署必须按「标签打印机配置」为本机配置队列或确保驱动可被自动识别；
- 勾选 PDF 后，每波打印按钮可直接把最终面单 PDF 保存到本地；
- 打印机/PDF 选择持久化到浏览器；从旧机器复制来的失效 ID 会自动回退到当前默认/首台可用打印机；用户主动清空的选择不会被回填；
- 顶部有「刷新」按钮可重新读取本机打印机与配置；
- 四个分类列前的勾选框控制整列：
  - 取消勾选后整列标签变灰、打印按钮禁用；
  - 状态持久化到 `localStorage`；
- 「队列打印」把勾选列中的所有未打印波次按**页面当前渠道顺序**加入准备队列；
  - 排序优先级：面单打印页当前渠道行顺序（可拖动调整）→ 分类列顺序（爆品/单件/多件/混件）→ 渠道内规划顺序；
  - **不是按全局波次号排序**；
  - 即使队列中混有单波点击/之前残留的波次，实际分批执行前也会统一按渠道顺序重排；
  - 批次日志会打印本次 `渠道顺序：CBT → 普通 → ...`，便于核对；
- 面单 PDF 仅驻留内存：最多 5 个波次、总上限 1GB、单波上限 256MB；
- 点击波次右侧打印按钮：
  - 未准备时先准备面单；
  - 只勾选 PDF 或仅 PDF 可用时，直接下载最终面单 PDF；
  - 仅一台可用标签打印机时直接提交；
  - 多台时弹出打印机列表，列表同时包含 PDF 选项，忙碌打印机不可选；
- 长按波次右侧打印按钮 3 秒：
  - 使用“无插页版”面单（跳过爆品/单件的 SKU 信息页，仍保留波次说明页）；
  - 仅一台可用打印机时直接提交 CUPS，多台时在列表中选择；
  - 仅勾选 PDF 时直接保存 `面单-<波次>-无插页.pdf`；
  - 长按过程中移动超过 10px、取消手势或松开都会取消；
- CUPS 参数：

```text
media=<该打印机检测或配置的 100×150mm 关键字>
PageSize=<仅 PPD wNNNhNNN 关键字时附带>
fit-to-page=true
number-up=1
document-format=application/pdf
```

- 默认本机 PPD 使用 `w283h425`；驱动化队列可配置为 `100x150mm`、`om_100x150mm_100x150mm` 等；
- 若驱动接受其他媒体关键字，可在本地配置中给打印机设置 `media` 和 `page_size`（`page_size` 为 `null` 时不发送 `PageSize`）；
- `lp` 返回成功但任务号解析失败时**禁止再次提交**，避免重复打印；
- 任务号解析同时支持英文 `request id is <id>`、中文 `请求id是 <id>`/`请求 ID 为 <id>`（含全角冒号）以及 `<打印机名>-<数字>` 兜底；即使 `lp` 输出被本地化，也不会在已出纸后误报“打印提交失败”。

- 打印成功以 CUPS `job-state=completed` 为准；
- 打印完成后释放打印机并显示“已打印”；
- 两个已打印波次存在时，释放最早完成的那份内存 PDF；
- 面单批次按“全部”波次列表顺序、单页面获取，获取期间不会并发打开同一张 VXE 表；
- 爆品/单件准备阶段获取汇总单，打印时插入 SKU 信息页；多件/混件只获取面单；
- 所有波次最终 PDF 追加说明页（波次号、渠道、属性、二维码、三围）。

### Excel 压缩

- 前端波次规划导出：自建 OOXML 后使用标准 ZIP Deflate（method 8）封装，默认使用内置 SheetJS 的 raw Deflate；
- 浏览器/环境无法提供 raw Deflate 时，逐条目回退 ZIP STORE（method 0），不会损坏文件；
- 后端订单/截单 Excel（openpyxl）本来就使用 ZIP Deflate；
- 输出仍是普通 `.xlsx`，Excel/WPS/WMS/面单打印可直接打开，无需额外解压；
- 实测真实 10MB 波次规划文件可从 10,475,320 bytes 压到约 994KB（具体比例随数据变化）。

### 定时任务、截单、清理与日志

- 共用定时任务页管理“定时截单”和“内库库存文件更新”两个任务；任务卡片与配置弹窗结构统一，运行记录默认折叠；卡片、按钮、开关、历史与弹窗完整跟随 5 套主题色；
- 定时截单支持每天、截单时间、提前导出、预导出范围（1–30 天，默认 7 天）和 IANA 时区；配置中不再提供高级调度，失败阶段仍默认 5 分钟后自动重试，导出已提交但身份未确认时不自动重试；
- 内库库存文件更新默认每天 08:00（America/New_York）：WMS 按库位查询 → 按筛选范围导出 → 校验 Excel → 带 `revision` 上传内库 → 成功后删除临时文件；支持错过 6 小时内补跑、重叠跳过/排队、最多尝试和超时；
- 内库上传密钥只保存在本机 `config/secrets.json`（权限 600，已加入 `.gitignore`）或环境变量 `INVENTORY_UPLOAD_TOKEN`；页面只显示“已配置/未配置”，不显示明文、不写入日志；
- 文件清理按 24 小时截止时间处理下载、输出、计划快照、日志和任务记录；
- 自动清理默认关闭；活动任务期间禁止清理；
- 被 retained job 引用的计划快照/自定义清单不会被自动删除；
- 刷新页面后清空主页面简要日志窗口，不回放历史任务/截单/旧下载链接；完整历史、文件下载和失败任务“选择重试”保留在日志详情中，按天加载。

---

## 快速开始

### 本地开发

```bash
cd wms/project
./scripts/setup.sh
./scripts/start.sh
```

打开 <http://127.0.0.1:8000/>。

首次使用 WMS：

1. 点击顶栏切换为有头模式；
2. 发起一次 WMS 任务；
3. 在自动打开的 Chrome 中登录；
4. 回到页面后可切回无头模式。

### macOS 生产部署

生产环境由 launchd 托管，不使用 `start.sh` 注册登录项：

```bash
./deploy/install-launchagent.sh
```

升级：

```bash
./deploy/update-service.sh
```

发布脚本会：

- 默认拒绝 dirty worktree；
- 拒绝在存在活动 WMS 任务时重启；
- 同步代码、重新构建运行页面；
- 检查 requirements 哈希，变化时安装运行依赖并执行 `pip check`；
- 重启 launchd 服务并做健康检查。

需要中断活动任务时：

```bash
./deploy/update-service.sh --force
```

仅本地开发需要从 dirty worktree 发布时：

```bash
./deploy/update-service.sh --allow-dirty --force
```

### 离线 HTML

直接打开根目录 `波次规划工具.html` 可离线规划/导出；WMS 联动区自动隐藏，库位优先不可用。

---

## 构建与发布

### 源码结构

```text
planner/
  part0-head.html
  part1-body.html
  part2-fonts.html
  core.js
  app.js
  vendor/xlsx.full.min.js
  build.py
  波次规划工具.html  <- 仓库根目录，唯一对外静态产物
```

### 根 HTML

```bash
python3 planner/build.py
```

默认只生成根目录 `波次规划工具.html`。

### dist

`wms/project/frontend/dist/` 是运行目录生成物，不进入 Git：

```bash
python3 planner/build.py --dist
```

发布脚本会在运行目录执行该命令；不要手工修改 dist。

### 一致性检查

```bash
python3 planner/build.py --check
```

根 HTML 必须等于源码拼装结果，否则返回非零。

---

## 测试

### 前端

```bash
cd planner
./run-tests.sh
```

该入口：

- 检查根 HTML 与源码一致；
- 执行全部 `test-*.js`；
- 使用仓库内 fixture、随机回环端口和临时 Chrome profile；
- 不读取 `~/Downloads` 外部文件，不使用 skip/xfail。

### 后端

```bash
cd wms/project
./scripts/setup.sh --dev
.venv/bin/python -m pytest -q
```

测试隔离运行目录、浏览器和网络；默认不会连接真实 WMS。

### 当前基线

最近一次完整验证：

```text
后端 pytest：505 passed
前端 run-tests.sh：全部通过
build.py --check：通过
```

真实 WMS 生产验收仍需单独授权，自动测试不代替真实拣货/打印验收。

---

## 目录

```text
波次自动化工具/
├── 波次规划工具.html          # 根 HTML（跟踪）
├── README.md
├── 代码架构说明.md
├── sample/                    # 合成测试样本（5700 单）
├── planner/                   # 前端源码、fixture、测试
├── wms/project/
│   ├── backend/app/           # FastAPI + Playwright
│   ├── config/                # WMS 选择器/超时、打印机本地配置/示例
│   ├── frontend/dist/         # 发布时生成的页面（不跟踪）
│   ├── scripts/               # dev/start/setup
│   ├── tests/                 # pytest
│   ├── data/                  # 运行数据、浏览器 profile
│   ├── downloads/
│   ├── outputs/
│   └── logs/
└── deploy/                    # launchd 安装、发布、前端更新
```

---

## 配置

### 环境变量

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `HOST` / `WMS_HOST` | 监听地址 | `127.0.0.1` |
| `PORT` / `WMS_PORT` | 服务端口 | `8000` |
| `WMS_AUTOMATION_CONFIG` | WMS 页面配置 | `config/automation.json` |
| `WMS_BROWSER_PROFILE` | Chrome profile | `data/browser-profile` |
| `WMS_BROWSER_CHANNEL` | 浏览器通道 | `chrome` |
| `WMS_HEADLESS` | 默认无头 | `false` |
| `WMS_DOWNLOADS_DIR` | WMS 下载目录 | `downloads` |
| `WMS_OUTPUTS_DIR` | 导出/打印产物目录 | `outputs` |
| `WMS_FRONTEND_DIST` | 托管页面目录 | `frontend/dist` |
| `WMS_ALLOW_REMOTE` | 允许非回环监听 | 未设置 |
| `WMS_CUPS_SERVER` / `CUPS_SERVER` | 远程 CUPS 地址；覆盖配置文件 `cups_server` | 本机 CUPS |
| `WMS_LABEL_PRINTERS_CONFIG` | 预留：打印机本地配置路径 | `config/label-printers.local.json` |

`start.sh` 默认拒绝 `0.0.0.0` 等非回环地址。确需远程访问必须显式设置
`WMS_ALLOW_REMOTE=1`，并自行加网络层认证/防火墙；应用本身没有登录鉴权。

### 标签打印机配置（跨环境）

标签打印机队列、驱动和纸张关键字都是**机器本地状态**，不会随代码部署迁移。跨环境部署时有两个层次：

1. **自动探测**：读取 `lpstat -e` 和 `lpoptions -p <queue> -l`，按 100×150mm 物理尺寸匹配 `w283h425`、`100x150mm`、`om_100x150mm_100x150mm` 等关键字；
2. **显式配置**：环境配置优先于自动探测，适合驱动没有标准 PPD、队列名不同、或需要指定 media/page_size 的机器。

推荐在**工作区**创建本地配置（不入 Git，发布时会同步到运行目录）：

```bash
cp wms/project/config/label-printers.example.json \
   wms/project/config/label-printers.local.json
```

示例：

```json
{
  "auto_detect": true,
  "cups_server": null,
  "default_printer": "Label_A",
  "printers": [
    {
      "id": "Label_A",
      "name": "1e 7Label",
      "media": "w283h425",
      "page_size": null
    },
    {
      "id": "Label_B",
      "name": "2e 7Label",
      "media": "100x150mm",
      "page_size": null
    }
  ]
}
```

字段：

| 字段 | 说明 |
| --- | --- |
| `id` | CUPS 队列名，必须与 `lpstat -e` 一致 |
| `name` | 页面显示名，可省略 |
| `media` | 100×150mm 的 CUPS media 关键字；省略时自动探测 |
| `page_size` | PPD 的 `PageSize` 关键字；`null` 表示仅在 `media` 为 `wNNNhNNN` 时自动附带 |
| `default` | 默认选中该打印机（`default_printer` 优先） |
| `enabled` | 是否在本环境启用 |
| `auto_detect` | 是否补充自动探测到的其他标签打印机；设为 `false` 时只使用 `printers` |
| `cups_server` | 远程 CUPS（如 `ipp://cups.local:631/printers`）；`WMS_CUPS_SERVER` / `CUPS_SERVER` 可覆盖 |
| `ipptool_test` | 自定义 `get-job-attributes.test` 路径 |

**另一台 Mac 部署步骤：**

```bash
# 1. 在目标机器确认 CUPS 队列与状态
lpstat -e
lpstat -a
lpstat -v
lpoptions -p <队列名> -l | grep -iE 'PageSize|media|w283|100x150'

# 2. 在工作区创建本机配置（不要提交）
cp wms/project/config/label-printers.example.json \
   wms/project/config/label-printers.local.json
# 按 lpstat -e 的实际队列名/媒体关键字修改

# 3. 发布并验证
./deploy/update-service.sh
curl -s 'http://127.0.0.1:8000/api/printers?label_only=1' | python3 -m json.tool
```

接口会同时返回诊断信息：

```json
{
  "printers": [
    {
      "id": "Label_A",
      "available": true,
      "media": "w283h425",
      "page_size": "w283h425",
      "source": "config",
      "default": true,
      "reason": null
    }
  ],
  "diagnostics": {
    "cups_server": null,
    "tools": {"lp": {"available": true}, "lpstat": {"available": true}},
    "errors": [],
    "configured_printers": ["Label_A"]
  }
}
```

如果 `label_only=1` 返回空，优先看 `diagnostics.errors`、`tools`、以及 `lpoptions` 输出；如果打印机存在但 `available=false`，看 `reason`：

- `CUPS 中未找到该打印队列`：配置的 `id` 与 `lpstat -e` 不一致；
- `CUPS 队列已停用`：用 `cupsenable <queue>` / `cupsaccept <queue>` 恢复；
- `CUPS 显示该队列当前不接受打印请求`：CUPS 处于 rejecting；
- `无法确认 CUPS accepting 状态`：状态查询失败或本地化输出无法解析，但应用仍按队列存在处理；显式配置的队列不会被否决；
- 如果中文 `lpstat` 曾被误判为 `unknown/false`：升级后命令会以 C locale 运行，且中文状态词可被回退解析；仍异常时请把 `lpstat -p`、`lpstat -a` 原文和 API `diagnostics` 一并提供。

Linux / Docker 额外依赖：

```bash
# Debian/Ubuntu
apt-get install cups-client cups-ipp-utils
# 服务用户需要能访问 cupsd socket；容器内可挂载 /run/cups/cups.sock
```

**注意**：`label-printers.local.json` 在 `.gitignore` 中。创建在 workspace 时，`sync-to-runtime.sh` 会同步到运行目录；如果只在运行目录手工创建，下一次 `update-service.sh` 可能覆盖，请以 workspace 文件为准。

### WMS 页面配置

`wms/project/config/automation.json` 保存选择器、并发、超时和页面参数。
修改后需重启服务。真实 WMS 页面变化时优先更新配置，不要在自动化代码里散落新常量。

---

## 安全与数据

- 服务默认仅监听 `127.0.0.1`；
- `data/browser-profile/` 包含 WMS 登录态，不进入 Git、不要打包外发；
- `downloads/`、`outputs/`、`data/` 均为本地运行数据；
- 根目录 `sample/` 是合成样本，不含真实订单/物流号；
- 不提交真实订单、截图、浏览器 profile、custom-picks 清单或运行日志；
- 打印任务依赖本机 CUPS；打印机队列由本机 CUPS + `label-printers.local.json` 决定，不再依赖固定机器队列名；
- 生产任务需要显式 `confirm_production: true`，同一时刻只允许一个 WMS 任务；
- 内库上传密钥不进入 Git、日志或 API 响应；首次换机部署需自行创建 `wms/project/config/secrets.json` 或设置环境变量。

---

## 已知边界

以下问题尚未实现，使用前必须知道：

1. **打印任务跨服务重启没有 CUPS 对账**
   - `LabelPrintJobs` 只存在内存；
   - 服务重启后，CUPS 中仍在打印的 job 可能失去应用侧跟踪；
   - 不要在同一打印机上手動重复提交正在恢复的任务。

2. **面单 PDF 内容身份校验仍不完整**
   - 当前只校验 PDF 下载成功和文件头；
   - 汇总单插页仍依赖表格列位和数量一致性；
   - 物理打印前应由操作员核对首张。

3. **拣货页身份校验不完整**
   - 自动化点击拣货后主要按页面结构和完成文案判断；
   - 生产运行时应观察首波页面。

4. **CUPS 完成不等于逐张出纸确认**
   - 以 `completed` 状态为准，不提供硬件级缺纸/卡纸回执。

5. **自动清理不保护所有历史文件**
   - 已保护 retained job 引用的 plan/manifest；
   - 但清理策略仍需与业务保留期统一。

6. **无 CI**
   - 当前有本地 `run-tests.sh`、`build.py --check` 和后端 pytest；
   - 没有远程 CI/lint/typecheck 门禁。

7. **库位表不公开**
   - 原始库位表、生成 JSON 和运行时副本均被 `.gitignore`；
   - 只有拿到库位表的 Console 才支持「库位优先」，离线 HTML 只支持 SKU 均衡。

8. **尚未实现 IPP 直连打印**
   - 当前仍通过本机 CUPS 命令行工具（`lp/lpstat/lpoptions/ipptool`）打印；
   - 远程 CUPS 可通过 `cups_server` 配置，但运行主机仍需安装 CUPS 客户端工具；
   - 完全去 CUPS 依赖的 IPP 直连属于后续工作。

9. **打印机状态仍依赖 CUPS 输出**
   - `lpstat -a` 失败时应用改为保留打印机并记录诊断，而不是全部标不可用；
   - 但具体队列是否真正可打印，仍以 CUPS 实际接受状态为准。

---

## 故障排查

### 服务打不开

```bash
./deploy/waveplanning-service status
curl -fsS http://127.0.0.1:8000/api/health
```

### 发布被拒绝

- “仍有活动任务”：等待结束，或确认可中断后 `--force`；
- “工作区存在未提交修改”：先提交/清理，或本地开发使用 `--allow-dirty`；
- 依赖变化导致启动失败：查看 `wms/project/logs/launchd.err.log`，重新运行发布脚本。

### 面单打印按钮不可用

- 先在顶部勾选打印机或 PDF；点击「刷新」重新读取；
- 检查分类列是否被取消勾选；
- 检查 CUPS：`lpstat -e`、`lpstat -a`、`lpstat -p`、`lpoptions -p <队列> -l`；
- 检查服务：`/api/printers?label_only=1`，重点看 `diagnostics.errors`、`printers[].reason`、`media`、`page_size`；
- 确认 `config/label-printers.local.json` 中的队列 `id` 与 `lpstat -e` 完全一致；
- 检查运行服务用户是否有 CUPS 权限、工具是否安装（`lp`、`lpstat`、`lpoptions`、`ipptool`）；
- 若打印机卡在“打印中”，检查 CUPS 队列和标签打印任务状态，必要时重启服务但先核对物理输出。

### WMS 登录失效

切换有头模式，发起任意 WMS 任务，在弹出的 Chrome 中重新登录；登录态保存在
`data/browser-profile/`。
