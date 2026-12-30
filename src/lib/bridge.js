// window.dbxPlugin 桥接封装：UI 与 Sidecar 的唯一通道。
// 沙箱内没有 localStorage/网络直连，一切能力经由此处（见 doc/技术架构.md）。

const plugin = typeof window !== "undefined" ? window.dbxPlugin : undefined;

export const bridgeReady = plugin?.ready ?? Promise.reject(new Error("window.dbxPlugin 不存在：请在 DBX 或 dbx-plugin dev 宿主中打开"));

let sessionDataDir = "";
let sessionConnId = "";

export function setSessionDataDir(dir) {
  sessionDataDir = dir || "";
}

export function getSessionDataDir() {
  return sessionDataDir;
}

export function setSessionConnectionId(id) {
  sessionConnId = id || "";
}

export async function rpc(method, params = {}, timeoutMs = 30000) {
  if (!plugin) throw new Error("dbxPlugin bridge unavailable");
  let p = params;
  if (method !== "storage/sessionInit" && (sessionDataDir || sessionConnId)) {
    p = { ...(params || {}) };
    if (sessionDataDir) p.dataDir = sessionDataDir;
    if (sessionConnId) p.sessionConnId = sessionConnId;
  }
  return plugin.invoke(method, p, { timeoutMs });
}

export async function getHostContext() {
  if (!plugin) return {};
  try {
    if (plugin.context && typeof plugin.context === "object") return plugin.context;
  } catch {}
  try {
    const r = await plugin.ready;
    if (r && typeof r === "object") return r;
  } catch {}
  try {
    if (plugin.request) {
      const c = await plugin.request("host.getContext", {});
      if (c && typeof c === "object") return c;
    }
  } catch {}
  return {};
}

export function onHostContext(fn) {
  return plugin?.onContext?.(fn) ?? (() => {});
}

export function reopenPluginConnection(connectionId) {
  return plugin?.reopenConnection?.(connectionId);
}

// 只读本插件自己的连接列表；宿主不支持/报错时返回 null（调用方降级走原默认数据）。
export async function listOwnConnections() {
  if (!plugin) return null;
  try {
    if (typeof plugin.listConnections === "function") {
      const r = await plugin.listConnections({ scoped: true });
      return Array.isArray(r) ? r : null;
    }
    if (plugin.connections && typeof plugin.connections.list === "function") {
      const r = await plugin.connections.list({ scoped: true });
      return Array.isArray(r) ? r : null;
    }
  } catch {
    return null;
  }
  return null;
}

// 打开（或切换到已打开的）某连接专属工作台标签页，标签按 connectionId 去重。
export function openConnectionWorkbenchTab(connectionId) {
  if (!plugin?.openWorkbench) return Promise.reject(new Error("host openWorkbench unavailable"));
  return plugin.openWorkbench("com.nmgjiahang.dbx-plugin-pm.main", { connectionId }, { forceNew: false, target: "tab" });
}

// 关闭调用方所在的当前工作台标签（宿主 closeTab 事件绑定的是本组件标签 id，不会误关刚打开的目标标签）。
export function closeCurrentWorkbench() {
  if (plugin && typeof plugin.closeWorkbench === "function") plugin.closeWorkbench();
}

export function caps() {
  return plugin?.capabilities ?? {};
}

export function locale() {
  return plugin?.locale ?? "zh-CN";
}

export async function loadUiState(key) {
  if (!caps().storage) return null;
  try {
    return await plugin.storage.get(key);
  } catch {
    return null;
  }
}

export async function saveUiState(key, value) {
  if (!caps().storage) return;
  try {
    await plugin.storage.set(key, value);
  } catch {
    // UI 状态丢失不影响功能，静默降级。
  }
}

// fileTransfer：桌面端原生文件选择/保存/系统拖放（见 doc/技术架构.md）。
export function fileTransfer() {
  return plugin?.fileTransfer ?? null;
}

export function fileTransferCaps() {
  const capsObj = caps().fileTransfer;
  return {
    pick: !!capsObj?.pick,
    beginSave: !!capsObj?.beginSave,
    read: !!capsObj?.read,
    drop: !!capsObj?.drop,
  };
}

// 从 base64 字符串组装 Blob URL（预览用）。
export function base64ToBlobUrl(dataBase64, contentType) {
  const bin = atob(dataBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: contentType }));
}

// ---------- AI（doc/AI功能规划.md） ----------

// AI 能力探测：ai=打开对话、aiRecommendations=推荐问题、observations=观测事件回收、
// aiCompletion=直连文本生成（桌面 Tauri 运行时独有，见排查经验 #21）
export function aiCaps() {
  const c = caps();
  return {
    ai: !!c.ai || !!plugin?.ai,
    aiRecommendations: !!c.aiRecommendations,
    observations: !!c.observations,
    aiCompletion: !!c.aiCompletion,
  };
}

// 在 DBX AI 面板发起对话（用 DBX 配置的模型渠道，不需要选连接）。
// mode:"ask"=快照对话；send:true=立即发送。
export async function aiOpenConversation(payload) {
  return plugin.ai.openConversation(payload);
}

// 直连生成：host.ai.* 走 request 通道（参照 dbx-plugin-ssh 的 Warp AI 批）。
export async function aiListModels() {
  const rows = await plugin.request("host.ai.listModels");
  if (!Array.isArray(rows)) return [];
  return rows.filter((r) => r && typeof r.configId === "string" && typeof r.model === "string");
}

export function pickDefaultModel(models) {
  return models.find((m) => m.isDefault === true) ?? models[0] ?? null;
}

// 直接生成文本：prompt ≤100k，返回纯文本 ≤16k（宿主超过则抛错）；不传 reasoningEffort，保持模型原思考配置。
// 非流式无取消句柄、无进度；桌面端优先用下面的流式版本。
export async function aiGenerateText({ configId, model, prompt }) {
  return plugin.request("host.ai.generateText", { configId, model, prompt });
}

export function aiCompletionStreamCap() {
  return !!plugin?.capabilities?.aiCompletionStream && typeof plugin?.onEvent === "function";
}

// 流式文本生成（host.ai.generateTextStream）：chunk 走 onEvent 的 host.ai.generationChunk（按 requestId 过滤），
// promise resolve 完整文本；可用 aiCancelGeneration 真正中止后端 ai_stream。
export function aiGenerateTextStream({ configId, model, prompt, requestId, onDelta }) {
  let unsubscribe = () => {};
  if (typeof plugin?.onEvent === "function") {
    unsubscribe = plugin.onEvent((msg) => {
      if (msg?.method !== "host.ai.generationChunk") return;
      const p = msg.params || {};
      if (p.requestId !== requestId || !p.delta) return;
      onDelta?.(String(p.delta));
    });
  }
  return plugin.request("host.ai.generateTextStream", { configId, model, prompt, requestId })
    .finally(() => { try { unsubscribe(); } catch {} });
}

export async function aiCancelGeneration(requestId) {
  if (!plugin || !requestId) return { cancelled: false };
  try {
    return await plugin.request("host.ai.cancelGeneration", { requestId });
  } catch {
    return { cancelled: false };
  }
}

// 观测宿主事件（ai.text_delta / ai.agent_finished 等）；返回取消订阅函数。
export function onHostEvent(fn) {
  return plugin?.onHostEvent?.(fn) ?? (() => {});
}

// 后端事件（sidecar 经 Emitter 转发）；需要 manifest host.events 权限。
export function onEvent(fn) {
  return plugin?.onEvent?.(fn) ?? (() => {});
}
