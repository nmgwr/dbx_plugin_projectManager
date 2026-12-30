<script>
  // 悬浮 AI 助手：右下角可拖拽悬浮球 + 展开式会话面板。
  // 单会话多轮 Agent：generateText 程序化连调（排查经验 #21），
  // 读工具自由调，写工具按「需我确认 / 完全自动」门禁（doc/AI功能规划.md）。
  // 栏目范围：按当前页签裁剪 AI 可读/可写范围（概览=全空间，任务=任务+其关联内容，
  // 文档/资料=仅本栏目）；打开的任务/文档/资料默认带入上下文（可移除）。
  // 会话生命周期：失去焦点（切页签/打开任务/文档/资料/切空间）时归档到历史并开新会话，
  // 但运行中或有未读结果时保留；历史会话存数据目录 ai_sessions 表，可查看/继续。
  import { onMount, onDestroy, untrack } from "svelte";
  import { app, activeWorkspace } from "./store.svelte.js";
  import { rpc, aiCaps, aiListModels, pickDefaultModel, aiGenerateText, aiCompletionStreamCap, aiGenerateTextStream, aiCancelGeneration, loadUiState, saveUiState } from "./bridge.js";
  import { DEFAULT_AGENT_ROUNDS, needsWriteConfirm, refreshStoreQuietly, scopeOfTab, buildSystemPrompt, buildPrompt, parseAction, execTool, describeWrite, logAI, flushAILogs } from "./ai/agent.js";
  import { looksLikeBrokenJson } from "./ai/protocol.js";
  import { mdToHtml } from "./ai/mdview.js";
  import Icon from "./Icon.svelte";
  import IconButton from "./IconButton.svelte";
  import Loading from "./Loading.svelte";
  import aiIdleUrl from "../assets/ai-idle.png?inline";
  import aiWorkingUrl from "../assets/ai-working.gif?inline";
  import { t, tf } from "./i18n.js";

  const caps = aiCaps();
  const aiAvailable = caps.aiCompletion || caps.ai;

  // ---------- 悬浮球位置（可拖拽、持久化） ----------
  let fabRight = $state(18);
  let fabBottom = $state(18);
  let open = $state(false);

  // ---------- 会话状态 ----------
  let messages = $state([]);         // { role:"user"|"assistant"|"tool", content, tool?, summary?, ok? }
  let input = $state("");
  let busy = $state(false);
  let autonomy = $state("confirm");  // "confirm" 需我确认 | "auto" 完全自动
  let maxRounds = $state(DEFAULT_AGENT_ROUNDS); // 执行轮次上限（设置里可调）
  let pendingConfirm = $state(null); // { tool, args, label, resolve }
  let errorText = $state(null);
  let statusNote = $state("");
  let showConsentTip = $state(false);
  let stopRequested = false;         // 用户点了「停止」
  let activeRequestId = null;        // 当前正在跑的流式生成 requestId（用于真正取消）
  let unread = $state(false);        // 面板关着时出了结果 → 红点提醒
  let listEl = $state(null);

  // ---------- 栏目范围与上下文 ----------
  const scope = $derived(scopeOfTab(app.tab));
  const scopeLabel = $derived(t("aiScope_" + scope));
  let ctxItem = $state(null);        // { kind:"task"|"doc"|"asset", id, title, text } 当前带入的上下文（可移除）

  // ---------- 历史会话 ----------
  let view = $state("chat");         // "chat" | "history" | "session"
  let historyList = $state([]);      // [{ id, title, updatedAt, msgCount }]
  let historyLoading = $state(false);
  let historyRequestSeq = 0;
  let sessionRequestSeq = 0;
  let clearConfirming = $state(false);
  let viewing = $state(null);        // { id, title, messages, updatedAt }

  let models = $state([]);
  let selectedModel = $state(null);
  let autonomyMenuOpen = $state(false);
  let inputEl = $state(null);

  // ---------- 自定义指令（设置里维护，面板中单选带入系统提示词） ----------
  let instructions = $state([]);   // [{ id, name, prompt }]
  let activeInstId = $state(null);
  let instMenuOpen = $state(false);
  const activeInst = $derived(instructions.find((x) => x.id === activeInstId) ?? null);

  // 模型由 DBX 的模型配置决定，这里只展示当前生效的模型，不提供选择
  const modelLabel = $derived(selectedModel?.name || selectedModel?.model || t("aiModel"));

  async function ensureModel() {
    if (selectedModel) return selectedModel;
    models = await aiListModels();
    selectedModel = pickDefaultModel(models);
    if (!selectedModel) throw new Error(t("aiNoModel"));
    return selectedModel;
  }

  function selectInstruction(id) {
    activeInstId = id;
    instMenuOpen = false;
    saveUiState("ai.instructionId", id);
  }

  onMount(() => {
    const openFromEditor = () => {
      open = true;
      unread = false;
      attachContext();
      ensureModel().catch(() => {});
    };
    const onInstructionsChanged = (event) => {
      const list = event.detail;
      if (!Array.isArray(list)) return;
      instructions = list.filter((x) => x && x.id && x.name);
      if (activeInstId && !instructions.some((x) => x.id === activeInstId)) selectInstruction(null);
    };
    window.addEventListener("dbx-pm:ai-open", openFromEditor);
    window.addEventListener("dbx-pm:ai-instructions-changed", onInstructionsChanged);
    return () => {
      window.removeEventListener("dbx-pm:ai-open", openFromEditor);
      window.removeEventListener("dbx-pm:ai-instructions-changed", onInstructionsChanged);
    };
  });

  onMount(async () => {
    const pos = await loadUiState("ai.fabPos");
    if (pos && typeof pos.right === "number" && typeof pos.bottom === "number") {
      fabRight = pos.right;
      fabBottom = pos.bottom;
    }
    const a = await loadUiState("ai.autonomy");
    if (a === "confirm" || a === "auto") autonomy = a;
    const r = await loadUiState("ai.maxRounds");
    if (typeof r === "number" && r >= 5 && r <= 100) maxRounds = r;
    const list = await loadUiState("ai.instructions");
    if (Array.isArray(list)) instructions = list.filter((x) => x && x.id && x.name);
    const instId = await loadUiState("ai.instructionId");
    if (typeof instId === "string" && instructions.some((x) => x.id === instId)) activeInstId = instId;
    const tipDismissed = await loadUiState("ai.consentTipDismissed");
    if (!tipDismissed) showConsentTip = true;
  });

  onDestroy(() => {
    stopRequested = true;
    if (activeRequestId) aiCancelGeneration(activeRequestId);
  });

  $effect(() => {
    input;
    if (!inputEl) return;
    queueMicrotask(() => {
      if (!inputEl) return;
      inputEl.style.height = "auto";
      inputEl.style.height = `${Math.min(inputEl.scrollHeight, 120)}px`;
    });
  });

  function setAutonomy(mode) {
    autonomy = mode;
    autonomyMenuOpen = false;
    saveUiState("ai.autonomy", mode);
  }

  // ---------- 失焦归档：切页签/打开任务/文档/资料/切空间都算失去焦点 ----------
  // 运行中或有未读结果时不清；归档进历史会话（数据目录 ai_sessions 表）。
  let prevFocus = null;
  $effect(() => {
    const cur = {
      wsId: app.activeId,
      sig: `${app.activeId}|${app.tab}|${app.drawer?.task?.id ?? ""}|${app.activeDocId ?? ""}|${app.assetPreview?.id ?? ""}`,
    };
    const prev = prevFocus;
    prevFocus = cur;
    if (!prev || prev.sig === cur.sig) return;
    untrack(() => {
      if (messages.length > 0 && !busy && !unread) archiveSession(prev.wsId);
      if (prev.wsId !== cur.wsId) {
        historyRequestSeq++;
        sessionRequestSeq++;
        view = "chat";
        viewing = null;
        historyList = [];
        historyLoading = false;
        clearConfirming = false;
        instMenuOpen = false;
        autonomyMenuOpen = false;
      }
      // 上下文对象是"上个焦点"的，焦点变了就换掉
      ctxItem = null;
    });
  });

  async function archiveSession(wsId) {
    const msgs = messages;
    messages = [];
    ctxItem = null;
    errorText = null;
    if (msgs.length === 0) return;
    const firstUser = msgs.find((m) => m.role === "user");
    const title = (firstUser?.content ?? "").replace(/\s+/g, " ").trim().slice(0, 24) || t("aiSessionFallback");
    try {
      await rpc("ai/sessionSave", {
        workspaceId: wsId ?? app.activeId,
        title,
        // 工具消息正文可能很长，归档时压到 500 字符（喂回模型时本就会再压缩）
        messages: msgs.slice(-50).map((m) => m.role === "tool" && String(m.content).length > 500 ? { ...m, content: String(m.content).slice(0, 500) + "…" } : m),
      });
    } catch {
      // 归档失败不打扰用户
    }
  }

  // ---------- 上下文：打开的任务/文档/资料默认带入 ----------
  async function attachContext() {
    if (ctxItem) return;
    try {
      if (app.drawer?.task) {
        const d = app.drawer;
        const subs = (d.subtasks ?? []).map((s) => `${s.done ? "☑" : "☐"}${s.title}`).join("、");
        const links = [...(d.linkedDocs ?? []).map((x) => "文档《" + x.title + "》"), ...(d.linkedAssets ?? []).map((x) => "资料《" + x.title + "》")].join("、");
        const text = `任务《${d.task.title}》(id:${d.task.id})\n描述：${d.task.descriptionMd || "（空）"}\n子任务：${subs || "无"}\n关联：${links || "无"}`;
        ctxItem = { kind: "task", id: d.task.id, title: d.task.title, text: text.slice(0, 2500) };
      } else if (app.tab === "docs" && app.activeDoc?.doc) {
        const d = app.activeDoc;
        const text = `文档《${d.doc.title}》(id:${d.doc.id})\n${d.content ?? ""}`;
        ctxItem = { kind: "doc", id: d.doc.id, title: d.doc.title, text: text.slice(0, 3000) };
      } else if (app.tab === "assets" && app.assetPreview?.id) {
        const p = app.assetPreview;
        let text = `资料《${p.name}》(id:${p.id})`;
        try {
          const res = await rpc("asset/readText", { id: p.id });
          if (res.kind === "text") text += `\n${res.content}`;
          else text += "\n（该文件无法提取正文）";
        } catch {
          text += "\n（正文读取失败）";
        }
        ctxItem = { kind: "asset", id: p.id, title: p.name, text: text.slice(0, 3000) };
      }
    } catch {
      // 上下文拿不到就算了，不影响问答
    }
  }

  // ---------- 悬浮球拖拽（移动阈值 5px，区分点击与拖动） ----------
  function startFabDrag(e) {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const startR = fabRight;
    const startB = fabBottom;
    let moved = false;
    function onMove(ev) {
      if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      moved = true;
      fabRight = Math.min(window.innerWidth - 60, Math.max(8, startR + (startX - ev.clientX)));
      fabBottom = Math.min(window.innerHeight - 60, Math.max(8, startB + (startY - ev.clientY)));
    }
    function onUp() {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (moved) {
        saveUiState("ai.fabPos", { right: fabRight, bottom: fabBottom });
      } else {
        open = !open;
        if (open) {
          unread = false;
          attachContext();
          ensureModel().catch(() => {});
        }
      }
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  // 点击窗体/悬浮球以外 → 自动收起，后台继续干活
  function onWindowPointerDown(e) {
    if (!e.target.closest(".ai-inst")) instMenuOpen = false;
    if (!e.target.closest(".ai-autonomy")) autonomyMenuOpen = false;
    if (!open) return;
    if (e.target.closest(".ai-panel") || e.target.closest(".ai-fab")) return;
    open = false;
    instMenuOpen = false;
    autonomyMenuOpen = false;
  }

  function scrollBottom() {
    requestAnimationFrame(() => {
      if (listEl) listEl.scrollTop = listEl.scrollHeight;
    });
  }

  function onInputKeydown(e) {
    // Enter 发送，Shift+Enter 换行
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  }

  function waitConfirm(tool, args) {
    return new Promise((resolve) => {
      pendingConfirm = { tool, args, label: describeWrite(tool, args), resolve };
      scrollBottom();
    });
  }

  function answerConfirm(ok) {
    const p = pendingConfirm;
    pendingConfirm = null;
    p?.resolve(ok);
  }

  // ---------- 历史会话 ----------
  async function openHistory() {
    const wsId = app.activeId;
    const seq = ++historyRequestSeq;
    view = "history";
    clearConfirming = false;
    historyLoading = true;
    try {
      const res = await rpc("ai/sessionList", { workspaceId: wsId });
      if (seq === historyRequestSeq && app.activeId === wsId) historyList = res.sessions ?? [];
    } catch {
      if (seq === historyRequestSeq && app.activeId === wsId) historyList = [];
    } finally {
      if (seq === historyRequestSeq) historyLoading = false;
    }
  }

  async function openSession(id) {
    const wsId = app.activeId;
    const seq = ++sessionRequestSeq;
    try {
      const res = await rpc("ai/sessionGet", { id });
      if (seq !== sessionRequestSeq || app.activeId !== wsId) return;
      viewing = res.session;
      view = "session";
    } catch {
      // 会话可能刚被删
    }
  }

  async function continueSession() {
    const s = viewing;
    if (!s) return;
    const wsId = app.activeId;
    if (messages.length > 0 && !busy) await archiveSession(wsId);
    if (app.activeId !== wsId) return;
    messages = Array.isArray(s.messages) ? s.messages : [];
    viewing = null;
    view = "chat";
    ctxItem = null;
    errorText = null;
    try { await rpc("ai/sessionDelete", { id: s.id }); } catch { /* 忽略 */ }
    scrollBottom();
  }

  async function deleteSession(id) {
    const wsId = app.activeId;
    try { await rpc("ai/sessionDelete", { id }); } catch { /* 忽略 */ }
    if (app.activeId !== wsId) return;
    historyList = historyList.filter((s) => s.id !== id);
    if (viewing?.id === id) { viewing = null; view = "history"; }
  }

  async function clearHistory() {
    if (!clearConfirming) {
      clearConfirming = true;
      return;
    }
    clearConfirming = false;
    const wsId = app.activeId;
    try { await rpc("ai/sessionClear", { workspaceId: wsId }); } catch { /* 忽略 */ }
    if (app.activeId !== wsId) return;
    historyList = [];
    viewing = null;
    view = "history";
  }

  function fmtTime(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return "";
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }

  // ---------- Agent 主循环 ----------

  function sleepMs(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function isCancelError(msg) {
    return /cancelled|canceled|取消/i.test(String(msg || ""));
  }

  function makeStopError(kind) {
    const err = new Error(kind === "user" ? "stopped by user" : "AI generation cancelled.");
    if (kind === "user") err.stoppedByUser = true;
    else err.modalCancelled = true;
    return err;
  }

  function stopGeneration() {
    if (!busy) return;
    stopRequested = true;
    statusNote = "";
    if (activeRequestId) aiCancelGeneration(activeRequestId);
    if (pendingConfirm) answerConfirm(false);
  }

  // 单次模型请求包装：非取消类错误（限流/空回复/网络波动/宿主残留 busy 锁）自动重试；弹窗取消与用户停止绝不重试。
  // 桌面端优先走流式（能看到实时输出进度、可用 requestId 真正取消）；思考参数（reasoningEffort）完全不传，保持原模型配置。
  async function callModel(promptText, model, maxRetries = 2) {
    let lastErr = null;
    const useStream = aiCompletionStreamCap();
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (stopRequested) throw makeStopError("user");
      if (attempt > 0) {
        statusNote = tf("aiRetrying", { n: attempt, max: maxRetries });
        await sleepMs(1500 * attempt);
      }
      if (stopRequested) throw makeStopError("user");
      const requestId = useStream ? `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}` : "";
      let streamedChars = 0;
      if (useStream) activeRequestId = requestId;
      try {
        const raw = useStream
          ? await aiGenerateTextStream({
              configId: model.configId, model: model.model, prompt: promptText, requestId,
              onDelta: (delta) => {
                streamedChars += Array.from(delta).length;
                statusNote = tf("aiStreamingProgress", { n: streamedChars });
              },
            })
          : await aiGenerateText({ configId: model.configId, model: model.model, prompt: promptText });
        const reply = String(raw ?? "");
        if (!reply.trim()) throw new Error("AI returned an empty response.");
        statusNote = "";
        return reply;
      } catch (e) {
        lastErr = e;
        const msg = String(e?.message ?? e);
        statusNote = "";
        logAI("model_error", { attempt, message: msg });
        if (stopRequested) throw makeStopError("user");
        if (isCancelError(msg)) throw makeStopError("modal");
      } finally {
        if (activeRequestId === requestId) activeRequestId = null;
      }
    }
    throw lastErr || new Error("model request failed");
  }

  // 纯代码本地保底汇总（不消耗模型调用、不会再弹授权窗）：把本轮已完成写入与已读取内容交出来，绝不空手而归。
  function buildLocalSummary(reasonText, toolMsgs) {
    const writes = toolMsgs.filter((m) => m.wrote && m.ok);
    const reads = toolMsgs.filter((m) => m.ok && !m.wrote && m.content && m.tool !== "get_current_time");
    if (!writes.length && !reads.length) return "";
    const parts = ["本次任务在结束前有进展已为你保留，整理如下："];
    if (writes.length) {
      parts.push("", "### 已完成的写入操作");
      for (const w of writes) parts.push(`- ${w.summary}`);
    }
    if (reads.length) {
      parts.push("", "### 已收集到的关键内容");
      const recent = reads.slice(-4);
      let budget = 7000;
      for (const r of recent) {
        const snippet = String(r.content).slice(0, Math.min(1600, budget));
        if (!snippet || budget <= 0) break;
        parts.push(`\n**${r.summary || r.tool}**：\n${snippet}`);
        budget -= snippet.length;
      }
    }
    parts.push("", `> 提前结束说明：${reasonText}`);
    return parts.join("\n");
  }

  // 只把干净的最终文本交给界面：final JSON 取正文；坏 JSON / 半截 tool JSON 绝不原文贴给用户。
  function extractCleanAnswer(reply) {
    const s = String(reply ?? "").trim();
    if (!s) return "";
    const act = parseAction(s);
    if (act?.action === "final") return act.text.trim();
    if (looksLikeBrokenJson(s) || act?.action === "tool") return "";
    return s;
  }

  async function dismissConsentTip() {
    showConsentTip = false;
    await saveUiState("ai.consentTipDismissed", true);
  }

  async function send() {
    const q = input.trim();
    const ws = activeWorkspace();
    if (!q || busy || !ws) return;
    input = "";
    errorText = null;
    stopRequested = false;
    messages = [...messages, { role: "user", content: q }];
    busy = true;
    statusNote = "";
    scrollBottom();

    const system = buildSystemPrompt(ws.name, scope, ctxItem?.text ?? "", activeInst?.prompt ?? "");
    const ctx = { workspaceId: ws.id, scope, linked: null, allowTemplate: /模板|占位|示例框架|空框架|骨架/.test(q) };
    // conv 只给模型看（含原始 JSON 回复与内部纠错/追问提示），绝不渲染到聊天界面；
    // messages 只放给用户看的气泡（提问、工具一行摘要、最终 Markdown 回复）。
    const conv = messages.map((m) => m.role === "tool"
      ? { role: "tool", tool: m.tool, content: String(m.content ?? m.summary ?? "") }
      : { role: m.role, content: m.content });
    const pushConv = (m) => { conv.push(m); };
    const toolMsgs = [];
    let changedAny = false;
    let usedTools = 0;
    let writeCount = 0;
    let deniedWrites = 0; // 用户拒绝过的写入数：被拒绝后绝不追问逼模型重试写/删
    let formatRetries = 0;
    let nudgeCount = 0;
    let finalOutput = null;
    let fatalReason = "";
    let stoppedByUser = false;
    let modalCancelled = false;

    const wantsWrite = /写入|写到|写进|更新|修改|改一下|改名|重命名|追加|新建|创建|删除|删掉|移到|移动到|标为|标记.*完成|打勾|加标签|设标签|子任务|评论|关联|生成.*(文档|笔记|报告|月报|周报)|保存到|输出到.*文档|整理|汇总|写一.*(文档|篇|报告|月报|周报)|做一.*(文档|笔记)|建.*(任务|列|文件夹)/.test(q);

    logAI("user_question", { workspace: ws.name, question: q, autonomy, scope, hasContext: !!ctxItem });

    try {
      const model = await ensureModel();
      let hitLimit = false;
      for (let round = 1; round <= maxRounds; round++) {
        if (stopRequested) throw makeStopError("user");
        statusNote = "";
        const reply = await callModel(buildPrompt(system, conv), model, 2);
        logAI("model_reply", { round, reply });
        pushConv({ role: "assistant", content: reply });
        const act = parseAction(reply);
        logAI("parsed_action", { round, action: act?.action ?? "unparsed", tool: act?.tool });

        if (act && act.action === "tool") {
          formatRetries = 0;
          usedTools++;
          if (needsWriteConfirm(act.tool, autonomy)) {
            statusNote = "";
            const ok = await waitConfirm(act.tool, act.args);
            logAI("write_confirm", { tool: act.tool, args: act.args, allowed: ok });
            if (stopRequested) throw makeStopError("user");
            if (!ok) {
              deniedWrites++;
              const summary = `🚫 ${t("aiDenied")}：${describeWrite(act.tool, act.args)}`;
              messages = [...messages, { role: "tool", tool: act.tool, summary, ok: false }];
              pushConv({ role: "tool", tool: act.tool, content: "用户拒绝了这次写入/删除操作，不要重复同样的操作，也不要变相换成别的写入工具强行执行；直接尊重用户决定结束本轮并用 final 说明未做变更，或先问清用户想怎么处理。" });
              scrollBottom();
              continue;
            }
          }
          const r = await execTool(act.tool, act.args, ctx);
          logAI("tool_result", { tool: act.tool, ok: r.ok, summary: r.summary });
          messages = [...messages, { role: "tool", tool: act.tool, summary: r.summary, ok: r.ok }];
          pushConv({ role: "tool", tool: act.tool, content: r.result });
          toolMsgs.push({ role: "tool", tool: act.tool, summary: r.summary, ok: r.ok, wrote: !!r.wrote, content: r.result });
          if (r.changed) changedAny = true;
          if (r.wrote) writeCount++;
          scrollBottom();
          if (round === maxRounds) hitLimit = true;
          continue;
        }

        // final 动作（含截断救回的 final）
        if (act && act.action === "final") {
          // 用户明确要整理/写入文档却一次都没写成功：追问提醒（最多 2 次，防死循环，提示只给模型看）
          if (wantsWrite && writeCount === 0 && deniedWrites === 0 && nudgeCount < 2) {
            nudgeCount++;
            logAI("nudge_continue", { round });
            pushConv({ role: "user", content: "【继续执行提示】你刚才还没有执行任何写入/变更工具，但用户的要求看起来需要变更工作空间数据。请立即用对应工具执行：改已有文档用 update_doc，新建用 create_doc，改任务用 update_task/move_task，增删子任务/评论/标签/文件夹/关联用对应工具；删除类用户确认后即可执行。若你判断用户只是要文字回答而不需要改动数据，直接再次输出 final 给出完整答案。" });
            continue;
          }
          finalOutput = act.text.trim() + (act.repaired ? "\n\n_" + t("aiOutputTruncatedNote") + "_" : "");
          break;
        }

        // 解析失败：坏 JSON 走格式纠错重试（纠错提示只进 conv，不污染用户界面）
        if (looksLikeBrokenJson(reply)) {
          formatRetries++;
          logAI("format_retry", { round, count: formatRetries });
          if (formatRetries <= 3) {
            pushConv({ role: "user", content: "【格式纠正】你上一轮的输出不是完整合法的 JSON 动作（可能被长度截断）。请严格只输出一个完整 JSON 对象，不要 markdown 代码围栏：调工具用 {\"action\":\"tool\",\"tool\":\"...\",\"args\":{...}}，最终回答用 {\"action\":\"final\",\"text\":\"...\"}。若是在写文档，请改用 update_doc 分段写入，每次 content 不超过 800 字。" });
            continue;
          }
          fatalReason = "模型连续多次输出不完整的格式";
          break;
        }

        // 纯文本回复：若处于变更意图且还没写入成功，提醒一次继续用工具；否则视为正常文本答案直接展示
        if (wantsWrite && writeCount === 0 && deniedWrites === 0 && usedTools > 0 && nudgeCount < 1) {
          nudgeCount++;
          pushConv({ role: "user", content: "【继续执行提示】请确认你是否还需要调用工具完成用户的数据变更要求：若需要请立即用 JSON 输出对应工具调用（如 update_doc/update_task/delete_doc 等，不要只在文字里声称已完成）；若用户只要文字回答，请直接输出 {\"action\":\"final\",\"text\":\"完整Markdown答案\"}。" });
          continue;
        }
        finalOutput = reply.trim();
        break;
      }

      if (hitLimit && !finalOutput && !stopRequested) {
        logAI("round_limit", {});
        try {
          pushConv({ role: "user", content: "【收尾要求】已达最大执行轮次，不要再调用任何工具，立即用 {\"action\":\"final\",\"text\":\"...\"} 把目前已经查到的信息和已完成的操作整理成最终回答。" });
          const reply = await callModel(buildPrompt(system, conv), model, 1);
          const clean = extractCleanAnswer(reply);
          if (clean) finalOutput = clean + "\n\n_" + t("aiRoundLimit") + "_";
          else fatalReason = "收尾响应格式异常";
        } catch (e) {
          if (e?.stoppedByUser || stopRequested) stoppedByUser = true;
          else if (e?.modalCancelled) modalCancelled = true;
          else fatalReason = String(e?.message ?? e);
        }
      }
    } catch (e) {
      if (e?.stoppedByUser || stopRequested) stoppedByUser = true;
      else if (e?.modalCancelled) modalCancelled = true;
      else fatalReason = String(e?.message ?? e);
      logAI("loop_stopped", { reason: stoppedByUser ? "user_stop" : modalCancelled ? "modal_cancel" : fatalReason });
    } finally {
      statusNote = "";
      activeRequestId = null;
    }

    // 兜底产出：用户主动停止或取消授权弹窗时绝不再调模型（不纠缠弹窗），直接给本地成果摘要或停止说明；
    // 非取消类异常先尝试一次轻量收尾总结（流式优先），仍失败再用本地已收集成果摘要保底。
    if (!finalOutput) {
      const cancelled = stoppedByUser || modalCancelled;
      if (!cancelled && !stopRequested) {
        try {
          const model = await ensureModel();
          const finishPrompt = buildPrompt(system, [...conv, { role: "user", content: "【立即总结，不要再调用工具】刚才工具/格式执行遇到阻碍。请不要再调用任何工具，直接把目前已经掌握的信息整理成对用户友好的 Markdown 回答（不要输出工具 JSON，用 final 动作或直接输出 Markdown 正文均可）。" }]);
          const requestId = aiCompletionStreamCap() ? `ai-fin-${Date.now().toString(36)}` : "";
          const reply = requestId
            ? await aiGenerateTextStream({ configId: model.configId, model: model.model, prompt: finishPrompt, requestId })
            : await aiGenerateText({ configId: model.configId, model: model.model, prompt: finishPrompt });
          finalOutput = extractCleanAnswer(reply);
        } catch {
          // 再失败走本地摘要保底，绝不再弹窗纠缠
        }
      }
      if (!finalOutput) {
        const reasonLabel = stoppedByUser ? t("aiStoppedByUser") : modalCancelled ? t("aiModalCancelled") : (fatalReason || t("aiUnknownStop"));
        const localSummary = buildLocalSummary(reasonLabel, toolMsgs);
        if (localSummary) finalOutput = localSummary;
        else if (stoppedByUser) finalOutput = t("aiStoppedByUser");
        else if (modalCancelled) finalOutput = t("aiModalCancelled");
        else finalOutput = tf("aiFailedStart", { reason: fatalReason || t("aiUnknownStop") });
      }
    }

    messages = [...messages, { role: "assistant", content: finalOutput }];
    errorText = null;
    busy = false;
    statusNote = "";
    logAI("final_answer", { chars: finalOutput.length });
    if (!open) unread = true;
    if (changedAny) {
      refreshStoreQuietly(ws.id);
    }
    scrollBottom();
    flushAILogs();
  }

  function clearChat() {
    if (messages.length > 0) archiveSession(app.activeId);
    view = "chat";
    viewing = null;
  }
</script>

<svelte:window onpointerdown={onWindowPointerDown} />

{#if aiAvailable && activeWorkspace()}
  <!-- 悬浮球：拖动换位，点击开合 -->
  <button
    class="ai-fab"
    class:active={open}
    class:working={busy}
    style:right="{fabRight}px"
    style:bottom="{fabBottom}px"
    title={t("aiAssistant")}
    onpointerdown={startFabDrag}
  >
    <img class="fab-img" src={busy ? aiWorkingUrl : aiIdleUrl} alt={t("aiAssistant")} draggable="false" />
    {#if unread}<span class="fab-badge"></span>{/if}
  </button>

  {#if open}
    <div class="ai-panel" style:right="{fabRight}px" style:bottom="{fabBottom + 56}px">
      <div class="ai-head">
        <span class="ai-title"><Icon name="sparkles" size={24} />{t("aiAssistant")}</span>
        <span class="ai-scope" title={t("aiScopeHint")}>{scopeLabel}</span>
        <span class="ai-head-actions">
          {#if view === "chat"}
            <IconButton class="head-big" icon="history" size={22} label={t("aiHistory")} onclick={openHistory} />
          {:else}
            <button class="new-chat" onclick={() => { view = "chat"; viewing = null; }}><Icon name="chevron-right" rotate={180} size={11} />{t("aiBack")}</button>
          {/if}
          <IconButton icon="close" label={t("close")} onclick={() => (open = false)} />
        </span>
      </div>

      {#if view === "history"}
        <div class="ai-list">
          {#if historyLoading}
            <div class="ai-empty"><Loading inline delay={0} /></div>
          {:else if historyList.length === 0}
            <div class="ai-empty">{t("aiHistoryEmpty")}</div>
          {:else}
            <div class="his-toolbar">
              {#if clearConfirming}
                <div class="confirm-card clear-history-confirm">
                  <div class="cc-label">{t("aiClearHistoryConfirm")}</div>
                  <div class="cc-btns">
                    <button class="cc-deny" onclick={() => (clearConfirming = false)}>{t("cancel")}</button>
                    <button class="cc-allow" onclick={clearHistory}>{t("aiClearHistory")}</button>
                  </div>
                </div>
              {:else}
                <button class="his-clear" onclick={clearHistory}>{t("aiClearHistory")}</button>
              {/if}
            </div>
          {/if}
          {#each historyList as s (s.id)}
            <div class="his-row">
              <button class="his-main" onclick={() => openSession(s.id)}>
                <span class="his-title">{s.title}</span>
                <span class="his-meta">{fmtTime(s.updatedAt)} · {tf("aiMsgCount", { n: s.msgCount })}</span>
              </button>
              <IconButton icon="trash" danger label={t("delete")} onclick={() => deleteSession(s.id)} />
            </div>
          {/each}
        </div>
      {:else if view === "session" && viewing}
        <div class="ai-list" bind:this={listEl}>
          <div class="his-session-title">{viewing.title}</div>
          {#each viewing.messages as m, i (i)}
            {#if m.role === "user"}
              <div class="msg user">{m.content}</div>
            {:else if m.role === "assistant"}
              <div class="msg ai md">{@html mdToHtml(m.content)}</div>
            {:else}
              <div class="msg tool" class:failed={m.ok === false}>{m.summary ?? m.content}</div>
            {/if}
          {/each}
        </div>
        <div class="ai-inputbar">
          <button class="ai-send continue" onclick={continueSession}>{t("aiContinue")}</button>
          <button class="cc-deny" onclick={() => deleteSession(viewing.id)}>{t("delete")}</button>
        </div>
      {:else}
        <div class="ai-list" bind:this={listEl}>
          {#if messages.length === 0}
            <div class="ai-empty">{t("aiEmptyHint")}</div>
          {/if}
          {#each messages as m, i (i)}
            {#if m.role === "user"}
              <div class="msg user">{m.content}</div>
            {:else if m.role === "assistant"}
              <div class="msg ai md">{@html mdToHtml(m.content)}</div>
            {:else}
              <div class="msg tool" class:failed={m.ok === false}>{m.summary ?? m.content}</div>
            {/if}
          {/each}
          {#if pendingConfirm}
            <div class="confirm-card">
              <div class="cc-title">{t("aiConfirmTitle")}</div>
              <div class="cc-label">{pendingConfirm.label}</div>
              <div class="cc-btns">
                <button class="cc-allow" onclick={() => answerConfirm(true)}>{t("aiAllow")}</button>
                <button class="cc-deny" onclick={() => answerConfirm(false)}>{t("aiDeny")}</button>
              </div>
            </div>
          {/if}
          {#if busy && !pendingConfirm}
            <div class="msg thinking"><Loading inline delay={0} />{#if statusNote}<span class="status-note">{statusNote}</span>{/if}</div>
          {/if}
        </div>

        {#if showConsentTip}
          <div class="consent-tip">
            <span>{t("aiConsentTip")}</span>
            <button class="tip-close" aria-label={t("close")} onclick={dismissConsentTip}><Icon name="close" size={11} /></button>
          </div>
        {/if}

        <div class="ai-inputbar">
          <div class="input-card">
            <div class="input-col">
              {#if ctxItem}
                <div class="ctx-chip" title={t("aiCtxHint")}>
                  <span class="ctx-icon"><Icon name={ctxItem.kind === "task" ? "task" : ctxItem.kind === "doc" ? "doc" : "folder"} size={12} /></span>
                  <span class="ctx-title">{ctxItem.title}</span>
                  <button class="ctx-x" title={t("aiCtxRemove")} aria-label={t("aiCtxRemove")} onclick={() => (ctxItem = null)}><Icon name="close" size={10} /></button>
                </div>
              {/if}
              <textarea
                class="ai-textarea"
                bind:this={inputEl}
                rows="1"
                placeholder={t("aiInputPlaceholder")}
                bind:value={input}
                onkeydown={onInputKeydown}
              ></textarea>
            </div>
            <div class="input-actions">
              <div class="input-tools">
                <IconButton icon="plus" label={t("aiClearChatHint")} onclick={clearChat} />
                <div class="ai-inst">
                  <button
                    class="input-tool inst-trigger"
                    class:selected={!!activeInst}
                    title={t("aiInstruction")}
                    aria-expanded={instMenuOpen}
                    onclick={() => { instMenuOpen = !instMenuOpen; autonomyMenuOpen = false; }}
                  ><Icon name="sparkles" size={14} /><span>{activeInst ? activeInst.name : t("aiInstruction")}</span><Icon name="chevron-down" size={11} /></button>
                  {#if instMenuOpen}
                    <div class="input-menu inst-menu" role="menu">
                      {#if instructions.length === 0}
                        <div class="model-empty">{t("aiInstructionEmpty")}</div>
                      {:else}
                        <button role="menuitem" onclick={() => selectInstruction(null)}><span>{t("aiInstructionNone")}</span>{#if !activeInst}<Icon name="check" size={13} />{/if}</button>
                        {#each instructions as inst (inst.id)}
                          <button role="menuitem" onclick={() => selectInstruction(inst.id)}>
                            <span><strong>{inst.name}</strong></span>
                            {#if activeInstId === inst.id}<Icon name="check" size={13} />{/if}
                          </button>
                        {/each}
                      {/if}
                    </div>
                  {/if}
                </div>
                <div class="ai-autonomy">
                  <button
                    class="input-tool autonomy-trigger"
                    title={t("aiModeHint")}
                    aria-expanded={autonomyMenuOpen}
                    onclick={() => { autonomyMenuOpen = !autonomyMenuOpen; instMenuOpen = false; }}
                  ><Icon name="shield" size={14} /><span>{t(autonomy === "confirm" ? "aiAutonomyConfirm" : "aiAutonomyAuto")}</span><Icon name="chevron-down" size={11} /></button>
                  {#if autonomyMenuOpen}
                    <div class="input-menu autonomy-menu" role="menu">
                      <button role="menuitem" onclick={() => setAutonomy("confirm")}><span>{t("aiAutonomyConfirm")}</span>{#if autonomy === "confirm"}<Icon name="check" size={13} />{/if}</button>
                      <button role="menuitem" onclick={() => setAutonomy("auto")}><span>{t("aiAutonomyAuto")}</span>{#if autonomy === "auto"}<Icon name="check" size={13} />{/if}</button>
                    </div>
                  {/if}
                </div>
              </div>
              <div class="input-tools right">
                {#if busy}
                  <button class="ai-stop" aria-label={t("aiStop")} title={t("aiStop")} onclick={stopGeneration}><Icon name="close" size={13} /><span>{t("aiStop")}</span></button>
                {:else}
                  <span class="model-static" title={modelLabel}>{modelLabel}</span>
                  <button class="ai-send" disabled={!input.trim()} aria-label={t("aiSend")} title={t("aiSend")} onclick={send}><Icon name="send-up" size={17} /></button>
                {/if}
              </div>
            </div>
          </div>
        </div>
      {/if}
    </div>
  {/if}
{/if}

<style>
  .ai-fab {
    position: fixed; z-index: 500;
    width: 44px; height: 44px;
    border: none; cursor: grab;
    background: transparent;
    padding: 0;
    border-radius: 11px; /* 与图标的圆角方块同款弧度（≈25%） */
    box-shadow: 0 6px 20px rgba(37, 99, 235, 0.35);
    display: flex; align-items: center; justify-content: center;
    user-select: none; touch-action: none;
  }
  .ai-fab:hover { filter: brightness(1.08); }
  .ai-fab.active { outline: 2px solid color-mix(in srgb, var(--color-primary, #2563eb) 40%, transparent); }
  .fab-img {
    width: 100%; height: 100%; border-radius: 11px; display: block;
    pointer-events: none;
  }
  /* 干活中：呼吸光圈，和动图叠加强化"正在干活"的感知 */
  .ai-fab.working { animation: fab-pulse 1.6s ease-in-out infinite; }
  @keyframes fab-pulse {
    0%, 100% { box-shadow: 0 6px 20px rgba(37, 99, 235, 0.35), 0 0 0 0 rgba(37, 99, 235, 0.45); }
    50% { box-shadow: 0 6px 24px rgba(37, 99, 235, 0.6), 0 0 0 10px rgba(37, 99, 235, 0); }
  }
  .fab-badge {
    position: absolute; top: -2px; right: -2px;
    width: 12px; height: 12px; border-radius: 50%;
    background: #ef4444;
    border: 2px solid var(--color-background, #fff);
  }

  .ai-panel {
    position: fixed; z-index: 499;
    width: min(440px, calc(100vw - 24px)); height: min(600px, calc(100vh - 100px));
    display: flex; flex-direction: column;
    background: var(--color-background, #fff);
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: 16px;
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.22);
    overflow: hidden;
  }
  .ai-head {
    display: flex; align-items: center; gap: 6px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--color-border, #e4e4e7);
    background: var(--color-muted, #fafafa);
  }
  .ai-title { display: inline-flex; align-items: center; gap: 5px; font-size: 13px; font-weight: 600; }
  .ai-scope {
    font-size: 10px; padding: 1px 7px; border-radius: 8px; flex: none;
    background: color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent);
    color: var(--color-primary, #2563eb);
  }
  .ai-head-actions { margin-left: auto; display: inline-flex; align-items: center; gap: 2px; }
  .ai-head-actions :global(.head-big) { width: 38px; height: 38px; opacity: 0.78; }
  .new-chat {
    display: inline-flex; align-items: center; gap: 3px;
    border: 1px solid var(--color-border, #d4d4d8); background: none; cursor: pointer;
    font-size: 11px; padding: 3px 8px; border-radius: 10px; color: inherit; opacity: 0.75;
    white-space: nowrap;
  }
  .new-chat:hover { border-color: var(--color-primary, #2563eb); opacity: 1; }

  .ai-list { flex: 1; overflow-y: auto; padding: 14px 16px; display: flex; flex-direction: column; gap: 8px; }
  .ai-empty { text-align: center; opacity: 0.45; font-size: 12px; padding: 40px 16px; }
  .msg { max-width: 88%; padding: 7px 10px; border-radius: 10px; font-size: 12.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
  .msg.user {
    align-self: flex-end;
    background: color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent);
    color: inherit;
    border-bottom-right-radius: 4px;
  }
  .msg.ai {
    align-self: stretch;
    max-width: 100%;
    padding: 4px 2px;
    background: none;
    border-radius: 0;
  }
  .msg.tool {
    align-self: flex-start; max-width: 100%;
    padding: 3px 8px; font-size: 11px; opacity: 0.65;
    background: none; border: 1px dashed var(--color-border, #d4d4d8);
    border-radius: 6px;
  }
  .msg.tool.failed { color: #d97706; }
  .msg.thinking { align-self: flex-start; opacity: 0.65; font-size: 12px; background: none; display: inline-flex; align-items: center; gap: 6px; }
  .status-note { font-size: 11.5px; opacity: 0.85; }
  .consent-tip {
    display: flex; align-items: center; gap: 8px; margin: 0 12px 6px;
    padding: 6px 10px; font-size: 11.5px; line-height: 1.5;
    border: 1px solid color-mix(in srgb, var(--color-primary, #2563eb) 30%, transparent);
    background: color-mix(in srgb, var(--color-primary, #2563eb) 6%, transparent);
    border-radius: 8px; opacity: 0.92;
  }
  .consent-tip span { flex: 1; }
  .tip-close { border: none; background: none; cursor: pointer; padding: 2px; color: inherit; opacity: 0.6; flex: none; display: inline-flex; }
  .tip-close:hover { opacity: 1; }
  .ai-stop {
    display: inline-flex; align-items: center; gap: 4px; height: 32px; padding: 0 12px;
    border: 1px solid color-mix(in srgb, #ef4444 45%, transparent); border-radius: 16px;
    background: color-mix(in srgb, #ef4444 10%, transparent); color: #dc2626;
    cursor: pointer; font: inherit; font-size: 12px; font-weight: 500;
  }
  .ai-stop:hover { background: color-mix(in srgb, #ef4444 18%, transparent); }
  /* 助手气泡的 Markdown 渲染 */
  .msg.md :global(p) { margin: 4px 0; }
  .msg.md :global(h1), .msg.md :global(h2), .msg.md :global(h3), .msg.md :global(h4) { margin: 8px 0 4px; font-size: 13px; }
  .msg.md :global(ul), .msg.md :global(ol) { margin: 4px 0; padding-left: 18px; }
  .msg.md :global(li) { margin: 2px 0; }
  .msg.md :global(li.task) { list-style: none; margin-left: -14px; }
  .msg.md :global(li.task::before) { content: "☐ "; }
  .msg.md :global(li.task.done::before) { content: "☑ "; }
  .msg.md :global(code) { background: rgba(0,0,0,0.06); padding: 1px 4px; border-radius: 4px; font-size: 11.5px; }
  .msg.md :global(pre) { background: rgba(0,0,0,0.06); padding: 8px 10px; border-radius: 6px; overflow-x: auto; margin: 6px 0; }
  .msg.md :global(pre code) { background: none; padding: 0; }
  .msg.md :global(blockquote) { border-left: 3px solid var(--color-border, #d4d4d8); margin: 4px 0; padding: 2px 8px; opacity: 0.8; }
  .msg.md :global(table) { border-collapse: collapse; margin: 6px 0; font-size: 12px; }
  .msg.md :global(th), .msg.md :global(td) { border: 1px solid var(--color-border, #d4d4d8); padding: 3px 8px; text-align: left; }
  .msg.md :global(th) { background: rgba(0,0,0,0.04); }
  .msg.md :global(a) { color: var(--color-primary, #2563eb); }
  .msg.md :global(img) { max-width: 100%; border-radius: 6px; margin: 4px 0; }
  .msg.md :global(hr) { border: none; border-top: 1px solid var(--color-border, #d4d4d8); margin: 8px 0; }

  .confirm-card {
    align-self: stretch;
    border: 1px solid color-mix(in srgb, var(--color-primary, #2563eb) 40%, transparent);
    background: color-mix(in srgb, var(--color-primary, #2563eb) 5%, transparent);
    border-radius: 10px; padding: 10px;
  }
  .cc-title { font-size: 12px; font-weight: 600; margin-bottom: 4px; }
  .cc-label { font-size: 12px; opacity: 0.85; margin-bottom: 8px; }
  .cc-btns { display: flex; gap: 8px; }
  .cc-allow {
    border: none; cursor: pointer; font: inherit; font-size: 12px;
    background: var(--color-primary, #2563eb); color: var(--color-primary-foreground, #fff);
    padding: 4px 14px; border-radius: 6px;
  }
  .cc-deny {
    border: 1px solid var(--color-border, #d4d4d8); cursor: pointer; font: inherit; font-size: 12px;
    background: none; padding: 4px 14px; border-radius: 6px;
  }

  /* 历史会话 */
  .his-row { display: flex; align-items: center; gap: 4px; }
  .his-main {
    flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px;
    border: 1px solid var(--color-border, #e4e4e7); background: none; cursor: pointer;
    border-radius: 8px; padding: 7px 10px; text-align: left;
  }
  .his-main:hover { border-color: var(--color-primary, #2563eb); }
  .his-title { font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .his-meta { font-size: 11px; opacity: 0.5; }
  .his-session-title { font-size: 12px; font-weight: 600; opacity: 0.6; padding: 2px 4px; }
  .his-toolbar { display: flex; justify-content: flex-end; }
  .clear-history-confirm { width: 100%; }
  .his-clear {
    border: none; background: none; cursor: pointer;
    font-size: 11px; opacity: 0.5; padding: 2px 6px; border-radius: 6px;
  }
  .his-clear:hover { opacity: 1; color: #dc2626; background: color-mix(in srgb, #dc2626 8%, transparent); }
  .ai-send.continue { flex: 1; width: auto; border-radius: var(--radius-md, 8px); }

  .ai-inputbar { display: flex; gap: 8px; align-items: flex-end; padding: 8px 12px 12px; }
  .input-card {
    width: 100%; padding: 9px 10px 7px;
    border: 1px solid var(--color-border, #d4d4d8); border-radius: 14px;
    background: var(--color-background, #fff);
    box-shadow: 0 3px 12px rgba(0, 0, 0, 0.05);
  }
  .input-card:focus-within { border-color: color-mix(in srgb, var(--color-primary, #2563eb) 55%, transparent); }
  .input-col { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
  .ctx-chip {
    display: inline-flex; align-items: center; gap: 4px; align-self: flex-start;
    max-width: 100%; font-size: 11px; padding: 3px 7px;
    border: 1px solid color-mix(in srgb, var(--color-primary, #2563eb) 30%, transparent);
    background: color-mix(in srgb, var(--color-primary, #2563eb) 7%, transparent);
    border-radius: 8px;
  }
  .ctx-icon { flex: none; }
  .ctx-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ctx-x {
    border: none; background: none; cursor: pointer; opacity: 0.5;
    padding: 0 2px; line-height: 1; font-size: 12px; flex: none;
  }
  .ctx-x:hover { opacity: 1; }
  .ai-textarea {
    display: block; width: 100%; min-height: 26px; max-height: 120px; resize: none;
    padding: 2px; border: none; outline: none; overflow-y: auto;
    font: inherit; font-size: 13px; line-height: 1.55;
    background: transparent; color: inherit;
  }
  .input-actions { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-top: 6px; }
  .input-tools { display: flex; align-items: center; gap: 4px; min-width: 0; }
  .input-tools.right { justify-content: flex-end; }
  .input-tool {
    display: inline-flex; align-items: center; gap: 4px; height: 28px; min-width: 0;
    padding: 0 6px; border: none; border-radius: 7px; background: none; color: inherit;
    cursor: pointer; font: inherit; font-size: 11.5px; opacity: 0.72;
  }
  .input-tool:hover, .input-tool[aria-expanded=true] { opacity: 1; background: color-mix(in srgb, var(--color-primary, #2563eb) 9%, transparent); }
  .ai-autonomy, .ai-inst { position: relative; min-width: 0; }
  .inst-trigger { max-width: 150px; }
  .inst-trigger span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .inst-trigger.selected { opacity: 1; color: var(--color-primary, #2563eb); }
  .autonomy-trigger span { white-space: nowrap; }
  .inst-menu { width: 200px; max-height: 220px; overflow-y: auto; }
  /* 模型只读展示：渠道与模型由 DBX 设置决定，面板内不提供选择 */
  .model-static {
    font-size: 11.5px; opacity: 0.55; max-width: 150px; padding: 0 6px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    user-select: none; cursor: default;
  }
  .input-menu {
    position: absolute; bottom: calc(100% + 8px); left: 0; z-index: 30;
    min-width: 148px; padding: 5px;
    border: 1px solid var(--color-border, #e4e4e7); border-radius: 10px;
    background: var(--color-background, #fff); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.16);
  }
  .input-menu button {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    width: 100%; padding: 7px 9px; border: none; border-radius: 6px;
    background: none; color: inherit; cursor: pointer; text-align: left; font: inherit; font-size: 12px;
  }
  .input-menu button:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 9%, transparent); }
  .input-menu button > span { min-width: 0; }
  .input-menu strong { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 500; }
  .model-empty { max-width: 210px; padding: 8px; font-size: 11px; line-height: 1.5; opacity: 0.6; }
  .ai-send {
    display: inline-flex; align-items: center; justify-content: center; flex: none;
    width: 32px; height: 32px; padding: 0; border: none; border-radius: 50%;
    cursor: pointer; font: inherit; font-size: 12px;
    background: var(--color-foreground, #18181b); color: var(--color-background, #fff);
    transition: transform 120ms, opacity 120ms;
  }
  .ai-send:hover:not(:disabled) { transform: translateY(-1px); }
  .ai-send:disabled { opacity: 0.28; cursor: default; }
</style>
