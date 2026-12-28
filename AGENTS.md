# AGENTS.md

本文件是给 AI 协作者阅读的仓库说明。它描述这个项目是什么、不能做什么、如何改动和验证。改代码前先完整阅读本文件。

## 项目是什么

海外 AE 盖章批处理机器人。监听 POPO 群「海外AE」，识别 `@盖章小能手 盖章 <MPC单号>` 触发，按 MPC 单号精确匹配本地 Excel，按盖章主体拆分，创建、上传并提交 OA 单据，然后只发送一次「已提交」短版汇报。

## 目录结构

- `src/webhook.mjs` - POPO 机器人回调服务，监听 `127.0.0.1:8797`，缓存最近的文本和文件消息。
- `src/popo_ws.py` - POPO 长连接，实时订阅群消息。
- `src/poll.mjs` - 轮询补偿入口，`--once` 跑一次即退出，适合定时任务兜底。
- `src/worker.mjs` - 触发去重、文件匹配、Excel 解析、OA 草稿编排。
- `src/oaUpload.cjs` - Playwright Chrome 自动化，填写 workflow 617、上传附件并提交。
- `src/excel.mjs` / `src/excel_tools.py` - 读取供应商、币种、合计金额。
- `src/slim_xlsx_preserve.py` - 大文件精简工具。
- `src/state.mjs` - `ae_bot_state.json` 幂等状态读写。
- `src/notify.mjs` - 机器人 HTTP API 通知与 token 管理。
- `src/downloader.mjs` - 通过机器人文件接口下载群文件。

## 环境与运行

- Node.js 运行 `webhook.mjs`、`poll.mjs`、`worker.mjs`、`oaUpload.cjs`。
- Python 运行 `popo_ws.py`、`slim_xlsx_preserve.py`、`excel_tools.py`。
- 从 `.env.example` 复制出 `.env` 并填写真实凭据。`.env` 永远不要提交。

只读检查命令：

```powershell
node src\check.mjs
DRY_RUN=true node src\poll.mjs --once
```

## 硬性规则

以下规则违反任何一条都应停止并说明原因，不要绕过。

1. 不要提交 `.env`、真实 Secret、Access Token、密码、浏览器登录态、`work/`、`outputs/`、Excel 文件、`node_modules`、`__pycache__`、`*.bak-*`、`*.log`。提交前检查 `git status` 和 `.gitignore`。
2. 不要在源码里写死账号密码、App Secret 或 Access Token。
3. OA 提交账号是李卓军（lizj09），不是李芊。提交脚本必须校验 `expectedApplicant: "李卓军"`。
4. OA 固定使用 workflowid `617`，字段固定填写：
   - 对方需盖章：否
   - 操作类型：盖章
   - 处理方式：线上处理
   - 发送方式：扫描发送
   - 是否用于第三方账号/渠道开通：否
   - 是否用于数字证书（CA证书）授权书并申请电子章：否
5. 每个文件新增独立明细行：印章类型=公章、盖章文件范围=其他文件、文件名称和同名盖章文件说明都填原 Excel 文件名。
6. Excel 大于 20MB 时必须用 `src/slim_xlsx_preserve.py` 精简，只保留第一个 Sheet，冻结公式显示值，删除多余 Sheet 和孤立图片/绘图，保留全部格式。严禁用 openpyxl 只复制 `cell.value` 重建。精简后金额必须与原文一致，且文件小于 20MB。
7. 尊重 `work/ae_bot_state.json` 的幂等字段，避免重复下载、上传、建单、提交。
8. 遇到登录失效、账号不对、文件不唯一、金额不一致、附件状态无法确认、提交未返回成功等风险场景，暂停并汇报，不猜测、不混传、不假报成功。
9. 每次成功提交只通过机器人 HTTP API 发送一次「已提交」汇报，格式：已提交；OA单号；requestid；MPC；主体。

## 协作流程

- 不要直接 push 到 `main`。
- 从 `main` 创建功能分支，命名如 `fix/excel-parsing` 或 `feat/xx`。
- 提交信息用中文或英文写清楚动机和影响，避免无意义提交。
- 完成后开 Pull Request，PR 描述写清：改了什么、为什么、影响面、如何验证。
- `main` 只通过 PR 合并，合并前做代码审查。

## 部署

GitHub 上的改动不会自动影响生产。生产目录是：

```text
C:\Users\liuqianyu03\Documents\Codex\2026-08-17\ni\ae-bot
```

合并后在生产目录执行：

```powershell
git pull
```

如果改动了 `webhook.mjs`、`popo_ws.py` 或 OA 自动化逻辑，重启对应常驻进程。

## 验证建议

- `node src\check.mjs` 验证配置和 token。
- `DRY_RUN=true node src\poll.mjs --once` 做只读演练。
- 用 `python src\slim_xlsx_preserve.py 源文件.xlsx 目标文件.xlsx` 验证精简并比较金额。
- 涉及 OA 表单时，优先用 Playwright 本地跑 `oaUpload.cjs` 并读取 result JSON 校验 `status`、`requestNo`、`requestid`、`applicant`。
