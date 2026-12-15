<script>
  import { onMount } from "svelte";
  import { t } from "./i18n.js";
  let { inline = false, delay = 150, text = t("brewing") } = $props();
  let visible = $state(false);
  onMount(() => {
    if (delay === 0) {
      visible = true;
      return;
    }
    const timer = setTimeout(() => (visible = true), delay);
    return () => clearTimeout(timer);
  });
</script>

{#if visible}
  <div class="loading" class:inline role="status" aria-live="polite">
    <span class="spinner"></span>
    <span>{text}</span>
  </div>
{/if}

<style>
  .loading {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 10px; min-height: 140px; padding: 24px; color: inherit;
    font-size: 12px; opacity: 0.58;
  }
  .loading.inline { flex-direction: row; min-height: 0; padding: 0; gap: 6px; font-size: inherit; }
  .spinner {
    width: 20px; height: 20px; flex: none; border-radius: 50%;
    border: 2px solid var(--color-border, #d4d4d8);
    border-top-color: var(--color-primary, #2563eb);
    animation: spin 0.8s linear infinite;
  }
  .inline .spinner { width: 13px; height: 13px; border-width: 1.5px; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 1.8s; } }
</style>
