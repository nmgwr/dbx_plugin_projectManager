<script module>
  const statsCache = new Map();
</script>

<script>
  // 概览页签（M5）：工作空间健康度速览。
  import { rpc } from "./bridge.js";
  import { app, openTaskBoard, setTab } from "./store.svelte.js";
  import { t, tf } from "./i18n.js";
  import Icon from "./Icon.svelte";
  import Loading from "./Loading.svelte";

  let stats = $state(null);
  let loading = $state(true);
  let loadError = $state(false);
  let requestSeq = 0;

  async function loadStats(workspaceId) {
    const seq = ++requestSeq;
    const cached = statsCache.get(workspaceId) ?? null;
    stats = cached;
    loadError = false;
    loading = !!workspaceId && !cached;
    if (!workspaceId) return;
    try {
      const result = await rpc("stats/workspace", { workspaceId });
      statsCache.set(workspaceId, result);
      if (seq === requestSeq && app.activeId === workspaceId) stats = result;
    } catch {
      if (seq === requestSeq && !stats) loadError = true;
    } finally {
      if (seq === requestSeq) loading = false;
    }
  }

  $effect(() => {
    loadStats(app.activeId);
  });

  const doneRate = $derived(
    stats && stats.taskTotal > 0 ? Math.round((stats.doneCount / stats.taskTotal) * 100) : null,
  );
  const maxColCount = $derived(stats ? Math.max(1, ...stats.byColumn.map((c) => c.count)) : 1);
  const subRate = $derived(
    stats && stats.subtaskTotal > 0 ? Math.round((stats.subtaskDone / stats.subtaskTotal) * 100) : null,
  );

  function dueLabel(date) {
    const today = new Date();
    const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    if (date === ymd) return t("dueToday");
    if (date < ymd) return t("overdue");
    return tf("daysLater", { n: Math.round((new Date(date + "T00:00:00") - today) / 86400000) });
  }
</script>

<div class="overview">
  {#if loading}
    <div class="center"><Loading /></div>
  {:else if loadError}
    <div class="center">
      <span>{t("loadFailed")}</span>
      <button class="retry" onclick={() => loadStats(app.activeId)}>{t("retry")}</button>
    </div>
  {:else if stats}
    <div class="cards">
      <div class="card clickable" role="button" tabindex="0" onclick={() => setTab("board")} onkeydown={(e) => e.key === "Enter" && setTab("board")}>
        <span class="card-icon"><Icon name="board" size={19} /></span>
        <div class="num">{stats.taskTotal}</div>
        <div class="label">{t("taskTotalLabel")}</div>
      </div>
      <div class="card clickable" role="button" tabindex="0" onclick={() => setTab("board")} onkeydown={(e) => e.key === "Enter" && setTab("board")}>
        <span class="card-icon"><Icon name="check" size={19} /></span>
        <div class="num">{doneRate === null ? "—" : doneRate + "%"}</div>
        <div class="label">{t("doneRate")}</div>
        {#if doneRate !== null}
          <div class="bar"><div class="fill" style:width="{doneRate}%"></div></div>
        {/if}
      </div>
      <div class="card clickable" role="button" tabindex="0" onclick={() => setTab("board")} onkeydown={(e) => e.key === "Enter" && setTab("board")}>
        <span class="card-icon"><Icon name="task" size={19} /></span>
        <div class="num">{stats.subtaskDone}/{stats.subtaskTotal}</div>
        <div class="label">{t("subtasks")}</div>
        {#if subRate !== null}
          <div class="bar"><div class="fill" style:width="{subRate}%"></div></div>
        {/if}
      </div>
      <div class="card clickable" role="button" tabindex="0" onclick={() => setTab("board")} onkeydown={(e) => e.key === "Enter" && setTab("board")}>
        <span class="card-icon warn"><Icon name="warning" size={19} /></span>
        <div class="num" class:warn={stats.overdue.length > 0}>{stats.overdue.length}</div>
        <div class="label">{t("overdue")}</div>
      </div>
      <div class="card clickable" role="button" tabindex="0" onclick={() => setTab("docs")} onkeydown={(e) => e.key === "Enter" && setTab("docs")}>
        <span class="card-icon"><Icon name="doc" size={19} /></span>
        <div class="num">{stats.docCount}</div>
        <div class="label">{t("tabDocs")}</div>
      </div>
      <div class="card clickable" role="button" tabindex="0" onclick={() => setTab("assets")} onkeydown={(e) => e.key === "Enter" && setTab("assets")}>
        <span class="card-icon"><Icon name="folder" size={19} /></span>
        <div class="num">{stats.assetCount}</div>
        <div class="label">{t("tabAssets")}</div>
      </div>
      <div class="card clickable" role="button" tabindex="0" onclick={() => setTab("board")} onkeydown={(e) => e.key === "Enter" && setTab("board")}>
        <span class="card-icon"><Icon name="comment" size={19} /></span>
        <div class="num">{stats.commentCount}</div>
        <div class="label">{t("comments")}</div>
      </div>
    </div>

    <section class="panel">
      <h3 class="panel-title">{t("byColumn")}</h3>
      <div class="col-bars">
        {#each stats.byColumn as col (col.name)}
          <div class="col-bar-row">
            <span class="col-name">{col.name}</span>
            <div class="bar wide">
              <div class="fill" style:width="{Math.round((col.count / maxColCount) * 100)}%"></div>
            </div>
            <span class="col-count">{col.count}</span>
          </div>
        {/each}
      </div>
    </section>

    <div class="two-col">
      <section class="panel">
        <h3 class="panel-title">{t("dueSoon")}</h3>
        {#if stats.dueSoon.length === 0}
          <div class="empty">{t("noDueSoon")}</div>
        {:else}
          <ul class="task-list">
            {#each stats.dueSoon as task (task.id)}
              <li class="task-row" role="button" tabindex="0" onclick={() => openTaskBoard(task.id)} onkeydown={(e) => e.key === "Enter" && openTaskBoard(task.id)}>
                <span class="t-title">{task.title}</span>
                <span class="t-due today">{dueLabel(task.dueDate)} · {task.dueDate.slice(5)}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section class="panel">
        <h3 class="panel-title">{t("overdue")}</h3>
        {#if stats.overdue.length === 0}
          <div class="empty">{t("noOverdue")}</div>
        {:else}
          <ul class="task-list">
            {#each stats.overdue as task (task.id)}
              <li class="task-row" role="button" tabindex="0" onclick={() => openTaskBoard(task.id)} onkeydown={(e) => e.key === "Enter" && openTaskBoard(task.id)}>
                <span class="t-title">{task.title}</span>
                <span class="t-due warn"><Icon name="warning" size={12} />{task.dueDate.slice(5)}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    </div>
  {/if}
</div>

<style>
  .overview { flex: 1; overflow-y: auto; padding: 14px 18px; }
  .center { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 60px; }
  .retry {
    border: 1px solid var(--color-border, #d4d4d8); background: none; color: inherit;
    border-radius: var(--radius-md, 6px); padding: 4px 12px; cursor: pointer;
  }
  .retry:hover { border-color: var(--color-primary, #2563eb); }
  .card-icon { position: absolute; top: 12px; right: 12px; color: var(--color-primary, #2563eb); opacity: 0.55; }
  .card-icon.warn { color: #d97706; }

  .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); gap: 10px; margin-bottom: 14px; }
  .card {
    position: relative;
    padding: 12px;
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-lg, 10px);
    background: var(--color-muted, #fafafa);
  }
  .card.clickable { cursor: pointer; }
  .card.clickable:hover { border-color: var(--color-primary, #2563eb); }
  .num { font-size: 22px; font-weight: 700; }
  .num.warn, .warn { color: #dc2626; }
  .label { font-size: 11px; opacity: 0.55; margin-top: 2px; }
  .bar {
    height: 4px; margin-top: 8px;
    background: var(--color-border, #e4e4e7);
    border-radius: 2px; overflow: hidden;
  }
  .fill { height: 100%; background: var(--color-primary, #2563eb); }

  .panel {
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-lg, 10px);
    padding: 12px 14px; margin-bottom: 14px;
    background: var(--color-card, #fff);
  }
  .panel-title { font-size: 12px; font-weight: 600; opacity: 0.65; margin: 0 0 10px; }

  .col-bars { display: flex; flex-direction: column; gap: 6px; }
  .col-bar-row { display: flex; align-items: center; gap: 10px; }
  .col-name { width: 80px; flex: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar.wide { flex: 1; margin-top: 0; }
  .col-count { width: 30px; text-align: right; opacity: 0.6; }

  .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  @media (max-width: 800px) { .two-col { grid-template-columns: 1fr; } }

  .empty { opacity: 0.55; font-size: 12px; }
  .task-list { list-style: none; margin: 0; padding: 0; }
  .task-row {
    display: flex; align-items: center; gap: 10px;
    padding: 6px 8px; border-radius: var(--radius-md, 6px);
    cursor: pointer;
  }
  .task-row:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 8%, transparent); }
  .t-title { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .t-due { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; opacity: 0.7; white-space: nowrap; }
  .t-due.today { color: #d97706; font-weight: 600; }
  .t-due.warn { color: #dc2626; font-weight: 600; }
</style>
