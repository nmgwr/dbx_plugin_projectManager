<script>
  import { app, createWorkspace, updateWorkspace, deleteWorkspace } from "./store.svelte.js";
  import { fileTransfer } from "./bridge.js";
  import { t, tf } from "./i18n.js";
  import ContextMenu from "./ContextMenu.svelte";
  import IconButton from "./IconButton.svelte";
  import Button from "./Button.svelte";
  import Loading from "./Loading.svelte";
  import Modal from "./Modal.svelte";

  let { onselect } = $props();

  let creating = $state(false);
  let newName = $state("");
  let editingId = $state(null);
  let editName = $state("");
  let confirmingDeleteId = $state(null);
  let menu = $state(null);           // 右键菜单 { x, y, items }
  let editModalId = $state(null);    // 编辑信息弹层
  let modalName = $state("");
  let modalDesc = $state("");
  let modalColor = $state("");
  let creatingBusy = $state(false);
  let modalBusy = $state(false);
  let iconBusy = $state(false);

  const palette = ["#2563eb", "#16a34a", "#d97706", "#dc2626", "#7c3aed", "#0891b2"];

  function pickColor() {
    return palette[app.workspaces.length % palette.length];
  }

  async function submitCreate() {
    const name = newName.trim();
    if (!name || creatingBusy) return;
    creatingBusy = true;
    try {
      await createWorkspace({ name, color: pickColor() });
      newName = "";
      creating = false;
    } finally {
      creatingBusy = false;
    }
  }

  function onEditKeydown(e, submit) {
    if (e.key === "Enter") submit();
    if (e.key === "Escape") { creating = false; editingId = null; }
  }

  // 右键：重命名 / 编辑信息 / 删除
  function openMenu(e, ws) {
    e.preventDefault();
    menu = {
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: t("editInfo"), action: () => openEditModal(ws) },
        { label: t("rename"), action: () => startRename(ws) },
        { label: t("delete"), danger: true, action: () => (confirmingDeleteId = ws.id) },
      ],
    };
  }

  function startRename(ws) {
    editingId = ws.id;
    editName = ws.name;
  }

  async function submitRename() {
    const name = editName.trim();
    if (name && editingId) await updateWorkspace(editingId, { name });
    editingId = null;
  }

  async function confirmDelete(id) {
    await deleteWorkspace(id);
    confirmingDeleteId = null;
  }

  // 编辑信息弹层：名称/颜色/简介/图标
  function openEditModal(ws) {
    editModalId = ws.id;
    modalName = ws.name;
    modalDesc = ws.description ?? "";
    modalColor = ws.color || palette[0];
  }

  async function saveModal() {
    const name = modalName.trim();
    if (!name || modalBusy) return;
    modalBusy = true;
    try {
      await updateWorkspace(editModalId, { name, description: modalDesc.trim(), color: modalColor });
      editModalId = null;
    } finally {
      modalBusy = false;
    }
  }

  // 图标：选图片 → 裁 64px → dataUrl（doc/交互设计.md 第 2 节就地编辑）
  async function pickIcon() {
    const ft = fileTransfer();
    if (!ft?.pick || iconBusy) return;
    iconBusy = true;
    const { files } = await ft.pick({ multiple: false });
    const f = files?.[0];
    if (!f) { iconBusy = false; return; }
    try {
      const chunk = await ft.read(f.handleId, 0, 4 * 1024 * 1024);
      await ft.cancel(f.handleId);
      const bin = atob(chunk.dataBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes], { type: f.contentType || "image/png" }));
      const img = new Image();
      img.onload = async () => {
        const size = 64;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const scale = Math.max(size / img.width, size / img.height);
        const w = img.width * scale;
        const h = img.height * scale;
        canvas.getContext("2d").drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
        await updateWorkspace(editModalId, { icon: canvas.toDataURL("image/png") });
        URL.revokeObjectURL(url);
        iconBusy = false;
      };
      img.onerror = () => { URL.revokeObjectURL(url); iconBusy = false; };
      img.src = url;
    } catch { iconBusy = false; }
  }

  async function clearIcon() {
    await updateWorkspace(editModalId, { icon: "" });
  }

  function wsIcon(ws) {
    return ws.icon || null;
  }
</script>

<aside class="sidebar">
  <div class="header">
    <span class="title">{t("workspaces")}</span>
    <IconButton icon="plus" label={t("newWorkspace")} onclick={() => { creating = true; newName = ""; }} />
  </div>

  {#if creating}
    <div class="composer">
      <!-- svelte-ignore a11y_autofocus -->
      <input
        class="input"
        autofocus
        placeholder={t("workspaceName")}
        bind:value={newName}
        onkeydown={(e) => onEditKeydown(e, submitCreate)}
        onblur={submitCreate}
      />
      {#if creatingBusy}<Loading inline />{/if}
    </div>
  {/if}

  {#if app.workspaces.length === 0 && !creating}
    <div class="empty">
      <div class="empty-title">{t("emptyWorkspaces")}</div>
      <div class="empty-hint">{t("emptyWorkspacesHint")}</div>
      <Button variant="primary" icon="plus" onclick={() => (creating = true)}>{t("newWorkspace")}</Button>
    </div>
  {/if}

  <ul class="list">
    {#each app.workspaces as ws (ws.id)}
      <li>
        {#if editingId === ws.id}
          <!-- svelte-ignore a11y_autofocus -->
          <input
            class="input"
            autofocus
            bind:value={editName}
            onkeydown={(e) => onEditKeydown(e, submitRename)}
            onblur={submitRename}
          />
        {:else}
          <div
            class="card"
            class:active={ws.id === app.activeId}
            role="button"
            tabindex="0"
            onclick={() => onselect(ws.id)}
            onkeydown={(e) => e.key === "Enter" && onselect(ws.id)}
            oncontextmenu={(e) => openMenu(e, ws)}
          >
            {#if wsIcon(ws)}
              <img class="ws-icon" src={ws.icon} alt="" />
            {:else}
              <span class="ws-icon color" style:background={ws.color || "var(--color-primary, #2563eb)"}></span>
            {/if}
            <div class="card-body">
              <span class="ws-name">{ws.name}</span>
              {#if ws.description}
                <span class="ws-desc">{ws.description}</span>
              {/if}
            </div>
            <span class="actions">
              <IconButton icon="settings" label={t("editInfo")} onclick={(e) => { e.stopPropagation(); openEditModal(ws); }} />
              <IconButton icon="trash" danger label={t("delete")} onclick={(e) => { e.stopPropagation(); confirmingDeleteId = ws.id; }} />
            </span>
          </div>
          {#if confirmingDeleteId === ws.id}
            <div class="confirm">
              <span class="confirm-text">{tf("deleteWorkspaceConfirm", { name: ws.name })}</span>
              <div class="confirm-btns">
                <Button variant="danger" icon="trash" onclick={() => confirmDelete(ws.id)}>{t("delete")}</Button>
                <Button onclick={() => (confirmingDeleteId = null)}>{t("cancel")}</Button>
              </div>
            </div>
          {/if}
        {/if}
      </li>
    {/each}
  </ul>
</aside>

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} items={menu.items} onclose={() => (menu = null)} />
{/if}

{#if editModalId}
  {@const ws = app.workspaces.find((w) => w.id === editModalId)}
  {#if ws}
    <Modal title={t("editInfo")} onclose={() => (editModalId = null)}>
        <div class="icon-row">
          {#if wsIcon(ws)}
            <img class="ws-icon big" src={ws.icon} alt="" />
          {:else}
            <span class="ws-icon big color" style:background={modalColor || "var(--color-primary, #2563eb)"}></span>
          {/if}
          <div class="icon-actions">
            <Button icon="image" busy={iconBusy} onclick={pickIcon}>{t("uploadIcon")}</Button>
            {#if wsIcon(ws)}
              <Button onclick={clearIcon}>{t("clearIcon")}</Button>
            {/if}
          </div>
        </div>
        <label class="field">
          <span class="field-name">{t("workspaceName")}</span>
          <input class="field-input" bind:value={modalName} />
        </label>
        <label class="field">
          <span class="field-name">{t("colorLabel")}</span>
          <div class="swatches">
            {#each palette as c (c)}
              <button
                class="swatch"
                class:on={modalColor === c}
                style:background={c}
                title={c}
                onclick={() => (modalColor = c)}
              ></button>
            {/each}
          </div>
        </label>
        <label class="field">
          <span class="field-name">{t("descLabel")}</span>
          <textarea class="field-input area" rows="3" bind:value={modalDesc} placeholder={t("descPlaceholder")}></textarea>
        </label>
        <div class="modal-actions">
          <Button variant="primary" busy={modalBusy} onclick={saveModal}>{t("save")}</Button>
          <Button onclick={() => (editModalId = null)}>{t("cancel")}</Button>
        </div>
    </Modal>
  {/if}
{/if}

<style>
  .sidebar {
    width: 220px; flex: none;
    border-right: 1px solid var(--color-border, #e4e4e7);
    display: flex; flex-direction: column;
    background: var(--color-muted, #fafafa);
  }
  .header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 12px 12px 6px;
  }
  .title { font-weight: 600; opacity: 0.7; font-size: 12px; letter-spacing: 0.04em; }
  .list { list-style: none; margin: 0; padding: 4px 8px; overflow-y: auto; }

  .card {
    display: flex; align-items: center; gap: 8px;
    padding: 6px 8px; border-radius: var(--radius-md, 8px);
    cursor: pointer; user-select: none;
    border: 1px solid transparent;
  }
  .card:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 8%, transparent); }
  .card.active {
    background: color-mix(in srgb, var(--color-primary, #2563eb) 12%, transparent);
    border-color: color-mix(in srgb, var(--color-primary, #2563eb) 40%, transparent);
  }
  .ws-icon { width: 28px; height: 28px; border-radius: 6px; flex: none; object-fit: cover; }
  .ws-icon.big { width: 44px; height: 44px; border-radius: 8px; }
  .ws-icon.color { display: inline-block; }
  .card-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
  .ws-name { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ws-desc {
    font-size: 11px; opacity: 0.55;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .actions { display: none; gap: 2px; }
  .card:hover .actions, .card:focus-within .actions { display: inline-flex; }


  .input {
    width: 100%; margin: 4px 0; padding: 7px 8px;
    border: 1px solid var(--color-primary, #2563eb);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff); color: inherit;
    outline: none; font: inherit;
  }
  .composer { padding: 0 8px; }

  .empty { padding: 24px 14px; text-align: center; }
  .empty-title { font-weight: 600; margin-bottom: 6px; }
  .empty-hint { opacity: 0.55; font-size: 12px; margin-bottom: 14px; }

  .confirm {
    margin: 2px 4px 6px; padding: 8px;
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff);
    font-size: 12px;
  }
  .confirm-text { display: block; margin-bottom: 8px; opacity: 0.85; }
  .confirm-btns { display: flex; gap: 6px; }


  .icon-row { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; }
  .icon-actions { display: flex; flex-direction: column; gap: 4px; }
  .field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }
  .field-name { font-size: 11px; opacity: 0.6; }
  .field-input {
    padding: 6px 8px; font: inherit; color: inherit;
    border: 1px solid var(--color-border, #d4d4d8);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff);
  }
  .field-input.area { resize: vertical; }
  .swatches { display: flex; gap: 6px; }
  .swatch {
    width: 22px; height: 22px; border-radius: 50%;
    border: 2px solid transparent; cursor: pointer; padding: 0;
  }
  .swatch.on { border-color: var(--color-foreground, #18181b); }
  .modal-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 12px; }
  @media (max-width: 700px) {
    .sidebar { width: 168px; }
    .ws-desc { display: none; }
    .card { padding: 6px; }
  }
</style>
