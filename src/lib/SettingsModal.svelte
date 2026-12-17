<script>
  // 设置弹层：数据存储位置。指针文件在默认目录（见 backend/service_storage.go），
  // 保存后后端直接换库，前端重新 init 即可看到新目录的数据。
  import { onMount } from "svelte";
  import { init, loadStorageInfo, saveStorageLocation, pickDirectory } from "./store.svelte.js";
  import { loadUiState, saveUiState } from "./bridge.js";
  import { t } from "./i18n.js";
  import Loading from "./Loading.svelte";
  import Button from "./Button.svelte";
  import Modal from "./Modal.svelte";
  import MdEditor from "./MdEditor.svelte";
  import IconButton from "./IconButton.svelte";

  let { onclose } = $props();

  let info = $state(null);      // { currentDir, defaultDir, customDir }
  let dir = $state("");
  let migrate = $state(true);
  let busy = $state(false);
  let error = $state(null);
  let saved = $state(false);
  let picking = $state(false);

  let maxRounds = $state(50);

  // ---------- 自定义指令（存 host.storage，AI 助手面板中单选带入上下文） ----------
  let instructions = $state([]);   // [{ id, name, prompt }]
  let editingId = $state(null);    // null | "new" | 指令 id
  let editName = $state("");
  let editPrompt = $state("");
  let instError = $state(null);
  let instructionEditor = $state(null);

  onMount(async () => {
    info = await loadStorageInfo();
    dir = info.customDir || "";
    if (info.available === false) migrate = false;
    const r = await loadUiState("ai.maxRounds");
    if (typeof r === "number" && r >= 5 && r <= 100) maxRounds = r;
    const list = await loadUiState("ai.instructions");
    if (Array.isArray(list)) instructions = list.filter((x) => x && x.id && x.name);
  });

  function saveRounds() {
    const n = Math.min(100, Math.max(5, Math.round(Number(maxRounds) || 50)));
    maxRounds = n;
    saveUiState("ai.maxRounds", n);
  }

  function persistInstructions(list) {
    const snapshot = $state.snapshot(list);
    instructions = list;
    saveUiState("ai.instructions", snapshot);
    window.dispatchEvent(new CustomEvent("dbx-pm:ai-instructions-changed", { detail: snapshot }));
  }

  function startAddInstruction() {
    editingId = "new";
    editName = "";
    editPrompt = "";
    instError = null;
  }

  function startEditInstruction(inst) {
    editingId = inst.id;
    editName = inst.name;
    editPrompt = inst.prompt ?? "";
    instError = null;
  }

  function saveInstruction() {
    instructionEditor?.flush();
    const name = editName.trim();
    if (!name) {
      instError = t("aiInstructionNameRequired");
      return;
    }
    if (editingId === "new") {
      persistInstructions([...instructions, { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, prompt: editPrompt }]);
    } else {
      persistInstructions(instructions.map((x) => (x.id === editingId ? { ...x, name, prompt: editPrompt } : x)));
    }
    editingId = null;
  }

  function removeInstruction(id) {
    persistInstructions(instructions.filter((x) => x.id !== id));
    if (editingId === id) editingId = null;
  }

  async function pick() {
    picking = true;
    try {
      const chosen = await pickDirectory();
      if (chosen) dir = chosen;
    } catch (e) {
      error = String(e?.message ?? e);
    } finally {
      picking = false;
    }
  }

  async function save(useDefault = false) {
    busy = true;
    error = null;
    try {
      const target = useDefault ? "" : dir.trim();
      info = await saveStorageLocation(target, migrate);
      dir = info.customDir || "";
      saved = true;
      // 后端已换库，前端重载让各列表与新数据目录一致
      await init();
      setTimeout(() => onclose?.(), 600);
    } catch (e) {
      error = String(e?.message ?? e);
    } finally {
      busy = false;
    }
  }
</script>

{#snippet instEditor()}
  {@const currentEditingId = editingId}
  <div class="s-inst-edit">
    <input class="s-input" placeholder={t("aiInstructionName")} bind:value={editName} />
    <div class="s-inst-md">
      {#key editingId}
        <MdEditor
          bind:this={instructionEditor}
          value={editPrompt}
          placeholder={t("aiInstructionPromptPlaceholder")}
          minHeight={100}
          borderless={false}
          onchange={(v) => { if (editingId === currentEditingId) editPrompt = v; }}
        />
      {/key}
    </div>
    {#if instError}<div class="s-error">{instError}</div>{/if}
    <div class="s-btns">
      <Button variant="primary" onclick={saveInstruction}>{t("save")}</Button>
      <Button onclick={() => (editingId = null)}>{t("cancel")}</Button>
    </div>
  </div>
{/snippet}

<Modal title={t("settings")} {onclose} class="settings-modal">
    {#if !info}
      <div class="s-loading"><Loading /></div>
    {:else}
      <div class="s-section">
        <div class="s-label">{t("storageLocation")}</div>
        <div class="s-current">
          <span class="s-cur-label">{t("currentDir")}</span>
          <code class="s-path">{info.currentDir}</code>
        </div>

        <div class="s-dir-row">
          <input
            class="s-input"
            placeholder={info.defaultDir}
            bind:value={dir}
            onkeydown={(e) => e.key === "Enter" && save()}
          />
          <Button class="pick" icon="folder" busy={picking} disabled={busy} onclick={pick}>{t("pickDirectory")}</Button>
        </div>
        <div class="s-hint">{t("storageDirHint")}</div>

        <label class="s-check">
          <input type="checkbox" bind:checked={migrate} />
          <span>{t("migrateData")}</span>
        </label>
        <div class="s-hint">{t("migrateDataHint")}</div>

        {#if error}<div class="s-error">{error}</div>{/if}
        {#if saved}<div class="s-ok">{t("storageSaved")}</div>{/if}

        <div class="s-btns">
          <Button variant="primary" busy={busy} onclick={() => save()}>{t("save")}</Button>
          {#if info.customDir}
            <Button disabled={busy} onclick={() => save(true)}>{t("restoreDefaultDir")}</Button>
          {/if}
          <Button onclick={onclose}>{t("cancel")}</Button>
        </div>
      </div>

      <div class="s-section">
        <div class="s-label">{t("aiSection")}</div>
        <div class="s-rounds-row">
          <span class="s-rounds-label">{t("aiMaxRounds")}</span>
          <input
            class="s-input s-rounds-input"
            type="number" min="5" max="100" step="1"
            bind:value={maxRounds}
            onchange={saveRounds}
          />
        </div>
        <div class="s-hint">{t("aiMaxRoundsHint")}</div>

        <div class="s-inst-head">
          <span class="s-label">{t("aiInstructions")}</span>
          {#if editingId === null}
            <Button class="inst-add" icon="plus" onclick={startAddInstruction}>{t("aiInstructionAdd")}</Button>
          {/if}
        </div>
        <div class="s-hint">{t("aiInstructionsHint")}</div>

        {#each instructions as inst (inst.id)}
          {#if editingId === inst.id}
            {@render instEditor()}
          {:else}
            <div class="s-inst-row">
              <button class="s-inst-name" title={inst.name} onclick={() => startEditInstruction(inst)}>{inst.name}</button>
              <IconButton icon="edit" label={t("edit")} onclick={() => startEditInstruction(inst)} />
              <IconButton icon="trash" danger label={t("delete")} onclick={() => removeInstruction(inst.id)} />
            </div>
          {/if}
        {/each}
        {#if editingId === "new"}
          {@render instEditor()}
        {/if}
      </div>
    {/if}
</Modal>

<style>
  :global(.modal.settings-modal) { width: 80%; }

  .s-loading { display: flex; justify-content: center; padding: 30px; }
  .s-label { font-size: 12px; font-weight: 600; opacity: 0.7; margin-bottom: 6px; }
  .s-current { display: flex; align-items: baseline; gap: 8px; margin-bottom: 10px; }
  .s-cur-label { font-size: 11px; opacity: 0.5; flex: none; }
  .s-path {
    font-size: 11px; word-break: break-all;
    background: var(--color-muted, #fafafa);
    padding: 3px 6px; border-radius: 4px;
  }
  .s-input {
    width: 100%; padding: 6px 8px; font: inherit; font-size: 12px;
    border: 1px solid var(--color-border, #d4d4d8);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff); color: inherit;
    outline: none;
  }
  .s-input:focus { border-color: var(--color-primary, #2563eb); }
  .s-dir-row { display: flex; gap: 6px; align-items: center; }
  .s-dir-row .s-input { flex: 1; min-width: 0; }
  :global(.pick) { flex: none; white-space: nowrap; }
  .s-hint { font-size: 11px; opacity: 0.5; margin: 5px 0 0; }
  .s-check { display: flex; align-items: center; gap: 6px; margin-top: 12px; font-size: 12px; cursor: pointer; }
  .s-check input { cursor: pointer; }
  .s-error { margin-top: 10px; font-size: 12px; color: #dc2626; word-break: break-all; }
  .s-ok { margin-top: 10px; font-size: 12px; color: #16a34a; }
  .s-btns { display: flex; gap: 8px; margin-top: 14px; }
  .s-rounds-row { display: flex; align-items: center; gap: 8px; }
  .s-rounds-label { font-size: 12px; opacity: 0.8; }
  .s-rounds-input { width: 80px; flex: none; }
  .s-section + .s-section { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--color-border, #e4e4e7); }

  .s-inst-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 16px; }
  .s-inst-head .s-label { margin-bottom: 0; }
  :global(.inst-add) { flex: none; white-space: nowrap; }
  .s-inst-row {
    display: flex; align-items: center; gap: 4px; margin-top: 8px;
    border: 1px solid var(--color-border, #e4e4e7); border-radius: 8px; padding: 4px 4px 4px 10px;
  }
  .s-inst-name {
    flex: 1; min-width: 0; border: none; background: none; color: inherit; cursor: pointer;
    font: inherit; font-size: 12.5px; text-align: left; padding: 2px 0;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .s-inst-name:hover { color: var(--color-primary, #2563eb); }
  .s-inst-edit {
    margin-top: 8px; padding: 8px;
    border: 1px solid color-mix(in srgb, var(--color-primary, #2563eb) 35%, transparent);
    border-radius: 10px; display: flex; flex-direction: column; gap: 8px;
  }
  .s-inst-md { border: 1px solid var(--color-border, #d4d4d8); border-radius: 8px; overflow: hidden; }

</style>
