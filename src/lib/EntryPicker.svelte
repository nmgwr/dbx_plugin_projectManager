<script>
  import { app, enterDefaultFromPicker, enterConnectionFromPicker, refreshPickerDirs } from "./store.svelte.js";
  import { t } from "./i18n.js";
  import Icon from "./Icon.svelte";
  import IconButton from "./IconButton.svelte";
  import Loading from "./Loading.svelte";
  import SettingsModal from "./SettingsModal.svelte";

  let settingsOpen = $state(false);

  function closeSettings() {
    settingsOpen = false;
    refreshPickerDirs();
  }
</script>

<div class="ep-page">
  <div class="ep-inner">
    <div class="ep-head">
      <div>
        <h2 class="ep-title">{t("pickerTitle")}</h2>
        <p class="ep-sub">{t("pickerSub")}</p>
      </div>
      <IconButton icon="settings" label={t("settings")} onclick={() => (settingsOpen = true)} />
    </div>

    <div class="ep-grid">
      <button type="button" class="ep-card default-card" disabled={!!app.pickerBusyId} onclick={enterDefaultFromPicker}>
        <div class="ep-card-top">
          <span class="ep-icon"><Icon name="home" size={18} /></span>
          <span class="ep-name">{t("defaultDataTitle")}</span>
        </div>
        <div class="ep-desc">{t("defaultDataDesc")}</div>
        <code class="ep-path" title={app.pickerDefaultDir}>{app.pickerDefaultDir}</code>
      </button>

      {#each app.pickerConnections as conn (conn.id)}
        <button type="button" class="ep-card" disabled={!!app.pickerBusyId} onclick={() => enterConnectionFromPicker(conn.id)}>
          <div class="ep-card-top">
            <span class="ep-icon conn-icon"><Icon name="board" size={18} /></span>
            <span class="ep-name" title={conn.name}>{conn.name}</span>
            {#if app.pickerBusyId === conn.id}
              <Loading inline delay={0} />
            {:else}
              <span class="ep-state" class:on={conn.connected}>{conn.connected ? t("connStateConnected") : t("connStateIdle")}</span>
            {/if}
          </div>
          <code class="ep-path" title={conn.dir}>{conn.dir || t("connDirPending")}</code>
        </button>
      {/each}
    </div>

    {#if app.pickerError}
      <div class="ep-error">{app.pickerError}</div>
    {/if}

    <div class="ep-new-hint">
      <Icon name="plus" size={13} />
      <span>{t("pickerNewConnHint")}</span>
    </div>
  </div>

  {#if settingsOpen}
    <SettingsModal onclose={closeSettings} />
  {/if}
</div>

<style>
  .ep-page { flex: 1; overflow-y: auto; padding: 26px 24px; }
  .ep-inner { width: min(900px, 100%); margin: 0 auto; }
  .ep-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
  .ep-title { margin: 0; font-size: 18px; font-weight: 600; }
  .ep-sub { margin: 6px 0 0; font-size: 12px; opacity: 0.65; line-height: 1.5; }

  .ep-grid {
    display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
    gap: 12px; margin-top: 20px;
  }
  .ep-card {
    display: flex; flex-direction: column; align-items: flex-start; gap: 8px;
    text-align: left; padding: 14px 15px;
    background: var(--color-card, #fff); color: inherit;
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-lg, 10px);
    cursor: pointer; font: inherit;
    transition: border-color 120ms, box-shadow 120ms;
  }
  .ep-card:hover:not(:disabled) {
    border-color: var(--color-primary, #2563eb);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.06);
  }
  .ep-card:focus-visible { outline: 2px solid color-mix(in srgb, var(--color-primary, #2563eb) 45%, transparent); outline-offset: 1px; }
  .ep-card:disabled { opacity: 0.65; cursor: default; }
  .ep-card.default-card { background: color-mix(in srgb, var(--color-primary, #2563eb) 5%, var(--color-card, #fff)); }
  .ep-card-top { width: 100%; display: flex; align-items: center; gap: 8px; min-width: 0; }
  .ep-icon { flex: none; display: inline-flex; opacity: 0.8; }
  .conn-icon { color: var(--color-primary, #2563eb); opacity: 1; }
  .ep-name { font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ep-state {
    margin-left: auto; flex: none; font-size: 10px; padding: 1px 7px;
    border-radius: 999px; border: 1px solid var(--color-border, #d4d4d8); opacity: 0.65;
  }
  .ep-state.on { opacity: 1; color: #16a34a; border-color: rgba(22, 163, 74, 0.35); }
  .ep-desc { font-size: 12px; opacity: 0.68; line-height: 1.4; }
  .ep-path {
    font-size: 11px; opacity: 0.6; width: 100%;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }

  .ep-error {
    margin-top: 14px; padding: 8px 12px; font-size: 12px; border-radius: var(--radius-md, 6px);
    color: #dc2626; background: rgba(220, 38, 38, 0.08);
  }
  .ep-new-hint {
    margin-top: 22px; display: flex; align-items: flex-start; gap: 6px;
    font-size: 12px; line-height: 1.6; opacity: 0.65;
  }
  .ep-new-hint :global(svg) { flex: none; margin-top: 3px; }
  @media (max-width: 700px) {
    .ep-page { padding: 16px 12px; }
    .ep-grid { grid-template-columns: 1fr; }
  }
</style>
