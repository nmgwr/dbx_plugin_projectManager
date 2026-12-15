// Agent 引擎：多轮自主循环（generateText 程序化连调，排查经验 #21）。
// 协议：模型每轮输出一个动作 JSON —— {"action":"tool","tool":"...","args":{...},"note":"给用户的一句话"}
// 或 {"action":"final","text":"Markdown 最终回答"}。解析失败按 final 处理（排查经验 #19 的容错原则）。
import { rpc } from "../bridge.js";
import { app } from "../store.svelte.js";

export const DEFAULT_AGENT_ROUNDS = 50; // 默认轮次上限；插件设置里可调（5–100）

// ---------- Agent 日志（上报 sidecar 落盘到 数据目录/logs/ai-YYYYMMDD.log） ----------

const logBuffer = [];
export function logAI(event, data) {
  logBuffer.push({ ts: new Date().toISOString(), event, ...data });
}

export async function flushAILogs() {
  if (logBuffer.length === 0) return;
  const lines = logBuffer.splice(0, logBuffer.length);
  try {
    await rpc("ai/log", { lines });
  } catch {
    // 日志失败不影响主流程
  }
}

const READ_TOOLS = ["get_current_time", "search", "list_tasks", "list_docs", "list_assets", "get_task", "get_doc", "read_asset"];
const WRITE_TOOLS = ["create_task", "create_doc", "link"];
export function isWriteTool(tool) { return WRITE_TOOLS.includes(tool); }

// ---------- 栏目范围（doc/AI功能规划.md：AI 按当前页签裁剪可读/可写范围） ----------
// overview=all 全空间；board=tasks 任务+任务关联的文档/资料；docs/assets=仅本栏目。
export function scopeOfTab(tab) {
  if (tab === "board") return "tasks";
  if (tab === "docs") return "docs";
  if (tab === "assets") return "assets";
  return "all";
}

const SCOPE_TOOLS = {
  all: ["get_current_time", "search", "list_tasks", "list_docs", "list_assets", "get_task", "get_doc", "read_asset", "create_task", "create_doc", "link"],
  // 任务栏目可以基于任务新建文档并自动关联，其余写权限不收
  tasks: ["get_current_time", "search", "list_tasks", "list_docs", "list_assets", "get_task", "get_doc", "read_asset", "create_task", "create_doc", "link"],
  docs: ["get_current_time", "search", "list_docs", "get_doc", "create_doc"],
  assets: ["get_current_time", "search", "list_assets", "read_asset"],
};
export function toolsOfScope(scope) { return SCOPE_TOOLS[scope] ?? SCOPE_TOOLS.all; }

const TOOL_DESCS = {
  get_current_time: "- get_current_time {} —— 获取用户本机真实当前日期、时间、星期和时区（所有栏目可用；计算相对日期时使用）",
  search: "- search {keywords: string[]} —— 全文检索（含正文片段，最常用）",
  list_tasks: "- list_tasks {} —— 任务清单：标题/所属列/优先级/起止日期/负责人/标签/子任务进度",
  list_docs: "- list_docs {} —— 文档清单（标题+id）",
  list_assets: "- list_assets {} —— 资料文件清单（名称+id）",
  get_task: "- get_task {id} —— 任务详情（描述/子任务/评论）",
  get_doc: "- get_doc {id} —— 文档正文",
  read_asset: "- read_asset {id} —— 读取资料文件正文（txt/md/docx/xlsx/pdf 等可提取格式）",
  create_task: "- create_task {title, column?, description?, priority?, startDate?, dueDate?, assignee?} —— 创建任务（写）",
  create_doc: "- create_doc {title, content, folderPath?} —— 创建 Markdown 文档，folderPath 如「报告」或「笔记/工作」，不存在自动建（写）",
  link: "- link {taskId, docId?|assetId?} —— 任务关联文档/文件（写）",
};

const SCOPE_RULES = {
  all: "- 你可以读取整个工作空间（任务、文档、资料）。",
  tasks: "- 当前在「任务」栏目：你只能读取任务，以及被任务关联过的文档和资料；范围外的内容检索不到、也不能读。可以创建任务、基于任务创建文档并建立关联。",
  docs: "- 当前在「文档」栏目：你只能读取和检索文档，任务和资料不在范围内；不要尝试调用任务/资料相关工具。",
  assets: "- 当前在「资料」栏目：你只能读取和检索资料文件，任务和文档不在范围内；不要尝试调用任务/文档相关工具。",
};

// ---------- 系统提示词 ----------

export function getCurrentTimeInfo(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const weekday = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"][now.getDay()];
  const offsetMinutes = -now.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMinutes);
  const utcOffset = `UTC${sign}${pad(Math.floor(absOffset / 60))}:${pad(absOffset % 60)}`;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "本机时区";
  return { date, time, weekday, utcOffset, timeZone, unix: Math.floor(now.getTime() / 1000) };
}

export function buildSystemPrompt(wsName, scope = "all", contextText = "", customPrompt = "") {
  const now = getCurrentTimeInfo();
  const lines = [
    `你是「轻量项目管理」插件里的工作空间 Agent，工作空间：${wsName}。你可以自主多轮调用工具完成任务。`,
    "",
    "【系统当前时间】",
    `本机日期：${now.date}（${now.weekday}）；本机时间：${now.time}；时区：${now.timeZone}（${now.utcOffset}）。`,
    "这是用户本机的真实系统时间。今天、昨天、前天、本周等相对日期必须以此计算；用户未指定日期时，当天就是上述本机日期。不得根据文档内容或历史回答推断当前日期，需要重新确认时调用 get_current_time。",
    "",
    "【输出协议】每一轮你只输出一个 JSON 动作，不要输出任何多余文字：",
    '1) 调用工具：{"action":"tool","tool":"工具名","args":{...},"note":"给用户的一句话说明（中文）"}',
    '2) 最终回答：{"action":"final","text":"Markdown 格式的完整回答"}',
    "信息足够就给最终回答；不够就继续调工具。不要重复调用已经调用过的工具。",
    "",
    "【可用工具】",
    ...toolsOfScope(scope).map((tool) => TOOL_DESCS[tool]),
    "",
    "【规则】",
    SCOPE_RULES[scope] ?? SCOPE_RULES.all,
    "- 快照里没有的信息不要编造；找不到就明说并指出可能位置。",
    "- 创建内容前先确认工作空间里是否已有同类内容，避免重复创建。",
    "- 日期格式 YYYY-MM-DD；priority 取值 none/low/medium/high/urgent。",
    "- 写工具的 note 里写清楚你要建什么、放哪里，方便用户确认。",
  ];
  if (contextText) {
    lines.push("", "【当前打开的内容】用户正在查看以下内容，与此相关的问题优先基于它回答：", contextText);
  }
  if (customPrompt) {
    lines.push("", "【自定义指令】用户为本会话选择了一条预设指令，整个会话都要遵循其中的要求：", customPrompt);
  }
  return lines.join("\n");
}

// ---------- 历史组装（generateText 无状态，每轮重发；超长裁剪） ----------

const HISTORY_CAP = 40000;

export function buildPrompt(system, history) {
  // 最近 2 条工具结果保留全文，更早的压到 200 字符——模型上下文被 1748 文件清单
  // 撑爆过一次（幻觉出 system_warning 后宿主报错），排查经验 #28
  let toolSeen = 0;
  let acc = "";
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    let line = "";
    if (m.role === "user") line = `\n用户：${m.content}`;
    else if (m.role === "assistant") line = `\n你：${m.content}`;
    else if (m.role === "tool") {
      toolSeen++;
      const content = toolSeen <= 2 ? m.content : String(m.content).slice(0, 200) + "…（早期工具结果已压缩）";
      line = `\n工具 ${m.tool} 返回：${content}`;
    }
    if (!line) continue;
    if (acc.length + line.length > HISTORY_CAP) {
      acc = "\n…（早期记录省略）" + acc;
      break;
    }
    acc = line + acc;
  }
  return system + "\n\n【对话与执行记录】" + acc;
}

// ---------- 动作解析 ----------

// scanBalanced 从 start（"{" 的位置）做平衡括号扫描，返回该 JSON 对象的结束下标（不含），
// 字符串内的引号/转义不参与计数；括号不平衡返回 -1。
// （排查经验 #22/#24：模型回复常带尾随噪声、甚至一条回复里同时给工具调用和最终回答。）
function scanBalanced(text, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (esc) { esc = false; continue; }
    if (ch === "\\") { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

export function parseAction(text) {
  // 收集回复里全部平衡 JSON 对象：final 优先于 tool（排查经验 #24）
  const actions = [];
  let i = text.indexOf("{");
  while (i >= 0) {
    const j = scanBalanced(text, i);
    if (j < 0) break;
    try {
      const obj = JSON.parse(text.slice(i, j));
      if (obj && (obj.action === "final" || obj.action === "tool")) actions.push(obj);
    } catch {
      // 跳过坏块继续找
    }
    i = text.indexOf("{", j);
  }
  // 按出现顺序取第一个有效动作（协议是一轮一个动作；模型偶尔一条回复倒出整串计划，
  // 包括还没执行就写好的"最终回答"——取 final 优先会把没搜索的假结论当答案，排查经验 #28）
  for (const a of actions) {
    if (a.action === "tool" && typeof a.tool === "string") {
      return { action: "tool", tool: a.tool, args: a.args && typeof a.args === "object" ? a.args : {}, note: String(a.note ?? ""), extraActions: actions.length - 1 };
    }
    if (a.action === "final" && typeof a.text === "string" && a.text.trim()) {
      return { action: "final", text: a.text, extraActions: actions.length - 1 };
    }
  }
  // 标签形态兜底：<final> 与 <final_answer> 变体
  const fm = text.match(/<final(?:_answer)?>([\s\S]*?)<\/final(?:_answer)?>/);
  if (fm && fm[1].trim().length > 2) return { action: "final", text: fm[1].trim() };
  return null;
}

// ---------- 工具执行 ----------

// 任务栏目范围的关联集合（懒加载一次）：只有被任务关联过的文档/资料可读
async function ensureLinked(ctx) {
  if (ctx.linked) return ctx.linked;
  const res = await rpc("ai/linkedIds", { workspaceId: ctx.workspaceId });
  ctx.linked = { docIds: new Set(res.docIds ?? []), assetIds: new Set(res.assetIds ?? []) };
  return ctx.linked;
}

function scopeDenied(scope, tool) {
  const label = { tasks: "任务", docs: "文档", assets: "资料" }[scope] ?? "当前栏目";
  return { ok: false, summary: `⚠️ ${tool} 超出当前范围`, result: `工具 ${tool} 在当前「${label}」栏目范围外，不可用。可用工具见系统提示词。` };
}

// 返回 { ok, summary（给用户看的一行）, result（喂回模型的内容，已截断） }
export async function execTool(tool, args, ctx) {
  const wsId = ctx.workspaceId;
  const scope = ctx.scope ?? "all";
  const MODEL_CAP = 1500; // 喂回模型的单条结果上限
  if (!toolsOfScope(scope).includes(tool)) return scopeDenied(scope, tool);
  try {
    switch (tool) {
      case "get_current_time": {
        const now = getCurrentTimeInfo();
        const result = [
          `当前系统日期：${now.date}（${now.weekday}）`,
          `当前系统时间：${now.time}`,
          `时区：${now.timeZone}（${now.utcOffset}）`,
          `Unix 时间戳（秒）：${now.unix}`,
          "计算今天、昨天、前天等相对日期时，以当前系统日期为准。",
        ].join("\n");
        return { ok: true, summary: `🕒 获取系统时间 ${now.date} ${now.time}`, result };
      }
      case "search": {
        const keywords = Array.isArray(args.keywords) ? args.keywords.map(String) : [String(args.keywords ?? "")];
        const res = await rpc("ai/search", { workspaceId: wsId, keywords: keywords.filter(Boolean), scope });
        const hits = res.hits ?? [];
        const text = hits.map((h) => `○ ${h.kind}《${h.title}》${h.source === "content" ? "内容片段" : "名称命中"}：${h.snippet}`).join("\n") || "（无命中）";
        return { ok: true, summary: `🔍 检索 ${keywords.join("、")} → ${hits.length} 处命中`, result: text.slice(0, 3000) };
      }
      case "list_tasks": {
        const lines = app.columns.map((c) => {
          const ts = app.tasks.filter((t) => t.columnId === c.id).sort((a, b) => a.sort - b.sort);
          return `列「${c.name}」（${ts.length}个）：` + ts.map((t) => `[${t.id}] ${t.title}${t.dueDate ? "（截止:" + t.dueDate + "）" : ""}${t.assignee ? "（负责人:" + t.assignee + "）" : ""}`).join("、");
        });
        return { ok: true, summary: `📋 读取任务清单（${app.tasks.length} 个任务）`, result: lines.join("\n").slice(0, 8000) };
      }
      case "list_docs": {
        let tree = app.docTree;
        if (scope === "tasks") {
          const linked = await ensureLinked(ctx);
          tree = tree.filter((d) => !d.isFolder && linked.docIds.has(d.id));
        }
        const lines = tree.map((d) => `[${d.id}] ${d.isFolder ? "📁" : "📄"}${d.title}`);
        const suffix = scope === "tasks" ? "（仅任务关联过的）" : "";
        return { ok: true, summary: `📚 读取文档清单${suffix}（${lines.length} 个）`, result: (lines.join("\n") || "（无）").slice(0, 3000) };
      }
      case "list_assets": {
        let folders = app.assetFolders;
        let files = app.assetFiles;
        if (scope === "tasks") {
          const linked = await ensureLinked(ctx);
          folders = [];
          files = files.filter((a) => linked.assetIds.has(a.id));
        }
        const lines = [
          ...folders.map((f) => `[${f.id}] 📁${f.name}`),
          ...files.slice(0, 120).map((a) => `[${a.id}] 📄${a.name}（${Math.round(a.size / 1024)}KB）`),
        ];
        const suffix = scope === "tasks" ? "（仅任务关联过的）" : "";
        return { ok: true, summary: `🗂 读取资料清单${suffix}（${folders.length} 个文件夹，${files.length} 个文件）`, result: (lines.join("\n") || "（无）").slice(0, 4000) };
      }
      case "get_task": {
        const res = await rpc("task/detail", { id: resolveId("task", args.id) });
        const t = res.task ?? {};
        const subs = (res.subtasks ?? []).map((s) => `${s.done ? "☑" : "☐"}${s.title}`).join("、");
        const comments = (res.comments ?? []).map((c) => c.contentMd).join("；");
        const text = `任务《${t.title}》(id:${t.id}) 列:${t.columnId}\n描述：${t.descriptionMd || "（空）"}\n子任务：${subs || "无"}\n评论：${comments || "无"}`;
        return { ok: true, summary: `📖 读任务《${t.title}》`, result: text.slice(0, MODEL_CAP * 2) };
      }
      case "get_doc": {
        const id = resolveId("doc", args.id);
        if (scope === "tasks") {
          const linked = await ensureLinked(ctx);
          if (!linked.docIds.has(id)) return { ok: false, summary: `⚠️ 该文档未被任务关联`, result: "这篇文档没有被任何任务关联，当前「任务」栏目下不可读；只能读取任务关联过的文档。" };
        }
        const res = await rpc("doc/get", { id });
        const text = `文档《${res.doc?.title}》(id:${r_id(res)})\n${res.content ?? ""}`;
        return { ok: true, summary: `📖 读文档《${res.doc?.title}》`, result: text.slice(0, 4000) };
      }
      case "read_asset": {
        const id = resolveId("asset", args.id);
        if (scope === "tasks") {
          const linked = await ensureLinked(ctx);
          if (!linked.assetIds.has(id)) return { ok: false, summary: `⚠️ 该文件未被任务关联`, result: "这份资料没有被任何任务关联，当前「任务」栏目下不可读；只能读取任务关联过的资料。" };
        }
        const res = await rpc("asset/readText", { id });
        if (res.kind === "text") {
          return { ok: true, summary: `📖 读资料《${res.name}》`, result: `资料《${res.name}》内容：\n${res.content}${res.truncated ? "…（截断）" : ""}`.slice(0, 4000) };
        }
        return { ok: false, summary: `⚠️ 《${res.name}》无法提取正文`, result: `无法提取该文件正文：${res.reason}` };
      }
      case "create_task": {
        const res = await rpc("ai/createTask", {
          workspaceId: wsId, title: String(args.title ?? ""), column: args.column ?? null,
          description: String(args.description ?? ""), priority: args.priority ?? undefined,
          startDate: args.startDate ?? null, dueDate: args.dueDate ?? null, assignee: String(args.assignee ?? ""),
        });
        return { ok: true, summary: `✅ 已建任务《${args.title}》→ 列「${res.column}」`, result: `任务已创建，id:${res.taskId}，列「${res.column}」`, changed: true };
      }
      case "create_doc": {
        const res = await rpc("ai/createDoc", {
          workspaceId: wsId, title: String(args.title ?? ""), content: String(args.content ?? ""),
          folderPath: args.folderPath ?? "",
        });
        const extra = (res.createdFolders ?? []).length ? `，新建文件夹：${res.createdFolders.join("/")}` : "";
        return { ok: true, summary: `✅ 已建文档《${args.title}》${extra}`, result: `文档已创建，id:${res.docId}${extra}`, changed: true };
      }
      case "link": {
        await rpc("ai/addLink", { taskId: String(args.taskId ?? ""), docId: args.docId ? String(args.docId) : undefined, assetId: args.assetId ? String(args.assetId) : undefined });
        return { ok: true, summary: `✅ 已建关联`, result: "关联已建立", changed: true };
      }
      default:
        return { ok: false, summary: `⚠️ 未知工具 ${tool}`, result: `未知工具：${tool}，可用工具见系统提示词` };
    }
  } catch (e) {
    return { ok: false, summary: `⚠️ ${tool} 执行失败`, result: `工具执行失败：${String(e?.message ?? e)}` };
  }
}

function r_id(res) { return res?.doc?.id ?? ""; }

// resolveId：模型偶尔把名称当 id 传——不是 ULID 形态时按名称精确/唯一包含匹配兜底。
function resolveId(kind, raw) {
  const id = String(raw ?? "");
  if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) return id;
  const name = id.trim();
  const pool = kind === "task"
    ? app.tasks.map((x) => ({ id: x.id, name: x.title }))
    : kind === "doc"
      ? app.docTree.filter((d) => !d.isFolder).map((d) => ({ id: d.id, name: d.title }))
      : app.assetFiles.map((a) => ({ id: a.id, name: a.name }));
  const exact = pool.find((x) => x.name === name);
  if (exact) return exact.id;
  const contains = pool.filter((x) => x.name.includes(name) || name.includes(x.name));
  if (contains.length === 1) return contains[0].id;
  return id; // 解析不了原样传给后端，让错误消息说话
}

// ---------- 写入操作的人类可读描述（确认卡片用） ----------

export function describeWrite(tool, args) {
  if (tool === "create_task") return `创建任务《${args.title ?? ""}》${args.column ? ` → 列「${args.column}」` : ""}${args.dueDate ? `，截止 ${args.dueDate}` : ""}${args.assignee ? `，负责人 ${args.assignee}` : ""}`;
  if (tool === "create_doc") return `创建文档《${args.title ?? ""}》${args.folderPath ? ` → 「${args.folderPath}」（不存在会自动新建文件夹）` : " → 根目录"}`;
  if (tool === "link") return `任务关联${args.docId ? "文档" : "文件"}`;
  return tool;
}
