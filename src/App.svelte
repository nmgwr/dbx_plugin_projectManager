<script>
  import { onMount } from "svelte";
  import { bridgeReady } from "./lib/bridge.js";
  import { app, activeWorkspace, init, selectWorkspace, setTab } from "./lib/store.svelte.js";
  import { t } from "./lib/i18n.js";
  import Sidebar from "./lib/Sidebar.svelte";
  import Board from "./lib/Board.svelte";
  import DocsTab from "./lib/DocsTab.svelte";
  import AssetsTab from "./lib/AssetsTab.svelte";
  import OverviewTab from "./lib/OverviewTab.svelte";
  import SettingsModal from "./lib/SettingsModal.svelte";
  import AiAssistant from "./lib/AiAssistant.svelte";

  let ready = $state(false);
  let fatal = $state(null);
  let settingsOpen = $state(false);

  const ws = $derived(activeWorkspace());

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
    { id: "overview", label: t("tabOverview"), enabled: true },
    { id: "board", label: t("tabBoard"), enabled: true },
    { id: "docs", label: t("tabDocs"), enabled: true },
    { id: "assets", label: t("tabAssets"), enabled: true },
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
  <div class="center"><div class="spinner"></div></div>
{:else}
  <div class="layout">
    <Sidebar onselect={selectWorkspace} />
    <main class="main">
      {#if ws}
        <header class="topbar">
          <span class="dot" style:background={ws.color || "var(--color-primary, #2563eb)"}></span>
          <h1 class="ws-name">{ws.name}</h1>
          <nav class="tabs">
            {#each tabs as item (item.id)}
              <button
                class="tab"
                class:active={app.tab === item.id}
                disabled={!item.enabled}
                title={item.enabled ? "" : t("comingSoon")}
                onclick={() => item.enabled && setTab(item.id)}
              >{item.label}</button>
            {/each}
          </nav>
          <button class="settings-btn" title={t("settings")} onclick={() => (settingsOpen = true)}>⚙</button>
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
        <div class="center"><div class="empty-hint">{t("emptyWorkspacesHint")}</div></div>
      {/if}
    </main>
  </div>
{/if}

{#if settingsOpen}
  <SettingsModal onclose={() => (settingsOpen = false)} />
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

  .spinner {
    width: 22px; height: 22px; border-radius: 50%;
    border: 2px solid var(--color-border, #d4d4d8);
    border-top-color: var(--color-primary, #2563eb);
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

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
    display: flex; align-items: center; gap: 10px;
    padding: 10px 16px 0;
  }
  .dot { width: 10px; height: 10px; border-radius: 3px; flex: none; }
  .ws-name { font-size: 15px; font-weight: 600; margin: 0; }
  .tabs { display: flex; gap: 2px; margin-left: 12px; }
  .tab {
    border: none; background: none; padding: 6px 10px;
    border-radius: var(--radius-md, 6px);
    cursor: pointer; opacity: 0.75;
  }
  .tab.active { background: color-mix(in srgb, var(--color-primary, #2563eb) 12%, transparent); opacity: 1; font-weight: 600; }
  .tab:disabled { cursor: default; opacity: 0.35; }
  .settings-btn {
    margin-left: auto; border: none; background: none; cursor: pointer;
    font-size: 14px; padding: 4px 8px; border-radius: var(--radius-md, 6px);
    opacity: 0.6;
  }
  .settings-btn:hover { opacity: 1; background: color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent); }
</style>
