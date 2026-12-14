// CodeMirror 6 Live Preview（所见即所得）插件：
// 光标所在行显示 Markdown 源码，其余行按渲染样式显示。
// 参考 Obsidian Live Preview 的交互模型（见 doc/产品需求.md MD 组件需求）。

import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { StateEffect, StateField } from "@codemirror/state";
import { rpc } from "../bridge.js";

// 图片异步加载完成后触发装饰重建
export const imageRefresh = StateEffect.define();

// ---- 表格 widget：光标不在表格内时整体渲染成 HTML 表格 ----
class TableWidget extends WidgetType {
  constructor(text) {
    super();
    this.text = text;
  }
  eq(other) {
    return other instanceof TableWidget && other.text === this.text;
  }
  splitRow(line) {
    let t = line.trim();
    if (t.startsWith("|")) t = t.slice(1);
    if (t.endsWith("|")) t = t.slice(0, -1);
    return t.split("|").map((c) => c.trim());
  }
  isSep(line) {
    return /^\|?[\s:|-]+\|[\s:|-]*$/.test(line.trim()) && line.includes("-");
  }
  toDOM() {
    const lines = this.text.split("\n").filter((l) => l.trim());
    const table = document.createElement("table");
    table.className = "cm-lp-tbl";
    if (lines.length >= 2 && this.isSep(lines[1])) {
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      for (const c of this.splitRow(lines[0])) {
        const th = document.createElement("th");
        th.textContent = c;
        htr.appendChild(th);
      }
      thead.appendChild(htr);
      table.appendChild(thead);
      const tbody = document.createElement("tbody");
      for (const line of lines.slice(2)) {
        const tr = document.createElement("tr");
        for (const c of this.splitRow(line)) {
          const td = document.createElement("td");
          td.textContent = c;
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
    } else {
      // 语法上不是完整表格（缺分隔行），原样展示文本
      const tbody = document.createElement("tbody");
      for (const line of lines) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.textContent = line;
        tr.appendChild(td);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
    }
    return table;
  }
  ignoreEvent() {
    return true;
  }
}

// ---- 图片 widget：光标不在该行时把 ![alt](src) 渲染成图片 ----
// dbx-img: 引用走 RPC 取 dataUrl（缓存在本模块）；http(s)/data: 直接渲染。
const imageCache = new Map(); // ref -> "loading" | "error" | dataUrl

// 刚插入的图片本地就有数据，直接预热进缓存，省一次 RPC 往返（排查粘贴卡顿）
export function primeImage(ref, dataUrl) {
  if (ref && dataUrl) imageCache.set(ref, dataUrl);
}

class ImageWidget extends WidgetType {
  constructor(src, alt, view) {
    super();
    this.src = src;
    this.alt = alt;
    this.view = view;
    // 解析状态必须进 eq 标识：否则异步加载完成后 CM 因 eq 命中复用旧 DOM，图片永远不出来
    if (/^(https?:|data:)/i.test(src)) {
      this.state = src;
    } else if (src.startsWith("dbx-img:")) {
      const cached = imageCache.get(src);
      if (cached === undefined) {
        this.state = "loading";
        imageCache.set(src, "loading");
        rpc("doc/imageGet", { ref: src })
          .then((res) => imageCache.set(src, res.dataUrl ?? "error"))
          .catch(() => imageCache.set(src, "error"))
          .finally(() => view.dispatch({ effects: imageRefresh.of(null) }));
      } else {
        this.state = cached; // "loading" | "error" | dataUrl
      }
    } else {
      this.state = "external";
    }
  }
  eq(other) {
    return other instanceof ImageWidget && other.src === this.src && other.alt === this.alt && other.state === this.state;
  }
  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-lp-imgwrap";
    if (this.state === "error" || this.state === "external") {
      wrap.classList.add("cm-lp-imgerror");
      wrap.textContent = this.state === "error" ? `🖼 ${this.alt || this.src}（图片加载失败）` : `🖼 ${this.alt || this.src}`;
      return wrap;
    }
    if (this.state === "loading") {
      wrap.classList.add("cm-lp-imgloading");
      wrap.textContent = this.alt || "…";
      return wrap;
    }
    const img = document.createElement("img");
    img.alt = this.alt || "";
    img.className = "cm-lp-img";
    img.src = this.state;
    wrap.appendChild(img);
    if (this.alt) {
      const cap = document.createElement("span");
      cap.className = "cm-lp-imgcap";
      cap.textContent = this.alt;
      wrap.appendChild(cap);
    }
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

// ---- 无序列表 bullet widget：非光标行把 -/*/+ 渲染成 • ----
class BulletWidget extends WidgetType {
  eq(other) {
    return other instanceof BulletWidget;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-lp-bullet";
    span.textContent = "•";
    return span;
  }
  ignoreEvent() {
    return true;
  }
}

// ---- 分隔线 widget：非光标行把 --- 渲染成真正的横线 ----
class HrWidget extends WidgetType {
  eq(other) {
    return other instanceof HrWidget;
  }
  toDOM() {
    const hr = document.createElement("hr");
    hr.className = "cm-lp-hrline";
    return hr;
  }
  ignoreEvent() {
    return true;
  }
}

// ---- 待办复选框 widget：非光标行把 [ ]/[x] 渲染成可点击的复选框 ----
class CheckboxWidget extends WidgetType {  constructor(checked, pos, view) {
    super();
    this.checked = checked;
    this.pos = pos;
    this.view = view;
  }
  eq(other) {
    return other.checked === this.checked && other.pos === this.pos;
  }
  toDOM() {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.checked;
    box.className = "cm-task-box";
    box.addEventListener("mousedown", (e) => e.preventDefault());
    box.addEventListener("change", () => {
      this.view.dispatch({
        changes: { from: this.pos, to: this.pos + 3, insert: this.checked ? "[ ]" : "[x]" },
      });
    });
    return box;
  }
  ignoreEvent() {
    return false;
  }
}

function isActiveLine(sel, from, to) {
  return sel.from <= to && sel.to >= from;
}

// 标记符号的"光标行"判定：按整行算，而不是按标记自身的窄范围。
// 否则代码块里光标在内容行时，``` 围栏行仍会被错误隐藏。
function isMarkLineActive(view, sel, from) {
  const line = view.state.doc.lineAt(from);
  return sel.from <= line.to && sel.to >= line.from;
}

function buildDecorations(view) {
  const sel = view.state.selection.main;
  const lineDecos = [];
  const markDecos = [];
  const hideDecos = [];
  const widgets = [];

  const markNames = new Set([
    "HeaderMark", "EmphasisMark", "CodeMark", "LinkMark", "QuoteMark", "StrikethroughMark",
  ]);

  // 代码块范围（==高亮== 的正则扫描要避开）
  const codeRanges = [];

  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from: vFrom,
      to: vTo,
      enter(node) {
        const { from, to, name } = node;
        const active = isActiveLine(sel, from, to);
        switch (name) {
          case "ATXHeading1": case "ATXHeading2": case "ATXHeading3":
          case "ATXHeading4": case "ATXHeading5": case "ATXHeading6": {
            const level = Number(name.slice(-1));
            if (!active) {
              lineDecos.push(Decoration.line({ class: `cm-lp-h${level}` }).range(from));
            } else {
              lineDecos.push(Decoration.line({ class: `cm-lp-h${level} cm-lp-src` }).range(from));
            }
            break;
          }
          case "StrongEmphasis":
            if (!active) markDecos.push(Decoration.mark({ class: "cm-lp-strong" }).range(from, to));
            break;
          case "Emphasis":
            if (!active) markDecos.push(Decoration.mark({ class: "cm-lp-em" }).range(from, to));
            break;
          case "Strikethrough":
            if (!active) markDecos.push(Decoration.mark({ class: "cm-lp-strike" }).range(from, to));
            break;
          case "InlineCode":
            if (!active) markDecos.push(Decoration.mark({ class: "cm-lp-code" }).range(from, to));
            break;
          case "FencedCode":
            codeRanges.push([from, to]);
            if (!active) lineDecos.push(Decoration.line({ class: "cm-lp-codeblock" }).range(from));
            break;
          case "Blockquote":
            if (!active) lineDecos.push(Decoration.line({ class: "cm-lp-quote" }).range(from));
            break;
          case "Link": {
            if (active) break;
            // 链接只显示文字部分：隐藏 [ ] ( url ) 标记与 URL 本体
            for (const child of node.node.getChildren("LinkMark")) {
              hideDecos.push(Decoration.replace({}).range(child.from, child.to));
            }
            const url = node.node.getChild("URL");
            if (url) hideDecos.push(Decoration.replace({}).range(url.from, url.to));
            markDecos.push(Decoration.mark({ class: "cm-lp-link" }).range(from, to));
            break;
          }
          case "TaskMarker":
            if (!active) {
              const text = view.state.sliceDoc(from, to);
              widgets.push(
                Decoration.replace({ widget: new CheckboxWidget(text.includes("x") || text.includes("X"), from, view) }).range(from, to),
              );
            }
            break;
          case "ListMark": {
            if (active) break;
            const markText = view.state.sliceDoc(from, to);
            if (/^[-*+]$/.test(markText.trim())) {
              // 无序列表标记（含其后一个空格）换成 •
              const end = view.state.sliceDoc(to, to + 1) === " " ? to + 1 : to;
              widgets.push(Decoration.replace({ widget: new BulletWidget() }).range(from, end));
            } else {
              markDecos.push(Decoration.mark({ class: "cm-lp-olmark" }).range(from, to));
            }
            break;
          }
          case "ListItem":
            if (!active) lineDecos.push(Decoration.line({ class: "cm-lp-li" }).range(from));
            break;
          case "HorizontalRule":
            if (!active) {
              widgets.push(Decoration.replace({ widget: new HrWidget() }).range(from, to));
              lineDecos.push(Decoration.line({ class: "cm-lp-hr" }).range(from));
            }
            break;
          case "SetextHeading1": case "SetextHeading2": {
            const level = Number(name.slice(-1));
            if (!active) {
              const firstLine = view.state.doc.lineAt(from);
              lineDecos.push(Decoration.line({ class: `cm-lp-h${level}` }).range(firstLine.from));
              if (to > firstLine.to) {
                // 只隐藏 === / --- 文本（不能跨行替换，CM6 禁止），再把该行压扁
                const uline = view.state.doc.lineAt(to);
                hideDecos.push(Decoration.replace({}).range(uline.from, uline.to));
                lineDecos.push(Decoration.line({ class: "cm-lp-collapsed" }).range(uline.from));
              }
            }
            break;
          }
          case "Table": {
            if (!active) {
              // 光标在表格外：整体替换成渲染好的表格（块级 widget 可以跨行）。
              // 范围扩到整行边界（块级替换必须覆盖整行），并 return false 不再深入子节点——
              // 表格内的行内样式/链接若再生成 replace 装饰会与块级替换重叠，CM6 直接抛异常（排查经验 #32）
              const fromLine = view.state.doc.lineAt(from);
              const toLine = view.state.doc.lineAt(to);
              const text = view.state.sliceDoc(fromLine.from, toLine.to);
              widgets.push(Decoration.replace({ widget: new TableWidget(text), block: true }).range(fromLine.from, toLine.to));
            }
            return false;
          }
          case "Image": {
            if (active) break;
            const urlNode = node.node.getChild("URL");
            const src = urlNode ? view.state.sliceDoc(urlNode.from, urlNode.to) : "";
            // alt 文本：节点文本 ![alt](src) 取 [] 内部分
            const raw = view.state.sliceDoc(from, to);
            const altMatch = raw.match(/^!\[([^\]]*)\]/);
            widgets.push(
              Decoration.replace({ widget: new ImageWidget(src, altMatch?.[1] ?? "", view) }).range(from, to),
            );
            return false;
          }
          default:
            break;
        }
        // 标记节点（光标不在该行时隐藏源码符号）
        if (markNames.has(name) && !isMarkLineActive(view, sel, from)) {
          hideDecos.push(Decoration.replace({}).range(from, to));
        }
      },
    });
  }

  // ==高亮标记==：GFM 语法树不认这个扩展，按行正则扫描（避开代码块）。
  // 光标不在该行时隐藏 == 并给正文加底色。
  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    const startLine = view.state.doc.lineAt(vFrom);
    const endLine = view.state.doc.lineAt(vTo);
    for (let num = startLine.number; num <= endLine.number; num++) {
      const line = view.state.doc.line(num);
      if (codeRanges.some(([a, b]) => line.from < b && line.to > a)) continue;
      if (!line.text.includes("==")) continue;
      const active = isActiveLine(sel, line.from, line.to);
      const re = /==([^=\n]+)==/g;
      let m;
      while ((m = re.exec(line.text)) !== null) {
        const openAt = line.from + m.index;
        const closeAt = openAt + m[0].length - 2;
        if (!active) {
          hideDecos.push(Decoration.replace({}).range(openAt, openAt + 2));
          hideDecos.push(Decoration.replace({}).range(closeAt, closeAt + 2));
          markDecos.push(Decoration.mark({ class: "cm-lp-highlight" }).range(openAt + 2, closeAt));
        }
      }
    }
  }

  return Decoration.set([...lineDecos, ...markDecos, ...hideDecos, ...widgets], true);
}

const decorationsEffect = StateEffect.define();

const decorationField = StateField.define({
  create() {
    return Decoration.none;
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(decorationsEffect)) return effect.value;
    }
    return tr.docChanged ? value.map(tr.changes) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function livePreview() {
  return [
    decorationField,
    ViewPlugin.fromClass(
      class {
        constructor(view) {
          this.scheduled = false;
          this.destroyed = false;
          this.schedule(view);
        }
        update(u) {
          const imgRefresh = u.transactions.some((tr) => tr.effects.some((e) => e.is(imageRefresh)));
          if (u.docChanged || u.selectionSet || u.viewportChanged || imgRefresh) this.schedule(u.view);
        }
        schedule(view) {
          if (this.scheduled || this.destroyed) return;
          this.scheduled = true;
          queueMicrotask(() => {
            this.scheduled = false;
            if (this.destroyed) return;
            view.dispatch({ effects: decorationsEffect.of(buildDecorations(view)) });
          });
        }
        destroy() {
          this.destroyed = true;
        }
      },
    ),
  ];
}

// Live Preview 配套样式（颜色跟随 DBX 主题 token）
export function livePreviewTheme() {
  return EditorView.baseTheme({
    ".cm-lp-h1": { "font-size": "1.6em", "font-weight": "700", "line-height": "1.4" },
    ".cm-lp-h2": { "font-size": "1.4em", "font-weight": "700", "line-height": "1.4" },
    ".cm-lp-h3": { "font-size": "1.25em", "font-weight": "600", "line-height": "1.4" },
    ".cm-lp-h4": { "font-size": "1.12em", "font-weight": "600" },
    ".cm-lp-h5": { "font-size": "1.05em", "font-weight": "600" },
    ".cm-lp-h6": { "font-size": "1em", "font-weight": "600", opacity: "0.8" },
    ".cm-lp-src": { "font-size": "1em !important", "font-weight": "400 !important" },
    ".cm-lp-strong": { "font-weight": "700" },
    ".cm-lp-em": { "font-style": "italic" },
    ".cm-lp-strike": { "text-decoration": "line-through", opacity: "0.6" },
    ".cm-lp-highlight": {
      "background": "color-mix(in srgb, #eab308 30%, transparent)",
      "border-radius": "2px",
      "padding": "0 1px",
    },
    ".cm-lp-code": {
      "background": "color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent)",
      "border-radius": "3px",
      "padding": "0 3px",
      "font-family": "var(--font-mono, monospace)",
    },
    ".cm-lp-codeblock": {
      "background": "color-mix(in srgb, var(--color-primary, #2563eb) 7%, transparent)",
      "font-family": "var(--font-mono, monospace)",
    },
    ".cm-lp-quote": {
      "border-left": "3px solid color-mix(in srgb, var(--color-primary, #2563eb) 40%, transparent)",
      "padding-left": "8px",
      "opacity": "0.85",
    },
    ".cm-lp-link": {
      "color": "var(--color-primary, #2563eb)",
      "text-decoration": "underline",
      "text-underline-offset": "2px",
    },
    ".cm-task-box": {
      "margin": "0 4px 0 1px",
      "vertical-align": "-1px",
      "cursor": "pointer",
    },
    ".cm-lp-bullet": {
      "color": "var(--color-primary, #2563eb)",
      "font-weight": "700",
      "padding-right": "6px",
    },
    ".cm-lp-li": { "padding-left": "4px" },
    ".cm-lp-olmark": {
      "color": "var(--color-primary, #2563eb)",
      "font-weight": "600",
      "padding-right": "2px",
    },
    ".cm-lp-hrline": {
      "border": "none",
      "border-top": "1px solid var(--color-border, #d4d4d8)",
      "margin": "6px 0 0",
      "width": "100%",
    },
    ".cm-lp-hr": { "padding": "6px 0" },
    ".cm-lp-table": {
      "font-family": "var(--font-mono, monospace)",
      "font-size": "12px",
    },
    ".cm-lp-tbl": {
      "border-collapse": "collapse",
      "margin": "6px 0",
      "font-size": "12.5px",
      "display": "inline-table",
    },
    ".cm-lp-tbl th, .cm-lp-tbl td": {
      "border": "1px solid var(--color-border, #d4d4d8)",
      "padding": "4px 10px",
      "text-align": "left",
    },
    ".cm-lp-tbl th": {
      "background": "color-mix(in srgb, var(--color-primary, #2563eb) 7%, transparent)",
      "font-weight": "600",
    },
    ".cm-lp-imgwrap": {
      "display": "inline-flex",
      "flex-direction": "column",
      "gap": "2px",
      "margin": "4px 0",
      "width": "100%",
      "max-width": "100%",
      "vertical-align": "top",
    },
    ".cm-lp-img": {
      "display": "block",
      "width": "100%",
      "height": "auto",
      "max-width": "100%",
      "box-sizing": "border-box",
      "border-radius": "6px",
      "border": "1px solid var(--color-border, #e4e4e7)",
    },
    ".cm-lp-imgcap": {
      "font-size": "11px",
      "opacity": "0.55",
    },
    ".cm-lp-imgloading": {
      "min-height": "28px",
      "min-width": "80px",
      "background": "color-mix(in srgb, var(--color-muted, #f4f4f5) 80%, transparent)",
      "border-radius": "6px",
      "font-size": "12px",
      "opacity": "0.55",
      "padding": "4px 8px",
    },
    ".cm-lp-imgerror": {
      "font-size": "12px",
      "opacity": "0.6",
      "border": "1px dashed var(--color-border, #d4d4d8)",
      "border-radius": "6px",
      "padding": "4px 8px",
    },
    ".cm-lp-collapsed": { "line-height": "0.3", "min-height": "2px" },
  });
}
