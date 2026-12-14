<script>
  // 所见即所得 Markdown 编辑器（Live Preview）。
  // 参数化：toolbarDefault 默认显隐、defaultTools 默认工具集；
  // 用户可通过 ⚙ 自定义常用工具，选择持久化（见 doc/交互设计.md）。
  import { onMount } from "svelte";
  import { EditorView, keymap, placeholder as cmPlaceholder } from "@codemirror/view";
  import { EditorState } from "@codemirror/state";
  import { history, defaultKeymap, historyKeymap } from "@codemirror/commands";
  import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
  import { livePreview, livePreviewTheme, primeImage } from "./editor/livePreview.js";
  import { ALL_TOOLS, runTool } from "./editor/tools.js";
  import { htmlToMd } from "./editor/html2md.js";
  import { t } from "./i18n.js";
  import { rpc, fileTransfer, loadUiState, saveUiState } from "./bridge.js";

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

  let container;
  let view = null;
  let toolbarVisible = $state(toolbarDefault);
  let customTools = $state(null); // null = 跟随 defaultTools
  let showSettings = $state(false);
  let headingOpen = $state(false);
  let linkOpen = $state(false);
  let linkText = $state("");
  let linkUrl = $state("https://");

  let debounceTimer = null;
  let lastEmitted = value;

  const visibleTools = $derived(customTools ?? defaultTools);

  onMount(async () => {
    // 读取用户偏好：工具栏显隐 + 自定义工具集
    const prefs = await loadUiState("mdeditor.prefs");
    if (prefs) {
      if (typeof prefs.toolbarVisible === "boolean") toolbarVisible = prefs.toolbarVisible;
      if (Array.isArray(prefs.tools)) customTools = prefs.tools;
    }

    view = new EditorView({
      parent: container,
      state: EditorState.create({
        doc: value,
        extensions: [
          history(),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          EditorView.lineWrapping,
          // base 用 markdownLanguage 才有 GFM（删除线/表格/待办），默认是 CommonMark
          markdown({ base: markdownLanguage }),
          livePreview(),
          livePreviewTheme(),
          cmPlaceholder(placeholder),
          EditorView.updateListener.of((u) => {
            if (!u.docChanged) return;
            const text = u.state.doc.toString();
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
              lastEmitted = text;
              onchange?.(text);
            }, 400);
          }),
          EditorView.theme({
            "&": {
              "background": "transparent",
              "font-size": "13px",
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

    return () => {
      clearTimeout(debounceTimer);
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

  function persistPrefs() {
    saveUiState("mdeditor.prefs", { toolbarVisible, tools: customTools });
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
    if (!view) return;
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

  function onWindowPointerDown(e) {
    if (!e.target.closest(".md-toolbar")) {
      headingOpen = false;
      linkOpen = false;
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
          <button class="tool" title={t("tool_" + id)} onpointerdown={(e) => e.preventDefault()} onclick={() => onTool(id)}>{tool.icon}</button>
          {#if tool.kind === "heading" && headingOpen}
            <div class="tool-pop">
              {#each [1, 2, 3, 4, 5, 6] as lv (lv)}
                <button onpointerdown={(e) => e.preventDefault()} onclick={() => pickHeading(lv)}>H{lv}</button>
              {/each}
            </div>
          {/if}
          {#if tool.kind === "link" && linkOpen}
            <div class="tool-pop link-pop">
              <input placeholder={t("toolLinkText")} bind:value={linkText} />
              <input placeholder="https://" bind:value={linkUrl} />
              <button class="ok" onclick={confirmLink}>{t("create")}</button>
            </div>
          {/if}
        </span>
      {/if}
    {/each}
    <span class="tool-wrap settings-wrap">
      <button class="tool settings" title={t("customizeTools")} onpointerdown={(e) => e.preventDefault()} onclick={() => (showSettings = !showSettings)}>＋</button>
      {#if showSettings}
        <div class="tool-pop settings-pop">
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
        </div>
      {/if}
    </span>
  {/if}
{/snippet}

<div class="md-editor" class:borderless style:--md-min="{minHeight}px">
  {#if toolbarPosition === "top"}
    <div class="md-toolbar top" class:collapsed={!toolbarVisible}>
      {@render toolsRow()}
      <button
        class="toolbar-toggle inline"
        class:on={toolbarVisible}
        title={t("toggleToolbar")}
        onclick={toggleToolbar}
      >⚙</button>
    </div>
    <div class="cm-host" bind:this={container} onpaste={onPaste}></div>
  {:else}
    <div class="cm-host" bind:this={container} onpaste={onPaste}></div>

    <button
      class="toolbar-toggle"
      class:on={toolbarVisible}
      title={t("toggleToolbar")}
      onclick={toggleToolbar}
    >⚙</button>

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
  /* 裸编辑模式（文档页用）：像笔记一样直接排版的页面，没有输入框感 */
  .md-editor.borderless {
    border: none; background: none; border-radius: 0;
  }
  .md-editor.borderless:focus-within { border-color: transparent; }
  .cm-host { min-height: var(--md-min); cursor: text; }

  .toolbar-toggle {
    position: absolute; right: 4px; bottom: 4px; z-index: 5;
    border: none; background: none; cursor: pointer;
    font-size: 11px; font-weight: 600; padding: 2px 6px;
    border-radius: 4px; opacity: 0.3; color: inherit;
  }
  .toolbar-toggle:hover, .toolbar-toggle.on { opacity: 1; background: color-mix(in srgb, var(--color-primary, #2563eb) 12%, transparent); }

  .md-toolbar {
    display: flex; flex-wrap: wrap; gap: 2px;
    border-top: 1px solid var(--color-border, #e4e4e7);
    padding: 4px 6px;
  }
  /* 顶部模式（文档页）：工具栏在标题下、正文上，开关内联在最右 */
  .md-toolbar.top {
    border-top: none; border-bottom: 1px solid var(--color-border, #e4e4e7);
    align-items: center;
  }
  .md-toolbar.top.collapsed {
    border-bottom: none; padding: 2px 6px;
  }
  .toolbar-toggle.inline {
    position: static; margin-left: auto; flex: none;
  }
  .tool-wrap { position: relative; }
  .tool {
    border: none; background: none; cursor: pointer;
    min-width: 24px; height: 24px; padding: 0 4px;
    border-radius: 4px; font-size: 12px; color: inherit;
  }
  .tool:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 12%, transparent); }
  .tool.settings { opacity: 0.6; }

  .tool-pop {
    position: absolute; top: calc(100% + 2px); left: 0; z-index: 30;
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
    right: 0; left: auto; flex-direction: column;
    max-height: 220px; overflow-y: auto; min-width: 130px;
  }
  .settings-pop label {
    display: flex; align-items: center; gap: 6px;
    padding: 3px 6px; font-size: 12px; cursor: pointer; white-space: nowrap;
  }
</style>
