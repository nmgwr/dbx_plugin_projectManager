<script>
  // 所见即所得 Markdown 编辑器（Live Preview）。
  // 参数化：toolbarDefault 默认显隐、defaultTools 默认工具集；
  // 用户可通过「更多」自定义常用工具，选择持久化（见 doc/交互设计.md）。
  import { onMount } from "svelte";
  import { EditorView, keymap, placeholder as cmPlaceholder } from "@codemirror/view";
  import { EditorState, Compartment } from "@codemirror/state";
  import { history, defaultKeymap, historyKeymap } from "@codemirror/commands";
  import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
  import { livePreview, livePreviewTheme, primeImage, commitActiveTable } from "./editor/livePreview.js";
  import { ALL_TOOLS, runTool } from "./editor/tools.js";
  import { htmlToMd } from "./editor/html2md.js";
  import { t } from "./i18n.js";
  import { rpc, fileTransfer, loadUiState, saveUiState } from "./bridge.js";
  import Icon from "./Icon.svelte";

  let {
    value = "",
    placeholder = "",
    toolbarDefault = false,
    defaultTools = ["heading", "bold", "ul", "ol", "link"],
    minHeight = 80,
    borderless = false,
    toolbarPosition = "bottom", // "top"（文档页：标题下正文上）| "bottom"（任务描述）
    onchange,
  } = $props();

  let container = $state(null);
  let view = null;
  let toolbarVisible = $state(toolbarDefault);
  let customTools = $state(null); // null = 跟随 defaultTools
  let showSettings = $state(false);
  let headingOpen = $state(false);
  let linkOpen = $state(false);
  let linkText = $state("");
  let linkUrl = $state("https://");
  let fontSize = $state(13);
  let sourceMode = $state(false);
  let readOnly = $state(false);
  let tocOpen = $state(false);
  let tocItems = $state([]);
  let editorError = $state("");
  let previewCompartment = null;
  let editableCompartment = null;

  let debounceTimer = null;
  let pendingText = null;
  let lastEmitted = value;

  export function flush() {
    clearTimeout(debounceTimer);
    if (pendingText === null) return;
    const text = pendingText;
    pendingText = null;
    lastEmitted = text;
    onchange?.(text);
  }

  const visibleTools = $derived(customTools ?? defaultTools);

  onMount(() => {
    previewCompartment = new Compartment();
    editableCompartment = new Compartment();
    const toolKey = (id) => () => { onTool(id); return true; };
    const markdownKeymap = [
      { key: "Mod-b", run: toolKey("bold") },
      { key: "Mod-i", run: toolKey("italic") },
      { key: "Mod-u", run: toolKey("underline") },
      { key: "Mod-`", run: toolKey("code") },
      { key: "Mod-Shift-~", run: toolKey("strike") },
      { key: "Mod-Shift-=", run: toolKey("mark") },
      { key: "Mod-k", run: toolKey("link") },
      { key: "Mod-t", run: toolKey("table") },
      { key: "Mod-Shift-k", run: toolKey("codeblock") },
      { key: "Mod-Shift-q", run: toolKey("quote") },
      { key: "Mod-Shift-]", run: toolKey("ul") },
      { key: "Mod-Shift-[", run: toolKey("ol") },
      { key: "Mod-Shift-o", run: toolKey("task") },
      { key: "Mod-Shift-c", run: toolKey("clear") },
      { key: "Mod-Shift-s", run: toolKey("source") },
      ...[1, 2, 3, 4, 5, 6].map((level) => ({ key: `Mod-${level}`, run: () => { pickHeading(level); return true; } })),
    ];
    try {
      view = new EditorView({
      parent: container,
      state: EditorState.create({
        doc: value,
        extensions: [
          history(),
          keymap.of([...markdownKeymap, ...defaultKeymap, ...historyKeymap]),
          editableCompartment.of(EditorView.editable.of(!readOnly)),
          EditorView.lineWrapping,
          // base 用 markdownLanguage 才有 GFM（删除线/表格/待办），默认是 CommonMark
          markdown({ base: markdownLanguage }),
          previewCompartment.of([livePreview(), livePreviewTheme()]),
          cmPlaceholder(placeholder),
          EditorView.updateListener.of((u) => {
            if (!u.docChanged) return;
            const text = u.state.doc.toString();
            clearTimeout(debounceTimer);
            pendingText = text;
            debounceTimer = setTimeout(() => {
              pendingText = null;
              lastEmitted = text;
              onchange?.(text);
            }, 400);
          }),
          EditorView.theme({
            "&": {
              "background": "transparent",
              "font-size": "var(--md-font-size, 13px)",
              "color": "var(--color-foreground, #18181b)",
              "min-height": "var(--md-min)",
            },
            ".cm-content": {
              "padding": "4px 2px",
              "caret-color": "var(--color-primary, #2563eb)",
              "min-height": "calc(var(--md-min) - 8px)",
            },
            ".cm-cursor": { "border-left-color": "var(--color-foreground, #18181b)" },
            "&.cm-focused": { outline: "none" },
            ".cm-line": { "padding": "0 2px" },
          }),
        ],
      }),
      });
    } catch (error) {
      editorError = String(error?.message ?? error);
    }

    loadUiState("mdeditor.prefs").then((prefs) => {
      if (!prefs) return;
      if (typeof prefs.toolbarVisible === "boolean") toolbarVisible = prefs.toolbarVisible;
      if (Array.isArray(prefs.tools)) customTools = prefs.tools;
      if (typeof prefs.fontSize === "number") fontSize = Math.max(12, Math.min(20, prefs.fontSize));
      if (typeof prefs.sourceMode === "boolean") sourceMode = prefs.sourceMode;
      applyViewModes();
    });

    return () => {
      flush();
      view?.destroy();
    };
  });

  // 外部 value 变化（切换任务/文档）时同步进编辑器；用户正在输入的内容不覆盖
  $effect(() => {
    if (!view) return;
    if (value === lastEmitted) return;
    const current = view.state.doc.toString();
    if (value !== current) {
      lastEmitted = value;
      view.dispatch({ changes: { from: 0, to: current.length, insert: value } });
    }
  });

  function applyViewModes() {
    if (!view || !previewCompartment || !editableCompartment) return;
    view.dispatch({ effects: [
      previewCompartment.reconfigure(sourceMode ? [] : [livePreview(), livePreviewTheme()]),
      editableCompartment.reconfigure(EditorView.editable.of(!readOnly)),
    ] });
  }

  function persistPrefs() {
    saveUiState("mdeditor.prefs", { toolbarVisible, tools: customTools, fontSize, sourceMode });
  }

  function changeFontSize(delta) {
    fontSize = Math.max(12, Math.min(20, fontSize + delta));
    persistPrefs();
  }

  function openToc() {
    tocOpen = !tocOpen;
    headingOpen = false;
    linkOpen = false;
    if (!tocOpen || !view) return;
    tocItems = [];
    for (let number = 1; number <= view.state.doc.lines; number++) {
      const line = view.state.doc.line(number);
      const match = line.text.match(/^(#{1,6})\s+(.+)$/);
      if (match) tocItems.push({ level: match[1].length, text: match[2], pos: line.from });
    }
  }

  function jumpToHeading(pos) {
    if (!view) return;
    view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    view.focus();
    tocOpen = false;
  }

  function toggleToolbar() {
    toolbarVisible = !toolbarVisible;
    persistPrefs();
  }

  function toggleCustomTool(id) {
    const base = visibleTools;
    customTools = base.includes(id) ? base.filter((x) => x !== id) : [...base, id];
    persistPrefs();
  }

  function onTool(id) {
    commitActiveTable();
    if (!view) return;
    if (id === "ai") {
      window.dispatchEvent(new CustomEvent("dbx-pm:ai-open"));
      return;
    }
    if (id === "source") {
      sourceMode = !sourceMode;
      applyViewModes();
      persistPrefs();
      return;
    }
    if (id === "toc") {
      openToc();
      return;
    }
    if (id === "readonly") {
      readOnly = !readOnly;
      headingOpen = false;
      linkOpen = false;
      tocOpen = false;
      applyViewModes();
      return;
    }
    if (id === "image") {
      pickImage();
      return;
    }
    if (id === "heading") {
      headingOpen = !headingOpen;
      linkOpen = false;
      return;
    }
    if (id === "link") {
      linkOpen = !linkOpen;
      headingOpen = false;
      const sel = view.state.selection.main;
      linkText = view.state.sliceDoc(sel.from, sel.to);
      return;
    }
    runTool(view, id);
  }

  function pickHeading(level) {
    runTool(view, "heading", { level });
    headingOpen = false;
  }

  function confirmLink() {
    runTool(view, "link", { text: linkText || t("toolLinkText"), url: linkUrl });
    linkOpen = false;
  }

  // ---------- 插图：选图/粘贴 → 存 数据目录/files/images/ → 插入 dbx-img 引用 ----------
  const IMG_CHUNK = 256 * 1024;

  function insertImageRef(name, ref) {
    const sel = view.state.selection.main;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: `\n![${name}](${ref})\n` },
      scrollIntoView: true,
    });
    view.focus();
  }

  // 即粘即显：前端预生成文件名 → 本地 dataUrl 立即渲染并插入引用，落盘是后台动作
  function genImageName(ext) {
    const abc = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let id = "";
    const rand = new Uint8Array(26);
    crypto.getRandomValues(rand);
    for (let i = 0; i < 26; i++) id += abc[rand[i] % 32];
    return id + "." + ext;
  }

  async function uploadImageBytes(name, bytes, mime) {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    const b64 = btoa(bin);
    const ext = (name.match(/\.([a-zA-Z0-9]+)$/)?.[1] ?? "png").toLowerCase();
    const fileName = genImageName(ext);
    const ref = "dbx-img:" + fileName;
    primeImage(ref, `data:${mime || "image/png"};base64,${b64}`);
    insertImageRef(name, ref);
    try {
      await rpc("doc/imageSave", { name, fileName, dataBase64: b64 });
    } catch {
      // 落盘失败：引用已插入，渲染缓存还在本次会话有效；下次打开会显示加载失败。
      // 不撤回文本，避免用户刚贴的内容凭空消失。
    }
  }

  async function pickImage() {
    const ft = fileTransfer();
    if (!ft?.pick) return;
    const { files } = await ft.pick({ multiple: false });
    const entry = files?.[0];
    if (!entry) return;
    const parts = [];
    let total = 0;
    for (let offset = 0; ; ) {
      const chunk = await ft.read(entry.handleId, offset, IMG_CHUNK);
      const bin = atob(chunk.dataBase64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      parts.push(arr);
      total += arr.length;
      offset += chunk.length;
      if (chunk.eof) break;
    }
    await ft.cancel(entry.handleId);
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const p of parts) { bytes.set(p, at); at += p.length; }
    const ext = (entry.name.match(/\.([a-zA-Z0-9]+)$/)?.[1] ?? "png").toLowerCase();
    const mime = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml" }[ext] ?? "image/png";
    await uploadImageBytes(entry.name, bytes, mime);
  }

  // 剪贴板粘贴：图片直接入库显示；带 HTML 的富文本转 Markdown 再插入（参考 uTools 的粘贴体验）
  function onPaste(e) {
    const cd = e.clipboardData;
    const items = Array.from(cd?.files ?? []).filter((f) => f.type.startsWith("image/"));
    if (items.length > 0) {
      e.preventDefault();
      for (const f of items) {
        const name = f.name && f.name !== "image.png" ? f.name : `粘贴图片.${f.type.split("/")[1] || "png"}`;
        f.arrayBuffer().then((buf) => uploadImageBytes(name, new Uint8Array(buf), f.type)).catch(() => {});
      }
      return;
    }
    const html = cd?.getData("text/html");
    if (html && view) {
      const md = htmlToMd(html);
      if (md && md !== cd.getData("text/plain")?.trim()) {
        e.preventDefault();
        const sel = view.state.selection.main;
        view.dispatch({ changes: { from: sel.from, to: sel.to, insert: md }, scrollIntoView: true });
      }
    }
  }

  function portal(node) {
    const anchor = node.closest(".tool-wrap")?.querySelector(".tool");
    document.body.appendChild(node);
    function position() {
      if (!anchor?.isConnected) return;
      const rect = anchor.getBoundingClientRect();
      const preferredLeft = node.classList.contains("settings-pop") ? rect.right - node.offsetWidth : rect.left;
      const left = Math.max(8, Math.min(preferredLeft, window.innerWidth - node.offsetWidth - 8));
      let top = rect.bottom + 4;
      if (top + node.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - node.offsetHeight - 4);
      node.style.left = `${left}px`;
      node.style.top = `${top}px`;
    }
    position();
    window.addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    return {
      destroy() {
        window.removeEventListener("resize", position);
        document.removeEventListener("scroll", position, true);
        node.remove();
      },
    };
  }

  function onWindowPointerDown(e) {
    if (!e.target.closest(".md-toolbar, .tool-pop")) {
      headingOpen = false;
      linkOpen = false;
      tocOpen = false;
      showSettings = false;
    }
  }
</script>

<svelte:window onpointerdown={onWindowPointerDown} />

{#snippet toolsRow()}
  {#if toolbarVisible}
    {#each visibleTools as id (id)}
      {@const tool = ALL_TOOLS.find((x) => x.id === id)}
      {#if tool}
        <span class="tool-wrap">
          <button
            class="tool"
            class:on={(id === "source" && sourceMode) || (id === "readonly" && readOnly)}
            title={t("tool_" + id)}
            aria-label={t("tool_" + id)}
            disabled={readOnly && !["readonly", "source", "toc", "ai"].includes(id)}
            onpointerdown={(e) => e.preventDefault()}
            onclick={() => onTool(id)}
          ><Icon name={id} size={24} /></button>
          {#if tool.kind === "heading" && headingOpen}
            <div class="tool-pop" use:portal>
              {#each [1, 2, 3, 4, 5, 6] as lv (lv)}
                <button onpointerdown={(e) => e.preventDefault()} onclick={() => pickHeading(lv)}>H{lv}</button>
              {/each}
            </div>
          {/if}
          {#if tool.kind === "link" && linkOpen}
            <div class="tool-pop link-pop" use:portal>
              <input placeholder={t("toolLinkText")} bind:value={linkText} />
              <input placeholder="https://" bind:value={linkUrl} />
              <button class="ok" onclick={confirmLink}>{t("create")}</button>
            </div>
          {/if}
          {#if tool.kind === "toc" && tocOpen}
            <div class="tool-pop toc-pop" use:portal>
              {#if tocItems.length === 0}
                <span class="toc-empty">{t("tocEmpty")}</span>
              {:else}
                {#each tocItems as item (item.pos)}
                  <button style:padding-left="{8 + (item.level - 1) * 12}px" onclick={() => jumpToHeading(item.pos)}>{item.text}</button>
                {/each}
              {/if}
            </div>
          {/if}
        </span>
      {/if}
    {/each}
    <span class="tool-wrap settings-wrap">
      <button class="tool settings" title={t("customizeTools")} aria-label={t("customizeTools")} onpointerdown={(e) => e.preventDefault()} onclick={() => (showSettings = !showSettings)}><Icon name="more" size={24} /></button>
      {#if showSettings}
        <div class="tool-pop settings-pop" use:portal>
          {#each ALL_TOOLS as tool (tool.id)}
            <label>
              <input
                type="checkbox"
                checked={visibleTools.includes(tool.id)}
                onchange={() => toggleCustomTool(tool.id)}
              />
              {t("tool_" + tool.id)}
            </label>
          {/each}
          <div class="font-settings">
            <span>{t("fontSize")}</span>
            <button title={t("fontDecrease")} aria-label={t("fontDecrease")} disabled={fontSize <= 12} onclick={() => changeFontSize(-1)}>A−</button>
            <span class="font-value">{fontSize}</span>
            <button title={t("fontIncrease")} aria-label={t("fontIncrease")} disabled={fontSize >= 20} onclick={() => changeFontSize(1)}>A+</button>
          </div>
        </div>
      {/if}
    </span>
  {/if}
{/snippet}

{#if editorError}<div class="editor-error">{editorError}</div>{/if}
<div class="md-editor" class:borderless class:readonly={readOnly} class:hidden={!!editorError} style:--md-min="{minHeight}px" style:--md-font-size="{fontSize}px">
  {#if toolbarPosition === "top"}
    <div class="md-toolbar top" class:collapsed={!toolbarVisible}>
      <div class="md-tools-list">{@render toolsRow()}</div>
      <button
        class="toolbar-toggle inline"
        class:on={toolbarVisible}
        title={t("toggleToolbar")}
        onclick={toggleToolbar}
      ><Icon name="chevron-down" rotate={toolbarVisible ? 180 : 0} size={20} /></button>
    </div>
    <div class="cm-host" bind:this={container} onpaste={onPaste}></div>
  {:else}
    <div class="cm-host" bind:this={container} onpaste={onPaste}></div>

    <button
      class="toolbar-toggle"
      class:on={toolbarVisible}
      title={t("toggleToolbar")}
      onclick={toggleToolbar}
    ><Icon name="chevron-down" rotate={toolbarVisible ? 180 : 0} size={20} /></button>

    {#if toolbarVisible}
      <div class="md-toolbar">
        {@render toolsRow()}
      </div>
    {/if}
  {/if}
</div>

<style>
  .md-editor {
    position: relative;
    border: 1px solid var(--color-border, #d4d4d8);
    border-radius: var(--radius-md, 6px);
    background: var(--color-background, #fff);
  }
  .md-editor:focus-within { border-color: var(--color-primary, #2563eb); }
  .md-editor.hidden { display: none; }
  .editor-error { padding: 12px; color: #dc2626; font-size: 12px; white-space: pre-wrap; }
  /* 裸编辑模式（文档页用）：像笔记一样直接排版的页面，没有输入框感 */
  .md-editor.borderless {
    border: none; background: none; border-radius: 0;
  }
  .md-editor.borderless:focus-within { border-color: transparent; }
  .cm-host { min-height: var(--md-min); cursor: text; }

  .toolbar-toggle {
    position: absolute; right: 4px; bottom: 4px; z-index: 5;
    display: inline-flex; align-items: center; justify-content: center;
    border: none; background: none; cursor: pointer;
    font-size: 11px; font-weight: 600; padding: 2px 6px;
    min-width: 30px; min-height: 30px;
    border-radius: 6px; opacity: 0.3; color: inherit;
  }
  .toolbar-toggle:hover, .toolbar-toggle.on { opacity: 1; background: color-mix(in srgb, var(--color-primary, #2563eb) 12%, transparent); }

  .md-toolbar {
    display: flex; flex-wrap: wrap; gap: 4px;
    border-top: 1px solid var(--color-border, #e4e4e7);
    padding: 6px 8px;
  }
  /* 顶部模式（文档页）：工具按宽度换行，开关固定在第一行右侧 */
  .md-toolbar.top {
    border-top: none; border-bottom: 1px solid var(--color-border, #e4e4e7);
    align-items: flex-start; flex-wrap: nowrap; overflow: visible; gap: 4px;
  }
  .md-tools-list {
    display: flex; align-items: center; align-content: flex-start; flex-wrap: wrap;
    gap: 4px; flex: 1; min-width: 0;
  }
  .md-tools-list .tool-wrap { flex: none; }
  .md-toolbar.top.collapsed {
    border-bottom: none; padding: 2px 6px;
  }
  .md-toolbar.top.collapsed .md-tools-list { display: none; }
  .toolbar-toggle.inline {
    position: static; margin-left: auto; flex: none; min-width: 34px; min-height: 40px;
  }
  .tool-wrap { position: relative; }
  .tool {
    border: none; background: none; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
    min-width: 40px; height: 40px; padding: 0;
    border-radius: 7px; font-size: 12px; color: inherit; opacity: 0.76;
  }
  .tool:hover, .tool:focus-visible { background: color-mix(in srgb, var(--color-primary, #2563eb) 12%, transparent); opacity: 1; }
  .tool:focus-visible { outline: 2px solid color-mix(in srgb, var(--color-primary, #2563eb) 40%, transparent); outline-offset: 1px; }
  .tool.on { background: color-mix(in srgb, var(--color-primary, #2563eb) 14%, transparent); color: var(--color-primary, #2563eb); opacity: 1; }
  .tool:disabled { opacity: 0.25; cursor: default; }
  .tool.settings { opacity: 0.6; }
  .md-editor.readonly .cm-host { opacity: 0.72; cursor: default; }
  .toc-pop { flex-direction: column; min-width: 180px; max-width: 280px; max-height: 260px; overflow-y: auto; }
  .toc-pop button { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
  .toc-empty { padding: 8px; font-size: 12px; opacity: 0.5; }
  .font-settings {
    display: flex; align-items: center; gap: 6px; padding: 7px 6px 2px;
    margin-top: 4px; border-top: 1px solid var(--color-border, #e4e4e7); font-size: 11px;
  }
  .font-settings button { border: none; background: none; cursor: pointer; padding: 3px 5px; border-radius: 4px; }
  .font-settings button:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 12%, transparent); }
  .font-settings button:disabled { opacity: 0.3; cursor: default; }
  .font-value { min-width: 18px; text-align: center; opacity: 0.6; }

  .tool-pop {
    position: fixed; z-index: 1000;
    display: flex; gap: 2px; padding: 4px;
    background: var(--color-background, #fff);
    border: 1px solid var(--color-border, #e4e4e7);
    border-radius: var(--radius-md, 6px);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
  }
  .tool-pop button {
    border: none; background: none; cursor: pointer;
    padding: 3px 8px; border-radius: 4px; font-size: 12px; color: inherit;
  }
  .tool-pop button:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 12%, transparent); }
  .link-pop { gap: 6px; align-items: center; }
  .link-pop input {
    width: 110px; padding: 4px 6px; font: inherit; font-size: 12px;
    border: 1px solid var(--color-border, #d4d4d8);
    border-radius: 4px; background: none; color: inherit; outline: none;
  }
  .link-pop .ok {
    background: var(--color-primary, #2563eb);
    color: var(--color-primary-foreground, #fff);
  }
  .settings-pop {
    flex-direction: column;
    max-height: 220px; overflow-y: auto; min-width: 130px;
  }
  .settings-pop label {
    display: flex; align-items: center; gap: 6px;
    padding: 3px 6px; font-size: 12px; cursor: pointer; white-space: nowrap;
  }
</style>
