<script>
  import { app, dismissToast } from "./store.svelte.js";
  import IconButton from "./IconButton.svelte";
  import { t } from "./i18n.js";
</script>

{#if app.toast}
  <div class="toast {app.toast.kind}" role={app.toast.kind === "error" ? "alert" : "status"}>
    <span class="message">{app.toast.message}</span>
    <IconButton icon="close" label={t("close")} size={13} onclick={dismissToast} />
  </div>
{/if}

<style>
  .toast {
    position: fixed; left: 50%; bottom: 28px; z-index: 1500;
    transform: translateX(-50%); max-width: min(560px, calc(100vw - 40px));
    display: flex; align-items: center; gap: 10px; padding: 8px 10px 8px 14px;
    border-radius: 10px; background: var(--color-foreground, #18181b); color: var(--color-background, #fff);
    box-shadow: 0 10px 32px rgba(0, 0, 0, 0.2); font-size: 12px;
  }
  .toast.error { background: #b91c1c; color: #fff; }
  .message { overflow-wrap: anywhere; }
  .toast :global(.icon-button) { width: 24px; height: 24px; opacity: 0.75; }
</style>
