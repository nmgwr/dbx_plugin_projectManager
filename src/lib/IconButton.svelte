<script>
  import Icon from "./Icon.svelte";
  let { icon, label, onclick, disabled = false, danger = false, active = false, size = 16, class: className = "" } = $props();
</script>

<button
  type="button"
  class="icon-button {className}"
  class:danger
  class:active
  title={label}
  aria-label={label}
  {disabled}
  {onclick}
>
  <Icon name={icon} {size} />
</button>

<style>
  .icon-button {
    width: 28px; height: 28px; padding: 0; flex: none;
    display: inline-flex; align-items: center; justify-content: center;
    border: none; border-radius: var(--radius-md, 6px);
    background: transparent; color: inherit; cursor: pointer;
    opacity: 0.58; transition: background-color 120ms, opacity 120ms, color 120ms;
  }
  .icon-button:hover:not(:disabled), .icon-button:focus-visible, .icon-button.active {
    opacity: 1; background: color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent);
  }
  .icon-button:focus-visible { outline: 2px solid color-mix(in srgb, var(--color-primary, #2563eb) 45%, transparent); outline-offset: 1px; }
  .icon-button:active:not(:disabled) { transform: translateY(1px); }
  .icon-button.danger:hover:not(:disabled), .icon-button.danger:focus-visible { color: #dc2626; background: color-mix(in srgb, #dc2626 9%, transparent); }
  .icon-button:disabled { cursor: default; opacity: 0.28; }
  @media (prefers-reduced-motion: reduce) { .icon-button { transition: none; } }
</style>
