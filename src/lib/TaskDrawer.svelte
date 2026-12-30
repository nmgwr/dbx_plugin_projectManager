<script>
  import {
    app, closeTask, saveTaskFields, deleteTask,
    addSubtask, toggleSubtask, removeSubtask,
    addComment, removeComment,
    createLabel, toggleTaskLabel, deleteLabel,
  } from "./store.svelte.js";
  import { t, tf } from "./i18n.js";
  import DatePicker from "./DatePicker.svelte";
  import MdEditor from "./MdEditor.svelte";
  import {
    linkDoc, unlinkDoc, openDocInTab,
    linkAsset, unlinkAsset, openAssetInTab,
  } from "./store.svelte.js";
  import { filterLinkCandidates, docLinkTreeRows, assetLinkTreeRows } from "./linkPicker.js";
  import Icon from "./Icon.svelte";
  import IconButton from "./IconButton.svelte";
  import Loading from "./Loading.svelte";
  import Button from "./Button.svelte";
  import { mdToHtml } from "./ai/mdview.js";

  let newSubtask = $state("");
  let newComment = $state("");
  let newLabelName = $state("");
  let addingLabel = $state(false);
  let confirmingDelete = $state(false);
  let confirmingLabelId = $state(null);
  let managingLabels = $state(false);
  let linkOpen = $state(false);
  let linkSearch = $state("");
  let linkExpanded = $state(new Set());
  let docLinkRoot = $state(null);
  let assetLinkOpen = $state(false);
  let assetLinkSearch = $state("");
  let assetLinkExpanded = $state(new Set());
  let assetLinkRoot = $state(null);

  const d = $derived(app.drawer);
  const priorities = ["none", "low", "medium", "high", "urgent"];
  const labelPalette = ["#7c3aed", "#2563eb", "#16a34a", "#d97706", "#dc2626", "#0891b2", "#db2777"];

  const linkCandidates = $derived(filterLinkCandidates(app.docTree.filter((x) => !x.isFolder), d?.linkedDocs, linkSearch, "title"));
  const assetCandidates = $derived(filterLinkCandidates(app.assetFiles, d?.linkedAssets, assetLinkSearch, "name"));
  const docRows = $derived(docLinkTreeRows(app.docTree, d?.linkedDocs, linkExpanded));
  const assetRows = $derived(assetLinkTreeRows(app.assetFolders, app.assetFiles, d?.linkedAssets, assetLinkExpanded));

  const subtaskProgress = $derived(
    d && d.subtasks.length > 0
      ? `${d.subtasks.filter((s) => s.done).length}/${d.subtasks.length}`
      : null,
  );

  // 切换任务时清空本抽屉的编辑暂存（上一条任务的半截评论不带过来）
  $effect(() => {
    d?.task.id;
    newSubtask = "";
    newComment = "";
    newLabelName = "";
    addingLabel = false;
    managingLabels = false;
    confirmingDelete = false;
    confirmingLabelId = null;
    linkOpen = false;
    linkSearch = "";
    linkExpanded = new Set();
    assetLinkOpen = false;
    assetLinkSearch = "";
    assetLinkExpanded = new Set();
  });

  function relTime(iso) {
    const diff = Date.now() - new Date(iso).getTime();
    const min = Math.floor(diff / 60000);
    if (min < 1) return t("justNow");
    if (min < 60) return tf("minutesAgo", { n: min });
    const h = Math.floor(min / 60);
    if (h < 24) return tf("hoursAgo", { n: h });
    return tf("daysAgo", { n: Math.floor(h / 24) });
  }

  function onKeydown(e, submit, cancel) {
    if (e.key === "Enter") submit();
    if (e.key === "Escape") cancel?.();
  }

  async function submitSubtask() {
    const title = newSubtask.trim();
    if (title) await addSubtask(title);
    newSubtask = "";
  }

  async function submitComment() {
    const text = newComment.trim();
    if (text) await addComment(text);
    newComment = "";
  }

  async function submitLabel() {
    const name = newLabelName.trim();
    if (name) {
      const color = labelPalette[(d?.labels.length ?? 0) % labelPalette.length];
      const label = await createLabel(name, color);
      if (label) await toggleTaskLabel(label.id);
    }
    newLabelName = "";
    addingLabel = false;
  }

  function onOverlayPointerDown(e) {
    if (e.target === e.currentTarget) closeTask();
  }

  function toggleExpanded(kind, id) {
    const current = kind === "doc" ? linkExpanded : assetLinkExpanded;
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    if (kind === "doc") linkExpanded = next;
    else assetLinkExpanded = next;
  }

  function toggleLinkPicker(kind) {
    if (kind === "doc") {
      linkOpen = !linkOpen;
      linkSearch = "";
      linkExpanded = new Set();
      assetLinkOpen = false;
    } else {
      assetLinkOpen = !assetLinkOpen;
      assetLinkSearch = "";
      assetLinkExpanded = new Set();
      linkOpen = false;
    }
  }

  function onWindowPointerDown(e) {
    if (linkOpen && !docLinkRoot?.contains(e.target)) linkOpen = false;
    if (assetLinkOpen && !assetLinkRoot?.contains(e.target)) assetLinkOpen = false;
  }

  function onWindowKeydown(e) {
    if (e.key !== "Escape") return;
    if (app.cardFieldsOpen) return;
    if (linkOpen || assetLinkOpen) {
      linkOpen = false;
      assetLinkOpen = false;
      return;
    }
    if (app.drawer || app.drawerLoading) closeTask();
  }
</script>

<svelte:window onkeydown={onWindowKeydown} onpointerdown={onWindowPointerDown} />

{#if app.drawerLoading}
  <div class="overlay" role="presentation">
    <aside class="drawer loading-drawer"><Loading /></aside>
  </div>
{/if}

{#if d}
  <div class="overlay" role="presentation" onpointerdown={onOverlayPointerDown}>
    <aside class="drawer">
      <header class="head">
        <input
          class="title-input"
          value={d.task.title}
          onchange={(e) => e.currentTarget.value.trim() && saveTaskFields({ title: e.currentTarget.value.trim() })}
        />
        <IconButton class="close" icon="close" label="Esc" onclick={closeTask} />
      </header>

      <div class="body">
        <!-- 属性区 -->
        <div class="props">
          <label class="prop">
            <span class="prop-name">{t("priorityLabel")}</span>
            <select
              class="prop-input"
              value={d.task.priority}
              onchange={(e) => saveTaskFields({ priority: e.currentTarget.value })}
            >
              {#each priorities as p (p)}
                <option value={p}>{t("priority")[p]}</option>
              {/each}
            </select>
          </label>
          <label class="prop">
            <span class="prop-name">{t("startDate")}</span>
            <DatePicker
              value={d.task.startDate}
              placeholder={t("pickDate")}
              onchange={(v) => saveTaskFields({ startDate: v })}
            />
          </label>
          <label class="prop">
            <span class="prop-name">{t("dueDate")}</span>
            <DatePicker
              value={d.task.dueDate}
              placeholder={t("pickDate")}
              onchange={(v) => saveTaskFields({ dueDate: v })}
            />
          </label>
          <label class="prop">
            <span class="prop-name">{t("assignee")}</span>
            <input
              class="prop-input"
              placeholder={t("assigneePlaceholder")}
              value={d.task.assignee}
              onchange={(e) => saveTaskFields({ assignee: e.currentTarget.value.trim() })}
            />
          </label>
        </div>

        <!-- 描述 -->
        <section class="section">
          <h3 class="section-title">{t("description")}</h3>
          {#key d.task.id}
            {@const editorTaskId = d.task.id}
            <MdEditor
              value={d.task.descriptionMd}
              placeholder={t("descriptionPlaceholder")}
              toolbarDefault={false}
              defaultTools={["heading", "bold", "ul", "ol", "link"]}
              minHeight={80}
              onchange={(v) => saveTaskFields({ descriptionMd: v }, editorTaskId)}
            />
          {/key}
        </section>

        <!-- 子任务 -->
        <section class="section">
          <h3 class="section-title">
            {t("subtasks")}
            {#if subtaskProgress}<span class="progress">{subtaskProgress}</span>{/if}
          </h3>
          {#if d.subtasks.length > 0}
            <div class="progress-bar">
              <div
                class="progress-fill"
                style:width="{Math.round((d.subtasks.filter((s) => s.done).length / d.subtasks.length) * 100)}%"
              ></div>
            </div>
          {/if}
          <ul class="subtask-list">
            {#each d.subtasks as st (st.id)}
              <li class="subtask">
                <input
                  type="checkbox"
                  checked={st.done}
                  onchange={(e) => toggleSubtask(st.id, e.currentTarget.checked)}
                />
                <span class="subtask-title" class:done={st.done}>{st.title}</span>
                <IconButton class="row-del" icon="trash" danger label={t("delete")} onclick={() => removeSubtask(st.id)} />
              </li>
            {/each}
          </ul>
          <input
            class="inline-input"
            placeholder={t("addSubtask")}
            bind:value={newSubtask}
            onkeydown={(e) => onKeydown(e, submitSubtask)}
          />
        </section>

        <!-- 标签 -->
        <section class="section">
          <h3 class="section-title">{t("labels")}</h3>
          <div class="label-list">
            {#each d.labels as lb (lb.id)}
              <span class="label-item">
                <button
                  class="label-chip"
                  class:on={d.taskLabelIds.includes(lb.id)}
                  style:--chip={lb.color || "#6b7280"}
                  title={lb.name}
                  onclick={() => toggleTaskLabel(lb.id)}
                >{lb.name}</button>
                {#if d.taskLabelIds.includes(lb.id)}
                  <button
                    class="label-del"
                    title={t("detachLabel")}
                    onclick={() => toggleTaskLabel(lb.id)}
                  ><Icon name="close" size={10} /></button>
                {/if}
              </span>
            {/each}
            {#if addingLabel}
              <!-- svelte-ignore a11y_autofocus -->
              <input
                class="inline-input label-new"
                autofocus
                placeholder={t("labelName")}
                bind:value={newLabelName}
                onkeydown={(e) => onKeydown(e, submitLabel, () => (addingLabel = false))}
                onblur={submitLabel}
              />
            {:else}
              <button class="label-chip ghost" onclick={() => (addingLabel = true)}><Icon name="plus" size={12} />{t("newLabel")}</button>
              {#if d.labels.length > 0}
                <button class="label-chip ghost" onclick={() => (managingLabels = !managingLabels)}>{t("manageLabels")}</button>
              {/if}
            {/if}
          </div>

          {#if managingLabels}
            <ul class="label-manage">
              {#each d.labels as lb (lb.id)}
                <li>
                  <span class="label-chip on" style:--chip={lb.color || "#6b7280"}>{lb.name}</span>
                  {#if confirmingLabelId === lb.id}
                    <span class="manage-confirm">
                      {tf("deleteLabelConfirm", { name: lb.name })}
                      <Button variant="danger" icon="trash" onclick={() => { deleteLabel(lb.id); confirmingLabelId = null; }}>{t("delete")}</Button>
                      <Button onclick={() => (confirmingLabelId = null)}>{t("cancel")}</Button>
                    </span>
                  {:else}
                    <IconButton class="row-del-visible" icon="trash" danger label={t("delete")} onclick={() => (confirmingLabelId = lb.id)} />
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        </section>

        <!-- 关联文档 -->
        <section class="section">
          <h3 class="section-title">{t("linkedDocs")}</h3>
          {#if d.linkedDocs.length > 0}
            <ul class="link-list">
              {#each d.linkedDocs as doc (doc.id)}
                <li class="link-item">
                  <button class="link-open" title={t("openDocHint")} onclick={() => openDocInTab(doc.id)}>
                    <Icon name="doc" size={13} />{doc.title}
                  </button>
                  <IconButton class="row-del-visible" icon="close" label={t("unlink")} onclick={() => unlinkDoc(doc.id)} />
                </li>
              {/each}
            </ul>
          {/if}
          <div class="link-add" bind:this={docLinkRoot}>
            <button class="label-chip ghost" onclick={() => toggleLinkPicker("doc")}><Icon name="plus" size={12} />{t("addLink")}</button>
            {#if linkOpen}
              <div class="link-pop">
                {#if app.docTree.filter((x) => !x.isFolder).length === 0}
                  <div class="link-empty">{t("noDocOptions")}</div>
                {:else}
                  <!-- svelte-ignore a11y_autofocus -->
                  <input class="link-search" autofocus placeholder={t("searchDocs")} bind:value={linkSearch} />
                  <ul class="link-candidates">
                    {#if linkSearch.trim()}
                      {#each linkCandidates as cand (cand.id)}
                        <li>
                          <button class="cand" onclick={() => { linkDoc(cand.id); linkOpen = false; }}><Icon name="doc" size={12} />{cand.title}</button>
                        </li>
                      {/each}
                      {#if linkCandidates.length === 0}
                        <li class="link-empty">{t("emptySearch")}</li>
                      {/if}
                    {:else}
                      {#each docRows as row (row.kind + ":" + row.node.id)}
                        <li>
                          {#if row.kind === "folder"}
                            <button
                              class="cand folder-cand"
                              style:padding-left="{row.depth * 16 + 6}px"
                              onclick={() => toggleExpanded("doc", row.node.id)}
                            >
                              <span class="tree-caret"><Icon name={linkExpanded.has(row.node.id) ? "chevron-down" : "chevron-right"} size={11} /></span>
                              <Icon name="folder" size={12} />{row.node.title}
                            </button>
                          {:else}
                            <button
                              class="cand"
                              style:padding-left="{row.depth * 16 + 24}px"
                              onclick={() => { linkDoc(row.node.id); linkOpen = false; }}
                            ><Icon name="doc" size={12} />{row.node.title}</button>
                          {/if}
                        </li>
                      {/each}
                      {#if docRows.length === 0}
                        <li class="link-empty">{t("emptySearch")}</li>
                      {/if}
                    {/if}
                  </ul>
                {/if}
              </div>
            {/if}
          </div>
        </section>

        <!-- 关联文件 -->
        <section class="section">
          <h3 class="section-title">{t("linkedAssets")}</h3>
          {#if d.linkedAssets.length > 0}
            <ul class="link-list">
              {#each d.linkedAssets as file (file.id)}
                <li class="link-item">
                  <button class="link-open" title={t("openAssetHint")} onclick={() => openAssetInTab(file.id)}>
                    <Icon name="paperclip" size={13} />{file.title}
                  </button>
                  <IconButton class="row-del-visible" icon="close" label={t("unlink")} onclick={() => unlinkAsset(file.id)} />
                </li>
              {/each}
            </ul>
          {/if}
          <div class="link-add" bind:this={assetLinkRoot}>
            <button class="label-chip ghost" onclick={() => toggleLinkPicker("asset")}><Icon name="plus" size={12} />{t("addAssetLink")}</button>
            {#if assetLinkOpen}
              <div class="link-pop">
                {#if app.assetFiles.length === 0}
                  <div class="link-empty">{t("noAssetOptions")}</div>
                {:else}
                  <!-- svelte-ignore a11y_autofocus -->
                  <input class="link-search" autofocus placeholder={t("searchAssets")} bind:value={assetLinkSearch} />
                  <ul class="link-candidates">
                    {#if assetLinkSearch.trim()}
                      {#each assetCandidates as cand (cand.id)}
                        <li>
                          <button class="cand" onclick={() => { linkAsset(cand.id); assetLinkOpen = false; }}><Icon name="paperclip" size={12} />{cand.name}</button>
                        </li>
                      {/each}
                      {#if assetCandidates.length === 0}
                        <li class="link-empty">{t("emptyAssetSearch")}</li>
                      {/if}
                    {:else}
                      {#each assetRows as row (row.kind + ":" + row.node.id)}
                        <li>
                          {#if row.kind === "folder"}
                            <button
                              class="cand folder-cand"
                              style:padding-left="{row.depth * 16 + 6}px"
                              onclick={() => toggleExpanded("asset", row.node.id)}
                            >
                              <span class="tree-caret"><Icon name={assetLinkExpanded.has(row.node.id) ? "chevron-down" : "chevron-right"} size={11} /></span>
                              <Icon name="folder" size={12} />{row.node.name}
                            </button>
                          {:else}
                            <button
                              class="cand"
                              style:padding-left="{row.depth * 16 + 24}px"
                              onclick={() => { linkAsset(row.node.id); assetLinkOpen = false; }}
                            ><Icon name="paperclip" size={12} />{row.node.name}</button>
                          {/if}
                        </li>
                      {/each}
                      {#if assetRows.length === 0}
                        <li class="link-empty">{t("emptyAssetSearch")}</li>
                      {/if}
                    {/if}
                  </ul>
                {/if}
              </div>
            {/if}
          </div>
        </section>

        <!-- 评论 -->
        <section class="section">
          <h3 class="section-title">{t("comments")} <span class="progress">{d.comments.length}</span></h3>
          <ul class="comment-list">
            {#each d.comments as c (c.id)}
              <li class="comment">
                <div class="comment-text md">{@html mdToHtml(c.contentMd)}</div>
                <div class="comment-meta">
                  <span>{relTime(c.createdAt)}</span>
                  <IconButton class="row-del" icon="trash" danger label={t("delete")} onclick={() => removeComment(c.id)} />
                </div>
              </li>
            {/each}
          </ul>
          <textarea
            class="comment-input"
            rows="2"
            placeholder={t("commentPlaceholder")}
            bind:value={newComment}
            onkeydown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submitComment();
            }}
          ></textarea>
          <div class="comment-actions">
            <Button variant="primary" icon="send" disabled={!newComment.trim()} onclick={submitComment}>{t("send")}</Button>
          </div>
        </section>

        <Button class="btn-delete-task" variant="danger" icon="trash" onclick={() => (confirmingDelete = true)}>{t("deleteTask")}</Button>
        {#if confirmingDelete}
          <div class="confirm">
            <div class="confirm-btns">
              <Button variant="danger" icon="trash" onclick={() => { deleteTask(d.task.id); }}>{t("delete")}</Button>
              <Button onclick={() => (confirmingDelete = false)}>{t("cancel")}</Button>
            </div>
          </div>
        {/if}
      </div>
    </aside>
  </div>
{/if}

<style>
  .overlay {
    position: fixed; inset: 0; z-index: 100;
    background: rgba(0, 0, 0, 0.25);
    display: flex; justify-content: flex-end;
  }
  .drawer {
    width: 400px; max-width: 92vw; height: 100%;
    background: var(--color-background, #fff);
    border-left: 1px solid var(--color-border, #e4e4e7);
    display: flex; flex-direction: column;
    animation: slide-in 0.16s ease-out;
  }
  @keyframes slide-in {
    from { transform: translateX(24px); opacity: 0; }
    to { transform: translateX(0); opacity: 1; }
  }

  .loading-drawer { display: flex; align-items: center; justify-content: center; }
  .head {
    display: flex; align-items: center; gap: 8px;
    padding: 12px 14px;
    border-bottom: 1px solid var(--color-border, #e4e4e7);
  }
  .title-input {
    flex: 1; border: none; background: none; outline: none;
    font: inherit; font-size: 15px; font-weight: 600; color: inherit;
    border-radius: var(--radius-md, 6px); padding: 4px 6px;
  }
  .title-input:focus { background: color-mix(in srgb, var(--color-primary, #2563eb) 8%, transparent); }

  .body { flex: 1; overflow-y: auto; padding: 14px; }

  .props { display: flex; flex-direction: column; gap: 8px; margin-bottom: 16px; }
  .prop { display: flex; align-items: center; gap: 10px; }
  .prop-name { width: 64px; flex: none; opacity: 0.55; font-size: 12px; }
  .prop-input {
    flex: 1; padding: 5px 8px; font: inherit; color: inherit;
    border: 1px solid var(--color-border, #d4d4d8);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff);
  }

  .section { margin-bottom: 18px; }
  .section-title {
    font-size: 12px; font-weight: 600; opacity: 0.65;
    margin: 0 0 8px; display: flex; align-items: center; gap: 6px;
  }
  .progress { font-weight: 400; opacity: 0.7; }


  .progress-bar {
    height: 4px; border-radius: 2px; overflow: hidden;
    background: var(--color-border, #e4e4e7); margin-bottom: 8px;
  }
  .progress-fill {
    height: 100%; background: var(--color-primary, #2563eb);
    transition: width 0.2s;
  }
  .subtask-list { list-style: none; margin: 0 0 6px; padding: 0; }
  .subtask {
    display: flex; align-items: center; gap: 8px;
    padding: 4px 2px; border-radius: 4px;
  }
  .subtask:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 6%, transparent); }
  .subtask-title { flex: 1; }
  .subtask-title.done { text-decoration: line-through; opacity: 0.45; }
  :global(.row-del) { visibility: hidden; }
  .subtask:hover :global(.row-del), .subtask:focus-within :global(.row-del), .comment:hover :global(.row-del), .comment:focus-within :global(.row-del) { visibility: visible; }

  .inline-input {
    width: 100%; padding: 6px 8px; font: inherit; color: inherit;
    border: 1px dashed var(--color-border, #d4d4d8);
    border-radius: var(--radius-md, 6px);
    background: none; outline: none;
  }
  .inline-input:focus { border-style: solid; border-color: var(--color-primary, #2563eb); }

  .label-list { display: flex; flex-wrap: wrap; gap: 6px; }
  .label-item { position: relative; display: inline-flex; }
  .label-del {
    position: absolute; top: -6px; right: -6px;
    width: 15px; height: 15px; border-radius: 50%;
    border: none; cursor: pointer; font-size: 10px; line-height: 1;
    background: var(--color-border, #d4d4d8); color: inherit;
    display: none; align-items: center; justify-content: center;
    padding: 0;
  }
  .label-item:hover .label-del { display: inline-flex; }
  .label-del:hover { background: #dc2626; color: #fff; }
  .label-manage { list-style: none; margin: 8px 0 0; padding: 0; }
  .label-manage li {
    display: flex; align-items: center; gap: 8px; padding: 4px 0;
  }
  .label-manage :global(.row-del-visible) { opacity: 0.6; }
  .label-manage :global(.row-del-visible:hover) { opacity: 1; color: #dc2626; }
  .manage-confirm { font-size: 12px; opacity: 0.85; display: inline-flex; gap: 6px; align-items: center; flex-wrap: wrap; }

  .link-list { list-style: none; margin: 0 0 6px; padding: 0; }
  .link-item {
    display: flex; align-items: center; gap: 6px;
    padding: 4px 6px; border-radius: 4px;
  }
  .link-item:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 6%, transparent); }
  .link-open {
    display: inline-flex; align-items: center; gap: 5px; min-width: 0;
    border: none; background: none; cursor: pointer;
    font: inherit; color: var(--color-primary, #2563eb);
    padding: 0; text-align: left;
  }
  .link-open:hover { text-decoration: underline; }
  .link-add { position: relative; }
  .link-pop {
    position: absolute; top: calc(100% + 2px); left: 0; z-index: 30;
    width: min(340px, calc(100vw - 56px)); padding: 6px;
    background: var(--color-background, #fff);
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-md, 6px);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
  }
  .link-search {
    width: 100%; padding: 4px 6px; margin-bottom: 4px;
    border: 1px solid var(--color-border, #d4d4d8);
    border-radius: 4px; background: none; color: inherit;
    outline: none; font: inherit; font-size: 12px;
  }
  .link-candidates { list-style: none; margin: 0; padding: 0; max-height: 260px; overflow-y: auto; }
  .cand {
    display: flex; align-items: center; gap: 3px;
    border: none; background: none; cursor: pointer; width: 100%;
    text-align: left; padding: 5px 6px; border-radius: 4px;
    font: inherit; font-size: 12px; color: inherit;
    overflow-wrap: anywhere;
  }
  .cand:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent); }
  .folder-cand { font-weight: 600; }
  .tree-caret { width: 12px; flex: none; opacity: 0.55; }
  .link-empty { padding: 6px; font-size: 12px; opacity: 0.55; }
  .label-chip {
    display: inline-flex; align-items: center; gap: 4px;
    border: 1.5px solid var(--chip, #6b7280);
    background: none; color: var(--chip, #6b7280);
    border-radius: 999px; padding: 2px 10px; font-size: 12px;
    cursor: pointer;
  }
  .label-chip.on {
    background: var(--chip, #6b7280);
    color: #fff;
  }
  .label-chip.ghost {
    border-style: dashed; border-color: var(--color-border, #d4d4d8);
    color: inherit; opacity: 0.6;
  }
  .label-chip.ghost:hover { opacity: 1; }
  .label-new { width: 120px; }

  .comment-list { list-style: none; margin: 0 0 8px; padding: 0; }
  .comment {
    padding: 7px 8px; margin-bottom: 6px;
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-md, 6px);
    background: var(--color-muted, #fafafa);
  }
  .comment-text { white-space: pre-wrap; word-break: break-word; }
  .comment-text.md { white-space: normal; }
  .comment-text.md :global(p) { margin: 3px 0; }
  .comment-text.md :global(ul), .comment-text.md :global(ol) { margin: 4px 0; padding-left: 18px; }
  .comment-text.md :global(pre) { overflow-x: auto; padding: 6px; background: var(--color-background, #fff); }
  .comment-text.md :global(a) { color: var(--color-primary, #2563eb); }
  .comment-meta {
    display: flex; justify-content: space-between; align-items: center;
    margin-top: 4px; font-size: 11px; opacity: 0.5;
  }
  .comment-input {
    width: 100%; resize: vertical; font: inherit; color: inherit;
    padding: 8px; border: 1px solid var(--color-border, #d4d4d8);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff);
  }
  .comment-actions { display: flex; justify-content: flex-end; margin-top: 6px; }
  :global(.btn-delete-task) { width: 100%; margin-top: 8px; }
  .confirm { margin-top: 8px; }
  .confirm-btns { display: flex; gap: 6px; }

</style>
