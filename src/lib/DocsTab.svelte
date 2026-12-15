<script>
  // 文档管理页签：左侧树（可折叠、拖拽整理）+ 右侧 MdEditor（全量工具）。
  import { onMount } from "svelte";
  import { app, openDoc, createDocNode, renameDoc, deleteDocNode, saveDocContent, updateDocDraft, moveDocNode } from "./store.svelte.js";
  import { t, tf } from "./i18n.js";
  import { loadUiState, saveUiState } from "./bridge.js";
  import { exportMarkdown, exportPdf } from "./docExport.js";
  import MdEditor from "./MdEditor.svelte";
  import ContextMenu from "./ContextMenu.svelte";
  import { ALL_TOOLS } from "./editor/tools.js";
  import Icon from "./Icon.svelte";
  import IconButton from "./IconButton.svelte";
  import Button from "./Button.svelte";
  import Loading from "./Loading.svelte";
  import Modal from "./Modal.svelte";
  import { showToast } from "./store.svelte.js";

  const ALL_TOOL_IDS = ALL_TOOLS.map((tool) => tool.id);

  let expanded = $state(new Set());
  let collapsed = $state(false);
  let treeWidth = $state(220);
  let renamingId = $state(null);
  let renameValue = $state("");
  let confirmingId = $state(null);
  const saveTimers = new Map();
  let dirty = $state(false);
  let saveStatus = $state("saved");

  // 拖拽整理：拖排序（before/after）、拖入文件夹（into）、拖回根目录（root）
  let dragDoc = $state(null);  // { id, title, x, y, started }
  let docDrop = $state(null);  // { mode:"before"|"after"|"into", id } | { mode:"root" }
  let suppressClick = false;
  let menu = $state(null);   // 右键菜单（doc/交互设计.md——右键出菜单）

  // 右键：打开/重命名/删除（文档）；新建文档/新建文件夹/重命名/删除（文件夹）
  function openMenu(e, node) {
    e.preventDefault();
    menu = {
      x: e.clientX,
      y: e.clientY,
      items: node.isFolder
        ? [
            { label: t("newDoc"), action: () => create(node.id, false) },
            { label: t("newFolder"), action: () => create(node.id, true) },
            { separator: true },
            { label: t("rename"), action: () => startRename(node) },
            { label: t("delete"), danger: true, action: () => (confirmingId = node.id) },
          ]
        : [
            { label: t("openDocHint"), action: () => openDoc(node.id) },
            { label: t("rename"), action: () => startRename(node) },
            { label: t("delete"), danger: true, action: () => (confirmingId = node.id) },
          ],
    };
  }

  onMount(async () => {
    collapsed = (await loadUiState("docs.treeCollapsed")) === true;
    const w = await loadUiState("docs.treeWidth");
    if (typeof w === "number" && w >= 160 && w <= 480) treeWidth = w;
    if (window.matchMedia("(max-width: 700px)").matches) collapsed = true;
  });

  function toggleCollapse() {
    collapsed = !collapsed;
    saveUiState("docs.treeCollapsed", collapsed);
  }

  // ---------- 树宽拖拽：按住右缘分隔条拖动，160–480px 之间，持久化 ----------

  function startResize(e) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = treeWidth;
    function onMove(ev) {
      const w = Math.min(480, Math.max(160, startW + ev.clientX - startX));
      if (w !== treeWidth) treeWidth = w;
    }
    function onUp() {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      saveUiState("docs.treeWidth", treeWidth);
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  // 一键展开/折叠全部文件夹（只影响树展示，不影响数据）
  function expandAll() {
    expanded = new Set(app.docTree.filter((d) => d.isFolder).map((d) => d.id));
  }
  function collapseAll() {
    expanded = new Set();
  }

  function childrenOf(parentId) {
    return app.docTree
      .filter((d) => (d.parentId ?? null) === parentId)
      .sort((a, b) => a.sort - b.sort);
  }

  function toggleFolder(id) {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    expanded = next;
  }

  function isExpanded(id) {
    return expanded.has(id);
  }

  function isDescendant(targetId, draggedId) {
    let cur = targetId;
    const byId = new Map(app.docTree.map((d) => [d.id, d]));
    while (cur) {
      if (cur === draggedId) return true;
      cur = byId.get(cur)?.parentId ?? null;
    }
    return false;
  }

  function nextSiblingId(id) {
    const target = app.docTree.find((d) => d.id === id);
    if (!target) return null;
    const sibs = childrenOf(target.parentId ?? null);
    const i = sibs.findIndex((d) => d.id === id);
    return sibs[i + 1]?.id ?? null;
  }

  async function create(parentId, isFolder) {
    const doc = await createDocNode(parentId, isFolder ? t("untitledFolder") : t("untitledDoc"), isFolder);
    if (isFolder) {
      expanded = new Set([...expanded, doc.id]);
      startRename(doc);
    } else {
      if (parentId) expanded = new Set([...expanded, parentId]);
    }
  }

  function startRename(node) {
    renamingId = node.id;
    renameValue = node.title;
  }

  async function submitRename() {
    const title = renameValue.trim();
    if (title && renamingId) await renameDoc(renamingId, title);
    renamingId = null;
  }

  function onKeydown(e, submit, cancel) {
    if (e.key === "Enter") submit();
    if (e.key === "Escape") cancel?.();
  }

  // 当前编辑内容（字数统计用；编辑器内变化即时反映）
  let curContent = $state("");
  let renderedDocId = null;
  $effect(() => {
    const id = app.activeDocId;
    if (id !== renderedDocId) {
      renderedDocId = id;
      dirty = false;
      saveStatus = "saved";
    }
    curContent = app.activeDoc?.doc.id === id ? app.activeDoc.content : "";
  });
  const wordCount = $derived(curContent.replace(/\s/g, "").length);

  function onContentChange(id, v) {
    if (!id) return;
    if (app.activeDocId === id) {
      curContent = v;
      dirty = true;
      saveStatus = "dirty";
    }
    updateDocDraft(id, v);
    clearTimeout(saveTimers.get(id));
    const timer = setTimeout(async () => {
      if (app.activeDocId === id) saveStatus = "saving";
      try {
        await saveDocContent(id, v);
        if (app.activeDocId === id) {
          dirty = false;
          saveStatus = "saved";
        }
      } catch {
        if (app.activeDocId === id) saveStatus = "error";
        showToast(t("saveFailed"), "error");
      } finally {
        if (saveTimers.get(id) === timer) saveTimers.delete(id);
      }
    }, 800);
    saveTimers.set(id, timer);
  }

  let exportOpen = $state(false);
  let exportBusy = $state("");
  let exportError = $state("");
  let exportNotice = $state("");
  let noticeTimer = null;

  function openExport() {
    exportError = "";
    exportOpen = true;
  }

  function closeExport() {
    if (!exportBusy) exportOpen = false;
  }

  async function runExport(kind) {
    if (!app.activeDoc || exportBusy) return;
    exportBusy = kind;
    exportError = "";
    try {
      const title = app.activeDoc.doc.title || t("untitledDoc");
      const result = kind === "pdf" ? await exportPdf(title, curContent) : await exportMarkdown(title, curContent);
      if (result.cancelled) return;
      exportOpen = false;
      exportNotice = kind === "pdf" ? t("exportPdfDone") : result.imageCount > 0 ? tf("exportMarkdownFolderDone", { n: result.imageCount }) : t("exportMarkdownDone");
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => (exportNotice = ""), 4000);
    } catch (e) {
      exportError = `${t("exportFailed")}：${String(e?.message ?? e)}`;
    } finally {
      exportBusy = "";
    }
  }

  function relTime(iso) {
    if (!iso) return "";
    const diff = Date.now() - new Date(iso).getTime();
    const min = Math.floor(diff / 60000);
    if (min < 1) return t("justNow");
    if (min < 60) return tf("minutesAgo", { n: min });
    const h = Math.floor(min / 60);
    if (h < 24) return tf("hoursAgo", { n: h });
    return tf("daysAgo", { n: Math.floor(h / 24) });
  }

  function rows(parentId, depth, out) {
    for (const node of childrenOf(parentId)) {
      out.push({ node, depth });
      if (node.isFolder && isExpanded(node.id)) rows(node.id, depth + 1, out);
    }
    return out;
  }

  const flatRows = $derived(rows(null, 0, []));

  // ---------- 拖拽整理（doc/交互设计.md 第 3 节：拖拽即所见） ----------

  function startDrag(e, node) {
    if (e.button !== 0 || e.target.closest("button, input")) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const pending = { id: node.id, title: node.title, started: false };

    function onMove(ev) {
      if (!pending.started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      pending.started = true;
      dragDoc = { ...pending, x: ev.clientX, y: ev.clientY };
      updateDrop(ev.clientX, ev.clientY, node);
    }
    function onUp() {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (pending.started) {
        suppressClick = true;
        setTimeout(() => (suppressClick = false), 80);
        if (docDrop) applyDrop(node.id);
      }
      dragDoc = null;
      docDrop = null;
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  function updateDrop(x, y, dragged) {
    const ghost = document.querySelector(".doc-ghost");
    if (ghost) ghost.style.display = "none";
    const el = document.elementFromPoint(x, y);
    if (ghost) ghost.style.display = "";
    const row = el?.closest?.(".row");
    if (!row) {
      docDrop = el?.closest?.(".doc-tree") ? { mode: "root" } : null;
      return;
    }
    const targetId = row.dataset.docId;
    if (targetId === dragged.id) {
      docDrop = null;
      return;
    }
    const isFolder = row.dataset.folder === "1";
    const rect = row.getBoundingClientRect();
    const ratio = (y - rect.top) / rect.height;
    let mode;
    if (isFolder) {
      if (ratio < 0.28) mode = "before";
      else if (ratio > 0.72) mode = "after";
      else mode = "into";
    } else {
      mode = ratio < 0.5 ? "before" : "after";
    }
    if (mode === "into" && isDescendant(targetId, dragged.id)) {
      docDrop = null;
      return;
    }
    if (docDrop?.id !== targetId || docDrop?.mode !== mode) {
      docDrop = { mode, id: targetId };
    }
  }

  function applyDrop(draggedId) {
    const drop = docDrop;
    if (!drop) return;
    if (drop.mode === "root") {
      moveDocNode(draggedId, null, null);
      return;
    }
    const target = app.docTree.find((d) => d.id === drop.id);
    if (!target) return;
    if (drop.mode === "into") {
      // 拖入后自动展开目标文件夹，露出刚放入的项
      expanded = new Set([...expanded, target.id]);
      moveDocNode(draggedId, target.id, null);
    } else {
      const parent = target.parentId ?? null;
      const beforeId = drop.mode === "before" ? target.id : nextSiblingId(target.id);
      if (beforeId === draggedId) return;
      moveDocNode(draggedId, parent, beforeId);
    }
  }
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && exportOpen && closeExport()} />

<div class="docs-layout">
  {#if collapsed}
    <button class="tree-expand" title={t("expandTree")} onclick={toggleCollapse}><Icon name="panel-open" /></button>
  {:else}
    <aside class="doc-tree" style:width="{treeWidth}px">
      <div class="tree-head">
        <span class="tree-title"><Icon name="doc" size={14} />{t("tabDocs")}</span>
        <span class="tree-actions">
          <IconButton icon="plus" label={t("newDoc")} onclick={() => create(null, false)} />
          <IconButton icon="folder" label={t("newFolder")} onclick={() => create(null, true)} />
          <IconButton icon="expand" label={t("expandAll")} onclick={expandAll} />
          <IconButton icon="collapse" label={t("collapseAll")} onclick={collapseAll} />
          <IconButton icon="panel-close" label={t("collapseTree")} onclick={toggleCollapse} />
        </span>
      </div>

      {#if app.docTree.length === 0}
        <div class="tree-empty">{t("emptyDocsHint")}</div>
      {/if}

      <ul class="tree">
        {#each flatRows as { node, depth } (node.id)}
          <li class="row-li">
            {#if renamingId === node.id}
              <!-- svelte-ignore a11y_autofocus -->
              <input
                class="rename-input"
                style:padding-left="{depth * 14 + 6}px"
                autofocus
                bind:value={renameValue}
                onkeydown={(e) => onKeydown(e, submitRename, () => (renamingId = null))}
                onblur={submitRename}
              />
            {:else}
              {#if docDrop?.mode === "before" && docDrop.id === node.id}
                <div class="drop-line" style:top="0"></div>
              {/if}
              <div
                class="row"
                class:active={app.activeDocId === node.id}
                class:drop-into={docDrop?.mode === "into" && docDrop.id === node.id}
                data-doc-id={node.id}
                data-folder={node.isFolder ? "1" : "0"}
                style:padding-left="{depth * 14 + 6}px"
                role="button"
                tabindex="0"
                onpointerdown={(e) => startDrag(e, node)}
                onclick={() => {
                  if (suppressClick) return;
                  node.isFolder ? toggleFolder(node.id) : openDoc(node.id);
                }}
                ondblclick={() => startRename(node)}
                oncontextmenu={(e) => openMenu(e, node)}
                onkeydown={(e) => e.key === "Enter" && (node.isFolder ? toggleFolder(node.id) : openDoc(node.id))}
              >
                <span class="icon"><Icon name={node.isFolder ? (isExpanded(node.id) ? "chevron-down" : "chevron-right") : "doc"} size={13} /></span>
                {#if node.isFolder}<Icon name="folder" size={14} />{/if}
                <span class="name">{node.title}</span>
                <span class="row-actions">
                  <IconButton icon="more" label={t("moreActions")} onclick={(e) => { e.stopPropagation(); openMenu(e, node); }} />
                </span>
              </div>
              {#if docDrop?.mode === "after" && docDrop.id === node.id}
                <div class="drop-line" style:bottom="0"></div>
              {/if}
              {#if confirmingId === node.id}
                <div class="confirm" style:margin-left="{depth * 14 + 6}px">
                  <span class="confirm-text">{tf(node.isFolder ? "deleteFolderConfirm" : "deleteDocConfirm", { name: node.title })}</span>
                  <div class="confirm-btns">
                    <Button variant="danger" icon="trash" onclick={() => { deleteDocNode(node.id); confirmingId = null; }}>{t("delete")}</Button>
                    <Button onclick={() => (confirmingId = null)}>{t("cancel")}</Button>
                  </div>
                </div>
              {/if}
            {/if}
          </li>
        {/each}
      </ul>
    </aside>
    <div class="tree-resizer" role="separator" aria-orientation="vertical" onpointerdown={startResize}></div>
  {/if}

  <main class="doc-main">
    {#if app.docLoading}
      <div class="doc-empty"><Loading /></div>
    {:else if app.docError}
      <div class="doc-empty">
        <div class="empty-title">{t("loadFailed")}</div>
        <Button variant="primary" onclick={() => openDoc(app.activeDocId)}>{t("retry")}</Button>
      </div>
    {:else if app.activeDoc && !app.activeDoc.doc.isFolder}
      <div class="doc-head">
        <input
          class="doc-title"
          value={app.activeDoc.doc.title}
          onchange={(e) => e.currentTarget.value.trim() && renameDoc(app.activeDoc.doc.id, e.currentTarget.value.trim())}
        />
        <span class="doc-meta">
          {#if saveStatus === "saving"}<Loading inline delay={0} text={t("saving")} />{/if}
          {#if saveStatus === "error"}<span class="save-error">{t("saveFailed")}</span>{/if}
          {#if dirty && saveStatus !== "saving"}<span class="dot-dirty" title={t("unsaved")}>●</span>{/if}
          {tf("wordCount", { n: wordCount })} · {t("editedAt")} {relTime(app.activeDoc.doc.updatedAt)}
          <Button icon="download" onclick={openExport}>{t("exportDoc")}</Button>
        </span>
      </div>
      {#key app.activeDoc.doc.id}
        {@const editorDocId = app.activeDoc.doc.id}
        <MdEditor
          value={app.activeDoc.content}
          placeholder={t("docPlaceholder")}
          toolbarDefault={true}
          defaultTools={ALL_TOOL_IDS}
          minHeight={400}
          borderless={true}
          toolbarPosition="top"
          onchange={(v) => onContentChange(editorDocId, v)}
        />
      {/key}
    {:else}
      <div class="doc-empty">
        <div class="empty-icon"><Icon name="doc" size={38} /></div>
        <div class="empty-title">{t("emptyDocTitle")}</div>
        <div class="empty-hint">{t("emptyDocHint")}</div>
        <Button variant="primary" icon="plus" onclick={() => create(null, false)}>{t("newDoc")}</Button>
      </div>
    {/if}
  </main>

  {#if dragDoc?.started}
    <div class="doc-ghost" style:left="{dragDoc.x + 8}px" style:top="{dragDoc.y + 6}px"><Icon name="doc" size={13} />{dragDoc.title}</div>
  {/if}
  {#if menu}
    <ContextMenu x={menu.x} y={menu.y} items={menu.items} onclose={() => (menu = null)} />
  {/if}
</div>

{#if exportOpen}
  <Modal title={t("exportDoc")} description={t("exportChoose")} onclose={closeExport}>
      <div class="export-options">
        <button class="export-option" disabled={!!exportBusy} onclick={() => runExport("markdown")}>
          <span class="export-format">MD</span>
          <span class="export-copy">
            <strong>{t("exportMarkdown")}</strong>
            <small>{#if exportBusy === "markdown"}<Loading inline delay={0} />{:else}{t("exportMarkdownDesc")}{/if}</small>
          </span>
        </button>
        <button class="export-option" disabled={!!exportBusy} onclick={() => runExport("pdf")}>
          <span class="export-format pdf">PDF</span>
          <span class="export-copy">
            <strong>{t("exportPdf")}</strong>
            <small>{#if exportBusy === "pdf"}<Loading inline delay={0} />{:else}{t("exportPdfDesc")}{/if}</small>
          </span>
        </button>
      </div>
      {#if exportError}<div class="export-error">{exportError}</div>{/if}
  </Modal>
{/if}
{#if exportNotice}<div class="export-toast">{exportNotice}</div>{/if}

<style>
  .docs-layout { flex: 1; display: flex; min-height: 0; }
  .doc-tree {
    flex: none;
    display: flex; flex-direction: column;
    background: var(--color-muted, #fafafa);
    overflow-y: auto;
  }
  /* 分隔条独立于树外侧占位：滚动条在树内缘，不会再盖住命中区（排查经验） */
  .tree-resizer {
    width: 6px; flex: none; cursor: col-resize;
    position: relative;
  }
  .tree-resizer::before {
    content: ""; display: block;
    width: 1px; height: 100%; margin: 0 auto;
    background: var(--color-border, #e4e4e7);
  }
  .tree-resizer:hover::before, .tree-resizer:active::before {
    width: 3px;
    background: color-mix(in srgb, var(--color-primary, #2563eb) 50%, transparent);
  }
  .tree-expand {
    width: 26px; flex: none; height: 100%;
    border: none; border-right: 1px solid var(--color-border, #e4e4e7);
    background: var(--color-muted, #fafafa); cursor: pointer;
    color: inherit; font-size: 12px; padding: 0;
  }
  .tree-expand:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent); }
  .tree-head {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 10px 6px;
  }
  .tree-title { display: inline-flex; align-items: center; gap: 5px; font-weight: 600; opacity: 0.7; font-size: 12px; }
  .tree-actions { display: inline-flex; gap: 2px; }
  .tree-empty { padding: 16px 12px; opacity: 0.55; font-size: 12px; }
  .tree { list-style: none; margin: 0; padding: 4px; }
  .row-li { position: relative; }
  .row {
    display: flex; align-items: center; gap: 6px;
    padding: 5px 4px; border-radius: var(--radius-md, 6px);
    cursor: grab; user-select: none;
  }
  .row:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent); }
  .row.active { background: color-mix(in srgb, var(--color-primary, #2563eb) 14%, transparent); font-weight: 600; }
  .row.drop-into {
    outline: 2px solid var(--color-primary, #2563eb);
    outline-offset: -2px;
    background: color-mix(in srgb, var(--color-primary, #2563eb) 16%, transparent);
  }
  .icon { width: 14px; flex: none; opacity: 0.6; font-size: 11px; }
  .name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row-actions { display: none; gap: 1px; }
  .row:hover .row-actions, .row:focus-within .row-actions, .row.active .row-actions { display: inline-flex; }

  .drop-line {
    position: absolute; left: 6px; right: 6px; height: 2px;
    background: var(--color-primary, #2563eb); border-radius: 1px;
    pointer-events: none; z-index: 2;
  }

  .doc-ghost {
    position: fixed; z-index: 1000; pointer-events: none;
    padding: 4px 10px; font-size: 12px; font-weight: 600;
    background: var(--color-card, #fff);
    border: 1px solid var(--color-primary, #2563eb);
    border-radius: var(--radius-md, 6px);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
    opacity: 0.92; transform: rotate(1.5deg);
  }


  .rename-input {
    width: calc(100% - 12px); margin: 2px 0; padding: 4px 6px;
    border: 1px solid var(--color-primary, #2563eb);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff); color: inherit;
    outline: none; font: inherit;
  }

  .confirm {
    margin: 2px 0 6px; padding: 8px;
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff);
    font-size: 12px;
  }
  .confirm-text { display: block; margin-bottom: 8px; opacity: 0.85; }
  .confirm-btns { display: flex; gap: 6px; }

  .doc-main { flex: 1; min-width: 0; display: flex; flex-direction: column; overflow: hidden; padding: 12px 16px; }
  .doc-main :global(.md-editor) { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
  .doc-main :global(.md-toolbar.top) { flex: none; }
  .doc-main :global(.cm-host) { flex: 1; min-height: 0; overflow-y: auto; }
  .doc-main :global(.cm-editor) { height: 100%; }
  .doc-head { flex: none; display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
  .doc-title {
    flex: 1; border: none; background: none; outline: none;
    font: inherit; font-size: 17px; font-weight: 700; color: inherit;
    border-radius: var(--radius-md, 6px); padding: 3px 6px;
  }
  .doc-title:focus { background: color-mix(in srgb, var(--color-primary, #2563eb) 8%, transparent); }
  .doc-meta { font-size: 11px; opacity: 0.5; white-space: nowrap; display: flex; align-items: center; gap: 8px; }
  .save-error { color: #dc2626; opacity: 1; }
  .dot-dirty { color: #d97706; margin-right: 4px; }

  .doc-empty {
    height: 100%; display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 8px;
  }
  .empty-icon { color: var(--color-primary, #2563eb); opacity: 0.4; margin-bottom: 4px; }
  .empty-title { font-weight: 600; text-align: center; }
  .empty-hint { max-width: 300px; text-align: center; overflow-wrap: anywhere; opacity: 0.55; font-size: 12px; margin-bottom: 8px; }

  .export-options { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .export-option {
    display: flex; align-items: center; gap: 10px; min-width: 0; text-align: left;
    padding: 14px 12px; cursor: pointer; color: inherit;
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-md, 8px); background: var(--color-card, #fff);
  }
  .export-option:hover:not(:disabled) { border-color: var(--color-primary, #2563eb); background: color-mix(in srgb, var(--color-primary, #2563eb) 6%, transparent); }
  .export-option:disabled { cursor: wait; opacity: 0.6; }
  .export-format { font-size: 13px; font-weight: 700; color: #2563eb; }
  .export-format.pdf { color: #dc2626; }
  .export-copy { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .export-copy strong { font-size: 13px; }
  .export-copy small { font-size: 10px; line-height: 1.45; opacity: 0.55; }
  .export-error { margin-top: 12px; color: #dc2626; font-size: 12px; overflow-wrap: anywhere; }
  .export-toast {
    position: fixed; z-index: 1200; left: 50%; bottom: 28px; transform: translateX(-50%);
    max-width: calc(100vw - 40px); padding: 8px 14px; font-size: 12px;
    color: var(--color-primary-foreground, #fff); background: var(--color-primary, #2563eb);
    border-radius: 20px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  }
  @media (max-width: 700px) {
    .docs-layout { position: relative; }
    .doc-head { flex-direction: column; align-items: stretch; }
    .doc-meta { white-space: normal; flex-wrap: wrap; }
    .doc-tree { position: absolute; inset: 0 auto 0 0; z-index: 25; width: min(240px, 80%) !important; box-shadow: 8px 0 24px rgba(0, 0, 0, 0.12); }
    .tree-resizer { display: none; }
  }
</style>
