<script>
  // 设置弹层：数据存储位置。指针文件在默认目录（见 backend/service_storage.go），
  // 保存后后端直接换库，前端重新 init 即可看到新目录的数据。
  import { onMount } from "svelte";
  import { init, loadStorageInfo, saveStorageLocation, pickDirectory } from "./store.svelte.js";
  import { loadUiState, saveUiState } from "./bridge.js";
  import { t } from "./i18n.js";

  let { onclose } = $props();

  let info = $state(null);      // { currentDir, defaultDir, customDir }
  let dir = $state("");
  let migrate = $state(true);
  let busy = $state(false);
  let error = $state(null);
  let saved = $state(false);
  let picking = $state(false);

  let maxRounds = $state(50);

  onMount(async () => {
    info = await loadStorageInfo();
    dir = info.customDir || "";
    const r = await loadUiState("ai.maxRounds");
    if (typeof r === "number" && r >= 5 && r <= 100) maxRounds = r;
  });

  function saveRounds() {
    const n = Math.min(100, Math.max(5, Math.round(Number(maxRounds) || 50)));
    maxRounds = n;
    saveUiState("ai.maxRounds", n);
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

<div class="settings-overlay" role="presentation" onclick={onclose}>
  <div class="settings-box" onclick={(e) => e.stopPropagation()}>
    <div class="s-head">
      <span class="s-title">{t("settings")}</span>
      <button class="icon-btn close" onclick={onclose}>×</button>
    </div>

    {#if !info}
      <div class="s-loading"><div class="spinner"></div></div>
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
          <button class="btn-ghost pick" disabled={picking || busy} onclick={pick}>{picking ? t("picking") : t("pickDirectory")}</button>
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
          <button class="btn-primary" disabled={busy} onclick={() => save()}>{busy ? t("saving") : t("save")}</button>
          {#if info.customDir}
            <button class="btn-ghost" disabled={busy} onclick={() => save(true)}>{t("restoreDefaultDir")}</button>
          {/if}
          <button class="btn-ghost" onclick={onclose}>{t("cancel")}</button>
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
      </div>
    {/if}
  </div>
</div>

<style>
  .settings-overlay {
    position: fixed; inset: 0; z-index: 300;
    background: rgba(0, 0, 0, 0.4);
    display: flex; align-items: center; justify-content: center;
  }
  .settings-box {
    width: min(520px, 90vw);
    background: var(--color-background, #fff);
    border-radius: var(--radius-lg, 10px);
    padding: 16px 18px;
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.3);
  }
  .s-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
  .s-title { font-size: 14px; font-weight: 600; }
  .icon-btn.close { border: none; background: none; cursor: pointer; font-size: 16px; opacity: 0.5; }
  .icon-btn.close:hover { opacity: 1; }
  .s-loading { display: flex; justify-content: center; padding: 30px; }
  .spinner {
    width: 22px; height: 22px; border-radius: 50%;
    border: 2px solid var(--color-border, #d4d4d8);
    border-top-color: var(--color-primary, #2563eb);
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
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
  .btn-ghost.pick { flex: none; white-space: nowrap; }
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
  .btn-primary {
    border: none; cursor: pointer; font: inherit; font-size: 12px;
    background: var(--color-primary, #2563eb);
    color: var(--color-primary-foreground, #fff);
    padding: 5px 12px; border-radius: var(--radius-md, 6px);
  }
  .btn-primary:disabled { opacity: 0.6; cursor: default; }
  .btn-ghost {
    border: 1px solid var(--color-border, #d4d4d8); cursor: pointer;
    font: inherit; font-size: 12px; background: none; padding: 5px 12px;
    border-radius: var(--radius-md, 6px);
  }
</style>
