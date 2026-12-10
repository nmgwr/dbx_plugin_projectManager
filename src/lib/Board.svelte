<script>
  import {
    app, tasksOf, createTask, openTask, moveTask,
    createColumn, renameColumn, deleteColumn, reorderColumns,
  } from "./store.svelte.js";
  import { t, tf } from "./i18n.js";
  import TaskDrawer from "./TaskDrawer.svelte";
  import ContextMenu from "./ContextMenu.svelte";

  // ---- 指针拖拽（pointer-based，webview/沙箱内稳定，拖拽过程完全跟手）----
  // drag: { kind: "task"|"column", id, x, y, width, started }
  let drag = $state(null);
  let dropTarget = $state(null); // 任务落点 { columnId, beforeId }
  let colDrop = $state(null);    // 列落点 { beforeId }

  // 拖拽刚结束时抑制紧随其后的 click，避免拖动卡片后误开抽屉
  let justDragged = false;
  let menu = $state(null);   // 右键菜单

  // 右键：列头（新建任务/重命名/删除列/新建列）；卡片（打开/删除）
  function openColMenu(e, col) {
    e.preventDefault();
    menu = {
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: t("addTask"), action: () => { addingInCol = col.id; newTaskTitle = ""; } },
        { label: t("rename"), action: () => startEditCol(col) },
        { label: t("addColumn"), action: () => { addingCol = true; newColName = ""; } },
        { separator: true },
        { label: t("delete"), danger: true, action: () => (confirmingColId = col.id) },
      ],
    };
  }

  function openTaskMenu(e, task) {
    e.preventDefault();
    menu = {
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: t("openTaskCard"), action: () => openTask(task.id) },
        { label: t("delete"), danger: true, action: () => deleteTask(task.id) },
      ],
    };
  }

  // ---- 行内编辑 ----
  let addingInCol = $state(null);
  let newTaskTitle = $state("");
  let editingColId = $state(null);
  let editColName = $state("");
  let confirmingColId = $state(null);
  let addingCol = $state(false);
  let newColName = $state("");

  const priorityColors = { low: "#22c55e", medium: "#eab308", high: "#f97316", urgent: "#dc2626" };

  const isEmptyBoard = $derived(app.tasks.length === 0);

  // 截止日期状态：逾期红 / 今天橙（doc/交互设计.md 第 6 节）
  function dueStatus(task) {
    if (!task.dueDate) return null;
    const today = new Date();
    const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    if (task.dueDate < ymd) return "overdue";
    if (task.dueDate === ymd) return "today";
    return "future";
  }
  const dragTask = $derived(drag?.kind === "task" ? app.tasks.find((x) => x.id === drag.id) : null);
  const dragColumn = $derived(drag?.kind === "column" ? app.columns.find((x) => x.id === drag.id) : null);

  // ---------- 通用指针拖拽 ----------

  function beginDrag(e, kind, id, width) {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let pending = { kind, id, x: startX, y: startY, width, started: false };

    function onMove(ev) {
      if (!pending.started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      pending.started = true;
      drag = { ...pending, x: ev.clientX, y: ev.clientY };
      if (kind === "task") updateTaskDrop(ev.clientX, ev.clientY, id);
      else updateColumnDrop(ev.clientX, ev.clientY, id);
    }
    function onUp(ev) {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (pending.started) {
        justDragged = true;
        setTimeout(() => (justDragged = false), 80);
        if (kind === "task") {
          const target = dropTarget;
          if (target) moveTask(id, target.columnId, target.beforeId);
        } else if (colDrop) {
          applyColumnDrop(id);
        }
      }
      drag = null;
      dropTarget = null;
      colDrop = null;
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  function updateTaskDrop(x, y, taskId) {
    const ghost = document.querySelector(".drag-ghost");
    if (ghost) ghost.style.display = "none";
    const el = document.elementFromPoint(x, y);
    if (ghost) ghost.style.display = "";
    let body = el?.closest?.(".col-body");
    if (!body) {
      // 落在列内但不在卡片列表区（如「新建任务」按钮、列头、列 padding）：视为放到列尾。
      const col = el?.closest?.(".column");
      body = col?.querySelector?.(".col-body") ?? null;
      if (body) {
        if (dropTarget?.columnId !== body.dataset.columnId || dropTarget?.beforeId !== null) {
          dropTarget = { columnId: body.dataset.columnId, beforeId: null };
        }
        return;
      }
    }
    if (!body) {
      dropTarget = null;
      return;
    }
    const columnId = body.dataset.columnId;
    const card = el.closest(".card");
    let beforeId = null;
    if (card && card.dataset.taskId !== taskId) {
      const rect = card.getBoundingClientRect();
      beforeId = y < rect.top + rect.height / 2 ? card.dataset.taskId : nextTaskId(columnId, card.dataset.taskId);
    }
    if (dropTarget?.columnId !== columnId || dropTarget?.beforeId !== beforeId) {
      dropTarget = { columnId, beforeId };
    }
  }

  function nextTaskId(columnId, afterId) {
    const list = tasksOf(columnId);
    const i = list.findIndex((x) => x.id === afterId);
    return list[i + 1]?.id ?? null;
  }

  function updateColumnDrop(x, y, columnId) {
    const ghost = document.querySelector(".drag-ghost");
    if (ghost) ghost.style.display = "none";
    const el = document.elementFromPoint(x, y);
    if (ghost) ghost.style.display = "";
    const colEl = el?.closest?.(".column");
    if (!colEl) {
      colDrop = null;
      return;
    }
    const targetId = colEl.dataset.columnId;
    if (targetId === columnId) {
      colDrop = null;
      return;
    }
    const rect = colEl.getBoundingClientRect();
    const beforeId = x < rect.left + rect.width / 2 ? targetId : nextColId(targetId);
    if (colDrop?.beforeId !== beforeId) colDrop = { beforeId };
  }

  function nextColId(colId) {
    const i = app.columns.findIndex((c) => c.id === colId);
    return app.columns[i + 1]?.id ?? "end";
  }

  function applyColumnDrop(columnId) {
    const ids = app.columns.map((c) => c.id).filter((id) => id !== columnId);
    const at = !colDrop || colDrop.beforeId === "end" ? ids.length : ids.indexOf(colDrop.beforeId);
    ids.splice(at < 0 ? ids.length : at, 0, columnId);
    reorderColumns(ids);
  }

  // ---------- 任务 ----------

  async function submitNewTask(columnId) {
    const title = newTaskTitle.trim();
    if (title) await createTask(columnId, title);
    newTaskTitle = "";
    // 保持输入框继续开，方便连续录入；Esc 或空失焦关闭。
  }

  // ---------- 列 ----------

  async function submitNewColumn() {
    const name = newColName.trim();
    if (name) await createColumn(name);
    newColName = "";
    addingCol = false;
  }

  function startEditCol(col) {
    editingColId = col.id;
    editColName = col.name;
  }

  async function submitEditCol() {
    const name = editColName.trim();
    if (name && editingColId) await renameColumn(editingColId, name);
    editingColId = null;
  }

  function onKeydown(e, submit, cancel) {
    if (e.key === "Enter") submit();
    if (e.key === "Escape") cancel();
  }
</script>

<div class="board-wrap">
  {#if isEmptyBoard && app.columns.length > 0}
    <div class="board-hint">{t("emptyBoard")} · {t("emptyBoardHint")}</div>
  {/if}

  <div class="board" role="list">
    {#each app.columns as col (col.id)}
      <section
        class="column"
        data-column-id={col.id}
        class:col-drop-before={colDrop?.beforeId === col.id}
        class:col-drop-end={colDrop?.beforeId === "end" && app.columns.at(-1)?.id === col.id}
      >
        <header
          class="col-header"
          role="button"
          tabindex="0"
          onpointerdown={(e) => {
            if (e.target.closest("button, input")) return;
            beginDrag(e, "column", col.id, 160);
          }}
          oncontextmenu={(e) => openColMenu(e, col)}
        >
          {#if editingColId === col.id}
            <!-- svelte-ignore a11y_autofocus -->
            <input
              class="input"
              autofocus
              bind:value={editColName}
              onkeydown={(e) => onKeydown(e, submitEditCol, () => (editingColId = null))}
              onblur={submitEditCol}
            />
          {:else}
            <!-- 双击列名就地编辑（doc/交互设计.md 第 2 节） -->
            <span class="col-name" role="button" tabindex="0" ondblclick={() => startEditCol(col)}>{col.name}</span>
            <span class="count">{tasksOf(col.id).length}</span>
            <span class="col-actions">
              <button class="icon-btn" title={t("rename")} onclick={() => startEditCol(col)}>✎</button>
              <button class="icon-btn danger" title={t("delete")} onclick={() => (confirmingColId = col.id)}>×</button>
            </span>
          {/if}
        </header>

        {#if confirmingColId === col.id}
          <div class="confirm">
            <span class="confirm-text">{tf("deleteColumnConfirm", { name: col.name })}</span>
            <div class="confirm-btns">
              <button class="btn-danger" onclick={() => { deleteColumn(col.id); confirmingColId = null; }}>{t("delete")}</button>
              <button class="btn-ghost" onclick={() => (confirmingColId = null)}>{t("cancel")}</button>
            </div>
          </div>
        {/if}

        <div class="col-body" data-column-id={col.id} role="list">
          {#each tasksOf(col.id) as task (task.id)}
            {#if dropTarget?.columnId === col.id && dropTarget?.beforeId === task.id && dragTask && drag.id !== task.id}
              <div class="placeholder"></div>
            {/if}
            <article
              class="card"
              class:dragging={drag?.kind === "task" && drag.id === task.id}
              data-task-id={task.id}
              role="listitem"
              tabindex="0"
              onpointerdown={(e) => {
                if (e.target.closest("button")) return;
                beginDrag(e, "task", task.id, e.currentTarget.offsetWidth);
              }}
              onclick={() => { if (!justDragged) openTask(task.id); }}
              oncontextmenu={(e) => openTaskMenu(e, task)}
              onkeydown={(e) => e.key === "Enter" && openTask(task.id)}
            >
              <span class="prio" style:background={priorityColors[task.priority] ?? "transparent"}></span>
              <div class="card-main">
                <span class="card-title">{task.title}</span>
                {#if (task.labels?.length ?? 0) > 0 || task.subtaskTotal > 0 || task.commentCount > 0 || task.linkCount > 0 || task.dueDate || task.assignee}
                  <div class="card-badges">
                    {#each task.labels ?? [] as lb (lb.id)}
                      <span class="badge label" style:--chip={lb.color || "#6b7280"}>{lb.name}</span>
                    {/each}
                    {#if task.assignee}
                      <span class="badge assignee">👤 {task.assignee}</span>
                    {/if}
                    {#if task.subtaskTotal > 0}
                      <span class="badge" class:done={task.subtaskDone === task.subtaskTotal}>☑ {task.subtaskDone}/{task.subtaskTotal}</span>
                    {/if}
                    {#if task.commentCount > 0}
                      <span class="badge">💬 {task.commentCount}</span>
                    {/if}
                    {#if task.linkCount > 0}
                      <span class="badge">📎 {task.linkCount}</span>
                    {/if}
                    {#if task.dueDate}
                      <span class="badge" class:overdue={dueStatus(task) === "overdue"} class:today={dueStatus(task) === "today"}>
                        {dueStatus(task) === "overdue" ? "⚠ " : "📅 "}{task.dueDate.slice(5)}
                      </span>
                    {/if}
                  </div>
                {/if}
              </div>
            </article>
          {/each}
          {#if dropTarget?.columnId === col.id && dropTarget?.beforeId === null && dragTask}
            <div class="placeholder"></div>
          {/if}
        </div>

        {#if addingInCol === col.id}
          <div class="composer">
            <!-- svelte-ignore a11y_autofocus -->
            <input
              class="input"
              autofocus
              placeholder={t("taskTitle")}
              bind:value={newTaskTitle}
              onkeydown={(e) => onKeydown(e, () => submitNewTask(col.id), () => { addingInCol = null; newTaskTitle = ""; })}
              onblur={() => { if (!newTaskTitle.trim()) addingInCol = null; else submitNewTask(col.id); }}
            />
          </div>
        {:else}
          <button class="add-task" onclick={() => { addingInCol = col.id; newTaskTitle = ""; }}>＋ {t("addTask")}</button>
        {/if}
      </section>
    {/each}

    {#if addingCol}
      <div class="column new-col">
        <!-- svelte-ignore a11y_autofocus -->
        <input
          class="input"
          autofocus
          placeholder={t("columnName")}
          bind:value={newColName}
          onkeydown={(e) => onKeydown(e, submitNewColumn, () => (addingCol = false))}
          onblur={submitNewColumn}
        />
      </div>
    {:else}
      <button class="add-col" onclick={() => { addingCol = true; newColName = ""; }}>＋ {t("addColumn")}</button>
    {/if}
  </div>

  <!-- 拖拽中的跟随幻影（pointer-events:none，不挡落点计算） -->
  {#if drag?.started && dragTask}
    <div class="drag-ghost card" style:left="{drag.x + 8}px" style:top="{drag.y + 6}px" style:width="{drag.width}px">
      <span class="prio" style:background={priorityColors[dragTask.priority] ?? "transparent"}></span>
      <span class="card-title">{dragTask.title}</span>
    </div>
  {/if}
  {#if drag?.started && dragColumn}
    <div class="drag-ghost col-ghost" style:left="{drag.x + 8}px" style:top="{drag.y + 6}px">
      {dragColumn.name}
    </div>
  {/if}

  <TaskDrawer />
  {#if menu}
    <ContextMenu x={menu.x} y={menu.y} items={menu.items} onclose={() => (menu = null)} />
  {/if}
</div>

<style>
  .board-wrap { flex: 1; display: flex; flex-direction: column; min-height: 0; }
  .board-hint {
    margin: 10px 16px 0; padding: 8px 12px;
    border: 1px dashed var(--color-border, #d4d4d8);
    border-radius: var(--radius-md, 6px);
    opacity: 0.65; font-size: 12px;
  }
  .board {
    flex: 1; display: flex; gap: 12px; align-items: flex-start;
    overflow-x: auto; padding: 12px 16px 16px;
  }

  .column {
    width: 264px; flex: none;
    background: var(--color-muted, #fafafa);
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-lg, 10px);
    display: flex; flex-direction: column;
    max-height: 100%;
  }
  .column.col-drop-before { box-shadow: -3px 0 0 var(--color-primary, #2563eb); }
  .column.col-drop-end { box-shadow: 3px 0 0 var(--color-primary, #2563eb); }

  .col-header {
    display: flex; align-items: center; gap: 6px;
    padding: 10px 10px 6px; cursor: grab; user-select: none;
    touch-action: none;
  }
  .col-header:active { cursor: grabbing; }
  .col-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .count { opacity: 0.45; font-size: 11px; }
  .col-actions { margin-left: auto; display: none; gap: 2px; }
  .column:hover .col-actions { display: inline-flex; }

  .col-body { flex: 1; overflow-y: auto; padding: 4px 8px; min-height: 24px; }

  .card {
    display: flex; align-items: flex-start; gap: 7px;
    background: var(--color-card, #fff);
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-md, 6px);
    padding: 8px 9px; margin-bottom: 6px;
    cursor: grab; user-select: none;
    touch-action: none;
  }
  .card:hover { border-color: var(--color-primary, #2563eb); }
  .card.dragging { opacity: 0.35; }
  .prio { width: 4px; align-self: stretch; border-radius: 2px; flex: none; }
  .card-main { flex: 1; min-width: 0; }
  .card-title { display: block; line-height: 1.4; word-break: break-word; }
  .card-badges {
    display: flex; flex-wrap: wrap; gap: 4px 8px; margin-top: 5px;
    font-size: 11px; opacity: 0.75;
  }
  .badge { white-space: nowrap; }
  .badge.label {
    color: var(--chip, #6b7280);
    border: 1px solid var(--chip, #6b7280);
    border-radius: 999px; padding: 0 7px;
    font-size: 10px; line-height: 16px;
  }
  .badge.done { color: #16a34a; opacity: 1; }
  .badge.overdue { color: #dc2626; font-weight: 600; opacity: 1; }
  .badge.today { color: #d97706; font-weight: 600; opacity: 1; }
  .card-del { visibility: hidden; }
  .card:hover .card-del { visibility: visible; }

  .placeholder {
    height: 34px; margin-bottom: 6px;
    border: 2px dashed var(--color-primary, #2563eb);
    border-radius: var(--radius-md, 6px);
    opacity: 0.5;
  }

  .drag-ghost {
    position: fixed; z-index: 1000; pointer-events: none;
    margin: 0; opacity: 0.92;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
    transform: rotate(1.5deg);
  }
  .col-ghost {
    padding: 6px 14px; font-weight: 600;
    background: var(--color-card, #fff);
    border: 1px solid var(--color-primary, #2563eb);
    border-radius: var(--radius-md, 6px);
  }

  .add-task {
    margin: 0 8px 8px; padding: 7px;
    border: none; background: none; text-align: left;
    border-radius: var(--radius-md, 6px);
    cursor: pointer; opacity: 0.6; font: inherit;
  }
  .add-task:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 12%, transparent); opacity: 1; }

  .composer { padding: 0 8px 8px; }
  .input {
    width: 100%; padding: 7px 8px;
    border: 1px solid var(--color-primary, #2563eb);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff); color: inherit;
    outline: none; font: inherit;
  }
  .card-edit { margin-bottom: 6px; }

  .icon-btn {
    border: none; background: none; cursor: pointer;
    opacity: 0.5; padding: 1px 5px; border-radius: 4px; line-height: 1;
  }
  .icon-btn:hover { opacity: 1; background: var(--color-border, #e4e4e7); }
  .icon-btn.danger:hover { color: #dc2626; }

  .add-col {
    flex: none; width: 180px; padding: 10px;
    border: 1px dashed var(--color-border, #d4d4d8);
    border-radius: var(--radius-lg, 10px);
    background: none; cursor: pointer; opacity: 0.6; font: inherit;
  }
  .add-col:hover { opacity: 1; border-color: var(--color-primary, #2563eb); }
  .new-col { padding: 10px; }

  .confirm {
    margin: 0 10px 6px; padding: 8px;
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff);
    font-size: 12px;
  }
  .confirm-text { display: block; margin-bottom: 8px; opacity: 0.85; }
  .confirm-btns { display: flex; gap: 6px; }
  .btn-danger {
    border: none; cursor: pointer; font: inherit; font-size: 12px;
    background: #dc2626; color: #fff; padding: 4px 10px; border-radius: 5px;
  }
  .btn-ghost {
    border: 1px solid var(--color-border, #d4d4d8); cursor: pointer;
    font: inherit; font-size: 12px; background: none; padding: 4px 10px; border-radius: 5px;
  }
</style>
