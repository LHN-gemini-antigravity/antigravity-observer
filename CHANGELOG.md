# Changelog · antigravity-observer

本文件按《多Agent项目版本管理规范 v1.1》（正本：`工作区/仓库系统/资源区/规范/多Agent项目版本管理规范.md`）记录本项目的开发快照与正式版本线。既有 `v1.2.0` 正式发布线与其 Git Tag 保持原样、不回改；本文件自 `DEV-20261229-01` 起建立。

## DEV-20261229-02

- Changed：将 `ast-grep/rule-tests` 压平迁移至仓顶 `ast-grep-tests`（同步更新根级与 `ast-grep/sgconfig.yml`），使 `__snapshots__` 目录相对 `工作区\` 深度由 7 降至 6，满足整树卫生深度上限（≤6）。
- Validation（2026-12-29 提交前实跑）：`ast-grep test` 与 `ast-grep test -c ast-grep/sgconfig.yml` 均 `5 passed; 0 failed`；`ast-grep scan` 0 违规；`node --test tests/hud.test.cjs tests/server.test.cjs` 20/20；`node setup.cjs --doctor` 10/10；`check-tree-hygiene.ps1` 原则1·深度已无 `antigravity-observer`。
- Notes：仅在本地 `main` 提交并建 Annotated Tag `DEV-20261229-02`，未执行 `git push`，未触碰 `feat/dual-theme-streaming-tests`（PR #35）与既有 `v1.2.0`/`DEV-20261229-01`。

## DEV-20261229-01

- Added：建立 `VERSION.yaml`，登记项目当前版本状态（`project_id: antigravity-observer`、`development_id: DEV-20261229-01`、`release_version: v1.2.0`、`maturity: stable`、`versioning_timezone: Asia/Shanghai`、`updated_at: 2026-12-29T19:01:52+08:00`）。
- Added：建立本 `CHANGELOG.md`，登记开发快照 `DEV-20261229-01` 与 `v1.2.0` 基线摘要。
- Changed：本快照不修改任何业务代码、测试、安装脚本或历史版本文件，不触碰 `feat/dual-theme-streaming-tests`（PR #35）分支；仅新增 `VERSION.yaml` 与 `CHANGELOG.md`，提交到本地 `main` 分支并创建同名 Annotated Tag `DEV-20261229-01`（未执行 `git push`）。
- Validation（2026-12-29 提交前实跑）：
  - `ast-grep test`：5 passed; 0 failed（`ast-grep-ignore-requires-reason`、`ast-grep-rule-message-requires-ref`、`no-forbidden-hud-patterns`、`no-retired-hud-apis`、`no-sync-read-transcript`）。
  - `ast-grep scan`：退出码 0，无违规输出（0 违规）。
  - `node --test tests/hud.test.cjs tests/server.test.cjs`：20 tests / 7 suites，pass 20，fail 0（涵盖 `preload_hud.js` 纯函数与可访问性对比度、HUD/Sidecar UI 静态契约、遥测/配额解析、上下文拆解、隔离 HTTP API 与安全边界、`hud/main_bridge.js` IPC 契约）。
  - `node setup.cjs --doctor`：`10 passed, 0 warnings, 0 failed`（插件资源同步、ASAR HUD 注入、App Data 目录、transcript JSONL schema、annotations `.pbtxt`、projects registry、Language Server 二进制符号与 RPC、AgentAPI CLI、Sidecar 预加载桥接与性能预算）。
- Notes：未执行 `git push`；既有 Tag `v1.2.0` 未改动；`VERSION.yaml` 不含 commit hash。

## v1.2.0

- 基线摘要（对照 `README.md` 与 `plugin.json`；既有 Tag `v1.2.0` 及其历史内容不回改）：
  - 插件元信息（`plugin.json`）：`name: gemini-neko-cockpit`、`version: 1.2.0`、`displayName: Gemini 猫娘观察台 · Antigravity Observer`；界面以中文为主。
  - 应用内右下角 Gemini 猫娘挂件（`hud/preload_hud.js`、`hud/main_bridge.js`）：无打扰静默待机、四帧表情差分（`idle` / `eat` / `xd` / `grin`）、左键三段式椭圆思考气泡（额度/上下文/Token → 随机或自定义台词 → 关闭）、每轮对话结束自动播报本轮消耗（10 秒自动关闭）、右键遥测详情卡与独立挂件设置（大小/透明度、气泡大小、自定义形象、自定义台词与动态占位符、音效与音量、四边贴边停靠）。
  - 观察与统计面板：输入框下方紧凑统计栏、可滚动反重力上下文观察窗口、Sidecar 侧栏面板（`sidecar://gemini-neko-cockpit/neko-cockpit/ui.html`）及配套对话 Skill（`skills/gemini-neko-cockpit/SKILL.md`）。
  - 界面与主题：双轨 CSS 变量浅/深色自适应、拍平容器与内联 Lucide 图标、支持 `prefers-reduced-motion`。
  - 补丁与安装：通过独立分隔块注入 `app.asar` 内 `dist/main.js` 与 `dist/preload.js`，自动生成 `.bak` 备份并兼容 `AG_ZH` 汉化补丁；`src/asar_patcher.js` 负责无损重写与校验；`setup.cjs` 提供安装、`--check`、`--doctor`、`--sidecar-only`、`--apply-staged`、`--kill --relaunch`、`--uninstall`，并附 Windows 一键安装/卸载 `.bat`。
  - 说明：`v1.2.0` Tag 之后的 `main` 提交（双主题与扁平化 HUD、webp 截图与 README 更新、`package.json` CommonJS 声明、`tests/server.test.cjs` 与 `tests/hud.test.cjs`、`transcript.jsonl` 64 KiB 流式读取、ast-grep L2 HUD/Sidecar 护栏）已包含在本 `DEV-20261229-01` 快照中；本次未升级 SemVer，`release_version` 沿用 `v1.2.0` 基线。
