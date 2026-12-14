# 定时任务页面改造 · 已确认方案与实现说明

> 状态：已按确认项实现并部署到本机服务。
> 设计图样：`01`–`05`（评审稿）；实现截图：`06`–`10`。
> 本轮为在现有 Python 服务内**重建**内库库存任务，不引入 clockwork 代码、Node 服务、SQLite 或调度器。

## 1. 已确认项

1. 定时截单的预导出范围固定为 **7 天**，不开放编辑；
2. 定时截单只保留 **每天** 执行；
3. 高级调度保留：错过处理（截单固定跳过；库存可补跑/跳过）、重叠处理（截单等待当前任务；库存跳过/排队）、最多尝试次数、库存任务单次超时；
4. 保留侧栏“下载”快捷入口；
5. 内库上传密钥写入本机 `config/secrets.json`（权限 600，已加入 `.gitignore`），页面只显示“已配置/未配置”。

## 2. 实现架构

```text
共用定时任务薄层（服务端）
├─ /api/scheduled-tasks 统一接口
├─ 定时截单：包装现有 CutoffScheduler 状态机与检查点
├─ 内库库存文件更新：InventoryScheduler + 原生 Python 执行器
│   ├─ WMS：复用 JobManager、浏览器 profile、任务中心/下载适配
│   └─ 内库：GET 版本 → POST multipart（带 revision）→ 核对回执
└─ 统一运行记录与页面数据
```

- 不新增 Node 进程；不迁移 clockwork 的代码、SQLite、outbox 或界面。
- 内库任务由 Python 原生实现，复用现有 WMS 浏览器会话与 JobManager 串行占用。
- 定时截单保留原有阶段恢复、检查点与“身份未确认禁止重试”保护，只在其上增加：
  - 手动立即执行；
  - 最多尝试次数与失败阶段 5 分钟后自动重试；
  - 统一任务适配。

## 3. 页面与交互

- 共用页面标题为“定时任务”，两张任务卡片顺序固定：**定时截单 → 内库库存文件更新**；
- 卡片控制区顺序固定：`启用开关 → 立即执行 → 修改配置`；
- 元信息固定三列：`执行计划 / 下次运行 / 最近一次`；
- 运行记录每任务独立折叠，默认收起；展开后统一表格：
  `时间/触发 / 状态 / 耗时 / 结果摘要 / 操作`；
- 截单历史：加载分析、下载、重试、详情；
- 库存历史：立即重试、重新登录后恢复、详情；
- 立即执行统一确认；库存任务明确提示“会覆盖内库当前库存版本”；
- 侧栏状态点表示“是否存在启用且调度正常的任务”；侧栏“下载”快捷入口保留；
- 主题色完整跟随现有 5 套主题（光耀紫府 / 黄天当立 / 蟠青丛翠 / 万丈红尘 / 海晏河清）：卡片、主按钮、开关、图标、状态标签、历史表格、配置弹窗和确认框都使用主题变量与 `color-mix`，不再写死紫色；
- 操作结果、校验错误、执行/重试提示统一写入侧栏日志（同时进入“日志详情”），任务页顶部不再插入提示条，卡片与汇总区位置保持不变；
- 配置弹窗结构统一：
  `运行计划 → 高级调度 → 任务参数 → 下次运行预览 → 保存`；
- 截单配置：每天（其余模式禁用）、截单时间、时区、最多尝试次数、提前导出、固定 7 天范围；
- 库存配置：每天/每周/每月/间隔、时间/星期/日期/间隔、时区、高级调度、WMS 地址、内库地址、密钥状态/更新密钥、执行流程与上传保护说明。

## 4. 内库库存任务（原生实现）

流程：

```text
预检内库接口与密钥
→ GET 当前版本/仓库/行数
→ 打开 WMS 库存页 → 按库位查询
→ 记录导出前任务中心 → 导出「按筛选范围」
→ 识别本次新的 ProductInventory_*.xlsx → 下载
→ 校验 Excel（SKU、库位列，至少 1 行）
→ POST multipart（file + revision）
→ 校验 ok=true 回执
→ 成功后删除临时文件
→ 记录仓库、版本、行数、SKU 数、库位数、总库存
```

可靠性处理：

- 导出前快照任务中心，只认本次新任务；出现多个新库存任务或错误记录时停止并报错；
- WMS 导出错误记录（站点限流/失败）快速失败，不空等；
- 401/403/404/413 快速失败；409 重读版本重试；429 等待 30 秒重试；
- 5xx/网络超时先 GET 核对版本，已更新按成功处理；上传成功不保留本地文件；
- WMS 登录失效进入“待处理”，重新登录后点“重新登录后恢复”；
- 自动重试：最多尝试次数，失败后退避约 10 / 30 分钟；手动可立即重试。

默认配置：

```text
每天 08:00（America/New_York）
错过：6 小时内补跑一次
重叠：跳过
最多尝试：2 次（含首次）
单次超时：30 分钟
```

## 5. 存储与接口

- 定时截单配置/历史继续保存在既有 `cutoff-schedule.json`，旧 `/api/schedule*` 保持兼容；
- 库存任务配置/历史保存在 `data/inventory-schedule.json`（原子写）；
- 新页面使用统一接口：

```text
GET  /api/scheduled-tasks
PUT  /api/scheduled-tasks/{key}/config
POST /api/scheduled-tasks/{key}/enabled
POST /api/scheduled-tasks/{key}/run-now
POST /api/scheduled-tasks/{key}/preview
POST /api/scheduled-tasks/inventory/token
POST /api/scheduled-tasks/{key}/runs/{run_id}/retry
POST /api/scheduled-tasks/{key}/runs/{run_id}/resume
```

- 截单文件仍通过既有 `/api/schedule/runs/{id}/file` 下载和加载分析。

## 6. 代码位置

| 内容 | 文件 |
| --- | --- |
| 内库 API 客户端/密钥读取 | `wms/project/backend/app/services/inventory_api.py` |
| WMS 库存导出与上传 | `wms/project/backend/app/automation/wms_inventory_export.py` |
| 库存任务调度器 | `wms/project/backend/app/services/inventory_schedule.py` |
| 统一任务适配/API | `wms/project/backend/app/services/scheduled_tasks.py`、`backend/app/api/routes.py` |
| 定时截单手动执行/自动重试 | `wms/project/backend/app/services/cutoff_schedule.py` |
| 页面样式/结构/逻辑 | `planner/part0-head.html`、`part1-body.html`、`app.js` |
| 测试 | `wms/project/tests/test_inventory_*.py`、`test_cutoff_manual.py`、`test_scheduled_tasks_api.py`、`planner/test-cutoff-ui.js` |

## 7. 验证

- 后端全量测试通过；
- 前端全量测试通过（含多任务页面、折叠历史、配置、立即执行、重试、截单加载、窄屏无横向溢出）；
- 新增主题回归测试：逐一切换 5 套主题，验证卡片/主按钮/开关/图标/弹窗均有独立主题色且非默认主题不再出现固定紫色；
- 消息日志回归：配置/立即执行/重试/错误不再出现在任务页顶部；操作前后任务卡片顶部位置不变，消息写入侧栏日志和日志详情；
- 真实 WMS 库存页导出 → 下载 → Excel 校验通过；
- 使用本机 mock 内库接口跑通完整流程（上传回执、临时文件删除）；
- 真实内库手动执行成功：仓库 美东NJ仓(US006)，版本 14 → 15，4,365 行，3,201 SKU，3,656 库位，总库存 881,936；上传成功后临时文件已删除；已启用每天 08:00 计划（下次 12-15 08:00）；
- WMS 导出频率受限时，任务中心会出现无文件名的错误记录；已实现快速识别并给出“可能被限流”提示，自动重试退避 10/30 分钟。

## 8. 运维注意

- 密钥文件：`wms/project/config/secrets.json`（600，不提交 Git），或环境变量 `INVENTORY_UPLOAD_TOKEN`；
- 发布时 `deploy/sync-to-runtime.sh` 会同步密钥并强制 600 权限；换机部署需自行准备密钥；
- 定时任务依赖本机服务、WMS 登录有效且 Mac 保持唤醒；不自动唤醒；
- `立即执行` 会立即占用 WMS 并上传库存，非必要不要在业务高峰运行。

## 9. 图样

评审稿：

- `01-任务总览.png`、`02-定时截单-修改配置.png`、`03-内库库存-修改配置.png`、`04-运行记录展开.png`、`05-立即执行确认.png`
- `mockup.html?view=overview|history|cutoff|inventory|confirm`

实现截图：

- `06-实现-任务总览.png`、`07-实现-截单配置.png`、`08-实现-库存配置.png`、`09-实现-历史展开.png`、`10-实现-立即执行确认.png`

主题截图：

- `11-主题-黄天当立.png`、`12-主题-蟠青丛翠.png`、`13-主题-万丈红尘.png`、`14-主题-海晏河清.png`（默认光耀紫府见 `06`）

消息日志截图：

- `15-实现-消息写入日志.png`：操作反馈只出现在侧栏日志，卡片位置不变
