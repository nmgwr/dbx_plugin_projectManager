// 全局状态（Svelte 5 runes）+ 所有 RPC 动作。
// 保存类操作走乐观更新：UI 先变、后台落库、失败回滚（见 doc/交互设计.md 第 4 节）。
import { rpc, loadUiState, saveUiState, setSessionDataDir, setSessionConnectionId, getHostContext, onHostContext, onEvent, reopenPluginConnection, listOwnConnections, openConnectionWorkbenchTab, closeCurrentWorkbench } from "./bridge.js";
import { DEFAULT_CARD_FIELDS, CARD_STORAGE_KEY, normalizeCardFields } from "./cardFields.js";

export const app = $state({
  workspaces: [],
  activeId: null,        // 当前工作空间 id
  columns: [],
  tasks: [],
  dataDir: "",           // 当前窗口使用的数据目录
  connectionId: "",      // 非空表示本窗口由左侧连接入口打开
  connectionName: "",    // 当前连接名称（顶部来源标签用）
  entryPicker: false,    // 右侧非连接入口：有多个/至少一个连接时先显示选择页
  pickerConnections: [],
  pickerDefaultDir: "",
  pickerBusyId: "",
  pickerError: "",
  cardFields: { ...DEFAULT_CARD_FIELDS },
  cardFieldsOpen: false,
  loading: true,         // 首次加载工作空间列表
  boardLoading: false,
  error: null,           // 可重试的加载错误
  toast: null,           // { message, kind: "success"|"error" }
  // 任务详情抽屉（M2）
  drawer: null,          // { task, subtasks, comments, labels, taskLabelIds } | null
  drawerLoading: false,
  // 文档（M3）
  tab: "board",          // 当前页签
  docTree: [],
  activeDocId: null,
  activeDoc: null,       // { doc, content }
  docLoading: false,
  docError: null,
  // 资料（M4）
  assetFolders: [],
  assetFiles: [],
  activeAssetFolderId: null,
  uploads: [],           // { id, name, size, received, status: "uploading"|"done"|"error"|"cancelled" }
  downloads: [],         // { id, name, size, received, status }
  assetPreview: null,    // { kind:"loading"|"image"|"text"|"media", ... }
});

let toastTimer = null;

export function dismissToast() {
  clearTimeout(toastTimer);
  app.toast = null;
}

export function showToast(message, kind = "success") {
  clearTimeout(toastTimer);
  app.toast = { message: String(message), kind };
  toastTimer = setTimeout(dismissToast, kind === "error" ? 7000 : 3000);
}

export function activeWorkspace() {
  return app.workspaces.find((w) => w.id === app.activeId) ?? null;
}

export function tasksOf(columnId) {
  return app.tasks
    .filter((t) => t.columnId === columnId)
    .sort((a, b) => a.sort - b.sort);
}

const UI_STATE_KEY = "ui.state";

let sessionSeq = 0;
let contextWatchStarted = false;

function connectionIdFromContext(ctx) {
  if (!ctx || typeof ctx !== "object") return "";
  if (typeof ctx.connectionId === "string" && ctx.connectionId.trim()) return ctx.connectionId.trim();
  if (ctx.connection && typeof ctx.connection.id === "string" && ctx.connection.id.trim()) return ctx.connection.id.trim();
  return "";
}

// 解析当前窗口应使用的数据目录并绑定到 RPC 桥：连接入口按 connectionId 映射，非连接入口用默认目录。
async function resolveSessionDir() {
  const ctx = await getHostContext();
  const connectionId = connectionIdFromContext(ctx);
  let res = await rpc("storage/sessionInit", { connectionId });
  if (res?.needsReconnect && connectionId) {
    try { await reopenPluginConnection(connectionId); } catch {}
    for (let i = 0; i < 4 && res?.needsReconnect; i++) {
      await new Promise((r) => setTimeout(r, 400));
      res = await rpc("storage/sessionInit", { connectionId });
    }
  }
  const dir = res?.dataDir || "";
  setSessionDataDir(dir);
  app.dataDir = dir;
  app.connectionId = connectionId || res?.connectionId || "";
  app.connectionName = res?.connectionName || "";
  setSessionConnectionId(app.connectionId);
}

// 右侧/非连接入口：读本插件连接列表，≥1 个连接则准备选择页；0 个或宿主不支持返回 false 直接进默认数据。
async function prepareEntryPicker() {
  const list = await listOwnConnections();
  if (!list || list.length === 0) return false;
  const info = await rpc("storage/connectionDirs");
  const byId = {};
  for (const item of info?.items ?? []) byId[item.connectionId] = item;
  app.pickerDefaultDir = info?.defaultDir || app.dataDir || "";
  app.pickerConnections = list.filter((c) => c && c.id).map((c) => ({
    id: c.id,
    name: c.name || "轻量项目管理",
    connected: !!(c.connected || c.isConnected),
    dir: byId[c.id]?.dir || "",
  }));
  app.pickerError = "";
  return true;
}

export async function refreshPickerDirs() {
  if (!app.entryPicker) return;
  await prepareEntryPicker().catch(() => {});
}

// ---------- 初始化 ----------

export async function init(opts = {}) {
  const seq = ++sessionSeq;
  const skipPicker = !!opts.skipPicker;
  app.loading = true;
  app.error = null;
  try {
    await resolveSessionDir();
    if (seq !== sessionSeq) return;
    if (!app.connectionId && !skipPicker) {
      const showPicker = await prepareEntryPicker();
      if (seq !== sessionSeq) return;
      if (showPicker) {
        app.entryPicker = true;
        app.loading = false;
        return;
      }
    }
    app.entryPicker = false;
    const { workspaces } = await rpc("workspace/list");
    if (seq !== sessionSeq) return;
    app.workspaces = workspaces.filter((w) => !w.archived);
    const [saved, savedCardFields] = await Promise.all([loadUiState(UI_STATE_KEY), loadUiState(CARD_STORAGE_KEY)]);
    app.cardFields = normalizeCardFields(savedCardFields);
    const fallback = app.workspaces[0]?.id ?? null;
    app.activeId = app.workspaces.some((w) => w.id === saved?.activeId) ? saved.activeId : fallback;
    app.tab = saved?.tab ?? "overview";
    app.activeDocId = (saved?.docId && saved?.dataDir === app.dataDir && saved?.activeId === app.activeId) ? saved.docId : null;
    if (app.activeId) await loadBoard(app.activeId);
    if (app.activeDocId) await openDoc(app.activeDocId);
  } catch (e) {
    if (seq === sessionSeq) app.error = String(e?.message ?? e);
  } finally {
    if (seq === sessionSeq) app.loading = false;
  }
}

// 宿主复用工作台标签页并推送新 context（例如点击另一个左侧连接）时，切到对应连接的数据目录。
export function watchHostContext() {
  if (contextWatchStarted) return;
  contextWatchStarted = true;
  onHostContext(async (ctx) => {
    const nextConn = connectionIdFromContext(ctx);
    if ((nextConn || "") === (app.connectionId || "")) return;
    const seq = ++sessionSeq;
    setSessionDataDir("");
    setSessionConnectionId("");
    app.loading = true;
    app.error = null;
    app.workspaces = [];
    app.activeId = null;
    app.columns = [];
    app.tasks = [];
    app.activeDocId = null;
    app.activeDoc = null;
    app.docTree = [];
    app.assetFolders = [];
    app.assetFiles = [];
    closeTask();
    closeAssetPreview();
    try {
      await resolveSessionDir();
      if (seq !== sessionSeq) return;
      const { workspaces } = await rpc("workspace/list");
      if (seq !== sessionSeq) return;
      app.workspaces = workspaces.filter((w) => !w.archived);
      app.activeId = app.workspaces[0]?.id ?? null;
      if (app.activeId) await loadBoard(app.activeId);
    } catch (e) {
      if (seq === sessionSeq) app.error = String(e?.message ?? e);
    } finally {
      if (seq === sessionSeq) app.loading = false;
    }
  });
}

function persistUiState() {
  saveUiState(UI_STATE_KEY, { activeId: app.activeId, tab: app.tab, docId: app.activeDocId, dataDir: app.dataDir });
}

function persistCardFields() {
  saveUiState(CARD_STORAGE_KEY, { ...app.cardFields });
}

export function setCardField(key, value) {
  if (!(key in DEFAULT_CARD_FIELDS)) return;
  app.cardFields = normalizeCardFields({ ...app.cardFields, [key]: !!value });
  persistCardFields();
}

export function resetCardFields() {
  app.cardFields = { ...DEFAULT_CARD_FIELDS };
  persistCardFields();
}

export function openCardFieldsModal() {
  app.cardFieldsOpen = true;
}

export function closeCardFieldsModal() {
  app.cardFieldsOpen = false;
}

export async function enterDefaultFromPicker() {
  if (app.pickerBusyId) return;
  app.pickerBusyId = "default";
  app.pickerError = "";
  try {
    await init({ skipPicker: true });
  } finally {
    app.pickerBusyId = "";
  }
}

export async function enterConnectionFromPicker(connectionId) {
  if (!connectionId || app.pickerBusyId) return;
  app.pickerBusyId = connectionId;
  app.pickerError = "";
  try {
    // 点击时实时读连接状态（防止选择页开着期间用户在左侧手动关闭了连接，缓存的 connected 是旧值）。
    const list = await listOwnConnections();
    const cur = Array.isArray(list) ? list.find((c) => c && c.id === connectionId) : null;
    if (!cur) throw new Error("该连接已不存在或已被删除。");
    if (!(cur.connected || cur.isConnected)) {
      // 主动重连：清除宿主「用户手动关闭」标记并让 sidecar 记录最新目录映射，避免外壳报 closed by user。
      await reopenPluginConnection(connectionId);
    }
    await openConnectionWorkbenchTab(connectionId);
    closeCurrentWorkbench();
  } catch (e) {
    app.pickerError = String(e?.message ?? e);
  } finally {
    app.pickerBusyId = "";
  }
}

export function setTab(tab) {
  app.tab = tab;
  // 抽屉/文件预览只在各自页签里渲染；离开就关掉，避免切回时"凭空弹出"（排查经验）
  if (tab !== "board") closeTask();
  if (tab !== "assets") closeAssetPreview();
  persistUiState();
}

// 从概览等页打开任务：先切到看板（抽屉渲染在看板里），再开抽屉。
export function openTaskBoard(id) {
  setTab("board");
  return openTask(id);
}

export async function selectWorkspace(id) {
  if (app.activeId === id) return;
  app.activeId = id;
  docRequestSeq++;
  app.activeDocId = null;
  app.activeDoc = null;
  app.docLoading = false;
  app.docError = null;
  closeTask();
  closeAssetPreview();
  app.columns = [];
  app.tasks = [];
  app.docTree = [];
  app.assetFolders = [];
  app.assetFiles = [];
  app.activeAssetFolderId = null;
  app.tab = "overview";   // 点了工作空间默认看到概览页
  persistUiState();
  await loadBoard(id);
}

let boardRequestSeq = 0;

export async function loadBoard(workspaceId) {
  const seq = ++boardRequestSeq;
  app.boardLoading = true;
  try {
    const [{ columns }, { tasks }, { docs }, { folders, files }] = await Promise.all([
      rpc("column/list", { workspaceId }),
      rpc("task/list", { workspaceId }),
      rpc("doc/tree", { workspaceId }),
      rpc("asset/tree", { workspaceId }),
    ]);
    if (seq !== boardRequestSeq || app.activeId !== workspaceId) return;
    app.columns = columns.sort((a, b) => a.sort - b.sort);
    app.tasks = tasks;
    app.docTree = docs;
    app.assetFolders = folders;
    app.assetFiles = files;
  } finally {
    if (seq === boardRequestSeq) app.boardLoading = false;
  }
}

export async function reloadBoardQuietly() {
  if (!app.activeId) return;
  try {
    await loadBoard(app.activeId);
  } catch {
    // 后台刷新失败不打断用户；下次操作会再同步。
  }
}

// ---------- 工作空间 ----------

export async function createWorkspace({ name, color }) {
  const { workspace } = await rpc("workspace/create", { name, color });
  app.workspaces = [...app.workspaces, workspace];
  await selectWorkspace(workspace.id);
  return workspace;
}

export async function renameWorkspace(id, name) {
  const w = app.workspaces.find((w) => w.id === id);
  if (!w) return;
  const prev = { ...w };
  Object.assign(w, { name });
  try {
    await rpc("workspace/update", { id, name, description: w.description, color: w.color, icon: w.icon });
  } catch (e) {
    Object.assign(w, prev);
    throw e;
  }
}

// 编辑工作空间信息（名称/颜色/简介/图标），乐观更新（doc/交互设计.md 第 4 节）
export async function updateWorkspace(id, fields) {
  const w = app.workspaces.find((w) => w.id === id);
  if (!w) return;
  const prev = { ...w };
  Object.assign(w, fields);
  try {
    await rpc("workspace/update", {
      id,
      name: w.name,
      description: w.description,
      color: w.color,
      icon: w.icon,
    });
  } catch (e) {
    Object.assign(w, prev);
    throw e;
  }
}

export async function deleteWorkspace(id) {
  const prev = app.workspaces;
  app.workspaces = app.workspaces.filter((w) => w.id !== id);
  if (app.activeId === id) {
    app.activeId = app.workspaces[0]?.id ?? null;
    if (app.activeId) loadBoard(app.activeId);
  }
  try {
    await rpc("workspace/delete", { id });
  } catch (e) {
    app.workspaces = prev;
    throw e;
  }
}

// ---------- 看板列 ----------

export async function createColumn(name) {
  const { column } = await rpc("column/create", { workspaceId: app.activeId, name });
  app.columns = [...app.columns, column].sort((a, b) => a.sort - b.sort);
  return column;
}

export async function renameColumn(id, name) {
  const c = app.columns.find((c) => c.id === id);
  if (!c) return;
  const prev = c.name;
  c.name = name;
  try {
    await rpc("column/update", { id, name, wipLimit: c.wipLimit ?? null });
  } catch (e) {
    c.name = prev;
    throw e;
  }
}

export async function deleteColumn(id) {
  const prevColumns = app.columns;
  const prevTasks = app.tasks;
  app.columns = app.columns.filter((c) => c.id !== id);
  app.tasks = app.tasks.filter((t) => t.columnId !== id);
  try {
    await rpc("column/delete", { id });
  } catch (e) {
    app.columns = prevColumns;
    app.tasks = prevTasks;
    throw e;
  }
}

export async function reorderColumns(orderedIds) {
  const order = new Map(orderedIds.map((id, i) => [id, i]));
  app.columns = [...app.columns].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  try {
    await rpc("column/reorder", { workspaceId: app.activeId, orderedIds });
  } catch {
    reloadBoardQuietly();
  }
}

// ---------- 任务 ----------

export async function createTask(columnId, title) {
  const { task } = await rpc("task/create", { workspaceId: app.activeId, columnId, title });
  app.tasks = [...app.tasks, task];
  return task;
}

export async function updateTaskTitle(id, title) {
  const t = app.tasks.find((t) => t.id === id);
  if (!t) return;
  const prev = t.title;
  t.title = title;
  try {
    await rpc("task/update", {
      id, title, descriptionMd: t.descriptionMd, priority: t.priority,
      dueDate: t.dueDate ?? null, assignee: t.assignee,
    });
  } catch (e) {
    t.title = prev;
    throw e;
  }
}

export async function deleteTask(id) {
  const prev = app.tasks;
  app.tasks = app.tasks.filter((t) => t.id !== id);
  if (app.drawer?.task.id === id) app.drawer = null;
  try {
    await rpc("task/delete", { id });
  } catch (e) {
    app.tasks = prev;
    throw e;
  }
}

// 拖拽移动：先在本地换列与排序，再通知后端；失败整板重载。
export async function moveTask(id, columnId, beforeId) {
  const task = app.tasks.find((t) => t.id === id);
  if (!task) return;
  if (task.columnId === columnId && beforeId === task.id) return;

  const others = app.tasks.filter((t) => t.id !== id);
  const columnTasks = others.filter((t) => t.columnId === columnId).sort((a, b) => a.sort - b.sort);
  const insertAt = beforeId ? columnTasks.findIndex((t) => t.id === beforeId) : columnTasks.length;
  if (insertAt === -1) return;

  const moved = { ...task, columnId };
  columnTasks.splice(insertAt, 0, moved);
  const rest = others.filter((t) => t.columnId !== columnId);
  app.tasks = [...rest, ...columnTasks.map((t, i) => ({ ...t, sort: (i + 1) * 1000 }))];

  try {
    await rpc("task/move", { id, columnId, beforeId: beforeId ?? null });
  } catch {
    reloadBoardQuietly();
  }
}

// ---------- 任务详情抽屉（M2） ----------

let taskRequestSeq = 0;

export async function openTask(id) {
  const seq = ++taskRequestSeq;
  app.drawerLoading = true;
  // 先清空再加载：绝不显示上一个任务的残留数据
  app.drawer = null;
  try {
    const detail = await rpc("task/detail", { id });
    if (seq === taskRequestSeq && detail?.task?.id === id) app.drawer = detail;
  } finally {
    if (seq === taskRequestSeq) app.drawerLoading = false;
  }
}

export function closeTask() {
  taskRequestSeq++;
  app.drawer = null;
  app.drawerLoading = false;
}

// 抽屉内变更后同步看板卡片上的聚合徽标。
async function syncBoardBadges() {
  await reloadBoardQuietly();
}

export async function saveTaskFields(fields, taskId = null) {
  const d = app.drawer;
  if (!d || (taskId && d.task.id !== taskId)) {
    const card = app.tasks.find((t) => t.id === taskId);
    if (!card) return;
    const prev = { ...card };
    Object.assign(card, fields);
    try {
      await rpc("task/update", {
        id: card.id,
        title: card.title,
        descriptionMd: card.descriptionMd,
        priority: card.priority,
        startDate: card.startDate ?? null,
        dueDate: card.dueDate ?? null,
        assignee: card.assignee,
      });
    } catch (e) {
      Object.assign(card, prev);
      throw e;
    }
    return;
  }
  const prev = { ...d.task };
  Object.assign(d.task, fields);
  try {
    await rpc("task/update", {
      id: d.task.id,
      title: d.task.title,
      descriptionMd: d.task.descriptionMd,
      priority: d.task.priority,
      startDate: d.task.startDate ?? null,
      dueDate: d.task.dueDate ?? null,
      assignee: d.task.assignee,
    });
    const card = app.tasks.find((t) => t.id === d.task.id);
    if (card) Object.assign(card, fields);
  } catch (e) {
    Object.assign(d.task, prev);
    throw e;
  }
}

export async function addSubtask(title) {
  const d = app.drawer;
  if (!d) return;
  const { subtask } = await rpc("subtask/create", { taskId: d.task.id, title });
  d.subtasks = [...d.subtasks, subtask];
  syncBoardBadges();
}

export async function toggleSubtask(id, done) {
  const d = app.drawer;
  const st = d?.subtasks.find((s) => s.id === id);
  if (!st) return;
  st.done = done;
  try {
    await rpc("subtask/toggle", { id, done });
  } catch (e) {
    st.done = !done;
    throw e;
  }
  syncBoardBadges();
}

export async function removeSubtask(id) {
  const d = app.drawer;
  if (!d) return;
  const prev = d.subtasks;
  d.subtasks = d.subtasks.filter((s) => s.id !== id);
  try {
    await rpc("subtask/delete", { id });
  } catch (e) {
    d.subtasks = prev;
    throw e;
  }
  syncBoardBadges();
}

export async function addComment(contentMd) {
  const d = app.drawer;
  if (!d) return;
  const { comment } = await rpc("comment/create", { taskId: d.task.id, contentMd });
  d.comments = [...d.comments, comment];
  syncBoardBadges();
}

export async function removeComment(id) {
  const d = app.drawer;
  if (!d) return;
  const prev = d.comments;
  d.comments = d.comments.filter((c) => c.id !== id);
  try {
    await rpc("comment/delete", { id });
  } catch (e) {
    d.comments = prev;
    throw e;
  }
  syncBoardBadges();
}

export async function createLabel(name, color) {
  const d = app.drawer;
  if (!d) return null;
  const { label } = await rpc("label/create", { workspaceId: d.task.workspaceId, name, color });
  d.labels = [...d.labels, label];
  return label;
}

export async function deleteLabel(id) {
  const d = app.drawer;
  if (!d) return;
  const prevLabels = d.labels;
  const prevIds = d.taskLabelIds;
  d.labels = d.labels.filter((l) => l.id !== id);
  d.taskLabelIds = d.taskLabelIds.filter((x) => x !== id);
  try {
    await rpc("label/delete", { id });
  } catch (e) {
    d.labels = prevLabels;
    d.taskLabelIds = prevIds;
    throw e;
  }
  syncBoardBadges();
}

export async function toggleTaskLabel(labelId) {
  const d = app.drawer;
  if (!d) return;
  const has = d.taskLabelIds.includes(labelId);
  const next = has ? d.taskLabelIds.filter((x) => x !== labelId) : [...d.taskLabelIds, labelId];
  const prev = d.taskLabelIds;
  d.taskLabelIds = next;
  try {
    await rpc("task/setLabels", { id: d.task.id, labelIds: next });
  } catch (e) {
    d.taskLabelIds = prev;
    throw e;
  }
  syncBoardBadges();
}

// ---------- 文档（M3） ----------

const docCache = new Map();
let docRequestSeq = 0;

export async function openDoc(id) {
  const seq = ++docRequestSeq;
  app.activeDocId = id;
  app.activeDoc = docCache.get(id) ?? null;
  app.docError = null;
  app.docLoading = !app.activeDoc;
  persistUiState();
  if (app.activeDoc) return;
  try {
    const result = await rpc("doc/get", { id });
    if (result?.doc?.id !== id) return;
    docCache.set(id, result);
    if (seq === docRequestSeq && app.activeDocId === id) app.activeDoc = result;
  } catch (e) {
    if (seq === docRequestSeq && app.activeDocId === id) app.docError = String(e?.message ?? e);
  } finally {
    if (seq === docRequestSeq) app.docLoading = false;
  }
}

export function updateDocDraft(id, content) {
  const cached = docCache.get(id);
  if (cached) docCache.set(id, { ...cached, content });
  if (app.activeDoc?.doc.id === id) app.activeDoc.content = content;
}

export function openDocInTab(id) {
  setTab("docs");
  return openDoc(id);
}

export async function createDocNode(parentId, title, isFolder) {
  const { doc } = await rpc("doc/create", { workspaceId: app.activeId, parentId, title, isFolder });
  app.docTree = [...app.docTree, doc];
  if (!isFolder) openDoc(doc.id);
  return doc;
}

export async function renameDoc(id, title) {
  const node = app.docTree.find((d) => d.id === id);
  if (!node) return;
  const prev = node.title;
  node.title = title;
  if (app.activeDoc?.doc.id === id) app.activeDoc.doc.title = title;
  try {
    await rpc("doc/update", { id, title });
  } catch (e) {
    node.title = prev;
    throw e;
  }
}

export async function saveDocContent(id, content) {
  updateDocDraft(id, content);
  await rpc("doc/update", { id, content });
  const node = app.docTree.find((d) => d.id === id);
  if (node) node.updatedAt = new Date().toISOString();
}

export async function deleteDocNode(id) {
  const prev = app.docTree;
  const ids = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const d of prev) {
      if (d.parentId && ids.has(d.parentId) && !ids.has(d.id)) {
        ids.add(d.id);
        grew = true;
      }
    }
  }
  app.docTree = app.docTree.filter((d) => !ids.has(d.id));
  if (app.activeDocId && ids.has(app.activeDocId)) {
    app.activeDocId = null;
    app.activeDoc = null;
  }
  try {
    await rpc("doc/delete", { id });
  } catch (e) {
    app.docTree = prev;
    throw e;
  }
}

// ---------- 任务↔文档关联 ----------

export async function linkDoc(docId) {
  const d = app.drawer;
  if (!d) return;
  const node = app.docTree.find((x) => x.id === docId);
  if (!node || d.linkedDocs.some((x) => x.id === docId)) return;
  d.linkedDocs = [...d.linkedDocs, { id: node.id, title: node.title }];
  try {
    await rpc("link/add", { fromType: "task", fromId: d.task.id, toType: "doc", toId: docId });
  } catch (e) {
    d.linkedDocs = d.linkedDocs.filter((x) => x.id !== docId);
    throw e;
  }
}

export async function unlinkDoc(docId) {
  const d = app.drawer;
  if (!d) return;
  const prev = d.linkedDocs;
  d.linkedDocs = d.linkedDocs.filter((x) => x.id !== docId);
  try {
    await rpc("link/remove", { fromType: "task", fromId: d.task.id, toType: "doc", toId: docId });
  } catch (e) {
    d.linkedDocs = prev;
    throw e;
  }
}

// 拖拽整理文档树：换父级 + 同级定位（doc/交互设计.md 第 3 节乐观更新）
export async function moveDocNode(id, parentId, beforeId) {
  const prev = app.docTree;
  const node = prev.find((d) => d.id === id);
  if (!node) return;
  const others = prev.filter((d) => d.id !== id);
  const moved = { ...node, parentId };
  const siblings = others
    .filter((d) => (d.parentId ?? null) === (parentId ?? null))
    .sort((a, b) => a.sort - b.sort);
  const insertAt = beforeId ? siblings.findIndex((d) => d.id === beforeId) : siblings.length;
  if (insertAt === -1) return;
  siblings.splice(insertAt, 0, moved);
  const rest = others.filter((d) => (d.parentId ?? null) !== (parentId ?? null));
  app.docTree = [...rest, ...siblings.map((d, i) => ({ ...d, sort: (i + 1) * 1000 }))];
  try {
    await rpc("doc/move", { id, parentId, beforeId: beforeId ?? null });
  } catch {
    app.docTree = prev;
  }
}

// ---------- 资料（M4） ----------

export function setActiveAssetFolder(id) {
  app.activeAssetFolderId = id;
}

export async function createAssetFolder(parentId, name) {
  const { folder } = await rpc("asset/createFolder", { workspaceId: app.activeId, parentId, name });
  app.assetFolders = [...app.assetFolders, folder];
  return folder;
}

export async function renameAssetNode(kind, id, name) {
  const list = kind === "folder" ? app.assetFolders : app.assetFiles;
  const node = list.find((n) => n.id === id);
  if (!node) return;
  const prev = node.name;
  node.name = name;
  try {
    await rpc("asset/rename", { kind, id, name });
  } catch (e) {
    node.name = prev;
    throw e;
  }
}

export async function deleteAssetNode(kind, id) {
  const prevFolders = app.assetFolders;
  const prevFiles = app.assetFiles;
  if (kind === "folder") {
    const ids = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of app.assetFolders) {
        if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) {
          ids.add(f.id);
          grew = true;
        }
      }
    }
    app.assetFolders = app.assetFolders.filter((f) => !ids.has(f.id));
    app.assetFiles = app.assetFiles.filter((a) => !ids.has(a.folderId));
    if (app.activeAssetFolderId && ids.has(app.activeAssetFolderId)) app.activeAssetFolderId = null;
  } else {
    app.assetFiles = app.assetFiles.filter((a) => a.id !== id);
  }
  try {
    await rpc("asset/delete", { kind, id });
  } catch (e) {
    app.assetFolders = prevFolders;
    app.assetFiles = prevFiles;
    throw e;
  }
}

// 拖拽整理：文件夹排序/嵌套、文件移入文件夹/排序（乐观更新）
export async function moveAssetNode(kind, id, parentId, beforeId) {
  const prevFolders = app.assetFolders;
  const prevFiles = app.assetFiles;
  const list = kind === "folder" ? prevFolders : prevFiles;
  const node = list.find((n) => n.id === id);
  if (!node) return;
  const parentKey = kind === "folder" ? "parentId" : "folderId";
  const others = list.filter((n) => n.id !== id);
  const moved = { ...node, [parentKey]: parentId };
  const siblings = others
    .filter((n) => (n[parentKey] ?? null) === (parentId ?? null))
    .sort((a, b) => a.sort - b.sort);
  const insertAt = beforeId ? siblings.findIndex((n) => n.id === beforeId) : siblings.length;
  if (insertAt === -1) return;
  siblings.splice(insertAt, 0, moved);
  const rest = others.filter((n) => (n[parentKey] ?? null) !== (parentId ?? null));
  const merged = [...rest, ...siblings.map((n, i) => ({ ...n, sort: (i + 1) * 1000 }))];
  if (kind === "folder") app.assetFolders = merged;
  else app.assetFiles = merged;
  try {
    await rpc("asset/move", { kind, id, parentId, beforeId: beforeId ?? null });
  } catch {
    app.assetFolders = prevFolders;
    app.assetFiles = prevFiles;
  }
}

// ---------- 上传/下载/预览 ----------

const CHUNK = 256 * 1024;

const uploadCancellations = new Set();

function trackUpload(id, name, size = 0) {
  app.uploads = [...app.uploads, { id, name, size, received: 0, status: "uploading" }];
}
function updateUpload(id, patch) {
  const u = app.uploads.find((x) => x.id === id);
  if (u) Object.assign(u, patch);
}
function removeUpload(id, delay = 2000) {
  setTimeout(() => {
    app.uploads = app.uploads.filter((x) => x.id !== id);
  }, delay);
}

export async function cancelUpload(id) {
  uploadCancellations.add(id);
  updateUpload(id, { status: "cancelled" });
  try { await rpc("asset/uploadCancel", { uploadId: id }); } catch { /* 上传循环还会清理 */ }
  removeUpload(id, 1000);
}

// entries: { name, relativePath?, contentType, readChunk(offset) } 来自 pick 或 onDrop
export async function uploadEntries(entries, targetFolderId) {
  const ft = (await import("./bridge.js")).fileTransfer();
  for (const entry of entries) {
    // 拖入的文件夹按 relativePath 逐层建目录
    let folderId = targetFolderId;
    if (entry.relativePath) {
      const parts = entry.relativePath.split("/").slice(0, -1);
      for (const part of parts) {
        const found = app.assetFolders.find((f) => (f.parentId ?? null) === (folderId ?? null) && f.name === part);
        if (found) {
          folderId = found.id;
        } else {
          const created = await createAssetFolder(folderId ?? null, part);
          folderId = created.id;
        }
      }
    }
    const { uploadId } = await rpc("asset/uploadBegin", {
      workspaceId: app.activeId, folderId, name: entry.name, mime: entry.contentType || "",
    });
    trackUpload(uploadId, entry.name, entry.size ?? 0);
    try {
      let offset = 0;
      for (;;) {
        if (uploadCancellations.has(uploadId)) throw new Error("upload cancelled");
        const chunk = await ft.read(entry.handleId, offset, CHUNK);
        if (uploadCancellations.has(uploadId)) throw new Error("upload cancelled");
        await rpc("asset/uploadChunk", { uploadId, dataBase64: chunk.dataBase64 });
        offset += chunk.length;
        updateUpload(uploadId, { received: offset });
        if (chunk.eof) break;
      }
      await ft.cancel(entry.handleId);
      const { asset } = await rpc("asset/uploadFinish", {
        uploadId, workspaceId: app.activeId, folderId, name: entry.name, mime: entry.contentType || "",
      });
      app.assetFiles = [...app.assetFiles, { ...asset, createdAt: asset.updatedAt }];
      updateUpload(uploadId, { status: "done" });
      removeUpload(uploadId);
    } catch (e) {
      const cancelled = uploadCancellations.delete(uploadId);
      updateUpload(uploadId, { status: cancelled ? "cancelled" : "error" });
      try { await rpc("asset/uploadCancel", { uploadId }); } catch { /* 忽略 */ }
      removeUpload(uploadId, cancelled ? 1000 : 4000);
      if (!cancelled) throw e;
    }
  }
}

export async function pickAndUpload(targetFolderId) {
  const ft = (await import("./bridge.js")).fileTransfer();
  if (!ft?.pick) return;
  const { files } = await ft.pick({ multiple: true });
  await uploadEntries(files, targetFolderId);
}

function updateDownload(id, patch) {
  const item = app.downloads.find((x) => x.id === id);
  if (item) Object.assign(item, patch);
}
function removeDownload(id, delay = 2000) {
  setTimeout(() => {
    app.downloads = app.downloads.filter((x) => x.id !== id);
  }, delay);
}

export async function downloadAsset(asset) {
  const ft = (await import("./bridge.js")).fileTransfer();
  if (!ft?.beginSave) return;
  const target = await ft.beginSave({ name: asset.name, size: asset.size, contentType: asset.mime });
  if (!target) return;
  app.downloads = [...app.downloads, { id: asset.id, name: asset.name, size: asset.size, received: 0, status: "downloading" }];
  try {
    let offset = 0;
    for (;;) {
      const chunk = await rpc("asset/downloadChunk", { id: asset.id, offset, length: CHUNK });
      await ft.write(target.handleId, offset, chunk.dataBase64);
      offset += chunk.length;
      updateDownload(asset.id, { received: offset });
      if (chunk.eof) break;
    }
    await ft.finish(target.handleId);
    updateDownload(asset.id, { status: "done" });
    removeDownload(asset.id);
  } catch (e) {
    updateDownload(asset.id, { status: "error" });
    removeDownload(asset.id, 4000);
    try { await ft.cancel(target.handleId); } catch { /* 忽略 */ }
    throw e;
  }
}

let previewRequestSeq = 0;

export async function previewAsset(asset) {
  const seq = ++previewRequestSeq;
  app.assetPreview = { id: asset.id, name: asset.name, kind: "loading" };
  try {
    const preview = await rpc("asset/preview", { id: asset.id });
    if (seq !== previewRequestSeq) return null;
    // 后端已按磁盘刷新 size/updatedAt（外部修改过的文件也能对上），同步到列表
    const row = app.assetFiles.find((f) => f.id === asset.id);
    if (row && preview.size != null) Object.assign(row, { size: preview.size, updatedAt: preview.updatedAt });
    app.assetPreview = { id: asset.id, name: asset.name, ...preview };
    return app.assetPreview;
  } catch (e) {
    if (seq === previewRequestSeq) app.assetPreview = null;
    throw e;
  }
}

// 视频/音频：分块读完整文件组装 Blob URL 原生播放。
// 缓存到 Map，反复打开同一文件只下载一次；关闭弹层时统一 revoke。
const mediaUrlCache = new Map();
export async function assetMediaUrl(asset) {
  const hit = mediaUrlCache.get(asset.id);
  if (hit) return hit;
  let offset = 0;
  const parts = [];
  let mime = asset.mime;
  for (;;) {
    const chunk = await rpc("asset/downloadChunk", { id: asset.id, offset, length: CHUNK });
    const bin = atob(chunk.dataBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    parts.push(bytes);
    offset += chunk.length;
    if (chunk.eof) break;
  }
  const url = URL.createObjectURL(new Blob(parts, { type: mime || "application/octet-stream" }));
  if (app.assetPreview?.id !== asset.id) {
    URL.revokeObjectURL(url);
    return url;
  }
  mediaUrlCache.set(asset.id, url);
  return url;
}

export function revokeMediaUrls() {
  for (const url of mediaUrlCache.values()) URL.revokeObjectURL(url);
  mediaUrlCache.clear();
}

// 用系统默认应用打开文件（方案A）：外部修改直接落在插件保存的文件上。
export async function openAssetInSystem(asset) {
  await rpc("asset/open", { id: asset.id });
}

// ---------- 存储位置 ----------

export async function loadStorageInfo() {
  return rpc("storage/getInfo");
}

export async function saveStorageLocation(dir, migrate) {
  return rpc("storage/setCustom", { dir, migrate });
}

export function checkConnDirStorage(targetDir, aliveIds) {
  return rpc("storage/checkConnDir", { connectionId: app.connectionId, dir: targetDir, aliveIds });
}

export function updateConnDirStorage(targetDir, migrate, aliveIds, confirmedIds) {
  return rpc("storage/updateConnDir", { connectionId: app.connectionId, dir: targetDir, migrate, aliveIds, confirmedSharedIds: confirmedIds });
}

// 后端完成连接目录切换/迁移后广播，已打开的相关连接窗口静默刷新到新目录。
let storageEventWatchStarted = false;
export function watchStorageDirEvents() {
  if (storageEventWatchStarted) return;
  storageEventWatchStarted = true;
  onEvent(async (msg) => {
    if (msg?.method !== "pm/connDirsChanged") return;
    const ids = Array.isArray(msg.params?.affectedConnectionIds) ? msg.params.affectedConnectionIds : [];
    if (!app.connectionId || !ids.includes(app.connectionId)) return;
    try {
      await resolveSessionDir();
      const { workspaces } = await rpc("workspace/list");
      app.workspaces = (workspaces || []).filter((w) => !w.archived);
      if (!app.workspaces.some((w) => w.id === app.activeId)) app.activeId = app.workspaces[0]?.id ?? null;
      if (app.activeId) await loadBoard(app.activeId);
      app.error = null;
    } catch {
      // 静默刷新失败不弹错，下次操作自然恢复
    }
  });
}

// 原生目录选择对话框（sidecar 调系统 API）；用户取消返回 null。选目录可能比较慢，给足超时。
export async function pickDirectory() {
  const res = await rpc("system/pickDirectory", {}, 120000);
  return res.cancelled ? null : res.dir;
}

export function closeAssetPreview() {
  previewRequestSeq++;
  app.assetPreview = null;
  revokeMediaUrls();   // 媒体预览的 Blob URL 顺手释放
}

// ---------- 任务↔文件关联 ----------

export async function linkAsset(assetId) {
  const d = app.drawer;
  if (!d) return;
  const node = app.assetFiles.find((x) => x.id === assetId);
  if (!node || d.linkedAssets.some((x) => x.id === assetId)) return;
  d.linkedAssets = [...d.linkedAssets, { id: node.id, title: node.name }];
  try {
    await rpc("link/add", { fromType: "task", fromId: d.task.id, toType: "asset", toId: assetId });
  } catch (e) {
    d.linkedAssets = d.linkedAssets.filter((x) => x.id !== assetId);
    throw e;
  }
}

export async function unlinkAsset(assetId) {
  const d = app.drawer;
  if (!d) return;
  const prev = d.linkedAssets;
  d.linkedAssets = d.linkedAssets.filter((x) => x.id !== assetId);
  try {
    await rpc("link/remove", { fromType: "task", fromId: d.task.id, toType: "asset", toId: assetId });
  } catch (e) {
    d.linkedAssets = prev;
    throw e;
  }
}

export async function openAssetInTab(assetId) {
  setTab("assets");
  const node = app.assetFiles.find((x) => x.id === assetId);
  if (node) await previewAsset(node);
}
