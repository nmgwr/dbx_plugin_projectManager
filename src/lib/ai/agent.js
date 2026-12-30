// Agent 引擎工具与提示词（动作协议解析在 ./protocol.js 纯模块中）。
import { rpc } from "../bridge.js";
import { app, updateDocDraft } from "../store.svelte.js";
import { parseAction } from "./protocol.js";

export { parseAction };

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

// ---------- 工具集与门禁 ----------

const READ_TOOLS = [
  "get_current_time", "search", "list_tasks", "get_task", "list_docs", "get_doc",
  "list_assets", "read_asset", "list_labels",
];

const WRITE_TOOLS = [
  "create_task", "update_task", "move_task", "delete_task",
  "add_subtask", "toggle_subtask", "delete_subtask", "add_comment", "delete_comment",
  "set_task_labels", "delete_label",
  "create_column", "update_column", "delete_column",
  "create_doc", "update_doc", "create_folder", "rename_doc", "move_doc", "delete_doc",
  "create_asset_folder", "create_asset_text", "rename_asset", "move_asset", "delete_asset",
  "link", "unlink",
];

// 破坏性删除（含连带删子树/列内任务/所有任务标签关联）：即使在「完全自动」模式也必须弹确认卡让用户点头。
const DESTRUCTIVE_TOOLS = [
  "delete_task", "delete_subtask", "delete_comment", "delete_label",
  "delete_column", "delete_doc", "delete_asset",
];

const ALL_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS];

export function isWriteTool(tool) { return WRITE_TOOLS.includes(tool); }
export function isDestructiveTool(tool) { return DESTRUCTIVE_TOOLS.includes(tool); }
export function needsWriteConfirm(tool, autonomy) {
  return isWriteTool(tool) && (autonomy === "confirm" || DESTRUCTIVE_TOOLS.includes(tool));
}

export function scopeOfTab(tab) {
  if (tab === "board") return "tasks";
  if (tab === "docs") return "docs";
  if (tab === "assets") return "assets";
  return "all";
}

// 全栏目工具全量开放（取消栏目硬墙：写月报/跨栏整理经常要同时读任务与文档，硬墙会逼模型写占位符或拒绝）。
// 当前页签只作为「优先关注范围 + 自动上下文带入」提示给模型，不做工具调用拦截。
export function toolsOfScope() { return ALL_TOOLS; }

const TOOL_DESCS = {
  get_current_time: "- get_current_time {} —— 获取本机当前日期、时间、星期和时区（计算相对日期用）",
  search: "- search {keywords: string[]} —— 全文检索整个工作空间（任务/文档/资料，含正文片段）",
  list_tasks: "- list_tasks {column?, keyword?} —— 列出任务清单（含 id/标题/所属列/优先级/起止日期/负责人/标签/子任务进度/描述摘要），可按列名或关键词过滤",
  get_task: "- get_task {id} —— 读任务详情（id 可传任务 id 或标题；含描述、子任务 id 与勾选状态、评论 id 与内容、标签、关联文档/资料）",
  list_docs: "- list_docs {} —— 列出文档与文件夹树（含 id、完整路径、是文件夹还是文档），用于确认目标路径/文件夹 id",
  get_doc: "- get_doc {id, offset?} —— 读取文档正文（分页：每次约 7000 字，末尾提示下一页 offset，未读完用 offset 继续读完；id 可传 id、准确标题或路径如「2027年/月报」）",
  list_assets: "- list_assets {} —— 列出资料库文件夹与文件（含 id、名称、所在文件夹、大小）",
  read_asset: "- read_asset {id, offset?} —— 读取资料文件正文（txt/md/docx/xlsx/pdf 等可提取格式；分页每次约 7000 字，id 可传 id 或文件名）",
  list_labels: "- list_labels {} —— 列出工作空间全部标签（id、名称、颜色）",

  create_task: "- create_task {title, column?, description?, priority?, startDate?, dueDate?, assignee?} —— 创建任务（写）；column 传列名，priority 取 none/low/medium/high/urgent，日期 YYYY-MM-DD",
  update_task: "- update_task {id, title?, description?, appendDescription?, priority?, startDate?, dueDate?, assignee?} —— 修改任务字段（写，只改传入字段其余保留；description 默认覆盖，appendDescription:true 时追加到原描述末尾；日期传 null 或空串清除；id 可传任务 id 或标题）",
  move_task: "- move_task {id, column, beforeId?} —— 把任务移动到其他看板列（如「已完成」列）（写，id 可传任务标题，column 传列名或列 id）",
  delete_task: "- delete_task {id} —— 删除任务（危险删除，任何模式都会请用户确认；id 可传任务 id 或标题）",
  add_subtask: "- add_subtask {taskId, title} —— 给任务新增子任务（写，taskId 可传任务标题）",
  toggle_subtask: "- toggle_subtask {taskId, subtask, done?} —— 勾选/取消任务下的某个子任务（写，taskId 任务 id/标题，subtask 子任务 id 或标题，done 默认 true）",
  delete_subtask: "- delete_subtask {taskId?, id} —— 删除子任务（危险删除，需用户确认；id 可传子任务 id 或标题，标题匹配时建议带 taskId 消歧）",
  add_comment: "- add_comment {taskId, content} —— 给任务添加 Markdown 评论（写，taskId 可传任务标题）",
  delete_comment: "- delete_comment {id, taskId?} —— 删除任务下的一条评论（危险删除，需用户确认；先用 get_task 拿评论 id，也可传评论内容片段配合 taskId）",
  set_task_labels: "- set_task_labels {taskId, labels: string[], mode?} —— 给任务加标签（写，不存在的标签自动创建；mode 默认 add 保留已有标签，replace 表示替换为该清单）",
  delete_label: "- delete_label {id} —— 删除工作空间标签（危险删除，需用户确认，会从所有任务上移除该标签；id 可传标签名称）",
  create_column: "- create_column {name} —— 新建看板列（写）",
  update_column: "- update_column {id, name, wipLimit?} —— 重命名看板列（写，id 可传当前列名或列 id，name 传新列名）",
  delete_column: "- delete_column {id} —— 删除看板列并连同列内全部任务（危险删除，需用户确认；id 可传列名）",
  create_doc: "- create_doc {title, content, folderPath?} —— 新建 Markdown 文档（写）。仅用户明确要新建且未指定已有目标时用；folderPath 如「报告」或「2027年/2027-02」（不存在会自动建）。长文时 content 只放首段（600–900 字），后续段用 update_doc append",
  update_doc: "- update_doc {id, mode?, content} —— 更新已有文档正文（写）。mode 取 append（追加，默认）或 replace（覆盖）；id 可传 id、标题或路径；长文必须分段（每段 600–900 字，首段 replace 后续 append）",
  create_folder: "- create_folder {title, parentPath?} —— 在文档树新建文件夹（写）；title 也可直接传带斜杠的完整路径如「2027年/2027-02」（中间层级不存在会自动创建）",
  rename_doc: "- rename_doc {id, title} —— 重命名文档或文件夹（写，id 可传 id/原名称/路径，title 传新的纯名称不带斜杠）",
  move_doc: "- move_doc {id, folderPath?} —— 移动文档或文件夹到目标文件夹（写；folderPath 传目标文件夹路径/id，传空串 \"\" 表示移到根目录；目标路径不存在会自动建文件夹）",
  delete_doc: "- delete_doc {id} —— 删除文档或文件夹（危险删除，需用户确认！会连同子文件夹/子文档一起删，磁盘正文文件永久删除不可恢复；id 可传 id/名称/路径）",
  create_asset_folder: "- create_asset_folder {name, parentId?} —— 在资料库新建文件夹（写，parentId 可传上级文件夹 id 或名称）",
  create_asset_text: "- create_asset_text {name, content, folderId?} —— 在资料库新建一个文本/Markdown 文件（写，如导出 .md 笔记文件；name 不以 .txt/.md 结尾时自动补 .md；folderId 可传资料文件夹名称或 id）",
  rename_asset: "- rename_asset {id, name, kind?} —— 重命名资料文件或资料文件夹（写，id 可传 id 或当前名称，name 传新名称含扩展名）",
  move_asset: "- move_asset {id, folderId?, kind?} —— 移动资料文件/文件夹到其他资料文件夹（写，folderId 传目标文件夹 id 或名称，传空串/null 移到根目录）",
  delete_asset: "- delete_asset {id, kind?} —— 删除资料文件或资料文件夹（危险删除，需用户确认；id 可传 id 或名称）",
  link: "- link {taskId, docId?, assetId?} —— 建立任务与文档或资料文件的关联（写；参数均可传 id 或名称，docId/assetId 二选一）",
  unlink: "- unlink {taskId, docId?, assetId?} —— 解除任务与某篇文档/某份资料的关联（写，只解除关联不删本体；参数支持名称）",
};

const SCOPE_RULES = {
  all: "- 当前在「概览」栏目：可自由读写工作空间内的任务、看板列、标签、文档与文件夹、资料与文件夹及关联。",
  tasks: "- 当前在「任务」栏目：优先处理任务与看板事项；用户问题涉及文档或资料时同样可直接读写全部文档/资料工具，不受栏目限制。",
  docs: "- 当前在「文档」栏目：优先处理文档与文件夹；但写月报/总结需要任务数据、或用户要求管理任务/资料时，必须直接调用 list_tasks/get_task 等全部工具，严禁以「不在文档范围」为由拒绝或写空模板。",
  assets: "- 当前在「资料」栏目：优先处理资料文件与文件夹；需要任务或文档内容时同样可直接读取，不受栏目限制。",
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
    "这是用户本机的真实系统时间。今天、昨天、本周等相对日期必须以此计算，不得从文档内容猜测当前日期；需要重新确认时调用 get_current_time。",
    "",
    "【输出协议】每一轮你只输出一个 JSON 动作对象（不要 markdown 代码围栏，不要多余文字）：",
    '1) 调用工具：{"action":"tool","tool":"工具名","args":{...},"note":"给用户的一句话说明（中文）"}',
    '2) 最终回答：{"action":"final","text":"Markdown 格式的完整回答"}',
    "每轮只输出一个 JSON（要连续做多个动作就分多轮调工具，系统会自动连续执行）；信息足够再给 final。",
    "",
    "【可用工具】",
    ...toolsOfScope(scope).map((tool) => TOOL_DESCS[tool]),
    "",
    "【目标定位规则】",
    "- 工具里的 id 参数大多支持直接传名称（准确标题、文件夹路径或文件名），优先用 list_docs / list_tasks / list_assets 核对准确名称或 id 后再写。",
    "- 若工具返回「匹配到多个候选」，从候选列表里挑正确的那一项用它返回的 id 重新调用，不要放弃、不要自己编造 id。",
    "",
    "【写入与长文规则】",
    "- 用户要求把内容「整理到/写入/修改/追加到」某篇已有文档，或指定了目标文档名时：必须先 get_doc 读目标现状，再用 update_doc 写它，严禁用 create_doc 另建新文档。",
    "- 只有用户明确要求「新建/另写一篇/另存为」且未指定已有目标文档时才用 create_doc；新建前先 list_docs 确认目标位置没有同名文档。",
    "- 写周报/月报/总结/汇报等正式内容前，必须先主动调用 list_tasks、get_task、search、list_docs、get_doc 等工具查清工作空间里的真实记录再动笔；严禁用 xxx、待补充、TODO 等占位符糊弄交差，个别确实查不到的细节写「（暂无记录）」并在 final 说明，不要把整篇写成空模板（用户明确只要模板时除外）。",
    "- 用户说「仿照/参考」某篇已有文档时：先 get_doc 读那篇借鉴结构与格式，再去查真实任务/文档数据填具体内容，保证可直接使用。",
    "- 单次回复长度有限（约 2048 tokens，过长会被截断）：新建长文档时 create_doc 的 content 只放首段，写长文或长段落一律分多次 update_doc（每次 600–900 字，首段 replace、后续 append）。",
    "- 用户要求批量变更（如「把这几个都移走/删掉/标完成」）时，连续调用对应工具逐个做完所有项再输出 final，不要只做一两个就提前交卷。",
    "- 删除类工具（delete_*）属于不可逆操作，一定先核对要删的确切对象；只有用户明确要求删除时才调用，并在 note 里写清要删什么、会不会连带删除子项。",
    "- 全部写入完成后必须再输出一次 {\"action\":\"final\",\"text\":\"简明总结你做了哪些操作、结果如何\"}，不要在工具还没执行完时提前 final，也不要在 final 里再写 JSON 工具指令。",
    "",
    "【规则】",
    SCOPE_RULES[scope] ?? SCOPE_RULES.all,
    "- 工具返回之外的信息不要编造；找不到就明说并指出可能位置。",
    "- 日期格式 YYYY-MM-DD；priority 取值 none/low/medium/high/urgent。",
    "- 写工具的 note 写清楚你要做什么，方便用户看懂过程。",
  ];
  if (contextText) {
    lines.push("", "【当前打开的内容】用户正在查看以下内容，与此相关的问题优先基于它回答：", contextText);
  }
  if (customPrompt) {
    lines.push("", "【自定义指令】用户为本会话选择了一条预设指令，整个会话都要遵循其中的要求：", customPrompt);
  }
  return lines.join("\n");
}

// ---------- 历史组装（generateText 无状态，每轮重发；预算内保留近期全文） ----------

const HISTORY_CAP = 88000; // 宿主 prompt 上限 100000 字符，留出系统提示与余量

export function buildPrompt(system, history) {
  // 最近 8 条工具结果保留全文（跨页读长文档、边读边写时前几页正文仍在上下文里）；
  // 更早的压到 1200 字符。首条用户需求始终钉在最前，防止长任务轮次多了把原始目标裁掉。
  let toolSeen = 0;
  let acc = "";
  const rest = history.slice(1);
  const firstUser = history[0]?.role === "user" ? `\n用户（最初需求）：${history[0].content}` : "";
  for (let i = rest.length - 1; i >= 0; i--) {
    const m = rest[i];
    let line = "";
    if (m.role === "user") line = `\n用户：${m.content}`;
    else if (m.role === "assistant") line = `\n你：${m.content}`;
    else if (m.role === "tool") {
      toolSeen++;
      const raw = String(m.content ?? "");
      const content = toolSeen <= 8 ? raw : raw.slice(0, 1200) + (raw.length > 1200 ? "…（早期工具结果已压缩）" : "");
      line = `\n工具 ${m.tool} 返回：${content}`;
    }
    if (!line) continue;
    if (acc.length + line.length + firstUser.length > HISTORY_CAP) {
      acc = "\n…（早期过程记录省略，以上最初需求与近期记录为准）" + acc;
      break;
    }
    acc = line + acc;
  }
  return system + "\n\n【对话与执行记录】" + firstUser + acc;
}

// ---------- 通用辅助与目标解析 ----------

function errResult(summary, result) {
  return { ok: false, summary, result };
}

function hasPlaceholderSpam(text) {
  const m = String(text || "").match(/xxx+|待补充|待填写|TODO[:：\s]/gi);
  return (m ? m.length : 0) >= 5;
}

function placeholderBlocked(tool) {
  return {
    ok: false,
    summary: "⚠️ 已拦截纯占位符草稿，要求先查真实数据",
    result: `本次 ${tool} 未执行：正文里出现了大量 xxx/待补充 等占位符。请先调用 list_tasks、search、list_docs、get_doc、get_task 等工具读取工作空间里的真实工作记录，把查到的具体事项整理成可直接使用的正式内容后再写入（长文每次 600–900 字分段）；个别确实查不到的细节写「（暂无记录）」，不要整篇用占位符。只有用户明确要空白模板时才允许占位符。`,
  };
}

function isUlid(s) {
  return /^[0-9A-HJKMNP-TV-Z]{26}$/.test(String(s || ""));
}

// 写后静默刷新（不碰 app.boardLoading，避免骨架屏闪烁；工作空间已切走时丢弃防止串数据）
export async function refreshStoreQuietly(wsId) {
  try {
    const [{ columns }, { tasks }, { docs }, { folders, files }] = await Promise.all([
      rpc("column/list", { workspaceId: wsId }),
      rpc("task/list", { workspaceId: wsId }),
      rpc("doc/tree", { workspaceId: wsId }),
      rpc("asset/tree", { workspaceId: wsId }),
    ]);
    if (app.activeId !== wsId) return;
    app.columns = (columns ?? []).slice().sort((a, b) => a.sort - b.sort);
    app.tasks = tasks ?? [];
    app.docTree = docs ?? [];
    app.assetFolders = folders ?? [];
    app.assetFiles = (files ?? []).map((a) => ({ ...a, createdAt: a.createdAt ?? a.updatedAt }));
  } catch {
    // 刷新失败不打断工具返回
  }
}

async function ensureDocTree(wsId) {
  try {
    const tr = await rpc("doc/tree", { workspaceId: wsId });
    if (Array.isArray(tr?.docs)) app.docTree = tr.docs;
  } catch {}
  return app.docTree || [];
}

async function ensureTaskData(wsId) {
  try {
    const [{ columns }, { tasks }] = await Promise.all([
      rpc("column/list", { workspaceId: wsId }),
      rpc("task/list", { workspaceId: wsId }),
    ]);
    if (Array.isArray(columns)) app.columns = columns.slice().sort((a, b) => a.sort - b.sort);
    if (Array.isArray(tasks)) app.tasks = tasks;
  } catch {}
  return { columns: app.columns || [], tasks: app.tasks || [] };
}

function docFullPath(node, pool) {
  const parts = [node.title];
  let cur = node;
  const seen = new Set([node.id]);
  for (let hop = 0; hop < 12 && cur?.parentId; hop++) {
    if (seen.has(cur.parentId)) break;
    seen.add(cur.parentId);
    const p = pool.find((d) => d.id === cur.parentId);
    if (!p) break;
    parts.unshift(p.title);
    cur = p;
  }
  return parts.join("/");
}

function candidateError(rawStr, items, label, describeItem) {
  const list = items.slice(0, 8).map((it) => describeItem(it)).join("；");
  const more = items.length > 8 ? ` 等共 ${items.length} 个` : "";
  return { error: `「${rawStr}」匹配到 ${items.length} 个${label}${more}：${list}。请从中选正确的一项，用它的 id 再次调用（或传完整路径/更准确名称）。` };
}

function pickUniqueMatch(pool, rawStr, nameKey) {
  const exact = pool.filter((x) => String(x[nameKey] ?? "") === rawStr);
  if (exact.length === 1) return { one: exact[0] };
  if (exact.length > 1) return { multi: exact };
  const contains = rawStr.length >= 1 ? pool.filter((x) => {
    const n = String(x[nameKey] ?? "");
    return n.includes(rawStr) || (rawStr.length >= 2 && rawStr.includes(n));
  }) : [];
  if (contains.length === 1) return { one: contains[0] };
  if (contains.length > 1) return { multi: contains };
  return {};
}

// 解析文档或文件夹：支持 ULID id、完整路径（父/子/名）、标题精确或唯一包含
async function resolveDocNode(wsId, raw, mode = "any") {
  const pool = await ensureDocTree(wsId);
  const filtered = pool.filter((d) => mode === "folder" ? !!d.isFolder : mode === "file" ? !d.isFolder : true);
  const rawStr = String(raw ?? "").trim();
  if (!rawStr) return { error: `请提供目标${mode === "folder" ? "文件夹" : mode === "file" ? "文档" : "文档或文件夹"}的 id、名称或路径。` };
  const byId = filtered.find((d) => d.id === rawStr);
  if (byId) return { node: byId };

  let searchStr = rawStr;
  if (rawStr.includes("/")) {
    const segs = rawStr.split("/").map((s) => s.trim()).filter(Boolean);
    let curParent = null;
    let walked = true;
    for (let i = 0; i < segs.length; i++) {
      const isLast = i === segs.length - 1;
      const matches = pool.filter((d) => {
        const pOk = (d.parentId ?? null) === (curParent ?? null);
        if (!pOk || d.title !== segs[i]) return false;
        return isLast ? (mode === "folder" ? !!d.isFolder : mode === "file" ? !d.isFolder : true) : !!d.isFolder;
      });
      if (!isLast) {
        if (matches.length !== 1) { walked = false; break; }
        curParent = matches[0].id;
      } else if (matches.length === 1) {
        return { node: matches[0] };
      } else if (matches.length > 1) {
        return candidateError(rawStr, matches, "同名项", (n) => `《${docFullPath(n, pool)}》 id=${n.id}`);
      }
    }
    if (!walked || segs.length) searchStr = segs[segs.length - 1] || rawStr;
  }

  const m = pickUniqueMatch(filtered, searchStr, "title");
  if (m.one) return { node: m.one };
  if (m.multi) return candidateError(searchStr, m.multi, mode === "folder" ? "文件夹" : "文档", (n) => `《${docFullPath(n, pool)}》 id=${n.id}`);
  if (isUlid(rawStr) && mode === "any") return { node: { id: rawStr, title: rawStr } };
  const label = mode === "folder" ? "文件夹" : mode === "file" ? "文档" : "文档或文件夹";
  return { error: `未找到名为「${searchStr}」的${label}。可先调用 list_docs 查看文档树确认准确名称/id/路径；若确实需要新建，先向用户确认目标位置再用 create_doc/create_folder。` };
}

async function resolveDocTarget(wsId, raw) {
  const r = await resolveDocNode(wsId, raw, "file");
  if (r.error) return { error: r.error };
  return { id: r.node.id, title: r.node.title };
}

// 解析文档文件夹路径 → 文件夹 id（不存在时按 create 决定创建还是报错）
async function ensureFolderPath(wsId, folderPath, create = false) {
  const raw = String(folderPath ?? "").trim();
  if (!raw || raw === "/") return { id: null, path: "" };
  await ensureDocTree(wsId);
  const parts = raw.split("/").map((s) => s.trim()).filter(Boolean);
  if (parts.length > 8) return { error: "文件夹路径层级过深（最多 8 层）。" };
  let parentId = null;
  const createdFolders = [];
  const walkedTitles = [];
  for (const name of parts) {
    walkedTitles.push(name);
    let found = (app.docTree || []).find((d) => d.isFolder && d.title === name && (d.parentId ?? null) === (parentId ?? null));
    if (!found) {
      const sameNameElsewhere = (app.docTree || []).filter((d) => d.isFolder && d.title === name);
      if (!create) {
        return { error: `找不到文件夹路径「${walkedTitles.join("/")}」${sameNameElsewhere.length ? "（同名文件夹在其他层级下，请确认完整路径）" : "（不存在）"}。可先用 create_folder 创建，或核对路径。` };
      }
      const res = await rpc("doc/create", { workspaceId: wsId, parentId, title: name, isFolder: true });
      if (res?.doc) {
        found = res.doc;
        (app.docTree || (app.docTree = [])).push(found);
        createdFolders.push(name);
      } else {
        return { error: `创建文件夹「${name}」失败（未返回节点）。` };
      }
    }
    parentId = found.id;
  }
  return { id: parentId, path: parts.join("/"), createdFolders };
}

async function resolveTaskNode(wsId, raw) {
  const { columns, tasks } = await ensureTaskData(wsId);
  const rawStr = String(raw ?? "").trim();
  if (!rawStr) return { error: "请提供任务 id 或标题。" };
  const colName = (id) => columns.find((c) => c.id === id)?.name ?? id;
  const desc = (t) => `《${t.title}》 id=${t.id}（列：${colName(t.columnId)}）`;
  const byId = tasks.find((t) => t.id === rawStr);
  if (byId) return { task: byId };
  const m = pickUniqueMatch(tasks, rawStr, "title");
  if (m.one) return { task: m.one };
  if (m.multi) return candidateError(rawStr, m.multi, "任务", desc);
  return { error: `未找到标题为「${rawStr}」的任务。可先调用 list_tasks 核对准确标题/id。` };
}

async function resolveColumnNode(wsId, raw) {
  const res = await rpc("column/list", { workspaceId: wsId });
  const cols = (res?.columns ?? []).slice().sort((a, b) => a.sort - b.sort);
  const rawStr = String(raw ?? "").trim();
  if (!rawStr) return { error: "请提供列名或列 id。" };
  const byId = cols.find((c) => c.id === rawStr);
  if (byId) return { col: byId };
  const m = pickUniqueMatch(cols, rawStr, "name");
  if (m.one) return { col: m.one };
  if (m.multi) return candidateError(rawStr, m.multi, "看板列", (c) => `「${c.name}」 id=${c.id}`);
  return { error: `未找到名为「${rawStr}」的看板列。现有列：${cols.map((c) => c.name).join("、")}。需要新列可先用 create_column。` };
}

async function resolveAssetNode(wsId, raw, kindHint = "") {
  const res = await rpc("asset/tree", { workspaceId: wsId });
  const folders = (res?.folders ?? []).map((f) => ({ ...f, kind: "folder" }));
  const files = (res?.files ?? []).map((f) => ({ ...f, kind: "file" }));
  const pool = kindHint === "folder" ? folders : kindHint === "file" ? files : [...folders, ...files];
  const rawStr = String(raw ?? "").trim();
  if (!rawStr) return { error: "请提供资料文件/文件夹的 id 或名称。" };
  const desc = (n) => `${n.kind === "folder" ? "文件夹" : "文件"}「${n.name}」 id=${n.id}`;
  const byId = pool.find((n) => n.id === rawStr);
  if (byId) return { node: byId };
  const m = pickUniqueMatch(pool, rawStr, "name");
  if (m.one) return { node: m.one };
  if (m.multi) return candidateError(rawStr, m.multi, "资料项", desc);
  return { error: `未找到名为「${rawStr}」的资料${kindHint === "folder" ? "文件夹" : kindHint === "file" ? "文件" : "文件或文件夹"}。可先调用 list_assets 查看。` };
}

async function resolveSubtaskNode(taskId, raw) {
  const detail = await rpc("task/detail", { id: taskId });
  const subs = detail?.subtasks ?? [];
  const rawStr = String(raw ?? "").trim();
  if (!rawStr) return { error: "请提供子任务 id 或标题。" };
  const byId = subs.find((s) => s.id === rawStr);
  if (byId) return { sub: byId };
  const m = pickUniqueMatch(subs, rawStr, "title");
  if (m.one) return { sub: m.one };
  if (m.multi) return candidateError(rawStr, m.multi, "子任务", (s) => `${s.done ? "☑" : "☐"}「${s.title}」 id=${s.id}`);
  return { error: `该任务下未找到子任务「${rawStr}」。现有子任务：${subs.map((s) => s.title).join("、") || "无"}。` };
}

function descendantDocIds(rootId, pool) {
  const ids = new Set([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const d of pool) {
      if (d.parentId && ids.has(d.parentId) && !ids.has(d.id)) {
        ids.add(d.id);
        grew = true;
      }
    }
  }
  return ids;
}

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function cleanDateArg(args, key, fallback) {
  if (!Object.prototype.hasOwnProperty.call(args, key)) return fallback;
  const v = args[key];
  if (v === null || v === undefined || String(v).trim() === "" || String(v).trim().toLowerCase() === "null") return null;
  return String(v).trim();
}

const VALID_PRIORITIES = ["none", "low", "medium", "high", "urgent"];

function formatTaskLine(t, colName) {
  const labels = (t.labels ?? []).map((l) => l.name).filter(Boolean).join("/");
  const sub = t.subtaskTotal > 0 ? `子任务:${t.subtaskDone}/${t.subtaskTotal}` : "";
  const desc = String(t.descriptionMd ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const parts = [
    `[${t.id}] ${t.title}`,
    `列:${colName(t.columnId)}`,
    t.priority && t.priority !== "none" ? `优先级:${t.priority}` : "",
    t.startDate ? `开始:${t.startDate}` : "",
    t.dueDate ? `截止:${t.dueDate}` : "",
    t.assignee ? `负责人:${t.assignee}` : "",
    labels ? `标签:${labels}` : "",
    sub,
    desc ? `摘要:${desc}` : "",
  ].filter(Boolean);
  return parts.join(" | ");
}

// ---------- 工具执行入口 ----------

export async function execTool(tool, args = {}, ctx = {}) {
  const wsId = ctx.workspaceId;
  const scope = ctx.scope ?? "all";
  if (!toolsOfScope(scope).includes(tool)) {
    return errResult(`⚠️ 未知工具 ${tool}`, `未知工具：${tool}，请查看系统提示词中的可用工具列表。`);
  }
  try {
    const r = await runTool(tool, args || {}, ctx, wsId);
    if (r && r.changed) await refreshStoreQuietly(wsId);
    return r;
  } catch (e) {
    return errResult(`⚠️ ${tool} 执行失败`, `工具 ${tool} 执行失败：${String(e?.message ?? e)}。请检查参数（可用 id 或准确名称）或换其他工具完成，不要重复同样错误超过 2 次。`);
  }
}

async function runTool(tool, args, ctx, wsId) {
  switch (tool) {
    // ===== 读工具 =====
    case "get_current_time": {
      const now = getCurrentTimeInfo();
      const result = [
        `当前系统日期：${now.date}（${now.weekday}）`,
        `当前系统时间：${now.time}`,
        `时区：${now.timeZone}（${now.utcOffset}）`,
        `Unix 时间戳（秒）：${now.unix}`,
        "计算今天、昨天、本周等相对日期时，以当前系统日期为准。",
      ].join("\n");
      return { ok: true, summary: `🕒 获取系统时间 ${now.date} ${now.time}`, result };
    }
    case "search": {
      const keywords = Array.isArray(args.keywords) ? args.keywords.map(String) : [String(args.keywords ?? args.keyword ?? "")];
      const kws = keywords.filter(Boolean);
      const res = await rpc("ai/search", { workspaceId: wsId, keywords: kws, scope: "all" });
      const hits = res.hits ?? [];
      const text = hits.map((h) => `○ [${h.id ?? ""}] ${h.kind}《${h.title}》${h.source === "content" ? "（内容片段）" : "（名称命中）"}：${h.snippet}`).join("\n") || "（无命中）";
      return { ok: true, summary: `🔍 检索 ${kws.join("、")} → ${hits.length} 处命中`, result: text.slice(0, 6000) };
    }
    case "list_tasks": {
      const { columns, tasks } = await ensureTaskData(wsId);
      const colMap = new Map(columns.map((c) => [c.id, c.name]));
      const colName = (id) => colMap.get(id) ?? id;
      let list = tasks;
      if (args.column) {
        const cr = await resolveColumnNode(wsId, args.column);
        if (cr.col) list = list.filter((t) => t.columnId === cr.col.id);
        else list = list.filter((t) => String(colName(t.columnId)).includes(String(args.column)));
      }
      if (args.keyword) {
        const kw = String(args.keyword).trim().toLowerCase();
        if (kw) list = list.filter((t) => t.title.toLowerCase().includes(kw) || String(t.descriptionMd ?? "").toLowerCase().includes(kw) || (t.labels ?? []).some((l) => l.name.toLowerCase().includes(kw)));
      }
      list = [...list].sort((a, b) => {
        const ca = colName(a.columnId), cb = colName(b.columnId);
        return ca === cb ? (a.sort - b.sort) : columns.findIndex((c) => c.id === a.columnId) - columns.findIndex((c) => c.id === b.columnId);
      });
      const header = `工作空间共 ${tasks.length} 个任务，本次返回 ${list.length} 个（列顺序：${columns.map((c) => c.name).join(" → ")}）：`;
      const body = list.map((t) => formatTaskLine(t, colName)).join("\n") || "（筛选条件下无任务）";
      return { ok: true, summary: `📋 读取任务清单（${list.length}/${tasks.length} 个任务）`, result: (header + "\n" + body).slice(0, 16000) };
    }
    case "get_task": {
      const tr = await resolveTaskNode(wsId, args.id ?? args.title ?? args.taskId);
      if (tr.error) return errResult("⚠️ 未找到任务", tr.error);
      const res = await rpc("task/detail", { id: tr.task.id });
      const t = res.task ?? {};
      const col = (app.columns || []).find((c) => c.id === t.columnId);
      const labelIds = new Set(res.taskLabelIds ?? []);
      const labels = (res.labels ?? []).filter((l) => labelIds.has(l.id));
      const subs = (res.subtasks ?? []).map((s) => `[id:${s.id}] ${s.done ? "☑" : "☐"} ${s.title}`).join("\n") || "无";
      const comments = (res.comments ?? []).map((c) => `[id:${c.id}] ${c.contentMd}`).join("\n") || "无";
      const linkedDocs = (res.linkedDocs ?? []).map((d) => `《${d.title}》(id:${d.id})`).join("、") || "无";
      const linkedAssets = (res.linkedAssets ?? []).map((a) => `《${a.title}》(id:${a.id})`).join("、") || "无";
      const head = [
        `任务《${t.title}》(id:${t.id}) 所属列:「${col?.name ?? t.columnId}」(id:${t.columnId})`,
        `优先级：${t.priority || "none"}；开始：${t.startDate || "无"}；截止：${t.dueDate || "无"}；负责人：${t.assignee || "无"}；标签：${labels.map((l) => l.name).join("、") || "无"}`,
        `描述：\n${t.descriptionMd || "（空）"}`,
      ].join("\n");
      const body = [
        head,
        `子任务（${(res.subtasks ?? []).length} 个）：\n${subs}`,
        `评论（${(res.comments ?? []).length} 条）：\n${comments}`,
        `关联文档：${linkedDocs}\n关联资料：${linkedAssets}`,
      ].join("\n\n");
      return { ok: true, summary: `📖 读任务《${t.title}》`, result: body.slice(0, 12000) };
    }
    case "list_docs": {
      const pool = await ensureDocTree(wsId);
      if (!pool.length) return { ok: true, summary: "📚 文档树为空", result: "当前工作空间还没有任何文档或文件夹。" };
      const childrenMap = new Map();
      for (const d of pool) {
        const k = d.parentId ?? "";
        if (!childrenMap.has(k)) childrenMap.set(k, []);
        childrenMap.get(k).push(d);
      }
      for (const arr of childrenMap.values()) arr.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
      const lines = [];
      const walk = (pid, depth) => {
        if (depth > 10) return;
        for (const d of childrenMap.get(pid ?? "") ?? []) {
          lines.push(`${"　".repeat(depth)}${d.isFolder ? "📁" : "📄"} [${d.id}] ${d.title}${d.isFolder ? "" : `（路径：${docFullPath(d, pool)}）`}`);
          if (d.isFolder) walk(d.id, depth + 1);
        }
      };
      walk(null, 0);
      // 兜底把 parent 不在树里的孤儿节点也列上
      const listed = lines.join("\n").split("\n").length;
      if (listed < pool.length) {
        for (const d of pool) if (!lines.join("\n").includes(d.id)) lines.push(`📄 [${d.id}] ${d.title}`);
      }
      const folders = pool.filter((d) => d.isFolder).length;
      const files = pool.length - folders;
      const text = `共 ${folders} 个文件夹、${files} 篇文档（缩进表示层级，[方括号内] 为 id）：\n` + lines.join("\n");
      return { ok: true, summary: `📚 读取文档树（${folders} 文件夹 / ${files} 文档）`, result: text.slice(0, 14000) };
    }
    case "get_doc": {
      const target = await resolveDocTarget(wsId, args.id ?? args.docId ?? args.title);
      if (target.error) return errResult("⚠️ 未找到目标文档", target.error);
      const id = target.id;
      const res = await rpc("doc/get", { id });
      const full = res.content ?? "";
      const chars = Array.from(full);
      const total = chars.length;
      const offset = Math.max(0, Math.min(total, Number.parseInt(args.offset, 10) || 0));
      const PAGE = 7000;
      const part = chars.slice(offset, offset + PAGE).join("");
      const nextOffset = Math.min(total, offset + PAGE);
      const title = res.doc?.title || target.title || id;
      const head = `文档《${title}》(id:${id}) 全文共 ${total} 字，本段为第 ${offset + 1}–${nextOffset} 字：`;
      const tail = nextOffset < total
        ? `\n\n（尚未读完，请继续调用 get_doc {id:"${id}", offset:${nextOffset}} 读取后续内容）`
        : "\n\n（本文档已全部读完）";
      return { ok: true, summary: `📖 读文档《${title}》(${offset + 1}–${nextOffset}/${total}字)`, result: head + "\n" + part + tail };
    }
    case "list_assets": {
      const res = await rpc("asset/tree", { workspaceId: wsId });
      const folders = res?.folders ?? [];
      const files = res?.files ?? [];
      const folderName = (id) => folders.find((f) => f.id === id)?.name ?? "根目录";
      const flines = folders.map((f) => `📁 [${f.id}] ${f.name}${f.parentId ? `（上级：${folderName(f.parentId)}）` : "（根目录下）"}`);
      const fileLines = files.slice(0, 300).map((a) => `📄 [${a.id}] ${a.name}（所在：${folderName(a.folderId)}，${Math.max(1, Math.round((a.size || 0) / 1024))}KB）`);
      const text = `资料文件夹 ${folders.length} 个、文件 ${files.length} 个：\n${[...flines, ...fileLines].join("\n") || "（暂无资料）"}`;
      return { ok: true, summary: `🗂 读取资料清单（${folders.length} 文件夹 / ${files.length} 文件）`, result: text.slice(0, 12000) };
    }
    case "read_asset": {
      const ar = await resolveAssetNode(wsId, args.id ?? args.assetId ?? args.name, "file");
      const id = ar.node ? ar.node.id : resolveAssetFallbackId(wsId, args.id);
      const res = await rpc("asset/readText", { id, maxBytes: 60000 });
      if (res.kind !== "text") {
        return errResult(`⚠️ 《${res.name ?? ar.node?.name ?? ""}》无法提取正文`, `无法提取该文件正文：${res.reason || "不支持的文件格式"}。图片/二进制文件可用文档或评论说明，或告知用户该格式暂不支持直接读文本。`);
      }
      const chars = Array.from(res.content ?? "");
      const total = chars.length;
      const offset = Math.max(0, Math.min(total, Number.parseInt(args.offset, 10) || 0));
      const PAGE = 7000;
      const part = chars.slice(offset, offset + PAGE).join("");
      const nextOffset = Math.min(total, offset + PAGE);
      const capNote = res.truncated ? "（注意：原文件超过 60KB，仅加载了前 60KB 内容）" : "";
      const tail = nextOffset < total
        ? `\n\n（尚未读完，请继续调用 read_asset {id:"${id}", offset:${nextOffset}} 读取下一页）`
        : "\n\n（已读到可提取正文末尾）";
      return {
        ok: true,
        summary: `📖 读资料《${res.name}》(${offset + 1}–${nextOffset}/${total}字)`,
        result: `资料《${res.name}》提取正文${capNote}，当前段为第 ${offset + 1}–${nextOffset} 字：\n${part}${tail}`,
      };
    }
    case "list_labels": {
      const res = await rpc("label/list", { workspaceId: wsId });
      const labels = res?.labels ?? [];
      return {
        ok: true,
        summary: `🏷 读取标签列表（${labels.length} 个）`,
        result: labels.length ? labels.map((l) => `[${l.id}] ${l.name}${l.color ? `（${l.color}）` : ""}`).join("\n") : "当前工作空间还没有标签，可用 set_task_labels 自动创建。",
      };
    }

    // ===== 任务与看板写工具 =====
    case "create_task": {
      const title = String(args.title ?? "").trim();
      if (!title) return errResult("⚠️ 任务标题为空", "create_task 需要非空 title。");
      const res = await rpc("ai/createTask", {
        workspaceId: wsId, title, column: args.column ? String(args.column) : null,
        description: String(args.description ?? args.descriptionMd ?? ""), priority: args.priority ?? undefined,
        startDate: args.startDate ?? null, dueDate: args.dueDate ?? null, assignee: String(args.assignee ?? ""),
      });
      return { ok: true, summary: `✅ 已建任务《${title}》→ 列「${res.column}」`, result: `任务已创建，id:${res.taskId}，列「${res.column}」。如需继续建子任务/打标签/关联文档，用返回的 id 调对应工具。`, changed: true, wrote: true };
    }
    case "update_task": {
      const tr = await resolveTaskNode(wsId, args.id ?? args.taskId ?? args.title);
      if (tr.error) return errResult("⚠️ 未找到任务", tr.error);
      const detail = await rpc("task/detail", { id: tr.task.id });
      const cur = detail?.task ?? tr.task;
      let desc = cur.descriptionMd ?? "";
      if (Object.prototype.hasOwnProperty.call(args, "description")) {
        const nextD = String(args.description ?? "");
        desc = args.appendDescription ? (desc ? desc + "\n\n" + nextD : nextD) : nextD;
      }
      const title = Object.prototype.hasOwnProperty.call(args, "title") && String(args.title ?? "").trim() ? String(args.title).trim() : cur.title;
      const priority = VALID_PRIORITIES.includes(args.priority) ? args.priority : (cur.priority || "none");
      const startDate = cleanDateArg(args, "startDate", cur.startDate ?? null);
      const dueDate = cleanDateArg(args, "dueDate", cur.dueDate ?? null);
      const assignee = Object.prototype.hasOwnProperty.call(args, "assignee") ? String(args.assignee ?? "") : (cur.assignee ?? "");
      await rpc("task/update", { id: cur.id, title, descriptionMd: desc, priority, startDate, dueDate, assignee });
      const movedCol = args.column ? await resolveColumnNode(wsId, args.column) : null;
      if (movedCol?.col && movedCol.col.id !== cur.columnId) {
        await rpc("task/move", { id: cur.id, columnId: movedCol.col.id, beforeId: null });
      }
      const parts = [];
      if (title !== cur.title) parts.push(`标题改为「${title}」`);
      if (priority !== cur.priority) parts.push(`优先级→${priority}`);
      if (startDate !== (cur.startDate ?? null)) parts.push(`开始→${startDate || "无"}`);
      if (dueDate !== (cur.dueDate ?? null)) parts.push(`截止→${dueDate || "无"}`);
      if (assignee !== (cur.assignee ?? "")) parts.push(`负责人→${assignee || "无"}`);
      if (desc !== (cur.descriptionMd ?? "")) parts.push("更新了描述");
      if (movedCol?.col && movedCol.col.id !== cur.columnId) parts.push(`移到列「${movedCol.col.name}」`);
      const text = parts.length ? parts.join("，") : "内容无变化（参数与当前值一致）";
      return { ok: true, summary: `📝 已更新任务《${title}》：${parts.join("、") || "字段已核对"}`, result: `任务《${title}》(id:${cur.id}) 更新完成：${text}。`, changed: true, wrote: true };
    }
    case "move_task": {
      const tr = await resolveTaskNode(wsId, args.id ?? args.taskId ?? args.title);
      if (tr.error) return errResult("⚠️ 未找到任务", tr.error);
      const cr = await resolveColumnNode(wsId, args.column ?? args.columnId ?? args.toColumn);
      if (cr.error) return errResult("⚠️ 未找到目标列", cr.error);
      await rpc("task/move", { id: tr.task.id, columnId: cr.col.id, beforeId: args.beforeId ? String(args.beforeId) : null });
      return { ok: true, summary: `↪ 任务《${tr.task.title}》→ 列「${cr.col.name}」`, result: `已将任务《${tr.task.title}》移动到列「${cr.col.name}」。`, changed: true, wrote: true };
    }
    case "delete_task": {
      const tr = await resolveTaskNode(wsId, args.id ?? args.taskId ?? args.title);
      if (tr.error) return errResult("⚠️ 未找到任务", tr.error);
      await rpc("task/delete", { id: tr.task.id });
      if (app.drawer?.task?.id === tr.task.id) app.drawer = null;
      return { ok: true, summary: `🗑 已删除任务《${tr.task.title}》`, result: `任务《${tr.task.title}》(id:${tr.task.id}) 已删除。`, changed: true, wrote: true };
    }
    case "add_subtask": {
      const tr = await resolveTaskNode(wsId, args.taskId ?? args.task ?? args.id);
      if (tr.error) return errResult("⚠️ 未找到任务", tr.error);
      const title = String(args.title ?? "").trim();
      if (!title) return errResult("⚠️ 子任务标题为空", "add_subtask 需要非空 title。");
      const res = await rpc("subtask/create", { taskId: tr.task.id, title });
      return { ok: true, summary: `➕ 子任务「${title}」→ 《${tr.task.title}》`, result: `子任务已创建（id:${res?.subtask?.id ?? ""}），挂在任务《${tr.task.title}》下。`, changed: true, wrote: true };
    }
    case "toggle_subtask": {
      const tr = await resolveTaskNode(wsId, args.taskId ?? args.task ?? args.parentId);
      if (tr.error) return errResult("⚠️ 未找到任务", tr.error);
      const sr = await resolveSubtaskNode(tr.task.id, args.subtask ?? args.subtaskId ?? args.id ?? args.title);
      if (sr.error) return errResult("⚠️ 未找到子任务", sr.error);
      const done = !(args.done === false || args.done === "false" || args.done === 0);
      await rpc("subtask/toggle", { id: sr.sub.id, done });
      return { ok: true, summary: `${done ? "☑" : "☐"} 子任务「${sr.sub.title}」${done ? "已完成" : "重开"}`, result: `已将任务《${tr.task.title}》下的子任务「${sr.sub.title}」设为 ${done ? "完成" : "未完成"}。`, changed: true, wrote: true };
    }
    case "delete_subtask": {
      const taskRaw = args.taskId ?? args.task;
      let sub = null;
      if (taskRaw) {
        const tr = await resolveTaskNode(wsId, taskRaw);
        if (tr.error) return errResult("⚠️ 未找到任务", tr.error);
        const sr = await resolveSubtaskNode(tr.task.id, args.id ?? args.subtaskId ?? args.title);
        if (sr.error) return errResult("⚠️ 未找到子任务", sr.error);
        sub = sr.sub;
      } else {
        const idStr = String(args.id ?? args.subtaskId ?? "").trim();
        if (isUlid(idStr)) sub = { id: idStr, title: args.title || idStr };
        else {
          // 全空间子任务逐个匹配代价大，要求带 taskId 消歧
          return errResult("⚠️ 请补充所属任务", "按名称删除子任务时请同时传 taskId（任务 id 或标题）与 id（子任务标题），或用 ULID 子任务 id 调用。可先用 list_tasks + get_task 查到子任务 id。");
        }
      }
      await rpc("subtask/delete", { id: sub.id });
      return { ok: true, summary: `🗑 已删子任务「${sub.title}」`, result: `子任务「${sub.title}」(id:${sub.id}) 已删除。`, changed: true, wrote: true };
    }
    case "add_comment": {
      const tr = await resolveTaskNode(wsId, args.taskId ?? args.task ?? args.id);
      if (tr.error) return errResult("⚠️ 未找到任务", tr.error);
      const content = String(args.content ?? args.contentMd ?? "").trim();
      if (!content) return errResult("⚠️ 评论内容为空", "add_comment 的 content 不能为空。");
      await rpc("comment/create", { taskId: tr.task.id, contentMd: content });
      return { ok: true, summary: `💬 评论任务《${tr.task.title}》`, result: `已在任务《${tr.task.title}》下添加评论。`, changed: true, wrote: true };
    }
    case "delete_comment": {
      let cid = String(args.id ?? args.commentId ?? "").trim();
      if (args.taskId) {
        const tr = await resolveTaskNode(wsId, args.taskId);
        if (tr.error) return errResult("⚠️ 未找到任务", tr.error);
        const detail = await rpc("task/detail", { id: tr.task.id });
        const cs = detail?.comments ?? [];
        const byId = cs.find((c) => c.id === cid);
        if (byId) cid = byId.id;
        else {
          const matched = cs.filter((c) => c.contentMd.includes(cid) || cid.includes(c.contentMd));
          if (matched.length !== 1) return errResult("⚠️ 评论无法唯一定位", `在任务《${tr.task.title}》下按内容片段未唯一匹配到评论，请用 get_task 查看评论 id 后调用。`);
          cid = matched[0].id;
        }
      } else if (!isUlid(cid)) {
        return errResult("⚠️ 请提供评论 id 或所属任务", "请用 get_task 获取评论 id，或传 taskId 配合评论内容片段调用。");
      }
      await rpc("comment/delete", { id: cid });
      return { ok: true, summary: `🗑 已删除评论 ${cid.slice(0, 8)}`, result: `评论 ${cid} 已删除。`, changed: true, wrote: true };
    }
    case "set_task_labels": {
      const tr = await resolveTaskNode(wsId, args.taskId ?? args.task ?? args.id);
      if (tr.error) return errResult("⚠️ 未找到任务", tr.error);
      const names = (Array.isArray(args.labels) ? args.labels : [args.labels]).map((s) => String(s ?? "").trim()).filter(Boolean);
      if (!names.length) return errResult("⚠️ 标签为空", "请传 labels 标签名称数组（如 [\"重要\", \"后端\"]）。");
      const detail = await rpc("task/detail", { id: tr.task.id });
      const lr = await rpc("label/list", { workspaceId: wsId });
      const labels = [...(lr?.labels ?? [])];
      const palette = ["#3b82f6", "#10b981", "#f59e0b", "#8b5cf6", "#ef4444", "#06b6d4"];
      const foundIds = [];
      for (const name of names) {
        let found = labels.find((l) => l.name === name) || labels.find((l) => l.name.includes(name) || name.includes(l.name));
        if (!found) {
          const color = palette[(labels.length) % palette.length];
          const created = await rpc("label/create", { workspaceId: wsId, name, color });
          found = created?.label;
          if (found) labels.push(found);
        }
        if (found && !foundIds.includes(found.id)) foundIds.push(found.id);
      }
      const mode = args.mode === "replace" ? "replace" : "add";
      const existing = detail?.taskLabelIds ?? [];
      const nextIds = mode === "replace" ? foundIds : [...new Set([...existing, ...foundIds])];
      await rpc("task/setLabels", { id: tr.task.id, labelIds: nextIds });
      return { ok: true, summary: `🏷 任务《${tr.task.title}》设置标签：${names.join("、")}`, result: `任务《${tr.task.title}》已${mode === "replace" ? "替换" : "追加"}标签：${names.join("、")}（当前共 ${nextIds.length} 个标签）。`, changed: true, wrote: true };
    }
    case "delete_label": {
      const lr = await rpc("label/list", { workspaceId: wsId });
      const labels = lr?.labels ?? [];
      const rawStr = String(args.id ?? args.name ?? "").trim();
      const m = labels.find((l) => l.id === rawStr) ? { one: labels.find((l) => l.id === rawStr) } : pickUniqueMatch(labels, rawStr, "name");
      if (!m.one) return errResult("⚠️ 未唯一找到标签", m.multi ? candidateError(rawStr, m.multi, "标签", (l) => `${l.name} id=${l.id}`).error : `未找到标签「${rawStr}」，可用 list_labels 查看。`);
      await rpc("label/delete", { id: m.one.id });
      return { ok: true, summary: `🗑 已删除标签「${m.one.name}」`, result: `标签「${m.one.name}」已删除并从所有任务上移除。`, changed: true, wrote: true };
    }
    case "create_column": {
      const name = String(args.name ?? args.title ?? "").trim();
      if (!name) return errResult("⚠️ 列名为空", "create_column 需要非空 name。");
      const res = await rpc("column/create", { workspaceId: wsId, name });
      return { ok: true, summary: `➕ 新建看板列「${name}」`, result: `看板列「${name}」已创建（id:${res?.column?.id ?? ""}）。`, changed: true, wrote: true };
    }
    case "update_column": {
      const cr = await resolveColumnNode(wsId, args.id ?? args.column ?? args.columnId);
      if (cr.error) return errResult("⚠️ 未找到列", cr.error);
      const name = String(args.name ?? args.newName ?? "").trim() || cr.col.name;
      const wipLimit = Object.prototype.hasOwnProperty.call(args, "wipLimit") ? args.wipLimit : (cr.col.wipLimit ?? null);
      await rpc("column/update", { id: cr.col.id, name, wipLimit });
      return { ok: true, summary: `✏️ 列「${cr.col.name}」重命名为「${name}」`, result: `看板列已更新（id:${cr.col.id}，新名称「${name}」）。`, changed: true, wrote: true };
    }
    case "delete_column": {
      const cr = await resolveColumnNode(wsId, args.id ?? args.column ?? args.columnId);
      if (cr.error) return errResult("⚠️ 未找到列", cr.error);
      const count = (app.tasks || []).filter((t) => t.columnId === cr.col.id).length;
      await rpc("column/delete", { id: cr.col.id });
      return { ok: true, summary: `🗑 已删列「${cr.col.name}」（含 ${count} 个任务）`, result: `看板列「${cr.col.name}」已删除，其中 ${count} 个任务一并删除。`, changed: true, wrote: true };
    }

    // ===== 文档与文件夹写工具 =====
    case "create_doc": {
      const title = String(args.title ?? "").trim();
      const content = String(args.content ?? "");
      if (!title) return errResult("⚠️ 文档标题为空", "create_doc 需要非空 title。");
      if (!content.trim()) return errResult("⚠️ 文档内容为空", "create_doc 的 content 不能为空。请先调用工具收集真实工作内容后再写入。");
      if (!ctx.allowTemplate && hasPlaceholderSpam(content)) return placeholderBlocked("create_doc");
      // 同父目录同名文档防重（仅提示不硬卡不同目录同名）
      const folderStr = String(args.folderPath ?? "").trim();
      const ep = await ensureFolderPath(wsId, folderStr, false);
      if (ep.id !== undefined && !ep.error) {
        const pool = await ensureDocTree(wsId);
        const dup = pool.find((d) => !d.isFolder && d.title === title && (d.parentId ?? null) === (ep.id ?? null));
        if (dup) {
          return errResult(
            `⚠️ 同名文档已存在《${title}》`,
            `目标位置已有同名文档《${title}》(id:${dup.id})。如果是要修改/补充它，请改用 update_doc（先 get_doc 核对内容）；如果用户明确要再建一篇不同内容的副本，请改用不同标题（如加日期后缀）重试。`
          );
        }
      }
      const res = await rpc("ai/createDoc", {
        workspaceId: wsId, title, content,
        folderPath: args.folderPath ?? args.folder ?? "",
      });
      const extra = (res.createdFolders ?? []).length ? `，新建文件夹：${res.createdFolders.join("/")}` : "";
      return { ok: true, summary: `✅ 已建文档《${title}》${extra}`, result: `文档已创建，id:${res.docId}${extra}。若内容还有后续段落，请继续用 update_doc {id:"${res.docId}", mode:"append", content:"..."} 逐段追加。`, changed: true, wrote: true };
    }
    case "update_doc": {
      const target = await resolveDocTarget(wsId, args.id ?? args.docId ?? args.title);
      if (target.error) return errResult("⚠️ 未找到要更新的文档", target.error);
      const id = target.id;
      const mode = args.mode === "replace" ? "replace" : "append";
      const part = String(args.content ?? "");
      if (!part.trim()) return errResult("⚠️ 更新内容为空", "update_doc 的 content 不能为空，请提供要写入的正文内容。");
      if (!ctx.allowTemplate && hasPlaceholderSpam(part)) return placeholderBlocked("update_doc");
      const before = await rpc("doc/get", { id });
      const existing = before.content ?? "";
      const title = before.doc?.title || target.title || id;
      const nextText = mode === "replace"
        ? part
        : (existing ? (existing.endsWith("\n") ? existing + "\n" : existing + "\n\n") : "") + part;
      await rpc("doc/update", { id, content: nextText });
      updateDocDraft(id, nextText);
      const totalLen = Array.from(nextText).length;
      const modeLabel = mode === "replace" ? "覆盖更新" : "追加";
      return {
        ok: true,
        summary: `📝 已${modeLabel}文档《${title}》（本次写入 ${Array.from(part).length} 字）`,
        result: `已成功${modeLabel}目标文档《${title}》(id:${id})，当前全文共 ${totalLen} 字。若还有后续段落需要写入请继续 append；全部完成后再输出 final。`,
        changed: true,
        wrote: true,
      };
    }
    case "create_folder": {
      const rawTitle = String(args.title ?? args.name ?? "").trim();
      if (!rawTitle) return errResult("⚠️ 文件夹名称为空", "create_folder 需要非空 title 或路径。");
      const combined = args.parentPath ? `${String(args.parentPath).replace(/\/+$/, "")}/${rawTitle}` : rawTitle;
      const ep = await ensureFolderPath(wsId, combined, true);
      if (ep.error) return errResult("⚠️ 创建文件夹失败", ep.error);
      const fresh = await ensureDocTree(wsId);
      const node = fresh.find((d) => d.id === ep.id);
      return { ok: true, summary: `📁 文件夹已就绪：${ep.path}`, result: `文件夹「${ep.path}」已就绪（id:${ep.id}${node ? "" : "，根目录"}${ep.createdFolders?.length ? `，本次新建了：${ep.createdFolders.join("、")}` : "，沿用已存在的同名文件夹"}）。后续在文件夹内建文档用 create_doc 传 folderPath:"${ep.path}"。`, changed: !!ep.createdFolders?.length, wrote: true };
    }
    case "rename_doc": {
      const target = await resolveDocNode(wsId, args.id ?? args.docId ?? args.title, "any");
      if (target.error) return errResult("⚠️ 未找到目标", target.error);
      let title = String(args.title ?? args.newTitle ?? "").trim();
      if (!title) return errResult("⚠️ 新名称为空", "rename_doc 需要非空的新 title（纯名称，不含路径斜杠）。");
      if (title.includes("/")) title = title.split("/").filter(Boolean).pop();
      const oldTitle = target.node.title;
      await rpc("doc/update", { id: target.node.id, title });
      const node = (app.docTree || []).find((d) => d.id === target.node.id);
      if (node) node.title = title;
      if (app.activeDoc?.doc.id === target.node.id) app.activeDoc.doc.title = title;
      return { ok: true, summary: `✏️ 已把《${oldTitle}》改名为《${title}》`, result: `已将${target.node.isFolder ? "文件夹" : "文档"}《${oldTitle}》重命名为《${title}》(id:${target.node.id})。`, changed: true, wrote: true };
    }
    case "move_doc": {
      const target = await resolveDocNode(wsId, args.id ?? args.docId ?? args.title, "any");
      if (target.error) return errResult("⚠️ 未找到目标", target.error);
      let parentId = null;
      let destLabel = "根目录";
      const explicitFolder = args.folderId ?? args.targetFolderId;
      if (explicitFolder) {
        const fr = await resolveDocNode(wsId, explicitFolder, "folder");
        if (fr.error) return errResult("⚠️ 目标文件夹未找到", fr.error);
        parentId = fr.node.id;
        destLabel = docFullPath(fr.node, app.docTree || []);
      } else {
        const fp = args.folderPath ?? args.parentPath ?? args.toFolder ?? "";
        const ep = await ensureFolderPath(wsId, fp, true);
        if (ep.error) return errResult("⚠️ 目标文件夹路径无效", ep.error);
        parentId = ep.id;
        if (ep.id) destLabel = ep.path || destLabel;
      }
      if ((target.node.parentId ?? null) === (parentId ?? null)) {
        return { ok: true, summary: `📄 《${target.node.title}》已在目标位置`, result: `《${target.node.title}》本来就在「${destLabel}」下，无需移动。`, changed: false, wrote: true };
      }
      await rpc("doc/move", { id: target.node.id, parentId, beforeId: null });
      return { ok: true, summary: `↪ 已把《${target.node.title}》移到「${destLabel}」`, result: `已将${target.node.isFolder ? "文件夹" : "文档"}《${target.node.title}》移动到「${destLabel}」(parentId:${parentId ?? "null"})。`, changed: true, wrote: true };
    }
    case "delete_doc": {
      const target = await resolveDocNode(wsId, args.id ?? args.docId ?? args.title, "any");
      if (target.error) return errResult("⚠️ 未找到要删除的文档/文件夹", target.error);
      const pool = await ensureDocTree(wsId);
      const ids = descendantDocIds(target.node.id, pool);
      const node = pool.find((d) => d.id === target.node.id) || target.node;
      await rpc("doc/delete", { id: target.node.id });
      app.docTree = (app.docTree || []).filter((d) => !ids.has(d.id));
      if (app.activeDocId && ids.has(app.activeDocId)) { app.activeDoc = null; app.activeDocId = null; }
      const kindLabel = node.isFolder ? "文件夹" : "文档";
      const extra = node.isFolder ? `（连同 ${ids.size - 1} 个子项）` : "";
      return { ok: true, summary: `🗑 已删${kindLabel}《${node.title}》${extra}`, result: `${kindLabel}《${node.title}》及其下所有子项已删除。`, changed: true, wrote: true };
    }

    // ===== 资料库写工具 =====
    case "create_asset_folder": {
      const name = String(args.name ?? args.title ?? "").trim();
      if (!name) return errResult("⚠️ 资料文件夹名为空", "create_asset_folder 需要非空 name。");
      let parentId = null;
      if (args.parentId || args.parentName) {
        const pr = await resolveAssetNode(wsId, args.parentId ?? args.parentName, "folder");
        if (pr.error) return errResult("⚠️ 上级资料文件夹未找到", pr.error);
        parentId = pr.node.id;
      }
      const res = await rpc("asset/createFolder", { workspaceId: wsId, parentId, name });
      return { ok: true, summary: `📁 新建资料文件夹「${name}」`, result: `资料文件夹「${name}」已创建（id:${res?.folder?.id ?? ""}）。`, changed: true, wrote: true };
    }
    case "create_asset_text": {
      let name = String(args.name ?? args.title ?? "").trim();
      const content = String(args.content ?? "");
      if (!name) return errResult("⚠️ 文件名不能为空", "create_asset_text 需要非空 name（如「会议纪要.md」）。");
      if (!/\.(md|txt|markdown)$/i.test(name)) name += ".md";
      if (!content.trim()) return errResult("⚠️ 文件内容为空", "create_asset_text 的 content 不能为空。");
      if (!ctx.allowTemplate && hasPlaceholderSpam(content)) return placeholderBlocked("create_asset_text");
      let folderId = null;
      if (args.folderId || args.folderName) {
        const fr = await resolveAssetNode(wsId, args.folderId ?? args.folderName, "folder");
        if (fr.error) return errResult("⚠️ 资料文件夹未找到", fr.error);
        folderId = fr.node.id;
      }
      const mime = name.toLowerCase().endsWith(".txt") ? "text/plain" : "text/markdown";
      const { uploadId } = await rpc("asset/uploadBegin", { workspaceId: wsId, folderId, name, mime });
      try {
        const bytes = new TextEncoder().encode(content);
        for (let off = 0; off < bytes.length; off += 24576) {
          await rpc("asset/uploadChunk", { uploadId, dataBase64: bytesToBase64(bytes.subarray(off, off + 24576)) });
        }
        await rpc("asset/uploadFinish", { uploadId, workspaceId: wsId, folderId, name, mime });
      } catch (e) {
        try { await rpc("asset/uploadCancel", { uploadId }); } catch {}
        throw e;
      }
      return { ok: true, summary: `📄 资料库已建文件「${name}」`, result: `已在资料库创建文件「${name}」(id:${uploadId})。`, changed: true, wrote: true };
    }
    case "rename_asset": {
      const targetRaw = args.id ?? args.oldName;
      const ar = await resolveAssetNode(wsId, targetRaw, args.kind === "folder" ? "folder" : args.kind === "file" ? "file" : "");
      if (ar.error) return errResult("⚠️ 未找到资料项", ar.error);
      const finalName = String(args.newName ?? args.name ?? "").trim();
      if (!finalName || finalName === ar.node.name) return errResult("⚠️ 新名称无效", `请传不同的新名称（当前为「${ar.node.name}」）：rename_asset {id:"${ar.node.id}", name:"新名称"}。`);
      await rpc("asset/rename", { kind: ar.node.kind, id: ar.node.id, name: finalName });
      return { ok: true, summary: `✏️ 资料「${ar.node.name}」改名为「${finalName}」`, result: `已将资料${ar.node.kind === "folder" ? "文件夹" : "文件"}「${ar.node.name}」重命名为「${finalName}」。`, changed: true, wrote: true };
    }
    case "move_asset": {
      const ar = await resolveAssetNode(wsId, args.id ?? args.assetId, args.kind === "folder" ? "folder" : args.kind === "file" ? "file" : "");
      if (ar.error) return errResult("⚠️ 未找到资料项", ar.error);
      let parentId = null;
      let destLabel = "根目录";
      const targetFolder = args.folderId ?? args.targetFolderId ?? args.folderName ?? args.folder;
      if (targetFolder) {
        const fr = await resolveAssetNode(wsId, targetFolder, "folder");
        if (fr.error) return errResult("⚠️ 目标资料文件夹未找到", fr.error);
        parentId = fr.node.id;
        destLabel = fr.node.name;
      }
      await rpc("asset/move", { kind: ar.node.kind, id: ar.node.id, parentId, beforeId: null });
      return { ok: true, summary: `↪ 资料「${ar.node.name}」移到「${destLabel}」`, result: `资料${ar.node.kind === "folder" ? "文件夹" : "文件"}「${ar.node.name}」已移动到「${destLabel}」。`, changed: true, wrote: true };
    }
    case "delete_asset": {
      const ar = await resolveAssetNode(wsId, args.id ?? args.assetId ?? args.name, args.kind === "folder" ? "folder" : args.kind === "file" ? "file" : "");
      if (ar.error) return errResult("⚠️ 未找到要删的资料", ar.error);
      await rpc("asset/delete", { kind: ar.node.kind, id: ar.node.id });
      if (ar.node.kind === "file") {
        app.assetFiles = (app.assetFiles || []).filter((f) => f.id !== ar.node.id);
        if (app.assetPreview?.id === ar.node.id) app.assetPreview = null;
      }
      const label = ar.node.kind === "folder" ? "资料文件夹" : "资料文件";
      return { ok: true, summary: `🗑 已删${label}「${ar.node.name}」`, result: `${label}「${ar.node.name}」已删除。`, changed: true, wrote: true };
    }

    // ===== 关联工具 =====
    case "link": {
      const tr = await resolveTaskNode(wsId, args.taskId ?? args.task);
      if (tr.error) return errResult("⚠️ 未找到任务", tr.error);
      const toId = args.docId ?? args.doc ?? args.assetId ?? args.asset ?? args.targetId;
      if (!toId) return errResult("⚠️ 缺少关联目标", "link 需要 docId 或 assetId（可传名称或 id）。");
      let docId, assetId, targetTitle;
      if (args.docId || args.doc || (!args.assetId && !args.asset)) {
        if (args.docId || args.doc || isUlid(toId)) {
          const dr = await resolveDocTarget(wsId, toId);
          if (dr.error) {
            const ar = await resolveAssetNode(wsId, toId, "file");
            if (ar.error) return errResult("⚠️ 未找到关联的文档/资料", dr.error);
            assetId = ar.node.id; targetTitle = ar.node.name;
          } else { docId = dr.id; targetTitle = dr.title || toId; }
        } else {
          const ar = await resolveAssetNode(wsId, toId, "file");
          if (ar.error) {
            const dr = await resolveDocTarget(wsId, toId);
            if (dr.error) return errResult("⚠️ 未找到关联目标", ar.error);
            docId = dr.id; targetTitle = dr.title || toId;
          } else { assetId = ar.node.id; targetTitle = ar.node.name; }
        }
      } else {
        const ar = await resolveAssetNode(wsId, toId, "file");
        if (ar.error) return errResult("⚠️ 未找到资料文件", ar.error);
        assetId = ar.node.id; targetTitle = ar.node.name;
      }
      await rpc("ai/addLink", { taskId: tr.task.id, ...(docId ? { docId } : { assetId }) });
      return { ok: true, summary: `🔗 关联《${tr.task.title}》↔《${targetTitle}》`, result: `已建立任务《${tr.task.title}》与「${targetTitle}」的关联（不复制内容，仅关联关系）。`, changed: true, wrote: true };
    }
    case "unlink": {
      const tr = await resolveTaskNode(wsId, args.taskId ?? args.task);
      if (tr.error) return errResult("⚠️ 未找到任务", tr.error);
      const toRaw = args.docId ?? args.doc ?? args.assetId ?? args.asset;
      if (!toRaw) return errResult("⚠️ 缺少解除目标", "unlink 需要 docId 或 assetId（可传名称或 id）。");
      let toType = "doc", toId = "", title = String(toRaw);
      const tryDoc = await resolveDocTarget(wsId, toRaw);
      if (tryDoc.id && (!args.assetId && !args.asset)) { toType = "doc"; toId = tryDoc.id; title = tryDoc.title || title; }
      else {
        const ar = await resolveAssetNode(wsId, toRaw, "file");
        if (ar.error) return errResult("⚠️ 未找到要解除关联的文档/资料", ar.error);
        toType = "asset"; toId = ar.node.id; title = ar.node.name;
      }
      await rpc("link/remove", { fromType: "task", fromId: tr.task.id, toType, toId });
      return { ok: true, summary: `✂ 解除《${tr.task.title}》与《${title}》的关联`, result: `已解除任务《${tr.task.title}》与「${title}」的关联（文档/资料本身保留未删）。`, changed: true, wrote: true };
    }

    default:
      return errResult(`⚠️ 未知工具 ${tool}`, `未知工具：${tool}，可用工具见系统提示词【可用工具】列表。`);
  }
}

function resolveAssetFallbackId(wsId, raw) {
  const f = (app.assetFiles || []).find((a) => a.id === raw || a.name === raw);
  return f ? f.id : String(raw ?? "");
}

// ---------- 写入操作的人类可读描述（确认卡片用，同步从当前缓存解析名称） ----------

function syncFindDoc(raw) {
  const s = String(raw ?? "").trim();
  return (app.docTree || []).find((d) => d.id === s) || (app.docTree || []).find((d) => d.title === s) || null;
}
function syncFindTask(raw) {
  const s = String(raw ?? "").trim();
  return (app.tasks || []).find((t) => t.id === s) || (app.tasks || []).find((t) => t.title === s) || null;
}
function syncFindAsset(raw) {
  const s = String(raw ?? "").trim();
  return (app.assetFiles || []).find((a) => a.id === s || a.name === s) || (app.assetFolders || []).find((f) => f.id === s || f.name === s) || null;
}

export function describeWrite(tool, args = {}) {
  if (tool === "create_task") return `创建任务《${args.title ?? ""}》${args.column ? ` → 列「${args.column}」` : ""}${args.dueDate ? `，截止 ${args.dueDate}` : ""}${args.assignee ? `，负责人 ${args.assignee}` : ""}`;
  if (tool === "update_task") {
    const t = syncFindTask(args.id ?? args.taskId ?? args.title);
    return `修改任务《${t?.title ?? args.id ?? ""}》的字段（${Object.keys(args).filter((k) => k !== "id" && k !== "taskId").join("、") || "内容"}）`;
  }
  if (tool === "move_task") {
    const t = syncFindTask(args.id ?? args.taskId);
    return `把任务《${t?.title ?? args.id ?? ""}》移动到列「${args.column ?? args.columnId ?? ""}」`;
  }
  if (tool === "delete_task") {
    const t = syncFindTask(args.id ?? args.taskId);
    return `⚠️ 删除任务《${t?.title ?? args.id ?? ""}》（从看板删除）`;
  }
  if (tool === "add_subtask") {
    const t = syncFindTask(args.taskId);
    return `在任务《${t?.title ?? args.taskId ?? ""}》下新增子任务「${args.title ?? ""}」`;
  }
  if (tool === "toggle_subtask") return `${args.done === false ? "取消完成" : "标记完成"}子任务「${args.subtask ?? args.id ?? ""}」（任务：${args.taskId ?? ""}）`;
  if (tool === "delete_subtask") return `⚠️ 删除子任务「${args.title ?? args.id ?? ""}」（所属任务：${args.taskId ?? ""}）`;
  if (tool === "add_comment") {
    const t = syncFindTask(args.taskId);
    return `给任务《${t?.title ?? args.taskId ?? ""}》添加评论（${Array.from(String(args.content ?? "")).length} 字）`;
  }
  if (tool === "delete_comment") return `⚠️ 删除一条评论（id/片段：${args.id ?? ""}，任务：${args.taskId ?? "未指定"}）`;
  if (tool === "set_task_labels") return `给任务（${args.taskId ?? ""}）${args.mode === "replace" ? "替换" : "添加"}标签：${(Array.isArray(args.labels) ? args.labels : [args.labels]).join("、")}`;
  if (tool === "delete_label") return `⚠️ 删除标签「${args.id ?? ""}」（会从所有任务上移除该标签）`;
  if (tool === "create_column") return `新建看板列「${args.name ?? ""}」`;
  if (tool === "update_column") return `重命名看板列（${args.id ?? args.column ?? ""} → 「${args.name ?? args.newName ?? ""}」）`;
  if (tool === "delete_column") {
    const s = String(args.id ?? args.column ?? "");
    const c = (app.columns || []).find((x) => x.id === s || x.name === s);
    const n = c ? (app.tasks || []).filter((t) => t.columnId === c.id).length : 0;
    return `⚠️ 删除看板列「${c?.name ?? s}」并同时删除列内任务${c ? `（当前约 ${n} 个）` : ""}`;
  }
  if (tool === "create_doc") return `新建文档《${args.title ?? ""}》${args.folderPath ? ` → 「${args.folderPath}」（不存在会自动新建文件夹）` : " → 根目录"}（正文约 ${Array.from(String(args.content ?? "")).length} 字，长文后续分段 append）`;
  if (tool === "update_doc") {
    const d = syncFindDoc(args.id ?? args.docId ?? args.title);
    const name = d?.title || String(args.id ?? args.title ?? "（未指定）");
    const modeLabel = args.mode === "replace" ? "覆盖正文（旧内容将被替换）" : "追加到末尾";
    return `更新已有文档《${name}》（${modeLabel}，本次约 ${Array.from(String(args.content ?? "")).length} 字）`;
  }
  if (tool === "create_folder") return `新建文档文件夹「${args.parentPath ? args.parentPath + "/" : ""}${args.title ?? args.name ?? ""}」`;
  if (tool === "rename_doc") {
    const d = syncFindDoc(args.id);
    return `重命名${d?.isFolder ? "文件夹" : "文档"}《${d?.title ?? args.id ?? ""}》→《${args.title ?? args.newTitle ?? ""}》`;
  }
  if (tool === "move_doc") {
    const d = syncFindDoc(args.id);
    return `移动${d?.isFolder ? "文件夹" : "文档"}《${d?.title ?? args.id ?? ""}》→「${args.folderPath || args.folderId || "根目录"}」`;
  }
  if (tool === "delete_doc") {
    const d = syncFindDoc(args.id ?? args.title);
    if (d?.isFolder) {
      const ids = descendantDocIds(d.id, app.docTree || []);
      return `⚠️ 删除文件夹《${d.title}》连同其中全部 ${ids.size - 1} 个子项！磁盘上的正文文件会永久删除、界面无法恢复！`;
    }
    return `⚠️ 删除文档《${d?.title ?? args.id ?? ""}》！磁盘上的正文文件会永久删除、界面无法恢复！`;
  }
  if (tool === "create_asset_folder") return `新建资料文件夹「${args.name ?? ""}」`;
  if (tool === "create_asset_text") return `在资料库新建文件「${args.name ?? ""}」（约 ${Array.from(String(args.content ?? "")).length} 字）`;
  if (tool === "rename_asset") {
    const a = syncFindAsset(args.id ?? args.oldName);
    return `重命名资料「${a?.name ?? args.id ?? ""}」→「${args.newName ?? args.name ?? ""}」`;
  }
  if (tool === "move_asset") {
    const a = syncFindAsset(args.id);
    const f = syncFindAsset(args.folderId);
    return `移动资料「${a?.name ?? args.id ?? ""}」到文件夹「${f?.name ?? (args.folderId ? args.folderId : "根目录")}」`;
  }
  if (tool === "delete_asset") {
    const a = syncFindAsset(args.id);
    return `⚠️ 删除资料${a && a.size === undefined ? "文件夹" : "文件"}「${a?.name ?? args.id ?? ""}」！文件内容/条目删除后界面无法恢复！`;
  }
  if (tool === "link") return `把任务（${args.taskId ?? ""}）与${args.assetId ? "资料" : "文档"}（${args.docId ?? args.assetId ?? ""}）建立关联`;
  if (tool === "unlink") return `解除任务（${args.taskId ?? ""}）与（${args.docId ?? args.assetId ?? ""}）的关联（不删文件本体）`;
  return `${tool} ${JSON.stringify(args).slice(0, 120)}`;
}
