<script>
  // 资料管理页签（M4）：左文件夹树 + 右文件列表。
  // 上传：原生选择 + 系统拖放（支持文件夹展开）；下载：原生保存对话框分块写入。
  import { onMount } from "svelte";
  import {
    app, setActiveAssetFolder, createAssetFolder, renameAssetNode, deleteAssetNode,
    moveAssetNode, pickAndUpload, uploadEntries, downloadAsset, previewAsset, closeAssetPreview,
    openAssetInSystem, assetMediaUrl, cancelUpload,
  } from "./store.svelte.js";
  import { fileTransfer, loadUiState, saveUiState } from "./bridge.js";
  import { t, tf } from "./i18n.js";
  import ContextMenu from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import IconButton from "./IconButton.svelte";
  import Button from "./Button.svelte";
  import Loading from "./Loading.svelte";

  let collapsed = $state(false);
  let treeWidth = $state(220);
  let expanded = $state(new Set());   // 默认全部折叠
  let renamingKind = $state(null); // "folder" | "file"
  let renamingId = $state(null);
  let renameValue = $state("");
  let confirming = $state(null); // { kind, id, name }
  let dropping = $state(false);  // 系统拖放悬停

  // 拖拽整理（文件夹排序/嵌套、文件移入文件夹/排序）
  let dragItem = $state(null);   // { kind, id, name, x, y }
  let dropTarget = $state(null); // { zone:"before"|"after"|"into"|"root", kind, id }
  let suppressClick = false;
  let menu = $state(null);   // 右键菜单

  // 右键：打开/新建文件夹/重命名/删除（文件夹）；预览/系统打开/下载/重命名/删除（文件）
  function openMenu(e, kind, node) {
    e.preventDefault();
    menu = {
      x: e.clientX,
      y: e.clientY,
      items: kind === "folder"
        ? [
            { label: t("openFolderHint"), action: () => setActiveAssetFolder(node.id) },
            { label: t("newFolder"), action: () => createFolder(node.id) },
            { separator: true },
            { label: t("rename"), action: () => startRename("folder", node) },
            { label: t("delete"), danger: true, action: () => (confirming = { kind: "folder", id: node.id, name: node.name }) },
          ]
        : [
            { label: t("preview"), action: () => previewAsset(node) },
            { label: t("openInSystem"), action: () => openAssetInSystem(node) },
            { label: t("download"), action: () => downloadAsset(node) },
            { separator: true },
            { label: t("rename"), action: () => startRename("file", node) },
            { label: t("delete"), danger: true, action: () => (confirming = { kind: "file", id: node.id, name: node.name }) },
          ],
    };
  }

  const ft = fileTransfer();

  onMount(async () => {
    collapsed = (await loadUiState("assets.treeCollapsed")) === true;
    const w = await loadUiState("assets.treeWidth");
    if (typeof w === "number" && w >= 160 && w <= 480) treeWidth = w;
    if (window.matchMedia("(max-width: 700px)").matches) collapsed = true;
    let offDrop, offDrag;
    if (ft?.onDrop) {
      offDrop = ft.onDrop((files) => uploadEntries(files, app.activeAssetFolderId));
    }
    if (ft?.onDragState) {
      offDrag = ft.onDragState((active) => (dropping = active));
    }
    return () => {
      offDrop?.();
      offDrag?.();
    };
  });

  function toggleCollapse() {
    collapsed = !collapsed;
    saveUiState("assets.treeCollapsed", collapsed);
  }

  // ---------- 树宽拖拽 + 一键展开/折叠 ----------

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
      saveUiState("assets.treeWidth", treeWidth);
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  function toggleExpanded(id) {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    expanded = next;
  }

  function expandAll() {
    expanded = new Set(app.assetFolders.map((f) => f.id));
  }
  function collapseAll() {
    expanded = new Set();
  }

  function foldersOf(parentId) {
    return app.assetFolders
      .filter((f) => (f.parentId ?? null) === parentId)
      .sort((a, b) => a.sort - b.sort);
  }

  function folderRows(parentId, depth, out) {
    for (const node of foldersOf(parentId)) {
      out.push({ node, depth });
      // 折叠的文件夹不渲染子树（默认全折叠）
      if (expanded.has(node.id)) folderRows(node.id, depth + 1, out);
    }
    return out;
  }

  const flatFolders = $derived(folderRows(null, 0, []));

  const currentFiles = $derived(
    app.assetFiles
      .filter((a) => (a.folderId ?? null) === (app.activeAssetFolderId ?? null))
      .sort((a, b) => a.sort - b.sort),
  );

  function fmtSize(n) {
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / 1024 / 1024).toFixed(1) + " MB";
  }

  function transferLabel(item, kind = "upload") {
    if (item.status === "error") return t(kind === "download" ? "downloadFailed" : "uploadFailed");
    if (item.status === "done") return t("done");
    if (item.status === "cancelled") return t("cancelled");
    return item.size > 0 ? `${Math.min(100, Math.round(item.received / item.size * 100))}%` : fmtSize(item.received);
  }

  // 文件行的"更新时间"：今天只显时刻，其余显日期，紧凑不抢戏。
  function fmtUpdated(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    if (sameDay) return hh + ":" + mm;
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function mimeIcon(mime) {
    if (mime.startsWith("image/")) return "image";
    if (mime === "application/pdf" || mime.startsWith("text/") || mime.includes("json")) return "doc";
    return "file";
  }

  function isDescendant(targetId, draggedId) {
    let cur = targetId;
    const byId = new Map(app.assetFolders.map((f) => [f.id, f]));
    while (cur) {
      if (cur === draggedId) return true;
      cur = byId.get(cur)?.parentId ?? null;
    }
    return false;
  }

  async function createFolder(parentId) {
    const folder = await createAssetFolder(parentId, t("untitledFolder"));
    // 在折叠的文件夹里新建时，自动展开父级露出新项
    if (parentId && !expanded.has(parentId)) {
      const next = new Set(expanded);
      next.add(parentId);
      expanded = next;
    }
    return folder;
  }

  function startRename(kind, node) {
    renamingKind = kind;
    renamingId = node.id;
    renameValue = node.name;
  }

  async function submitRename() {
    const name = renameValue.trim();
    if (name && renamingId) await renameAssetNode(renamingKind, renamingId, name);
    renamingKind = null;
    renamingId = null;
  }

  function onKeydown(e, submit, cancel) {
    if (e.key === "Enter") submit();
    if (e.key === "Escape") cancel?.();
  }

  async function confirmDelete() {
    await deleteAssetNode(confirming.kind, confirming.id);
    confirming = null;
  }

  // ---------- 拖拽整理（doc/交互设计.md 第 3 节） ----------

  function startDrag(e, kind, node) {
    if (e.button !== 0 || e.target.closest("button, input")) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const pending = { kind, id: node.id, name: node.name, started: false };

    function onMove(ev) {
      if (!pending.started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      pending.started = true;
      dragItem = { ...pending, x: ev.clientX, y: ev.clientY };
      updateDrop(ev.clientX, ev.clientY, pending);
    }
    function onUp() {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (pending.started) {
        suppressClick = true;
        setTimeout(() => (suppressClick = false), 80);
        if (dropTarget) applyDrop(pending);
      }
      dragItem = null;
      dropTarget = null;
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  function updateDrop(x, y, pending) {
    const ghost = document.querySelector(".asset-ghost");
    if (ghost) ghost.style.display = "none";
    const el = document.elementFromPoint(x, y);
    if (ghost) ghost.style.display = "";
    const row = el?.closest?.("[data-asset-kind]");
    if (!row) {
      dropTarget = el?.closest?.(".doc-tree") ? { zone: "root", kind: "folder", id: null } : null;
      return;
    }
    const kind = row.dataset.assetKind;
    const id = row.dataset.assetId;
    if (kind === pending.kind && id === pending.id) {
      dropTarget = null;
      return;
    }
    const rect = row.getBoundingClientRect();
    const ratio = (y - rect.top) / rect.height;
    let zone;
    if (kind === "folder") {
      if (ratio < 0.28) zone = "before";
      else if (ratio > 0.72) zone = "after";
      else zone = "into";
      if (zone === "into" && pending.kind === "folder" && isDescendant(id, pending.id)) {
        dropTarget = null;
        return;
      }
    } else {
      zone = ratio < 0.5 ? "before" : "after";
    }
    if (dropTarget?.id !== id || dropTarget?.zone !== zone || dropTarget?.kind !== kind) {
      dropTarget = { zone, kind, id };
    }
  }

  function applyDrop(pending) {
    const drop = dropTarget;
    if (!drop) return;
    if (drop.zone === "root") {
      moveAssetNode(pending.kind, pending.id, null, null);
      return;
    }
    if (drop.zone === "into") {
      // 文件/文件夹都可以移入文件夹；文件夹互嵌带防环（updateDrop 里已校验）
      if (pending.kind === "file" && drop.kind === "folder") {
        moveAssetNode("file", pending.id, drop.id, null);
      } else if (pending.kind === "folder" && drop.kind === "folder") {
        moveAssetNode("folder", pending.id, drop.id, null);
      }
      return;
    }
    // 同级排序：同 kind 才能排序
    if (drop.kind !== pending.kind) return;
    const list = pending.kind === "folder" ? app.assetFolders : app.assetFiles;
    const parentKey = pending.kind === "folder" ? "parentId" : "folderId";
    const target = list.find((n) => n.id === drop.id);
    if (!target) return;
    const parent = target[parentKey] ?? null;
    const beforeId = drop.zone === "before"
      ? drop.id
      : (() => {
          const sibs = list
            .filter((n) => (n[parentKey] ?? null) === parent)
            .sort((a, b) => a.sort - b.sort);
          const i = sibs.findIndex((n) => n.id === drop.id);
          return sibs[i + 1]?.id ?? null;
        })();
    if (beforeId === pending.id) return;
    moveAssetNode(pending.kind, pending.id, parent, beforeId);
  }

  // ---------- 预览弹层：视频/音频走 Blob URL，原生播放器 ----------

  let mediaUrl = $state(null);
  let mediaLoading = $state(false);
  let mediaSeq = 0;

  $effect(() => {
    const p = app.assetPreview;
    const seq = ++mediaSeq;
    if (p?.kind === "media") {
      mediaLoading = true;
      mediaUrl = null;
      assetMediaUrl({ id: p.id, mime: p.mime })
        .then((url) => { if (seq === mediaSeq) mediaUrl = url; })
        .catch(() => { if (seq === mediaSeq) mediaUrl = null; })
        .finally(() => { if (seq === mediaSeq) mediaLoading = false; });
    } else {
      mediaUrl = null;
      mediaLoading = false;
    }
  });

  async function onUploadClick() {
    await pickAndUpload(app.activeAssetFolderId ?? null);
  }
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && app.assetPreview && closeAssetPreview()} />

<div class="assets-layout">
  {#if collapsed}
    <button class="tree-expand" title={t("expandTree")} onclick={toggleCollapse}><Icon name="panel-open" /></button>
  {:else}
    <aside class="doc-tree" style:width="{treeWidth}px">
      <div class="tree-head">
        <span class="tree-title"><Icon name="folder" size={14} />{t("tabAssets")}</span>
        <span class="tree-actions">
          <IconButton icon="folder" label={t("newFolder")} onclick={() => createFolder(app.activeAssetFolderId ?? null)} />
          <IconButton icon="expand" label={t("expandAll")} onclick={expandAll} />
          <IconButton icon="collapse" label={t("collapseAll")} onclick={collapseAll} />
          <IconButton icon="panel-close" label={t("collapseTree")} onclick={toggleCollapse} />
        </span>
      </div>

      <ul class="tree">
        <li>
          <div
            class="row root-row"
            class:active={app.activeAssetFolderId === null}
            role="button"
            tabindex="0"
            onclick={() => setActiveAssetFolder(null)}
            onkeydown={(e) => e.key === "Enter" && setActiveAssetFolder(null)}
          >
            <span class="icon"><Icon name="home" size={13} /></span>
            <span class="name">{t("rootFolder")}</span>
            <span class="count">{currentFiles.length}</span>
          </div>
        </li>
        {#each flatFolders as { node, depth } (node.id)}
          <li class="row-li">
            {#if renamingKind === "folder" && renamingId === node.id}
              <!-- svelte-ignore a11y_autofocus -->
              <input
                class="rename-input"
                style:padding-left="{depth * 14 + 6}px"
                autofocus
                bind:value={renameValue}
                onkeydown={(e) => onKeydown(e, submitRename, () => { renamingKind = null; renamingId = null; })}
                onblur={submitRename}
              />
            {:else}
              {#if dropTarget?.zone === "before" && dropTarget.id === node.id && dropTarget.kind === "folder"}
                <div class="drop-line" style:top="0"></div>
              {/if}
              <div
                class="row"
                class:active={app.activeAssetFolderId === node.id}
                class:drop-into={dropTarget?.zone === "into" && dropTarget.id === node.id && dropTarget.kind === "folder"}
                data-asset-kind="folder"
                data-asset-id={node.id}
                style:padding-left="{depth * 14 + 6}px"
                role="button"
                tabindex="0"
                onpointerdown={(e) => startDrag(e, "folder", node)}
                onclick={() => { if (!suppressClick) { setActiveAssetFolder(node.id); toggleExpanded(node.id); } }}
                ondblclick={() => startRename("folder", node)}
                oncontextmenu={(e) => openMenu(e, "folder", node)}
                onkeydown={(e) => e.key === "Enter" && (setActiveAssetFolder(node.id), toggleExpanded(node.id))}
              >
                <span class="icon"><Icon name={expanded.has(node.id) ? "chevron-down" : "chevron-right"} size={13} /></span>
                <Icon name="folder" size={14} />
                <span class="name">{node.name}</span>
                <span class="row-actions">
                  <IconButton icon="more" label={t("moreActions")} onclick={(e) => openMenu(e, "folder", node)} />
                </span>
              </div>
              {#if dropTarget?.zone === "after" && dropTarget.id === node.id && dropTarget.kind === "folder"}
                <div class="drop-line" style:bottom="0"></div>
              {/if}
            {/if}
          </li>
        {/each}
      </ul>
    </aside>
    <div class="tree-resizer" role="separator" aria-orientation="vertical" onpointerdown={startResize}></div>
  {/if}

  <main class="asset-main" class:drop-active={dropping}>
    {#if dropping}
      <div class="drop-overlay">{t("dropToUpload")}</div>
    {/if}

    <div class="asset-head">
      <Button variant="primary" icon="upload" onclick={onUploadClick}>{t("uploadFiles")}</Button>
      {#if app.uploads.length > 0}
        <div class="uploads">
          {#each app.uploads as u (u.id)}
            <div class="upload-row" class:error={u.status === "error"}>
              <div class="transfer-line">
                <span class="up-name">{u.name}</span>
                <span class="up-status">{transferLabel(u)}</span>
                {#if u.status === "uploading"}<IconButton icon="close" size={12} label={t("cancelUpload")} onclick={() => cancelUpload(u.id)} />{/if}
              </div>
              {#if u.status === "uploading" && u.size > 0}<progress value={u.received} max={u.size}></progress>{/if}
            </div>
          {/each}
        </div>
      {/if}
      {#if app.downloads.length > 0}
        <div class="uploads">
          {#each app.downloads as d (d.id)}
            <div class="upload-row" class:error={d.status === "error"}>
              <div class="transfer-line"><span class="up-name">{d.name}</span><span class="up-status">{transferLabel(d, "download")}</span></div>
              {#if d.status === "downloading" && d.size > 0}<progress value={d.received} max={d.size}></progress>{/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>

    {#if confirming}
      <div class="confirm">
        <span class="confirm-text">{tf(confirming.kind === "folder" ? "deleteAssetFolderConfirm" : "deleteAssetFileConfirm", { name: confirming.name })}</span>
        <div class="confirm-btns">
          <Button variant="danger" icon="trash" onclick={confirmDelete}>{t("delete")}</Button>
          <Button onclick={() => (confirming = null)}>{t("cancel")}</Button>
        </div>
      </div>
    {/if}

    {#if currentFiles.length === 0}
      <div class="files-empty">{t("emptyAssetsHint")}</div>
    {:else}
      <ul class="files">
        {#each currentFiles as file (file.id)}
          <li class="file-li">
            {#if renamingKind === "file" && renamingId === file.id}
              <!-- svelte-ignore a11y_autofocus -->
              <input
                class="rename-input"
                autofocus
                bind:value={renameValue}
                onkeydown={(e) => onKeydown(e, submitRename, () => { renamingKind = null; renamingId = null; })}
                onblur={submitRename}
              />
            {:else}
              {#if dropTarget?.zone === "before" && dropTarget.id === file.id && dropTarget.kind === "file"}
                <div class="drop-line" style:top="0"></div>
              {/if}
              <div
                class="file-row"
                data-asset-kind="file"
                data-asset-id={file.id}
                role="button"
                tabindex="0"
                onpointerdown={(e) => startDrag(e, "file", file)}
                onclick={() => { if (!suppressClick) previewAsset(file); }}
                ondblclick={() => startRename("file", file)}
                oncontextmenu={(e) => openMenu(e, "file", file)}
                onkeydown={(e) => e.key === "Enter" && previewAsset(file)}
              >
                <span class="f-icon"><Icon name={mimeIcon(file.mime)} size={15} /></span>
                <span class="f-name">{file.name}</span>
                <span class="f-meta">{fmtSize(file.size)} · {fmtUpdated(file.updatedAt)}</span>
                <span class="row-actions">
                  <IconButton icon="more" label={t("moreActions")} onclick={(e) => openMenu(e, "file", file)} />
                </span>
              </div>
              {#if dropTarget?.zone === "after" && dropTarget.id === file.id && dropTarget.kind === "file"}
                <div class="drop-line" style:bottom="0"></div>
              {/if}
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </main>

  {#if app.assetPreview}
    <div class="preview-overlay" role="presentation" onclick={closeAssetPreview}>
      <div class="preview-box" role="dialog" aria-modal="true" aria-label={app.assetPreview.name} tabindex="-1" onclick={(e) => e.stopPropagation()} onkeydown={(e) => e.key === "Escape" && closeAssetPreview()}>
        <div class="preview-head">
          <span class="preview-name">{app.assetPreview.name}</span>
          <IconButton class="close" icon="close" label={t("close")} onclick={closeAssetPreview} />
        </div>
        {#if app.assetPreview.kind === "loading"}
          <Loading />
        {:else if app.assetPreview.kind === "image"}
          <img class="preview-img" src={app.assetPreview.dataUrl} alt={app.assetPreview.name} />
        {:else if app.assetPreview.kind === "media"}
          {#if mediaLoading}
            <div class="preview-hint"><Loading inline delay={0} /></div>
          {:else if mediaUrl}
            {#if app.assetPreview.mime.startsWith("video/")}
              <!-- svelte-ignore a11y_media_has_caption -->
              <video class="preview-media" src={mediaUrl} controls autoplay></video>
            {:else}
              <!-- svelte-ignore a11y_media_has_caption -->
              <audio src={mediaUrl} controls autoplay></audio>
            {/if}
          {:else}
            <div class="preview-hint">{t("previewFailedHint")}</div>
          {/if}
        {:else if app.assetPreview.kind === "unsupported"}
          <div class="preview-unsupported">
            <div class="u-icon"><Icon name="file" size={38} /></div>
            <div class="u-text">{t("unsupportedPreviewHint")}</div>
            <div class="u-btns">
              <Button variant="primary" icon="external" onclick={() => openAssetInSystem({ id: app.assetPreview.id })}>{t("openInSystem")}</Button>
              <Button icon="download" onclick={() => downloadAsset(app.assetFiles.find((f) => f.id === app.assetPreview.id) ?? { id: app.assetPreview.id, name: app.assetPreview.name, size: app.assetPreview.size, mime: app.assetPreview.mime })}>{t("download")}</Button>
            </div>
          </div>
        {:else}
          <pre class="preview-text">{app.assetPreview.content}</pre>
          {#if app.assetPreview.truncated}<div class="preview-trunc">{t("previewTruncated")}</div>{/if}
        {/if}
      </div>
    </div>
  {/if}

  {#if dragItem?.started}
    <div class="asset-ghost" style:left="{dragItem.x + 8}px" style:top="{dragItem.y + 6}px">
      <Icon name={dragItem.kind === "folder" ? "folder" : "file"} size={13} />{dragItem.name}
    </div>
  {/if}
  {#if menu}
    <ContextMenu x={menu.x} y={menu.y} items={menu.items} onclose={() => (menu = null)} />
  {/if}
</div>

<style>
  .assets-layout { flex: 1; display: flex; min-height: 0; position: relative; }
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
  .root-row { cursor: pointer; }
  .icon { width: 14px; flex: none; opacity: 0.6; font-size: 11px; }
  .name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .count { opacity: 0.45; font-size: 11px; }
  .row-actions { display: none; gap: 1px; }
  .row:hover .row-actions, .row:focus-within .row-actions, .file-row:hover .row-actions, .file-row:focus-within .row-actions { display: inline-flex; }


  .rename-input {
    width: calc(100% - 12px); margin: 2px 0; padding: 4px 6px;
    border: 1px solid var(--color-primary, #2563eb);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff); color: inherit;
    outline: none; font: inherit;
  }

  .asset-main { flex: 1; min-width: 0; overflow-y: auto; padding: 12px 16px; position: relative; }
  .asset-main.drop-active { outline: 2px dashed var(--color-primary, #2563eb); outline-offset: -2px; }
  .drop-overlay {
    position: sticky; top: 0; z-index: 5;
    padding: 20px; text-align: center;
    border: 2px dashed var(--color-primary, #2563eb);
    border-radius: var(--radius-lg, 10px);
    background: color-mix(in srgb, var(--color-primary, #2563eb) 8%, transparent);
    color: var(--color-primary, #2563eb); font-weight: 600;
    margin-bottom: 10px;
  }

  .asset-head { display: flex; align-items: flex-start; gap: 12px; margin-bottom: 10px; }
  .uploads { display: flex; flex-direction: column; gap: 3px; flex: 1; }
  .upload-row {
    display: flex; justify-content: space-between;
    font-size: 11px; padding: 3px 8px;
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: 4px; background: var(--color-muted, #fafafa);
  }
  .upload-row.error { border-color: #dc2626; color: #dc2626; }
  .transfer-line { display: flex; align-items: center; gap: 5px; }
  .up-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .up-status { opacity: 0.6; flex: none; }
  .upload-row progress { width: 100%; height: 3px; display: block; border: none; margin-top: 3px; accent-color: var(--color-primary, #2563eb); }

  .confirm {
    margin: 0 0 10px; padding: 8px; max-width: 420px;
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff);
    font-size: 12px;
  }
  .confirm-text { display: block; margin-bottom: 8px; opacity: 0.85; }
  .confirm-btns { display: flex; gap: 6px; }


  .files-empty { padding: 40px 0; text-align: center; opacity: 0.55; }
  .files { list-style: none; margin: 0; padding: 0; }
  .file-li { position: relative; }
  .file-row {
    display: flex; align-items: center; gap: 8px;
    padding: 6px 8px; border-radius: var(--radius-md, 6px);
    cursor: grab; user-select: none;
  }
  .file-row:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 8%, transparent); }
  .f-icon { width: 18px; flex: none; }
  .f-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .f-meta { font-size: 11px; opacity: 0.5; white-space: nowrap; }

  .drop-line {
    position: absolute; left: 6px; right: 6px; height: 2px;
    background: var(--color-primary, #2563eb); border-radius: 1px;
    pointer-events: none; z-index: 2;
  }

  .preview-overlay {
    position: fixed; inset: 0; z-index: 200;
    background: rgba(0, 0, 0, 0.4);
    display: flex; align-items: center; justify-content: center;
  }
  .preview-box {
    max-width: 82vw; max-height: 82vh; overflow: auto;
    background: var(--color-background, #fff);
    border-radius: var(--radius-lg, 10px);
    padding: 14px;
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.3);
  }
  .preview-head {
    display: flex; align-items: center; justify-content: space-between;
    gap: 12px; margin-bottom: 10px;
  }
  .preview-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
  .preview-img { max-width: 100%; max-height: 70vh; display: block; }
  .preview-media { max-width: 70vw; max-height: 70vh; display: block; border-radius: var(--radius-md, 6px); }
  .preview-hint { padding: 30px 40px; opacity: 0.6; }
  .preview-unsupported { padding: 34px 44px; text-align: center; }
  .preview-unsupported .u-icon { font-size: 34px; margin-bottom: 8px; }
  .preview-unsupported .u-text { opacity: 0.7; margin-bottom: 14px; }
  .preview-unsupported .u-btns { display: flex; gap: 8px; justify-content: center; }
  .preview-text {
    max-width: 70vw; max-height: 60vh; overflow: auto;
    font-size: 12px; white-space: pre-wrap; word-break: break-word;
    font-family: var(--font-mono, monospace);
    margin: 0;
  }
  .preview-trunc { margin-top: 6px; font-size: 11px; opacity: 0.55; }

  .asset-ghost {
    position: fixed; z-index: 1000; pointer-events: none;
    display: flex; align-items: center; gap: 5px;
    padding: 4px 10px; font-size: 12px; font-weight: 600;
    background: var(--color-card, #fff);
    border: 1px solid var(--color-primary, #2563eb);
    border-radius: var(--radius-md, 6px);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
    opacity: 0.92; transform: rotate(1.5deg);
  }
  @media (max-width: 700px) {
    .doc-tree { position: absolute; inset: 0 auto 0 0; z-index: 25; width: min(240px, 80%) !important; box-shadow: 8px 0 24px rgba(0, 0, 0, 0.12); }
    .tree-resizer { display: none; }
  }
</style>
