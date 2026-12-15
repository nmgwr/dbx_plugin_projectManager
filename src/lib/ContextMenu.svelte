<script>
  // 通用右键/更多菜单（见 doc/交互设计.md——右键出菜单）。
  import { onMount } from "svelte";
  let { x, y, items, onclose } = $props();
  let root;

  onMount(() => root?.querySelector("button")?.focus());

  function close() {
    onclose?.();
  }

  function onKeydown(e) {
    if (e.key === "Escape") {
      close();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const buttons = Array.from(root?.querySelectorAll("button") ?? []);
    if (!buttons.length) return;
    e.preventDefault();
    const current = buttons.indexOf(document.activeElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : (current + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  }
</script>

<svelte:window onpointerdown={(e) => { if (!e.target.closest(".ctx-menu")) close(); }} onkeydown={onKeydown} />

<div
  bind:this={root}
  class="ctx-menu"
  role="menu"
  style:left="{Math.max(8, Math.min(x, window.innerWidth - 170))}px"
  style:top="{Math.max(8, Math.min(y, window.innerHeight - items.length * 30 - 12))}px"
>
  {#each items as item, i (i)}
    {#if item.separator}
      <div class="sep"></div>
    {:else}
      <button class="item" role="menuitem" class:danger={item.danger} onclick={() => { close(); item.action?.(); }}>
        {item.label}
      </button>
    {/if}
  {/each}
</div>

<style>
  .ctx-menu {
    position: fixed; z-index: 500; min-width: 120px;
    padding: 4px;
    background: var(--color-background, #fff);
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-md, 8px);
    box-shadow: 0 10px 32px rgba(0, 0, 0, 0.16);
  }
  .item {
    display: block; width: 100%;
    border: none; background: none; cursor: pointer;
    text-align: left; padding: 5px 10px;
    border-radius: 4px; font: inherit; font-size: 12px; color: inherit;
  }
  .item:hover, .item:focus-visible { background: color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent); outline: none; }
  .item.danger { color: #dc2626; }
  .sep { height: 1px; margin: 3px 0; background: var(--color-border, #e4e4e7); }
</style>
