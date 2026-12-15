<script>
  import { onMount } from "svelte";
  import IconButton from "./IconButton.svelte";
  import { t } from "./i18n.js";
  let { title, description = "", onclose, children, class: className = "" } = $props();
  let dialog;

  onMount(() => dialog?.focus());
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && onclose?.()} />

<div class="modal-overlay" role="presentation" onclick={(e) => e.target === e.currentTarget && onclose?.()}>
  <div class="modal {className}" role="dialog" aria-modal="true" aria-label={title} tabindex="-1" bind:this={dialog}>
    <header class="modal-head">
      <div>
        <h3>{title}</h3>
        {#if description}<p>{description}</p>{/if}
      </div>
      <IconButton icon="close" label={t("close")} onclick={onclose} />
    </header>
    {@render children?.()}
  </div>
</div>

<style>
  .modal-overlay {
    position: fixed; inset: 0; z-index: 1000;
    background: rgba(0, 0, 0, 0.32);
    display: flex; align-items: center; justify-content: center;
  }
  .modal {
    width: min(420px, calc(100vw - 32px)); max-height: calc(100vh - 48px); overflow-y: auto;
    padding: 18px; color: inherit;
    border: 1px solid var(--color-border, #e4e4e7); border-radius: var(--radius-lg, 12px);
    background: var(--color-background, #fff); box-shadow: 0 20px 60px rgba(0, 0, 0, 0.2);
    outline: none;
  }
  .modal-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
  .modal-head h3 { margin: 0; font-size: 16px; }
  .modal-head p { margin: 5px 0 0; font-size: 12px; opacity: 0.55; }
</style>
