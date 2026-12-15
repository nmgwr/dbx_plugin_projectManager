<script>
  import Icon from "./Icon.svelte";
  import Loading from "./Loading.svelte";
  let { variant = "default", icon = "", busy = false, disabled = false, onclick, class: className = "", children } = $props();
</script>

<button
  type="button"
  class="button {variant} {className}"
  disabled={disabled || busy}
  aria-busy={busy}
  {onclick}
>
  {#if busy}
    <Loading inline delay={0} />
  {:else}
    {#if icon}<Icon name={icon} size={14} />{/if}
    {@render children?.()}
  {/if}
</button>

<style>
  .button {
    min-height: 28px; padding: 4px 11px; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    border: 1px solid var(--color-border, #d4d4d8); border-radius: var(--radius-md, 6px);
    background: var(--color-card, #fff); color: inherit; cursor: pointer; font: inherit; font-size: 12px;
    white-space: nowrap;
    transition: border-color 120ms, background-color 120ms;
  }
  .button:hover:not(:disabled) { border-color: var(--color-primary, #2563eb); background: color-mix(in srgb, var(--color-primary, #2563eb) 5%, var(--color-card, #fff)); }
  .button:focus-visible { outline: 2px solid color-mix(in srgb, var(--color-primary, #2563eb) 45%, transparent); outline-offset: 1px; }
  .button.primary { border-color: transparent; background: var(--color-primary, #2563eb); color: var(--color-primary-foreground, #fff); }
  .button.primary:hover:not(:disabled) { filter: brightness(1.05); }
  .button.danger { border-color: transparent; background: #dc2626; color: #fff; }
  .button.ghost { border-color: transparent; background: transparent; }
  .button:disabled { cursor: default; opacity: 0.55; }
  @media (prefers-reduced-motion: reduce) { .button { transition: none; } }
</style>
