<script>
  // 悬浮 AI 助手：右下角可拖拽悬浮球 + 展开式会话面板。
  // 单会话多轮 Agent：generateText 程序化连调（排查经验 #21），
  // 读工具自由调，写工具按「需我确认 / 完全自动」门禁（doc/AI功能规划.md）。
  // 栏目范围：按当前页签裁剪 AI 可读/可写范围（概览=全空间，任务=任务+其关联内容，
  // 文档/资料=仅本栏目）；打开的任务/文档/资料默认带入上下文（可移除）。
  // 会话生命周期：失去焦点（切页签/打开任务/文档/资料/切空间）时归档到历史并开新会话，
  // 但运行中或有未读结果时保留；历史会话存数据目录 ai_sessions 表，可查看/继续。
  import { onMount, untrack } from "svelte";
  import { app, activeWorkspace, reloadBoardQuietly } from "./store.svelte.js";
  import { rpc, aiCaps, aiListModels, pickDefaultModel, aiGenerateText, loadUiState, saveUiState } from "./bridge.js";
  import { DEFAULT_AGENT_ROUNDS, isWriteTool, scopeOfTab, buildSystemPrompt, buildPrompt, parseAction, execTool, describeWrite, logAI, flushAILogs } from "./ai/agent.js";
  import { mdToHtml } from "./ai/mdview.js";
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
  let viewing = $state(null);        // { id, title, messages, updatedAt }

  // 模型缓存（一次会话只取一次）
  let modelCache = null;
  async function ensureModel() {
    if (modelCache) return modelCache;
    const models = await aiListModels();
    modelCache = pickDefaultModel(models);
    if (!modelCache) throw new Error(t("aiNoModel"));
    return modelCache;
  }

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
  });

  function setAutonomy(mode) {
    autonomy = mode;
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
    if (ctxItem || messages.length > 0) return;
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
        }
      }
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  // 点击窗体/悬浮球以外 → 自动收起，后台继续干活
  function onWindowPointerDown(e) {
    if (!open) return;
    if (e.target.closest(".ai-panel") || e.target.closest(".ai-fab")) return;
    open = false;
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
    view = "history";
    historyLoading = true;
    try {
      const res = await rpc("ai/sessionList", { workspaceId: app.activeId });
      historyList = res.sessions ?? [];
    } catch {
      historyList = [];
    } finally {
      historyLoading = false;
    }
  }

  async function openSession(id) {
    try {
      const res = await rpc("ai/sessionGet", { id });
      viewing = res.session;
      view = "session";
    } catch {
      // 会话可能刚被删
    }
  }

  async function continueSession() {
    const s = viewing;
    if (!s) return;
    if (messages.length > 0 && !busy) await archiveSession(app.activeId);
    messages = Array.isArray(s.messages) ? s.messages : [];
    viewing = null;
    view = "chat";
    ctxItem = null;
    errorText = null;
    try { await rpc("ai/sessionDelete", { id: s.id }); } catch { /* 忽略 */ }
    scrollBottom();
  }

  async function deleteSession(id) {
    try { await rpc("ai/sessionDelete", { id }); } catch { /* 忽略 */ }
    historyList = historyList.filter((s) => s.id !== id);
    if (viewing?.id === id) { viewing = null; view = "history"; }
  }

  async function clearHistory() {
    if (!confirm(t("aiClearHistoryConfirm"))) return;
    try { await rpc("ai/sessionClear", { workspaceId: app.activeId }); } catch { /* 忽略 */ }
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
  async function send() {
    const q = input.trim();
    const ws = activeWorkspace();
    if (!q || busy || !ws) return;
    input = "";
    errorText = null;
    messages = [...messages, { role: "user", content: q }];
    busy = true;
    scrollBottom();

    const system = buildSystemPrompt(ws.name, scope, ctxItem?.text ?? "");
    const ctx = { workspaceId: ws.id, scope, linked: null };
    let changedAny = false;
    logAI("user_question", { workspace: ws.name, question: q, autonomy, scope, hasContext: !!ctxItem });
    try {
      const model = await ensureModel();
      let hitLimit = false;
      for (let round = 1; round <= maxRounds; round++) {
        const reply = String(await aiGenerateText({ configId: model.configId, model: model.model, prompt: buildPrompt(system, messages) }) ?? "");
        logAI("model_reply", { round, reply });
        const act = parseAction(reply);
        logAI("parsed_action", { round, action: act?.action ?? "unparseable_as_final", tool: act?.tool, note: act?.note });
        if (!act || act.action === "final") {
          const finalText = act?.text?.trim() || reply;
          messages = [...messages, { role: "assistant", content: finalText }];
          logAI("final_answer", { round, chars: finalText.length });
          break;
        }
        // 工具动作
        if (isWriteTool(act.tool) && autonomy === "confirm") {
          const ok = await waitConfirm(act.tool, act.args);
          logAI("write_confirm", { tool: act.tool, args: act.args, allowed: ok });
          if (!ok) {
            messages = [...messages, { role: "tool", tool: act.tool, summary: `🚫 ${t("aiDenied")}：${describeWrite(act.tool, act.args)}`, content: "用户拒绝了这次写入操作，不要重复同样的写入；可以继续读取或直接回答。" }];
            scrollBottom();
            continue;
          }
        }
        const r = await execTool(act.tool, act.args, ctx);
        logAI("tool_result", { tool: act.tool, ok: r.ok, summary: r.summary });
        messages = [...messages, { role: "tool", tool: act.tool, summary: r.summary, ok: r.ok, content: r.result }];
        if (r.changed) changedAny = true;
        scrollBottom();
        if (round === maxRounds) hitLimit = true;
      }
      // 撞上限不代表没收获：强制收尾一轮，让模型把已读到的内容当场总结出来
      if (hitLimit) {
        logAI("round_limit", {});
        messages = [...messages, { role: "tool", tool: "system", summary: "", content: "【系统】已达最大执行轮次。不要再用 JSON 调用任何工具，直接用 Markdown 把目前已经查到的信息总结成最终回答（用 final 动作或纯文本均可）。" }];
        const reply = String(await aiGenerateText({ configId: model.configId, model: model.model, prompt: buildPrompt(system, messages) }) ?? "");
        logAI("model_reply", { round: "final-forced", reply });
        const act = parseAction(reply);
        const finalText = act?.text?.trim() || reply;
        messages = [...messages, { role: "assistant", content: finalText + "\n\n_" + t("aiRoundLimit") + "_" }];
        logAI("final_answer", { round: "final-forced", chars: finalText.length });
      }
    } catch (e) {
      errorText = String(e?.message ?? e);
      logAI("error", { message: errorText });
      messages = [...messages, { role: "assistant", content: "⚠️ " + errorText }];
    } finally {
      busy = false;
      if (!open) unread = true;   // 后台干完活，亮红点等用户来看
      if (changedAny) reloadBoardQuietly();
      scrollBottom();
      flushAILogs();
    }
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
        <span class="ai-title">✨ {t("aiAssistant")}</span>
        <span class="ai-scope" title={t("aiScopeHint")}>{scopeLabel}</span>
        <span class="ai-modes" title={t("aiModeHint")}>
          <button class="mode" class:on={autonomy === "confirm"} onclick={() => setAutonomy("confirm")}>{t("aiAutonomyConfirm")}</button>
          <button class="mode" class:on={autonomy === "auto"} onclick={() => setAutonomy("auto")}>{t("aiAutonomyAuto")}</button>
        </span>
        {#if view === "chat"}
          <button class="icon-btn" title={t("aiHistory")} onclick={openHistory}>🕘</button>
          <button class="new-chat" title={t("aiClearChatHint")} onclick={clearChat}>＋ {t("aiClearChat")}</button>
        {:else}
          <button class="new-chat" onclick={() => { view = "chat"; viewing = null; }}>← {t("aiBack")}</button>
        {/if}
        <button class="icon-btn" title={t("cancel")} onclick={() => (open = false)}>×</button>
      </div>

      {#if view === "history"}
        <div class="ai-list">
          {#if historyLoading}
            <div class="ai-empty">…</div>
          {:else if historyList.length === 0}
            <div class="ai-empty">{t("aiHistoryEmpty")}</div>
          {:else}
            <div class="his-toolbar">
              <button class="his-clear" onclick={clearHistory}>{t("aiClearHistory")}</button>
            </div>
          {/if}
          {#each historyList as s (s.id)}
            <div class="his-row">
              <button class="his-main" onclick={() => openSession(s.id)}>
                <span class="his-title">{s.title}</span>
                <span class="his-meta">{fmtTime(s.updatedAt)} · {tf("aiMsgCount", { n: s.msgCount })}</span>
              </button>
              <button class="icon-btn" title={t("delete")} onclick={() => deleteSession(s.id)}>×</button>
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
            <div class="msg thinking">{t("aiThinking")}</div>
          {/if}
        </div>

        <div class="ai-inputbar">
          <div class="input-col">
            {#if ctxItem}
              <div class="ctx-chip" title={t("aiCtxHint")}>
                <span class="ctx-icon">{ctxItem.kind === "task" ? "📋" : ctxItem.kind === "doc" ? "📄" : "🗂"}</span>
                <span class="ctx-title">{ctxItem.title}</span>
                <button class="ctx-x" title={t("aiCtxRemove")} onclick={() => (ctxItem = null)}>×</button>
              </div>
            {/if}
            <textarea
              class="ai-textarea"
              rows="2"
              placeholder={t("aiInputPlaceholder")}
              bind:value={input}
              onkeydown={onInputKeydown}
            ></textarea>
          </div>
          <button class="ai-send" disabled={busy || !input.trim()} onclick={send}>{t("aiSend")}</button>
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
    width: min(420px, calc(100vw - 24px)); height: min(560px, calc(100vh - 100px));
    display: flex; flex-direction: column;
    background: var(--color-background, #fff);
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-lg, 12px);
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.22);
    overflow: hidden;
  }
  .ai-head {
    display: flex; align-items: center; gap: 6px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--color-border, #e4e4e7);
    background: var(--color-muted, #fafafa);
  }
  .ai-title { font-size: 13px; font-weight: 600; }
  .ai-scope {
    font-size: 10px; padding: 1px 7px; border-radius: 8px; flex: none;
    background: color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent);
    color: var(--color-primary, #2563eb);
  }
  .ai-modes {
    margin-left: auto; display: inline-flex;
    border: 1px solid var(--color-border, #d4d4d8); border-radius: 10px; overflow: hidden;
  }
  .mode {
    border: none; background: none; cursor: pointer;
    font-size: 11px; padding: 3px 8px; color: inherit; opacity: 0.6;
  }
  .mode.on {
    background: color-mix(in srgb, var(--color-primary, #2563eb) 14%, transparent);
    opacity: 1; font-weight: 600;
  }
  .icon-btn {
    border: none; background: none; cursor: pointer;
    opacity: 0.5; padding: 1px 5px; border-radius: 4px; line-height: 1; font-size: 13px;
  }
  .icon-btn:hover { opacity: 1; background: var(--color-border, #e4e4e7); }
  .new-chat {
    border: 1px solid var(--color-border, #d4d4d8); background: none; cursor: pointer;
    font-size: 11px; padding: 3px 8px; border-radius: 10px; color: inherit; opacity: 0.75;
    white-space: nowrap;
  }
  .new-chat:hover { border-color: var(--color-primary, #2563eb); opacity: 1; }

  .ai-list { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 6px; }
  .ai-empty { text-align: center; opacity: 0.45; font-size: 12px; padding: 40px 16px; }
  .msg { max-width: 88%; padding: 7px 10px; border-radius: 10px; font-size: 12.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
  .msg.user {
    align-self: flex-end;
    background: var(--color-primary, #2563eb);
    color: var(--color-primary-foreground, #fff);
    border-bottom-right-radius: 3px;
  }
  .msg.ai {
    align-self: flex-start;
    background: var(--color-muted, #f4f4f5);
    border-bottom-left-radius: 3px;
  }
  .msg.tool {
    align-self: flex-start; max-width: 100%;
    padding: 3px 8px; font-size: 11px; opacity: 0.65;
    background: none; border: 1px dashed var(--color-border, #d4d4d8);
    border-radius: 6px;
  }
  .msg.tool.failed { color: #d97706; }
  .msg.thinking { align-self: flex-start; opacity: 0.5; font-size: 12px; background: none; }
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
  .his-clear {
    border: none; background: none; cursor: pointer;
    font-size: 11px; opacity: 0.5; padding: 2px 6px; border-radius: 6px;
  }
  .his-clear:hover { opacity: 1; color: #dc2626; background: color-mix(in srgb, #dc2626 8%, transparent); }
  .ai-send.continue { flex: 1; }

  /* 上下文 chip */
  .input-col { flex: 1; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .ctx-chip {
    display: inline-flex; align-items: center; gap: 4px; align-self: flex-start;
    max-width: 100%;
    font-size: 11px; padding: 2px 6px;
    border: 1px solid color-mix(in srgb, var(--color-primary, #2563eb) 35%, transparent);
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

  .ai-inputbar {
    display: flex; gap: 8px; align-items: flex-end;
    padding: 8px 10px; border-top: 1px solid var(--color-border, #e4e4e7);
  }
  .ai-textarea {
    flex: 1; width: 100%; resize: none; font: inherit; font-size: 12.5px;
    padding: 6px 8px; max-height: 120px;
    border: 1px solid var(--color-border, #d4d4d8);
    border-radius: var(--radius-md, 8px);
    background: var(--color-background, #fff); color: inherit;
    outline: none;
  }
  .ai-textarea:focus { border-color: var(--color-primary, #2563eb); }
  .ai-send {
    border: none; cursor: pointer; font: inherit; font-size: 12px;
    background: var(--color-primary, #2563eb); color: var(--color-primary-foreground, #fff);
    padding: 7px 14px; border-radius: var(--radius-md, 8px);
  }
  .ai-send:disabled { opacity: 0.5; cursor: default; }
</style>
