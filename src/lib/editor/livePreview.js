// CodeMirror 6 Live Preview（所见即所得）插件：
// 光标所在行显示 Markdown 源码，其余行按渲染样式显示。
// 参考 Obsidian Live Preview 的交互模型（见 doc/产品需求.md MD 组件需求）。

import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";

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
          case "Table":
            if (!active) lineDecos.push(Decoration.line({ class: "cm-lp-table" }).range(from));
            break;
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

  return Decoration.set([...lineDecos, ...markDecos, ...hideDecos, ...widgets], true);
}

export function livePreview() {
  return ViewPlugin.fromClass(
    class {
      constructor(view) {
        this.decorations = buildDecorations(view);
      }
      update(u) {
        if (u.docChanged || u.selectionSet || u.viewportChanged) {
          this.decorations = buildDecorations(u.view);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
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
    ".cm-lp-collapsed": { "line-height": "0.3", "min-height": "2px" },
  });
}
