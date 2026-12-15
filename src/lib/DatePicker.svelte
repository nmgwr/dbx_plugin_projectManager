<script>
  // 轻量日期选择器：替代原生 input[type=date]（见 doc/交互设计.md——跟手、好看）。
  // value 为 "YYYY-MM-DD" 或 null。
  import { tick } from "svelte";
  import { t } from "./i18n.js";
  import Icon from "./Icon.svelte";

  let { value = null, placeholder = "", onchange } = $props();

  let open = $state(false);
  let focusedDate = $state(null);
  let popup = $state(null);
  // 当前浏览的月份（取已选日期或今天）
  let viewYear = $state(0);
  let viewMonth = $state(0); // 0-11

  const weekdays = $derived(t("weekdays"));
  const monthNames = $derived(t("monthNames"));

  function parse(v) {
    if (!v) return null;
    const [y, m, d] = v.split("-").map(Number);
    return { y, m: m - 1, d };
  }

  function fmt(y, m, d) {
    return `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }

  function today() {
    const now = new Date();
    return fmt(now.getFullYear(), now.getMonth(), now.getDate());
  }

  function openPicker() {
    const p = parse(value) ?? (() => { const t = parse(today()); return t; })();
    viewYear = p.y;
    viewMonth = p.m;
    focusedDate = value ?? today();
    open = true;
    tick().then(() => popup?.querySelector(`[data-date="${focusedDate}"]`)?.focus());
  }

  async function moveFocus(days) {
    const d = new Date(focusedDate + "T00:00:00");
    d.setDate(d.getDate() + days);
    focusedDate = fmt(d.getFullYear(), d.getMonth(), d.getDate());
    viewYear = d.getFullYear();
    viewMonth = d.getMonth();
    await tick();
    popup?.querySelector(`[data-date="${focusedDate}"]`)?.focus();
  }

  function onPickerKeydown(e) {
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
      e.preventDefault();
      moveFocus({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key]);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const d = new Date(focusedDate + "T00:00:00");
      moveFocus(-((d.getDay() + 6) % 7) + (e.key === "End" ? 6 : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(focusedDate);
    }
  }

  function shiftMonth(delta) {
    let m = viewMonth + delta;
    let y = viewYear;
    if (m < 0) { m = 11; y -= 1; }
    if (m > 11) { m = 0; y += 1; }
    viewYear = y;
    viewMonth = m;
  }

  // 生成 6x7 网格（周一起）
  const cells = $derived.by(() => {
    if (!open) return [];
    const first = new Date(viewYear, viewMonth, 1);
    const startOffset = (first.getDay() + 6) % 7; // 周一为 0
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const daysPrev = new Date(viewYear, viewMonth, 0).getDate();
    const out = [];
    for (let i = 0; i < 42; i++) {
      const dayNum = i - startOffset + 1;
      if (dayNum < 1) {
        out.push({ day: daysPrev + dayNum, inMonth: false, date: fmt(viewMonth === 0 ? viewYear - 1 : viewYear, (viewMonth + 11) % 12, daysPrev + dayNum) });
      } else if (dayNum > daysInMonth) {
        out.push({ day: dayNum - daysInMonth, inMonth: false, date: fmt(viewMonth === 11 ? viewYear + 1 : viewYear, (viewMonth + 1) % 12, dayNum - daysInMonth) });
      } else {
        out.push({ day: dayNum, inMonth: true, date: fmt(viewYear, viewMonth, dayNum) });
      }
    }
    return out;
  });

  function pick(date) {
    onchange(date);
    open = false;
  }

  function quick(offsetDays) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    pick(fmt(d.getFullYear(), d.getMonth(), d.getDate()));
  }

  function clear(e) {
    e.stopPropagation();
    onchange(null);
    open = false;
  }

  function onWindowPointerDown(e) {
    if (open && !e.target.closest(".dp-wrap")) open = false;
  }

  function onWindowKeydown(e) {
    if (open && e.key === "Escape") {
      open = false;
      e.stopPropagation();
    }
  }
</script>

<svelte:window onpointerdown={onWindowPointerDown} onkeydown={onWindowKeydown} />

<div class="dp-wrap">
  <button class="dp-field" class:empty={!value} onclick={openPicker}>
    <span class="dp-text">{value ?? placeholder}</span>
    {#if value}
      <span class="dp-clear" role="button" tabindex="0" onclick={clear} onkeydown={(e) => e.key === "Enter" && clear(e)}><Icon name="close" size={11} /></span>
    {:else}
      <span class="dp-cal"><Icon name="calendar" size={13} /></span>
    {/if}
  </button>

  {#if open}
    <div class="dp-pop" role="dialog" aria-label={t("pickDate")} tabindex="-1" bind:this={popup} onkeydown={onPickerKeydown}>
      <div class="dp-head">
        <button class="dp-nav" aria-label={t("previousMonth")} onclick={() => shiftMonth(-1)}><Icon name="chevron-right" rotate={180} size={13} /></button>
        <span class="dp-title">{viewYear} {t("yearSuffix")}{monthNames[viewMonth]}</span>
        <button class="dp-nav" aria-label={t("nextMonth")} onclick={() => shiftMonth(1)}><Icon name="chevron-right" size={13} /></button>
      </div>
      <div class="dp-grid">
        {#each weekdays as w (w)}
          <span class="dp-wd">{w}</span>
        {/each}
        {#each cells as c (c.date)}
          <button
            class="dp-day"
            class:muted={!c.inMonth}
            class:today={c.date === today()}
            class:selected={c.date === value}
            data-date={c.date}
            onfocus={() => (focusedDate = c.date)}
            onclick={() => pick(c.date)}
          >{c.day}</button>
        {/each}
      </div>
      <div class="dp-quick">
        <button onclick={() => quick(0)}>{t("today")}</button>
        <button onclick={() => quick(1)}>{t("tomorrow")}</button>
        <button onclick={() => quick(7)}>{t("nextWeek")}</button>
        {#if value}<button class="clear" onclick={clear}>{t("clear")}</button>{/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .dp-wrap { position: relative; flex: 1; }
  .dp-field {
    display: flex; align-items: center; justify-content: space-between;
    width: 100%; padding: 5px 8px;
    font: inherit; color: inherit; text-align: left;
    border: 1px solid var(--color-border, #d4d4d8);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff);
    cursor: pointer;
  }
  .dp-field:hover { border-color: var(--color-primary, #2563eb); }
  .dp-field.empty .dp-text { opacity: 0.45; }
  .dp-clear, .dp-cal { opacity: 0.45; padding: 0 2px; }
  .dp-clear:hover { opacity: 1; color: #dc2626; }

  .dp-pop {
    position: absolute; top: calc(100% + 4px); left: 0; z-index: 50;
    width: 240px; padding: 10px;
    background: var(--color-background, #fff);
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-lg, 10px);
    box-shadow: 0 10px 32px rgba(0, 0, 0, 0.14);
  }
  .dp-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
  .dp-title { font-weight: 600; font-size: 13px; }
  .dp-nav {
    display: inline-flex; align-items: center; justify-content: center;
    border: none; background: none; cursor: pointer; font-size: 15px;
    width: 26px; height: 26px; border-radius: 6px; color: inherit;
  }
  .dp-nav:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent); }

  .dp-grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 1px; }
  .dp-wd {
    text-align: center; font-size: 11px; opacity: 0.45; padding: 3px 0;
  }
  .dp-day {
    border: none; background: none; cursor: pointer;
    aspect-ratio: 1; border-radius: 6px;
    font-size: 12px; color: inherit;
  }
  .dp-day:hover, .dp-day:focus-visible { background: color-mix(in srgb, var(--color-primary, #2563eb) 12%, transparent); outline: none; }
  .dp-day.muted { opacity: 0.3; }
  .dp-day.today { box-shadow: inset 0 0 0 1px var(--color-primary, #2563eb); }
  .dp-day.selected {
    background: var(--color-primary, #2563eb);
    color: var(--color-primary-foreground, #fff);
    font-weight: 600;
  }

  .dp-quick {
    display: flex; gap: 4px; margin-top: 8px;
    border-top: 1px solid var(--color-border, #e4e4e7); padding-top: 8px;
  }
  .dp-quick button {
    flex: 1; border: none; background: none; cursor: pointer;
    font-size: 11px; padding: 4px 0; border-radius: 5px; color: inherit;
  }
  .dp-quick button:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent); }
  .dp-quick .clear { color: #dc2626; }
</style>
