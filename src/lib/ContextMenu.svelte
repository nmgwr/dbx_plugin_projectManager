<script>
  // 通用右键菜单（见 doc/交互设计.md——右键出菜单）。
  let { x, y, items, onclose } = $props();

  function close() {
    onclose?.();
  }
</script>

<svelte:window onpointerdown={(e) => { if (!e.target.closest(".ctx-menu")) close(); }} onkeydown={(e) => e.key === "Escape" && close()} />

<div class="ctx-menu" style:left="{Math.min(x, window.innerWidth - 170)}px" style:top="{Math.min(y, window.innerHeight - items.length * 30 - 12)}px">
  {#each items as item, i (i)}
    {#if item.separator}
      <div class="sep"></div>
    {:else}
      <button class="item" class:danger={item.danger} onclick={() => { close(); item.action?.(); }}>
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
  .item:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent); }
  .item.danger { color: #dc2626; }
  .sep { height: 1px; margin: 3px 0; background: var(--color-border, #e4e4e7); }
</style>
