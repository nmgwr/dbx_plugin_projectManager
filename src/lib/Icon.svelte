<script>
  import { iconUrl } from "./iconUrls.js";
  let { name, size = 16, label = "", rotate = 0, class: className = "" } = $props();
  const source = $derived(iconUrl(name));
</script>

<span
  class="icon {className}"
  style:width="{size}px"
  style:height="{size}px"
  style:--icon-url={`url("${source}")`}
  style:transform={rotate ? `rotate(${rotate}deg)` : undefined}
  role={label ? "img" : undefined}
  aria-label={label || undefined}
  aria-hidden={label ? undefined : "true"}
></span>

<style>
  .icon {
    display: inline-block; flex: none; background: currentColor;
    -webkit-mask-image: var(--icon-url); mask-image: var(--icon-url);
    -webkit-mask-repeat: no-repeat; mask-repeat: no-repeat;
    -webkit-mask-position: center; mask-position: center;
    -webkit-mask-size: contain; mask-size: contain;
  }
</style>
