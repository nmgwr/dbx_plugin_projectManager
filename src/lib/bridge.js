// window.dbxPlugin 桥接封装：UI 与 Sidecar 的唯一通道。
// 沙箱内没有 localStorage/网络直连，一切能力经由此处（见 doc/技术架构.md）。

const plugin = typeof window !== "undefined" ? window.dbxPlugin : undefined;

export const bridgeReady = plugin?.ready ?? Promise.reject(new Error("window.dbxPlugin 不存在：请在 DBX 或 dbx-plugin dev 宿主中打开"));

export async function rpc(method, params = {}, timeoutMs = 30000) {
  if (!plugin) throw new Error("dbxPlugin bridge unavailable");
  return plugin.invoke(method, params, { timeoutMs });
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

// 直接生成文本：prompt ≤100k，返回纯文本 ≤16k（宿主裁剪）；每次发送宿主原生确认。
export async function aiGenerateText({ configId, model, prompt }) {
  return plugin.request("host.ai.generateText", { configId, model, prompt });
}

// 观测宿主事件（ai.text_delta / ai.agent_finished 等）；返回取消订阅函数。
export function onHostEvent(fn) {
  return plugin?.onHostEvent?.(fn) ?? (() => {});
}

// 后端事件（sidecar 经 Emitter 转发）；需要 manifest host.events 权限。
export function onEvent(fn) {
  return plugin?.onEvent?.(fn) ?? (() => {});
}
