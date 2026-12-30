<script>
  import { onMount } from "svelte";
  import { bridgeReady } from "./lib/bridge.js";
  import { app, activeWorkspace, init, selectWorkspace, setTab, showToast, openCardFieldsModal, closeCardFieldsModal, watchHostContext, watchStorageDirEvents } from "./lib/store.svelte.js";
  import { t, tf } from "./lib/i18n.js";
  import Icon from "./lib/Icon.svelte";
  import IconButton from "./lib/IconButton.svelte";
  import Button from "./lib/Button.svelte";
  import Loading from "./lib/Loading.svelte";
  import Toast from "./lib/Toast.svelte";
  import Sidebar from "./lib/Sidebar.svelte";
  import Board from "./lib/Board.svelte";
  import DocsTab from "./lib/DocsTab.svelte";
  import AssetsTab from "./lib/AssetsTab.svelte";
  import OverviewTab from "./lib/OverviewTab.svelte";
  import SettingsModal from "./lib/SettingsModal.svelte";
  import CardFieldsModal from "./lib/CardFieldsModal.svelte";
  import EntryPicker from "./lib/EntryPicker.svelte";
  import AiAssistant from "./lib/AiAssistant.svelte";

  let ready = $state(false);
  let fatal = $state(null);
  let settingsOpen = $state(false);

  const ws = $derived(activeWorkspace());

  onMount(() => {
    watchHostContext();
    watchStorageDirEvents();
    const onRejection = (event) => {
      const error = event.reason;
      showToast(tf("operationFailed", { message: String(error?.message ?? error) }), "error");
      event.preventDefault();
    };
    const onError = (event) => {
      showToast(tf("operationFailed", { message: String(event.error?.message ?? event.message) }), "error");
    };
    window.addEventListener("unhandledrejection", onRejection);
    window.addEventListener("error", onError);
    return () => {
      window.removeEventListener("unhandledrejection", onRejection);
      window.removeEventListener("error", onError);
    };
  });

  onMount(async () => {
    try {
      await bridgeReady;
      await init();
      ready = true;
    } catch (e) {
      fatal = String(e?.message ?? e);
    }
  });

  async function retry() {
    fatal = null;
    try {
      await init();
      ready = true;
    } catch (e) {
      fatal = String(e?.message ?? e);
    }
  }

  const tabs = $derived([
    { id: "overview", label: t("tabOverview"), icon: "overview", enabled: true },
    { id: "board", label: t("tabBoard"), icon: "board", enabled: true },
    { id: "docs", label: t("tabDocs"), icon: "doc", enabled: true },
    { id: "assets", label: t("tabAssets"), icon: "folder", enabled: true },
  ]);

  const tabComponents = {
    board: Board,
    docs: DocsTab,
    assets: AssetsTab,
    overview: OverviewTab,
  };
</script>

{#if fatal}
  <div class="center">
    <div class="fatal">
      <p>{t("loadFailed")}</p>
      <p class="detail">{fatal}</p>
      <button class="btn primary" onclick={retry}>{t("retry")}</button>
    </div>
  </div>
{:else if !ready || app.loading}
  <div class="center"><Loading /></div>
{:else}
  <div class="layout">
    {#if !app.entryPicker}
      <Sidebar onselect={selectWorkspace} />
    {/if}
    <main class="main">
      {#if app.entryPicker}
        <EntryPicker />
      {:else if ws}
        <header class="topbar">
          <span class="dot" style:background={ws.color || "var(--color-primary, #2563eb)"}></span>
          <h1 class="ws-name">{ws.name}</h1>
          <span class="src-tag" class:conn={!!app.connectionId} title={`${t("currentDataDirTip")}\n${app.dataDir}`}>{app.connectionId && app.connectionName ? app.connectionName : t("defaultDataTag")}</span>
          <nav class="tabs">
            {#each tabs as item (item.id)}
              <button
                class="tab"
                class:active={app.tab === item.id}
                disabled={!item.enabled}
                title={item.enabled ? "" : t("comingSoon")}
                onclick={() => item.enabled && setTab(item.id)}
              ><Icon name={item.icon} size={15} />{item.label}</button>
            {/each}
          </nav>
          <div class="topbar-actions">
            {#if app.tab === "board"}
              <Button icon="board" onclick={openCardFieldsModal}>{t("cardDisplay")}</Button>
            {/if}
            <IconButton icon="settings" label={t("settings")} onclick={() => (settingsOpen = true)} />
          </div>
        </header>
        <svelte:boundary>
          {@const Component = tabComponents[app.tab] ?? Board}
          <Component />
          {#snippet failed(error, reset)}
            <div class="fatal" style="padding:24px">
              <p>渲染出错</p>
              <p class="detail">{String(error?.message ?? error)}</p>
              <p class="detail">{String(error?.stack ?? "").slice(0, 600)}</p>
              <button class="btn primary" onclick={reset}>{t("retry")}</button>
            </div>
          {/snippet}
        </svelte:boundary>
        <AiAssistant />
      {:else}
        <div class="center">
          <div class="fatal">
            {#if app.error}
              <p>{t("loadFailed")}</p>
              <p class="detail">{app.error}</p>
            {/if}
            <p class="empty-hint">{t("emptyWorkspacesHint")}</p>
            <button class="btn" onclick={() => (settingsOpen = true)}>{t("settings")}</button>
          </div>
        </div>
      {/if}
    </main>
  </div>
{/if}

<Toast />

{#if settingsOpen}
  <SettingsModal onclose={() => (settingsOpen = false)} />
{/if}

{#if app.cardFieldsOpen}
  <CardFieldsModal />
{/if}

<style>
  :global(body) {
    margin: 0;
    font-family: var(--font-sans, -apple-system, "PingFang SC", "Segoe UI", sans-serif);
    background: var(--color-background, #fff);
    color: var(--color-foreground, #18181b);
    font-size: 13px;
  }
  :global(*) { box-sizing: border-box; }
  :global(button) { font: inherit; color: inherit; }

  .layout { display: flex; height: 100vh; }
  .main { flex: 1; display: flex; flex-direction: column; min-width: 0; }

  .center { flex: 1; display: flex; align-items: center; justify-content: center; height: 100vh; }
  .fatal { text-align: center; max-width: 420px; }
  .fatal .detail { opacity: 0.6; font-size: 12px; word-break: break-all; }
  .empty-hint { opacity: 0.55; }


  .btn {
    border: 1px solid var(--color-border, #d4d4d8);
    background: var(--color-card, #fff);
    border-radius: var(--radius-md, 6px);
    padding: 5px 12px;
    cursor: pointer;
  }
  .btn.primary {
    background: var(--color-primary, #2563eb);
    color: var(--color-primary-foreground, #fff);
    border-color: transparent;
  }
  .btn:hover { filter: brightness(0.97); }

  .topbar {
    display: flex; align-items: center; flex-wrap: wrap; gap: 10px;
    padding: 10px 16px 0;
  }
  .dot { width: 10px; height: 10px; border-radius: 3px; flex: none; }
  .ws-name { min-width: 0; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 15px; font-weight: 600; margin: 0; }
  .src-tag {
    flex: none; max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-size: 11px; line-height: 18px; padding: 0 8px;
    border: 1px solid var(--color-border, #e4e4e7); border-radius: 999px;
    opacity: 0.72; background: var(--color-card, #fff);
  }
  .src-tag.conn { opacity: 1; border-color: color-mix(in srgb, var(--color-primary, #2563eb) 40%, transparent); color: var(--color-primary, #2563eb); }
  @media (max-width: 700px) {
    .topbar { gap: 6px; }
    .ws-name { max-width: 150px; }
    .tabs { order: 3; flex-basis: 100%; margin-left: 0; overflow-x: auto; padding-bottom: 5px; }
    .tab { flex: none; }
  }
  .tabs { display: flex; gap: 2px; margin-left: 12px; }
  .tab {
    display: inline-flex; align-items: center; gap: 6px;
    border: none; background: none; padding: 6px 10px;
    border-radius: var(--radius-md, 6px);
    cursor: pointer; opacity: 0.75;
  }
  .tab.active { background: color-mix(in srgb, var(--color-primary, #2563eb) 12%, transparent); opacity: 1; font-weight: 600; }
  .tab:disabled { cursor: default; opacity: 0.35; }
  .topbar-actions { margin-left: auto; display: flex; align-items: center; gap: 8px; }
</style>
