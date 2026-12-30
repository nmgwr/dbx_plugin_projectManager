# AGENTS.md

本仓库是 DBX 插件「轻量项目管理」（`com.nmgjiahang.dbx-plugin-pm`）的源码仓库。

## 项目文档（统一在 doc/ 目录，全部中文命名）

做任何改动前先读对应文档；改动影响文档内容时同步更新文档：

- 入口导航 → [doc/README.md](doc/README.md)
- 需求与范围 → [doc/产品需求.md](doc/产品需求.md)
- 技术架构、数据模型、RPC 接口 → [doc/技术架构.md](doc/技术架构.md)
- 交互设计原则（每个功能开发时逐条对照） → [doc/交互设计.md](doc/交互设计.md)
- 排查经验与规则（开发/修 bug 前先读） → [doc/排查经验.md](doc/排查经验.md)
- 人机协同、隔离测试、验收与交付经验 → [doc/协同经验.md](doc/协同经验.md)
- 里程碑与后续规划 → [doc/路线图.md](doc/路线图.md)
- 用户反馈需求池（需求收录与排期状态） → [doc/用户反馈与需求池.md](doc/用户反馈与需求池.md)
- AI 能力调研、实装总结与后续规划（悬浮 AI Agent 已上线：36 工具、流式输出、写确认门禁） → [doc/AI功能规划.md](doc/AI功能规划.md)

## 文档命名规则

- **所有文档一律使用中文文件名**（如 `产品需求.md`），不使用英文文件名。
- 新增文档放进 `doc/`，并同时在 [doc/README.md](doc/README.md) 和本文件登记导航，保证任何智能体从这两处都能找到。
- 如果智能体发现某篇文档没有导航入口，应在合适的位置（doc/README.md 或本文件）补上导航说明。

## 关键约定

- 后端：Go Sidecar（官方 Go SDK，stdio-jsonl）；前端：Svelte 5 + Vite（产物 `base: "./"`）。
- 数据存 `$DBX_PLUGIN_DATA_DIR`：SQLite（data.db）+ files/（docs、assets）。
- 全表 ULID 主键 + 软删除 + updated_at（云端同步预留），不要改回自增 ID 或硬删除。
- UI 不直接感知存储细节，一律走 service 层 RPC 方法。
- 术语统一用「工作空间（workspace）」，不用「项目（project）」。
- 回复用户 issue / 需求建议：友好确认并说明已收录，但未经用户（owner）明确排期不承诺具体版本或交期；回复前先查 issue 状态避免对已关闭/已回复内容重复留言；用户需求统一记入 `doc/用户反馈与需求池.md` 供后续排期（详见 `doc/协同经验.md` 第 11 节）。
- 本地验收打包默认只打本机 Mac（`darwin-arm64`）包，并清理 `dist/` 里所有旧版本与其他平台产物，避免误装错平台；只有用户明确要求 Windows 包时才打 Windows 包（跨平台发行构建走 GitHub Actions）。
