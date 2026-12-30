# AI 功能规划

> 关联：[产品需求.md](产品需求.md)、[技术架构.md](技术架构.md)、[路线图.md](路线图.md)
> 状态：**AI-1 已实装验收（2026-12-10）；AI-1.6–1.8 已全部验收（2026-12-15）**。下文 §1 调研结论与历次架构修正保留作决策档案；当前真实架构以 [技术架构.md](技术架构.md) 第 7 节为准。

## 0. 实装总结（当前状态）

**已上线**：右下角悬浮 AI 助手（拖拽/开合/外部点击收起/三态图标）；主流底部输入卡片（上下文附加/移除、自定义指令、权限下拉、模型只读展示、自动增高与圆形发送按钮，运行中变「停止」）；单会话多轮 Agent（流式 `host.ai.generateTextStream` 优先、`generateText` 兜底，不传 `reasoningEffort`；36 个工具覆盖任务/子任务/评论/标签/看板列/文档与文件夹/资料与文件夹/关联全量读写删，按「需我确认/完全自动 + 7 个删除类全模式确认」门禁执行，跨栏目可用）；确定性全文检索（n-gram + 同义词组 + 正文提取）；干净气泡 + Markdown 渲染回答（协议 JSON 与内部提示不进界面）；轮次上限默认 50 设置可调；自动重试/格式纠错/本地成果保底（见 §0 AI-1.9、AI-1.10）；运行日志 logs/ 落盘。

**AI-1.5（2026-12-10 实装）栏目化与会话管理**：

- **栏目范围**：AI 工作范围随页签裁剪——概览=全空间（原状）；任务=任务+任务关联过的文档/资料（检索后端 scope 过滤 + `ai/linkedIds` 校验越权读取，可基于任务建文档并自动关联）；文档/资料=仅本栏目工具。面板头部显示当前范围。
- **上下文带入**：打开的任务/文档/资料在点开面板时默认带入上下文（chip 展示，可一键移除），进系统提示词「当前打开的内容」段。
- **失焦新会话**：切页签/打开任务/文档/资料/切工作空间即归档当前会话并开新会话；运行中或有未读红点时保留。
- **历史会话**：归档入 `ai_sessions` 表（数据目录 data.db，ULID/软删除规范），面板 🕘 查看（标题=首条用户消息截断 + 时间 + 消息数），支持只读回看、继续此会话（载入后原历史条目删除）、删除。旧版 host.storage 会话持久化废弃。

**已验证不可行（勿再尝试）**：DBX 内置 AI 面板工具绑定"连接"，工作台插件工具不可附加（排查经验 #15）；observation 事件做回复回收不可靠（投递规则拆分 + 字段是 kind 不是 type，#18/#19）；让模型规划读取步骤太脆弱（#19/#28）。

**AI-1.6（2026-12-15 已验收）自定义指令与面板交互调整**：

- **自定义指令**：设置 → AI 助手中维护「名称 + 提示词」（提示词用 MdEditor 编辑，同任务备注）；存 host.storage（`ai.instructions` / `ai.instructionId`）。面板输入区 ✦ 按钮单选一条，选中后以「【自定义指令】」段注入系统提示词（`buildSystemPrompt` 第 4 参），不用每次重复说明要求。设置增删改后面板即时同步；删除当前选中项时自动回到“不使用指令”。
- **面板交互**：标题图标与历史会话按钮加大；新会话入口从头部移到输入区左下角「+」；模型改为只读展示（渠道与模型由 DBX 设置决定，不再有选择下拉，`ai.model` 偏好废弃）。

**AI-1.7（2026-12-15 已验收）真实系统时间与界面走查修正**：

- **真实时间**：每次发送的系统提示词直接注入本机日期、星期、时分秒和时区，明确相对日期必须据此计算；新增全局只读工具 `get_current_time`，概览/任务/文档/资料四种范围均可调用，返回本机时间与时区，禁止从文档内容或历史回答猜测当前日期。
- **界面**：AI 标题图标 24px、历史图标 22px；修复 sparkles/history 原 PNG 图案仅占左上角小区域的资源问题，统一裁切为 96px 画布、最大 72px 内容盒并居中。设置弹窗宽度调整为插件视口的 80%，用 `.modal.settings-modal` 提高优先级避免被基础 `.modal` 宽度覆盖。

**AI-1.8（2026-12-15 已验收修复）跨工作空间历史状态隔离**：切换工作空间时 AI 面板统一回到聊天视图，清空旧空间的历史列表、会话详情和清空确认状态；历史列表/详情请求带工作空间校验与请求序号，旧空间慢响应不得覆盖新空间。

**AI-1.9（2026-12-30 实装，owner 指定「思考配置保持原样、不动 reasoningEffort、不提原生面板方案」）悬浮助手写入目标纠偏与稳定性改造**：

- **背景根因（查 DBX `v0.6.86` 源码 `pluginAiCompletion.ts` / `PluginWorkbenchHost.vue` 确认）**：①宿主直连生成硬编码 `maxTokens: 2048` 且 `maxOutputTokens: 2048`，一次输出几千字必被截断导致 JSON 不完整；②固定 system 带「Do not invoke tools」，纯文本协议靠 prompt 约束，模型偶发提前交卷或直接回自然语言；③非流式 `generateText` 发出后插件无取消句柄，残留请求占用工作台 `busy` 锁（报 `AI is already generating`），所有 provider 错误被宿主统一抹平成 `AI generation failed. Check the selected model in DBX AI settings.`；④`result.length > 16000` 直接 throw（不是裁剪）；⑤「本工作台内不再询问」记忆只存当前工作台实例内存（`confirmationExempt`），勾选后多轮不再弹窗，关闭标签/重开工作台后恢复询问，无任何权限可彻底关闭；⑥原生 AI 面板 `mode:"agent"` 只把 `context.data.connectionId` 用于绑定连接工具，`context.data` 快照文本拼接（`pluginContextText`）只在 Ask 模式 `buildPluginAiRequest` 用，Agent 模式不拼快照上下文且插件收不到回复——owner 拍板放弃原生面板路线。
- **`update_doc` 写工具**：`{id, mode: replace|append, content}` 更新已有文档（`id` 支持 id 或准确标题，`resolveDocTarget` 多候选返回候选列表），写 `doc/update` 并同步编辑器草稿缓存与文档树。规则：指定已有目标文档必须先 `get_doc` 再 `update_doc` 严禁 `create_doc`；长文每次 600–900 字分段（首段 `replace`、后续 `append`）绕开 2048 token 截断。
- **`get_doc` 分页**：每页 7000 码点，末尾带下一页 `offset` 提示；`buildPrompt` 保留最近 8 条工具结果全文（跨页读长文档时前几页正文仍在上下文里）、把首条用户需求钉在开头，总预算 88000 字符，每轮把模型自己的 `assistant` 回复写回模型上下文 `conv`（**绝不写进界面气泡数组 `messages`**，见 AI-1.10 修正）。
- **协议容错（`src/lib/ai/protocol.js` 纯模块）**：兼容字符串内未转义换行与尾随逗号；截断 `final` 救回并标注截断说明；截断 `tool` 绝不执行，走格式纠错重试（≤3 次）；写意图未落盘提前交卷追问（≤2 次）。
- **重试、流式与保底**：非取消错误自动重试（+2 次，1.5s/3s 退避）；桌面优先 `host.ai.generateTextStream`（实时显示已生成字数、`cancelGeneration` 可真正取消），无流式能力回退 `generateText`；异常耗尽先试一次轻量收尾总结，仍失败用本地已写入/已读取成果拼 Markdown 保底。运行中显示「停止」按钮；用户停止或取消宿主授权弹窗时不重试、不再调模型。首次显示勾选「本工作台内不再询问」提示条（关闭持久化 `ai.consentTipDismissed`）。
- **验证**：`protocol.js` Node 单测全 PASS；真实 `AiAssistant.svelte` 挂载 + Mock `dbxPlugin`（流式 chunk、取消、RPC）在浏览器跑通 8 个端到端场景（提示条持久化、两页长文档整理进目标不新建、临时报错重试成功、连续失败后本地写入成果保底、截断 `update_doc` 零落盘纠错成功、弹窗取消零追加调用、点停止真实取消流、confirm 模式确认卡写入）。

**AI-1.10（2026-12-30 实装待 owner 验收，F-004）聊天界面只出干净结果 + 工具面全量补齐（36 工具）+ 取消栏目硬墙**：

- **原始 JSON / 内部提示刷屏修复**：AI-1.9 把模型原始 `{"action":"tool"...}` 回复和内部纠错/追问 `【格式纠正】【继续执行提示】` 直接塞进了 `messages`，导致聊天面板满屏显示 JSON 指令气泡。现拆成两套：`conv`（普通数组，只给 `buildPrompt` 喂模型，含 assistant 原始回复、完整工具结果与内部纠错/追问提示）与 `messages`（Svelte `$state`，只放用户提问气泡、工具一行摘要 `summary`、最终 Markdown 回复 `assistant`）。所有收尾/兜底总结统一经 `extractCleanAnswer(reply)`：只接受 `final.text` 或非 JSON 自然语言，**截断或异常的 tool JSON 绝不贴到界面**，兜底改用本地成果摘要。
- **用户拒绝后绝不追问逼写**：`deniedWrites > 0` 时关闭本轮 `wantsWrite` 未写入追问（nudge）；拒绝后给模型的工具结果明确提示「尊重用户决定，不要换成别的写入工具变相执行」。
- **工具面扩充至 36 个（9 读 + 27 写）**，直接复用现有后端 RPC（零后端改动）：
  - 读（9）：`get_current_time`、`search`（全空间检索）、`list_tasks`（丰富行：列/优先级/起止/负责人/标签/子任务进度/摘要，支持按列/关键词过滤）、`get_task`（含子任务 id、评论 id、标签、关联文档/资料 id）、`list_docs`（缩进树 + id + 完整路径）、`get_doc`（7000 字/页分页）、`list_assets`、`read_asset`（改为传 `maxBytes:60000` + `offset` 7000 字/页，修掉原来只喂前 4000 字的截断）、`list_labels`。
  - 任务/子任务/评论/标签（11）：`create_task`、`update_task`（先 `task/detail` 取现值合并，支持 `appendDescription` 与 `null` 清日期，也可顺带 `column` 移列）、`move_task`、`delete_task`、`add_subtask`、`toggle_subtask`（子任务可按标题匹配）、`delete_subtask`、`add_comment`、`delete_comment`（可按内容片段匹配需带 `taskId`）、`set_task_labels`（不存在的标签自动创建，支持 `add`/`replace`）、`delete_label`。
  - 看板列（3）：`create_column`、`update_column`、`delete_column`。
  - 文档与文件夹（6）：`create_doc`（含同父目录同名文档防重拦截）、`update_doc`、`create_folder`（`title` 或 `parentPath` 支持多级路径自动建目录）、`rename_doc`（文档/文件夹通用）、`move_doc`（`folderPath` 目标路径，空串根目录，不存在自动建）、`delete_doc`（文档/文件夹通用，级联子树）。
  - 资料与关联（7）：`create_asset_folder`、`create_asset_text`（经 `asset/uploadBegin` + 分片 base64 `uploadChunk` + `uploadFinish` 在资料库生成 `.md`/`.txt` 文件，自动补扩展名）、`rename_asset`、`move_asset`、`delete_asset`、`link`、`unlink`（解除关联不删本体）。
  - **刻意不开放给单空间 Agent 的能力**：工作空间的新建/删除/归档（`workspace/*`，会把当前会话所在空间删掉/切走导致归属错乱）与本地任意路径文件上传/下载/外部打开（`asset/uploadBegin` 的本地文件句柄读取与 `asset/open`/`downloadChunk` 需原生选择器与用户本地路径，不在沙箱能力内）；本地已有文件仍由用户拖入资料库后用 `read_asset` 读。
- **取消栏目硬墙**：`toolsOfScope()` 对全部页签返回完整 36 工具；`scopeOfTab` 与顶部 `aiScope` 胶囊仅作「当前栏目优先关注 + 自动上下文带入」提示（`aiScopeHint` 文案已同步），`search` 固定传 `scope:"all"`。彻底解决「在文档页写月报不让调 `list_tasks` 导致模型只能编 xxx」。
- **写入门禁矩阵（`needsWriteConfirm(tool, autonomy)`）**：7 个删除类工具 `DESTRUCTIVE_TOOLS`（`delete_task/delete_subtask/delete_comment/delete_label/delete_column/delete_doc/delete_asset`）**在 `auto` 完全自动模式下也弹确认卡**（因 `DocDelete`/`AssetDelete` 会物理 `os.Remove` 磁盘文件、界面无回收站；`ColumnDelete` 连带软删列内全部任务），确认卡文案写明连带子项数量与「磁盘文件永久删除不可恢复」。普通写在 `confirm` 模式逐个弹卡、`auto` 模式直接执行。
- **目标解析与写后同步**：统一解析器（`resolveDocNode`/`resolveTaskNode`/`resolveColumnNode`/`resolveAssetNode`/`resolveSubtaskNode`）支持 ULID、完整路径、准确名称与唯一模糊名；重名返回最多 8 个候选清单软错误让模型换 id 重试。每次写工具 `changed:true` 后 `execTool` 自动 `refreshStoreQuietly(wsId)`（直接拉 RPC 更新 `app.columns/tasks/docTree/assetFolders/assetFiles`，**不碰 `app.boardLoading`** 防骨架屏闪烁，且校验 `app.activeId===wsId` 防跨空间串数据）。
- **正式内容反占位符约束**：`buildSystemPrompt` 明确要求写月报/周报/总结前先查 `list_tasks/get_task/search/get_doc` 真实数据、禁止整篇 `xxx/待补充/TODO`；`create_doc`/`update_doc`/`create_asset_text` 对占位符密度 ≥5 的草稿直接软拒绝并提示先读真实数据（用户问题明确含「模板/占位/空框架/骨架」时 `ctx.allowTemplate=true` 放行）。
- **验证**：浏览器真实 `AiAssistant.svelte` + 严格参数校验的有状态后端 Mock 全 PASS——门禁矩阵断言、36 工具逐一按名称/路径真实执行并核对参数键与落库状态、文档页跨栏读任务写已有目标（无新建无 xxx）、auto 下删除强制弹卡写明不可恢复且拒绝后零删除不重试、auto 下普通 `update_doc` 直跑且界面无协议 JSON/内部提示气泡。

**待做**：AI-2 自定义 Agent（用户自建名称+提示词，预置周报/任务拆解/想法整理三个 builtin）；`external_tools` 对外开放 MCP（Claude Code 等可直查工作空间）；大空间检索索引化提速。

## 1. DBX host.ai 能力调研结论（官方文档实测口径）

依据 [DBX 插件开发文档](https://dbxio.com/cn/docs/plugin-development) 的 host.ai 章节：

**能用的：**

- `ai.openConversation({ title, prompt, context, send?, mode? })`：在 DBX 全局 AI 面板新建插件对话。
  - `mode:"ask"`（默认）：宿主把插件给的 JSON 快照复制进对话，随对话保存。
  - `mode:"agent"`：使用实时插件工具——**仅对"连接型插件"已打开的连接生效，我们是工作台插件，不适用**。
  - 限额：`title` ≤ 200 字符，`prompt` ≤ 32000 字符，`context` 纯 JSON ≤ 2 MiB。
- `ai.setRecommendations({ context, items })` / `ai.clearRecommendations()`：覆盖当前工作台的推荐问题（≤ 5 条，支持 `{{占位符}}`）。
- manifest 的 `workbench` contribution 下可声明默认 `ai.recommendations`。
- 运行时降级：`capabilities.ai` / `capabilities.aiRecommendations` 判断，旧宿主不支持时隐藏入口。
- 剪贴板能力 `capabilities.clipboardRead` / `clipboardWrite`：作为"AI 面板 → 插件"的中转通道。

**关键机制：MCP 工具模式（真 Agent，首选）**

官方文档「为 DBX AI 助手提供工具」章节：带原生后端的插件可以向 DBX 内置 AI 助手暴露工具。Sidecar 实现两个方法：

- `mcp/tools`：返回 MCP 工具清单 `{ tools: [{ name, description, inputSchema, annotations? }] }`。
- `mcp/call`：接收 `{ tool, arguments, lifecycle }`，返回 MCP `CallToolResult`。
- 工具只有用户在「插件中心 → 已安装 → 内置 AI 工具」开启后才暴露（显式加入、可撤销）；manifest `mcp` contribution 声明 `ai_tools: false` 可禁用。
- **写确认内置**：未标 `readOnlyHint: true` 的工具每次调用都暂停并展示完整参数，用户选择允许/拒绝（5 分钟未响应视为拒绝）——正好满足"写操作必须用户同意"，是 DBX 原生交互。
- schema 收敛子集：`type`/`description`/`properties`/`required`/`items`/字符串 `enum`/数值长度边界；参数名只用字母数字下划线；单次调用 120 秒超时，结果会被压缩。

**回复消费通道：`host.observe:ai` 观测事件**

- sidecar 声明 `host.observe:ai`（敏感权限）后，可收到 `ai.agent_finished` 事件，其 `text` 字段含最终回答（≤ 16 KiB，截断带 `textTruncated`）——**AI 跑完插件能直接拿到结果**，「复制中转」链路升级为自动导入 + 用户确认。
- `ai.text_delta` 只投递工作台 UI；sidecar 拿终态文本即可。
- 降级：不支持观测事件的宿主回退到剪贴板中转链路。

**兜底约束（快照模式，旧宿主/工具不可用时）：**

- ask 对话快照限额：`title` ≤ 200 字符，`prompt` ≤ 32000 字符，`context` 纯 JSON ≤ 2 MiB。
- 模型沿用用户在 DBX 配置的渠道；插件不管模型、不存 Key。

**真机验证结果（AI-0，2026-12-09）：**

1. ✅ 工具在「插件中心 → 已安装 → 内置 AI 工具」面板正常列出——无连接插件的工具面可见性 OK。
2. ❌ **DBX AI 面板要求选择连接**，工作台插件没有连接——面板内工具不可附加，**面板路径否决**。
3. 结论修正：插件内 AI 走 `ai.openConversation` + `host.observe:ai` 观测事件回收（插件内直接渲染回答），MCP 工具面保留给外部 dbx MCP 服务器（`external_tools`）与后续 DBX 开放无连接工具的场景。
4. 待验证（概览页 AI 探针已出包）：`openConversation` 无连接 ask 对话是否成功；`ai.text_delta` / `ai.agent_finished` 是否对插件发起的对话触发。

**架构修正 v4（2026-12-10，参照 dbx-plugin-ssh 的 Warp AI 对齐批定型）：**

- **直连文本生成（首选，桌面运行时）**：`capabilities.aiCompletion` 存在时走 `host.ai.listModels` → 挑默认模型 → `host.ai.generateText({configId, model, prompt})`，结果纯文本直接渲染在概览页卡片——**全程不出 DBX AI 面板**，插件内 AI 体验完整成立。每次发送宿主原生确认（插件名+模型）。
- **面板会话（兜底）**：无 `aiCompletion` 能力（web/旧宿主）或直连失败时，回退 `openConversation(ask)` + 观测事件回收（text_delta 累积 + 4 秒无增量落定）。
- 检索仍为确定性 `ai/search` 全文检索（v3 不变）；generateText 可程序化连调，多轮 Agent 循环（规划→读取→回答）具备落地条件，作为 AI-2 自定义 Agent 的引擎。
- MCP 工具面保留，面向外部 dbx MCP 服务器（`external_tools`）。

（以下为历史修正记录）

- **单轮问答 + 确定性全文检索。** 插件先跑 `ai/search`（任务标题/描述、文档标题/正文、资料文件名/可提取正文，LIKE 匹配 + 命中点上下文片段），命中片段随问题单轮发给 AI——不再需要模型规划、没有多轮串联，失败面最小。
- **内容提取 RPC `asset/readText`**：txt/md/json 等直读；docx/xlsx 用 Go zip+XML 解析（stdlib，无依赖）；doc/rtf/odt 走 macOS textutil；pdf 试 Spotlight mdls kMDItemTextContent；不支持的格式返回 reason。
- **回答显示**：`ai.text_delta`（文档明确只投工作台 UI）流式累积，无新增量 4 秒落定；`ai.error` 直接展示；120 秒超时兜底提示去 DBX 面板。
- 检索命中摘要展示在卡片里（"检索到 N 处相关内容：《商务文件.docx》…"），用户对 AI 的依据可见。
- MCP 工具面（`mcp/tools` + `mcp/call`，7 读 1 写）保留，面向外部 dbx MCP 服务器（`external_tools`）与后续 DBX 开放无连接工具的场景。

## 2. 功能总体框架

两大块：**内置通用功能**（查信息、做笔记）+ **自定义 Agent 系统**（用户自建 + 预置 Agent）。

```
AI 页签（工作台第五个页签）
├── 查信息          —— 带工作空间快照的自由问答
├── 做笔记          —— 文字/附件 → MD 笔记，内容与位置都经用户确认
└── Agent           —— 预置 Agent（周报/任务拆解/想法整理）+ 用户自定义 Agent
```

「AI」作为第五个页签加入顶栏（概览/看板/文档/资料/AI），`capabilities.ai` 不存在时整个页签隐藏，其余功能不受影响。

**双通道架构（按宿主能力自动选择）：**

- **工具通道（首选）**：Agent 模式下 AI 自主渐进调工具——先 `list`/`search` 粗查标题，相关再 `get` 细读正文；写工具走 DBX 内置参数确认。回复经 `ai.agent_finished` 自动回收。
- **快照通道（兜底）**：旧宿主或工具不可用时，一次性打包工作空间快照进 ask 对话；写回走剪贴板中转 + 导入确认弹层。
两条通道对用户呈现一致的功能入口，插件内部按 capabilities 选择。

### 2.1 查信息（AI-1 期）

围绕当前工作空间的看板、文档、资料做问答：问进度、找任务、找文档内容、问资料位置。

- **工具通道（首选）**：`openConversation(mode:"agent")`，AI 自主渐进调读工具——先 `pm__list_tasks`/`pm__search_docs` 粗查标题，觉得相关再 `pm__get_task`/`pm__get_doc` 细读正文；读工具全部标 `readOnlyHint: true`，不打扰用户。
- **快照通道（兜底）**：构建工作空间快照（见第 3 节裁剪策略），`openConversation(ask)` 一次性发出。
- 场景示例：
  - 「这周要交付的任务还有哪些没完成？」
  - 「帮我找一下关于 XX 的文档和任务」
  - 「资料里和合同相关的文件都在哪」
- 同时用 `ai.setRecommendations` 按页签/选中对象动态推荐快捷问题（≤ 5 条）。

### 2.2 做笔记（AI-1 期）

用户输入文字、可选附件（从资料库选择已有文件，或本地新上传进资料库），AI 整理成一篇 MD 笔记。

**确认链路（每个写动作都经用户同意）：**

1. 输入区：多行文本 + 附件列表（附件名/类型/摘要进快照；二进制附件只带元数据）。
2. 点「生成」→ AI 面板产出 MD 笔记。
3. 复制后回插件点「导入笔记」→ 读剪贴板/粘贴 → **预览弹层**：MdEditor 展示并可继续编辑微调。
4. 位置选择器：文档树里选目标文件夹（可搜索），或输入新文件夹名（即时提示将新建）；默认建议「笔记」文件夹。
5. 确认 → 建文档落库；若选择的新文件夹不存在则先建文件夹（弹层里明确列出"将新建文件夹：X"）。
- 确认弹层里清楚列出最终动作清单：「新建文档《标题》→ 放到 文件夹A」「将新建文件夹：X」，用户逐条可见。

**工具通道下的简化**：AI 产出笔记后直接调 `pm__create_doc`（参数含标题/内容/目标文件夹/是否新建文件夹），DBX 内置确认弹层原生展示完整参数，用户一次确认即落库——上面的手动确认链路作为快照通道兜底保留。

### 2.3 自定义 Agent（AI-2 期核心）

用户自己创建 Agent：**起一个名字 + 输入这个 Agent 主要干什么（提示词）**，运行时把"描述 + 工作空间快照 + 输出契约"组装发给模型。

**Agent 实体（新增 `ai_agents` 表，随工作空间存）：**

| 字段 | 说明 |
|---|---|
| id / workspaceId | ULID，随工作空间隔离 |
| name | 用户起的名字（如「周报助手」「会议纪要整理」） |
| prompt | 用户输入的用途描述，直接作为系统级提示词 |
| builtin | 预置标记（周报/任务拆解/想法整理三个预置 Agent 随工作空间创建自动种入，可编辑/删除） |
| permissions | 读写授权粒度（见下） |
| 时间戳/软删除 | 与全表规范一致 |

**读写开放粒度（创建/编辑 Agent 时勾选）：**

- 可读（默认开，不可关）：读工具全集（list/search/get，渐进式）。
- 可写任务：建任务/子任务（默认开）。
- 可写文档：建文档/文件夹（默认开）。
- 可建关联：任务↔文档↔文件关联（默认开）。
- 可整理：改名/移动/删除（**默认关**，高级选项，明确警示文案）。
- 授权粒度直接映射为工具集：`mcp/tools` 按运行中的 Agent 授权裁剪返回的工具清单。
- 写工具一律标非只读 → DBX 内置参数确认，未经用户允许不执行——Agent 的"写"永远以用户点头为准。

**运行流程（工具通道）：**

1. 在 Agent 列表点「运行」（可附带临时补充指令，如"这周重点关注进度风险"）。
2. `openConversation(mode:"agent", send:true)`，prompt = Agent.prompt + 临时指令 + 已授权对象的使用说明（工具清单由 `mcp/tools` 提供）。
3. AI 自主渐进调工具读数据、产出结论；要写入时 DBX 弹参数确认，用户逐次允许/拒绝。
4. 运行结束后 sidecar 经 `ai.agent_finished` 拿到最终文本，插件内展示结果摘要（生成的报告可一键「存为文档」）。

**快照通道回退流程**：同原方案——JSON 输出契约 → 复制/剪贴板 → 导入确认弹层（校验 + 预览 diff + 逐项勾选）→ 落库。

**预置 Agent（builtin，可改可删）：**

- 周报助手：汇总本周完成/进行中任务、文档更新、评论活动，产出周报 MD（导入后自动落到「报告」文件夹）。
- 任务拆解助手：把想法或任务描述拆成任务/子任务清单。
- 想法整理助手：零散想法整理成任务 + 配套文档并建关联（即原"想法→建任务"场景）。

## 3. 数据与输出契约

**工作空间快照（读侧，统一供查信息/做笔记/Agent）：**

- 任务全量：标题/所属列/优先级/起止日期/负责人/标签/子任务进度（字段精简，不含长描述；超限截断）。
- 文档：树结构标题 + 当前打开文档正文（前 3000 字符）。
- 资料：树结构元数据（名称/类型/大小，不含内容）。
- 总量控制在 prompt ≤ ~24KB；超限自动裁剪并在文本中声明裁剪范围，弹层提示用户知情确认。

**JSON 输出契约（写侧）：**

- 四段结构：`columns`（新列）、`tasks`（含子任务/标签/起止日期/负责人/关联列）、`docs`（标题/内容/目标文件夹）、`links`（任务↔文档↔文件）。
- 只输出该 Agent 已授权的类型；契约版本号随数据模型走，解析侧做版本兼容。
- 解析器：JSON 校验 → schema 校验 → 预览 diff；失败逐条可读报错。

## 4. 技术要点

- manifest：`permissions` 增加 `host.ai`、`host.observe:ai`（敏感权限，降级可选）；`mcp` contribution 声明工具暴露；workbench contribution 声明默认推荐问题。
- bridge.js：`ai()` 访问器；`caps().ai` / `aiRecommendations` / `observations` / `clipboardRead` 降级判断。
- 后端：新增 `ai_agents` 表（ULID/软删除/updated_at 规范一致）；RPC `agent/list | create | update | delete | duplicate`；预置 Agent 在工作空间创建时种入。
- 后端新增 MCP 端点：`mcp/tools`（按调用上下文裁剪工具清单）、`mcp/call`（复用 service 层方法；写工具做二次防护校验）。工具命名前缀 `pm`（如 `pm__list_tasks`、`pm__get_doc`、`pm__create_task`、`pm__create_doc`、`pm__add_link`）。
- sidecar 订阅 `host.observe:ai` 观测事件，`ai.agent_finished` 终态文本回传工作台 UI 展示。
- 前端 `src/lib/ai/`：`context.js`（快照）、`prompts.js`（模板与契约）、`import.js`（解析+预览+落库，复用现有 RPC）；`AITab.svelte`（查信息/做笔记/Agent 三区块）、`AgentEditModal.svelte`（创建/编辑/授权勾选）、`ImportConfirmModal.svelte`（统一导入确认，快照通道用）。
- 附件输入：复用资料页上传链路（先传进资料库再引用），不从本地直读。
- i18n 双语；所有 AI 文案集中 prompts.js。

## 5. 分期与验收

- **AI-0 验证（动代码前）**：真机验证清单三项（无连接插件工具可见性 / ai.agent_finished 触发 / 写工具确认交互）。结论决定通道取舍，回写本文档。
- **AI-1（2026-12-10 已实装）**：悬浮 AI 助手（右下角可拖拽悬浮球 + 展开会话面板）；多轮 Agent 循环（generateText 连调，读工具 search/list/get/read_asset 自主调用，上限 8 轮）；写工具（ai/createTask、ai/createDoc 含 folderPath 自动建文件夹、ai/addLink）按「需我确认/完全自动」门禁；Enter 发送 / Shift+Enter 换行；会话按工作空间持久化。概览页 AI 卡片已移除（入口统一到悬浮球）。
- **AI-2**：`ai_agents` 表与 RPC；写工具集（create task/doc/link）；预置三 Agent；自定义 Agent 创建/编辑/授权；`ai.agent_finished` 结果回收与「存为文档」。验收：写工具确认交互、授权裁剪生效、预置 Agent 周报/拆解可用。
- **AI-3**：可整理类授权（改名/移动/删除工具，默认关）、风险体检预置 Agent、大工作空间工具结果分页与摘要优化。

每期都在真实 DBX（安装未签名开发包）验收；版本号与打包规则同排查经验第 12、13 条。
