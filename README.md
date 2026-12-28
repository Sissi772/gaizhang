# AE 盖章机器人

海外 AE 盖章批处理机器人。监听 POPO 群「海外AE」里的盖章触发，按 MPC 单号精确匹配本地 Excel，按盖章主体拆分后创建、上传并提交 OA 单据。

## 目录结构

- `src/webhook.mjs` - POPO 机器人回调服务，监听 `127.0.0.1:8797`，缓存最近的文本和文件消息。
- `src/popo_ws.py` - POPO 长连接，负责实时订阅群消息。
- `src/poll.mjs` - 轮询补偿入口，`--once` 跑一次即退出，适合定时任务兜底。
- `src/worker.mjs` - 触发去重、文件匹配、Excel 解析、OA 草稿编排。
- `src/oaUpload.cjs` - Playwright Chrome 自动化，填写 workflow 617、上传附件并提交。
- `src/excel.mjs` / `src/excel_tools.py` - 读取供应商、币种、合计金额。
- `src/slim_xlsx_preserve.py` - 大文件精简工具，只保留第一个 Sheet，冻结公式显示值并清理孤立图片/绘图，保留原格式。
- `src/state.mjs` - `ae_bot_state.json` 幂等状态读写。
- `src/notify.mjs` - 机器人 HTTP API 通知与 token 管理。
- `src/downloader.mjs` - 通过机器人文件接口下载群文件。

## 快速开始

```powershell
Copy-Item .env.example .env
# 填写 POPO_APP_ID / POPO_APP_KEY / POPO_APP_SECRET / POPO_OPEN_ACCESS_TOKEN 等
node src\check.mjs
node src\poll.mjs --once
```

生产模式常驻两个进程：

```powershell
node src\webhook.mjs       # 127.0.0.1:8797
python src\popo_ws.py      # POPO 长连接
```

## 触发与去重

- 有效触发示例：`@盖章小能手 盖章 303220`。`盖章` 后面的数字是 MPC 单号，不要额外加 `MPC` 前缀。
- 按 MPC 单号在本地目录精确匹配 Excel，查找优先级：`我的POPO`、`outputs`、`outputs\normalized`。
- 缺失、重复、不唯一、来源不明或疑似撤回时暂停该项，不猜测、不混传。
- 同一盖章主体合并一张 OA，不同主体拆分。

## Excel 精简铁律

文件大于 20MB 时必须使用 `src/slim_xlsx_preserve.py` 精简，只保留第一个 Sheet（验收页）。该脚本冻结公式显示值、删除多余 Sheet 和孤立图片/绘图，并保留列宽、合并单元格、边框、字体、样式等格式。

```powershell
python src\slim_xlsx_preserve.py 源文件.xlsx 目标文件.xlsx
```

精简后必须核对精简前后合计金额完全一致，且精简文件小于 20MB。严禁用 openpyxl 只复制 `cell.value` 重建文件，那会丢失全部格式。部分验收页的合计单元格是公式但缺少缓存值时，先向该单元格写入正确 `<v>` 缓存值再精简，例如 `E87` 写 `185850.0`。

## OA 提交

OA 在浏览器侧边栏自动化操作，固定 workflowid `617`：

- 对方需盖章：否
- 操作类型：盖章
- 处理方式：线上处理
- 发送方式：扫描发送
- 是否用于第三方账号/渠道开通：否
- 是否用于数字证书（CA证书）授权书并申请电子章：否

每个文件新增独立明细行：印章类型=公章、盖章文件范围=其他文件、文件名称和同名盖章文件说明均填原 Excel 文件名。逐行上传附件并确认文件名、大小和独立附件 ID，上传成功后同页直接提交，不再二次确认。

默认账号为李卓军（lizj09），浏览器 profile 为 `outputs\pw-oa-shell-profile-lizj09`。`oaUpload.cjs` 填写后会校验页面正文出现「李卓军」，不一致则中止。

## 幂等与通知

- 所有进度写入 `work/ae_bot_state.json`，严格尊重幂等字段，避免重复下载、上传、建单、提交。
- 提交成功核验 OA 成功信号、OA 单据编号和 requestid 后，用机器人 HTTP API 只发送一次「已提交」短版汇报（已提交；OA单号；requestid；MPC；主体）。
- 只有纯保活成功、无新触发、无异常时保持安静。

## 安全

不要把真实 `POPO_APP_SECRET`、`POPO_OPEN_ACCESS_TOKEN` 或 OA 登录态提交到仓库。凭据放在本地 `.env`（由 `.env.example` 复制），登录态和 `work/` 由 `.gitignore` 排除。若 App Secret 曾在群里出现过，请及时轮换。
