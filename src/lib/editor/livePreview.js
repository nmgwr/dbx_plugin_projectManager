// CodeMirror 6 Live Preview（所见即所得）插件：
// 光标所在行显示 Markdown 源码，其余行按渲染样式显示。
// 参考 Obsidian Live Preview 的交互模型（见 doc/产品需求.md MD 组件需求）。

import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { forceParsing, syntaxTree } from "@codemirror/language";
import { StateEffect, StateField } from "@codemirror/state";
import { rpc } from "../bridge.js";
import { mdInlineToHtml, mathToHtml } from "../ai/mdview.js";
import { htmlInlineToMd } from "./html2md.js";
import { iconUrl } from "../iconUrls.js";
import { t } from "../i18n.js";

// 图片异步加载完成后触发装饰重建
export const imageRefresh = StateEffect.define();

class MathWidget extends WidgetType {
  constructor(text, displayMode) {
    super();
    this.text = text;
    this.displayMode = displayMode;
  }
  eq(other) {
    return other instanceof MathWidget && other.text === this.text && other.displayMode === this.displayMode;
  }
  toDOM() {
    const element = document.createElement(this.displayMode ? "div" : "span");
    element.className = this.displayMode ? "cm-lp-math-block" : "cm-lp-math";
    element.innerHTML = mathToHtml(this.text, this.displayMode);
    return element;
  }
  ignoreEvent() {
    return true;
  }
}

// ---- 表格 widget：保持渲染，编辑时提供结构操作和单元格源码 ----
let pendingTableEdit = null;
let activeTableWidget = null;
export function commitActiveTable() {
  activeTableWidget?.commit();
}
class TableWidget extends WidgetType {
  constructor(text, from, to, view) {
    super();
    this.text = text;
    this.from = from;
    this.to = to;
    this.view = view;
    this.lines = text.split("\n").filter((line) => line.trim());
    this.valid = this.lines.length >= 2 && this.isSep(this.lines[1]);
    this.rows = this.valid ? [this.lines[0], ...this.lines.slice(2)] : this.lines;
    this.separator = this.valid ? this.lines[1] : "";
    this.editingRow = -1;
    this.activeColumn = -1;
    this.commitTimer = null;
    this.deleteTimer = null;
    this.deleteArmed = false;
    this.dom = null;
    this.toolbar = null;
  }
  eq(other) {
    return other instanceof TableWidget && other.text === this.text && other.from === this.from;
  }
  splitRow(line) {
    let text = line.trim();
    if (text.startsWith("|")) text = text.slice(1);
    if (text.endsWith("|")) text = text.slice(0, -1);
    return text.split("|").map((cell) => cell.trim());
  }
  isSep(line) {
    return /^\|?[\s:|-]+\|[\s:|-]*$/.test(line.trim()) && line.includes("-");
  }
  createRow(line, rowIndex, header) {
    const row = document.createElement("tr");
    row.dataset.row = String(rowIndex);
    for (const [column, text] of this.splitRow(line).entries()) {
      const cell = document.createElement(header ? "th" : "td");
      cell.dataset.column = String(column);
      const marker = this.valid ? this.splitRow(this.separator)[column] ?? "" : "";
      cell.style.textAlign = marker.startsWith(":") && marker.endsWith(":") ? "center" : marker.endsWith(":") ? "right" : "left";
      cell.innerHTML = mdInlineToHtml(text);
      row.appendChild(cell);
    }
    return row;
  }
  rowElement(index) {
    return this.dom?.querySelector(`tr[data-row="${index}"]`) ?? null;
  }
  renderRow(index) {
    const row = this.rowElement(index);
    if (!row) return;
    const values = this.splitRow(this.rows[index]);
    Array.from(row.children).forEach((cell, column) => {
      cell.contentEditable = "false";
      cell.classList.remove("cm-lp-cell-source");
      cell.innerHTML = mdInlineToHtml(values[column] ?? "");
    });
    row.classList.remove("cm-lp-row-editing");
  }
  finalizeRow(index) {
    const row = this.rowElement(index);
    if (!row) return;
    const values = Array.from(row.children).map((cell) => htmlInlineToMd(cell.innerHTML).replace(/\|/g, "\\|"));
    this.rows[index] = `| ${values.join(" | ")} |`;
    this.renderRow(index);
  }
  finalizeCell(index, column) {
    const cell = this.rowElement(index)?.children[column];
    if (!cell) return;
    const value = htmlInlineToMd(cell.innerHTML).replace(/\|/g, "\\|");
    cell.classList.remove("cm-lp-cell-source");
    cell.innerHTML = mdInlineToHtml(value);
    const values = this.splitRow(this.rows[index]);
    values[column] = value;
    this.rows[index] = `| ${values.join(" | ")} |`;
  }
  startEdit(index, column, moveFocus = true) {
    if (!this.valid || !this.dom) return;
    activeTableWidget = this;
    clearTimeout(this.commitTimer);
    if (this.toolbar) this.toolbar.hidden = false;
    if (this.editingRow === index && this.activeColumn === column) return;
    if (this.editingRow === index && this.activeColumn >= 0) this.finalizeCell(index, this.activeColumn);
    if (this.editingRow >= 0 && this.editingRow !== index) this.finalizeRow(this.editingRow);
    this.editingRow = index;
    this.activeColumn = column;
    const row = this.rowElement(index);
    if (!row) return;
    row.classList.add("cm-lp-row-editing");
    for (const cell of row.children) cell.contentEditable = "true";
    const target = row.children[column] ?? row.children[0];
    if (!target) return;
    target.classList.add("cm-lp-cell-source");
    target.textContent = this.splitRow(this.rows[index])[Number(target.dataset.column)] ?? "";
    if (!moveFocus) return;
    target.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(target);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  commit() {
    clearTimeout(this.commitTimer);
    if (activeTableWidget === this) activeTableWidget = null;
    if (this.editingRow >= 0) this.finalizeRow(this.editingRow);
    this.editingRow = -1;
    this.activeColumn = -1;
    if (this.toolbar) this.toolbar.hidden = true;
    const lines = this.valid ? [this.rows[0], this.separator, ...this.rows.slice(1)] : this.rows;
    const next = lines.join("\n");
    if (next === this.text || !this.view.dom.isConnected) return false;
    const previousTo = this.to;
    this.text = next;
    this.to = this.from + next.length;
    this.view.dispatch({ changes: { from: this.from, to: previousTo, insert: next } });
    refreshDecorations(this.view);
    return true;
  }
  scheduleCommit() {
    clearTimeout(this.commitTimer);
    this.commitTimer = setTimeout(() => {
      if (this.dom?.isConnected && !this.dom.contains(document.activeElement)) this.commit();
    }, 0);
  }
  applyStructure(mutate, row = this.editingRow, column = this.activeColumn) {
    if (this.editingRow >= 0) this.finalizeRow(this.editingRow);
    this.editingRow = -1;
    this.activeColumn = -1;
    mutate();
    const nextRow = Math.max(0, Math.min(row, this.rows.length - 1));
    const nextColumn = Math.max(0, Math.min(column, this.splitRow(this.rows[nextRow]).length - 1));
    pendingTableEdit = { from: this.from, row: nextRow, column: nextColumn };
    const changed = this.commit();
    if (!changed && this.dom?.isConnected) {
      pendingTableEdit = null;
      this.startEdit(nextRow, nextColumn);
    }
  }
  insertRow(offset) {
    const row = Math.max(0, this.editingRow);
    const count = this.splitRow(this.rows[row]).length;
    const target = row + offset;
    this.applyStructure(() => this.rows.splice(target, 0, `| ${Array(count).fill("").join(" | ")} |`), target, this.activeColumn);
  }
  deleteRow() {
    if (this.rows.length <= 1) {
      this.deleteTable();
      return;
    }
    const row = Math.max(0, this.editingRow);
    const column = this.activeColumn;
    this.applyStructure(() => this.rows.splice(row, 1), Math.min(row, this.rows.length - 2), column);
  }
  insertColumn(offset) {
    const column = Math.max(0, this.activeColumn);
    const target = column + offset;
    this.applyStructure(() => {
      this.rows = this.rows.map((line) => {
        const cells = this.splitRow(line);
        cells.splice(target, 0, "");
        return `| ${cells.join(" | ")} |`;
      });
      const separators = this.splitRow(this.separator);
      separators.splice(target, 0, "---");
      this.separator = `| ${separators.join(" | ")} |`;
    }, this.editingRow, target);
  }
  deleteColumn() {
    const column = Math.max(0, this.activeColumn);
    if (this.splitRow(this.rows[0]).length <= 1) {
      this.deleteTable();
      return;
    }
    this.applyStructure(() => {
      this.rows = this.rows.map((line) => {
        const cells = this.splitRow(line);
        cells.splice(column, 1);
        return `| ${cells.join(" | ")} |`;
      });
      const separators = this.splitRow(this.separator);
      separators.splice(column, 1);
      this.separator = `| ${separators.join(" | ")} |`;
    }, this.editingRow, Math.max(0, column - 1));
  }
  alignColumn(align) {
    const column = Math.max(0, this.activeColumn);
    this.applyStructure(() => {
      const separators = this.splitRow(this.separator);
      separators[column] = align === "left" ? ":---" : align === "right" ? "---:" : ":---:";
      this.separator = `| ${separators.join(" | ")} |`;
    });
  }
  deleteTable() {
    clearTimeout(this.deleteTimer);
    if (!this.deleteArmed) {
      this.deleteArmed = true;
      this.deleteButton?.classList.add("armed");
      this.deleteButton?.setAttribute("title", t("tableDeleteConfirm"));
      this.deleteTimer = setTimeout(() => {
        this.deleteArmed = false;
        this.deleteButton?.classList.remove("armed");
        this.deleteButton?.setAttribute("title", t("tableDelete"));
      }, 3000);
      return;
    }
    this.deleteArmed = false;
    clearTimeout(this.commitTimer);
    if (pendingTableEdit?.from === this.from) pendingTableEdit = null;
    if (activeTableWidget === this) activeTableWidget = null;
    this.editingRow = -1;
    this.activeColumn = -1;
    if (this.toolbar) this.toolbar.hidden = true;
    const active = document.activeElement;
    if (active && this.dom?.contains(active)) active.blur();
    window.getSelection()?.removeAllRanges();
    this.view.dispatch({
      changes: { from: this.from, to: this.to, insert: "" },
      selection: { anchor: this.from },
      scrollIntoView: true,
    });
    refreshDecorations(this.view);
    this.view.focus();
  }
  toolButton(icon, label, action) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-lp-tabletool";
    button.title = label;
    button.setAttribute("aria-label", label);
    const image = document.createElement("span");
    image.className = "cm-lp-tabletool-icon";
    image.style.setProperty("--icon-url", `url("${iconUrl(icon)}")`);
    button.appendChild(image);
    button.addEventListener("click", action);
    return button;
  }
  createToolbar() {
    const bar = document.createElement("div");
    bar.className = "cm-lp-tabletools";
    bar.hidden = true;
    const tools = [
      ["row-above", "tableRowAbove", () => this.insertRow(0)],
      ["row-below", "tableRowBelow", () => this.insertRow(1)],
      ["row-delete", "tableRowDelete", () => this.deleteRow()],
      ["column-left", "tableColumnLeft", () => this.insertColumn(0)],
      ["column-right", "tableColumnRight", () => this.insertColumn(1)],
      ["column-delete", "tableColumnDelete", () => this.deleteColumn()],
      ["align-left", "tableAlignLeft", () => this.alignColumn("left")],
      ["align-center", "tableAlignCenter", () => this.alignColumn("center")],
      ["align-right", "tableAlignRight", () => this.alignColumn("right")],
    ];
    tools.forEach(([icon, label, action], index) => {
      bar.appendChild(this.toolButton(icon, t(label), action));
      if ([2, 5, 8].includes(index)) {
        const separator = document.createElement("span");
        separator.className = "cm-lp-tabletool-sep";
        bar.appendChild(separator);
      }
    });
    this.deleteButton = this.toolButton("trash", t("tableDelete"), () => this.deleteTable());
    this.deleteButton.classList.add("danger");
    bar.appendChild(this.deleteButton);
    bar.addEventListener("pointerdown", (event) => {
      if (event.target.closest("button")) event.preventDefault();
    });
    return bar;
  }
  buildTable() {
    const table = document.createElement("table");
    table.className = "cm-lp-tbl";
    if (this.valid) {
      const thead = document.createElement("thead");
      thead.appendChild(this.createRow(this.rows[0], 0, true));
      table.appendChild(thead);
      const tbody = document.createElement("tbody");
      this.rows.slice(1).forEach((line, index) => tbody.appendChild(this.createRow(line, index + 1, false)));
      table.appendChild(tbody);
    } else {
      const tbody = document.createElement("tbody");
      for (const line of this.rows) {
        const row = document.createElement("tr");
        const cell = document.createElement("td");
        cell.textContent = line;
        row.appendChild(cell);
        tbody.appendChild(row);
      }
      table.appendChild(tbody);
    }
    table.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const cell = event.target.closest("th,td");
      const row = event.target.closest("tr[data-row]");
      if (!cell || !row || !this.valid) return;
      this.startEdit(Number(row.dataset.row), Number(cell.dataset.column), false);
    });
    table.addEventListener("focusin", (event) => {
      const cell = event.target.closest("th,td");
      const row = event.target.closest("tr[data-row]");
      if (!cell || !row || !this.valid) return;
      this.startEdit(Number(row.dataset.row), Number(cell.dataset.column), false);
    });
    table.addEventListener("focusout", () => this.scheduleCommit());
    table.addEventListener("keydown", (event) => {
      const cell = event.target.closest("th,td");
      const row = event.target.closest("tr[data-row]");
      if (!cell || !row) return;
      const rowIndex = Number(row.dataset.row);
      const column = Number(cell.dataset.column);
      if (event.key === "Escape") {
        event.preventDefault();
        this.renderRow(rowIndex);
        this.editingRow = -1;
        this.activeColumn = -1;
        cell.blur();
        this.commit();
      } else if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        cell.blur();
        this.commit();
      } else if (event.key === "Tab") {
        const offset = event.shiftKey ? -1 : 1;
        const nextColumn = column + offset;
        if (nextColumn >= 0 && nextColumn < row.children.length) return;
        const nextRow = rowIndex + offset;
        if (nextRow >= 0 && nextRow < this.rows.length) {
          event.preventDefault();
          this.startEdit(nextRow, event.shiftKey ? this.splitRow(this.rows[nextRow]).length - 1 : 0);
        }
      }
    });
    return table;
  }
  toDOM() {
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-tablewrap";
    this.dom = wrap;
    this.toolbar = this.createToolbar();
    wrap.appendChild(this.toolbar);
    wrap.appendChild(this.buildTable());
    if (pendingTableEdit?.from === this.from) {
      const pending = pendingTableEdit;
      const restore = (attempt = 0) => {
        if (pendingTableEdit !== pending) return;
        if (this.dom?.isConnected) {
          pendingTableEdit = null;
          this.startEdit(pending.row, pending.column);
        } else if (attempt < 5) {
          requestAnimationFrame(() => restore(attempt + 1));
        }
      };
      requestAnimationFrame(() => restore());
    }
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

// ---- 图片 widget：光标不在该行时把 ![alt](src) 渲染成图片 ----
// dbx-img: 引用走 RPC 取 dataUrl（缓存在本模块）；http(s)/data: 直接渲染。
const imageCache = new Map(); // ref -> "loading" | "error" | dataUrl
const imageRequests = new Map();

// 刚插入的图片本地就有数据，直接预热进缓存，省一次 RPC 往返（排查粘贴卡顿）
export function primeImage(ref, dataUrl) {
  if (ref && dataUrl) imageCache.set(ref, dataUrl);
}

export function getImageDataUrl(ref) {
  const cached = imageCache.get(ref);
  if (cached && cached !== "loading" && cached !== "error") return Promise.resolve(cached);
  if (cached === "error") return Promise.reject(new Error("image load failed"));
  if (imageRequests.has(ref)) return imageRequests.get(ref);
  imageCache.set(ref, "loading");
  const request = rpc("doc/imageGet", { ref })
    .then((res) => {
      const dataUrl = res.dataUrl;
      if (!dataUrl) throw new Error("image load failed");
      imageCache.set(ref, dataUrl);
      return dataUrl;
    })
    .catch((error) => {
      imageCache.set(ref, "error");
      throw error;
    })
    .finally(() => imageRequests.delete(ref));
  imageRequests.set(ref, request);
  return request;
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
      this.state = cached && cached !== "loading" ? cached : "loading";
      if (this.state === "loading") {
        getImageDataUrl(src)
          .catch(() => {})
          .finally(() => {
            if (view.dom.isConnected) view.dispatch({ effects: imageRefresh.of(null) });
          });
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

function refreshDecorations(view) {
  for (const range of view.visibleRanges) forceParsing(view, range.to, 100);
  view.dispatch({ effects: decorationsEffect.of(buildDecorations(view)) });
}

function buildDecorations(view) {
  const sel = view.hasFocus ? view.state.selection.main : { from: -1, to: -1 };
  const lineDecos = [];
  const markDecos = [];
  const hideDecos = [];
  const widgets = [];

  const markNames = new Set([
    "HeaderMark", "EmphasisMark", "CodeMark", "LinkMark", "QuoteMark", "StrikethroughMark",
  ]);

  // 代码块范围（==高亮== 的正则扫描要避开）
  const codeRanges = [];
  const mathBlocks = [];

  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    const startLine = view.state.doc.lineAt(vFrom);
    const endLine = view.state.doc.lineAt(vTo);
    for (let number = startLine.number; number <= endLine.number; number++) {
      const firstLine = view.state.doc.line(number);
      const opening = firstLine.text.trim();
      if (!opening.startsWith("$$")) continue;
      let lastLine = firstLine;
      let closed = opening.length > 4 && opening.endsWith("$$");
      if (!closed) {
        for (let next = number + 1; next <= endLine.number; next++) {
          lastLine = view.state.doc.line(next);
          if (lastLine.text.trim().startsWith("$$")) {
            closed = true;
            break;
          }
        }
      }
      if (!closed) continue;
      const rawLines = view.state.sliceDoc(firstLine.from, lastLine.to).split("\n");
      rawLines[0] = rawLines[0].trim().replace(/^\$\$/, "");
      rawLines[rawLines.length - 1] = rawLines[rawLines.length - 1].trim().replace(/\$\$$/, "");
      mathBlocks.push({ from: firstLine.from, to: lastLine.to, text: rawLines.join("\n").trim() });
      number = lastLine.number;
    }
  }
  const inlineMathRanges = [];
  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    const startLine = view.state.doc.lineAt(vFrom);
    const endLine = view.state.doc.lineAt(vTo);
    for (let number = startLine.number; number <= endLine.number; number++) {
      const line = view.state.doc.line(number);
      if (mathBlocks.some((block) => line.from < block.to && line.to > block.from)) continue;
      const re = /\$([^$\n]+)\$/g;
      let match;
      while ((match = re.exec(line.text)) !== null) {
        inlineMathRanges.push([line.from + match.index, line.from + match.index + match[0].length]);
      }
    }
  }

  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from: vFrom,
      to: vTo,
      enter(node) {
        const { from, to, name } = node;
        if (name !== "Document" && mathBlocks.some((block) => from < block.to && to > block.from)) return false;
        if (inlineMathRanges.some(([start, end]) => from >= start && to <= end)) return false;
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
            codeRanges.push([from, to]);
            if (!active) markDecos.push(Decoration.mark({ class: "cm-lp-code" }).range(from, to));
            break;
          case "FencedCode": {
            codeRanges.push([from, to]);
            if (!active) {
              const firstLine = view.state.doc.lineAt(from);
              const lastLine = view.state.doc.lineAt(to);
              for (let number = firstLine.number; number <= lastLine.number; number++) {
                lineDecos.push(Decoration.line({ class: "cm-lp-codeblock" }).range(view.state.doc.line(number).from));
              }
            }
            break;
          }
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
            // 块级替换后不再深入子节点，避免其他装饰与表格重叠（排查经验 #32）。
            const fromLine = view.state.doc.lineAt(from);
            const toLine = view.state.doc.lineAt(to);
            const text = view.state.sliceDoc(fromLine.from, toLine.to);
            widgets.push(Decoration.replace({ widget: new TableWidget(text, fromLine.from, toLine.to, view), block: true }).range(fromLine.from, toLine.to));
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
        // 光标位于代码块任意内容行时，首尾围栏都保留，便于编辑完整源码。
        const parent = name === "CodeMark" ? node.node.parent : null;
        const markActive = parent?.name === "FencedCode"
          ? isActiveLine(sel, parent.from, parent.to)
          : isMarkLineActive(view, sel, from);
        if (markNames.has(name) && !markActive) {
          hideDecos.push(Decoration.replace({}).range(from, to));
        }
      },
    });
  }

  for (const block of mathBlocks) {
    if (isActiveLine(sel, block.from, block.to)) continue;
    const firstLine = view.state.doc.lineAt(block.from);
    const lastLine = view.state.doc.lineAt(block.to);
    if (firstLine.number === lastLine.number) {
      markDecos.push(Decoration.mark({ class: "cm-lp-math-source" }).range(firstLine.from, firstLine.to));
      widgets.push(Decoration.widget({ widget: new MathWidget(block.text, false), side: 1 }).range(firstLine.to));
      continue;
    }
    for (let number = firstLine.number; number <= lastLine.number; number++) {
      const line = view.state.doc.line(number);
      if (number === firstLine.number || number === lastLine.number) {
        const marker = line.text.indexOf("$$");
        if (marker >= 0) hideDecos.push(Decoration.replace({}).range(line.from + marker, line.from + marker + 2));
      } else {
        if (line.length > 0) {
          markDecos.push(Decoration.mark({ class: "cm-lp-math-source" }).range(line.from, line.to));
          widgets.push(Decoration.widget({ widget: new MathWidget(line.text, false), side: 1 }).range(line.to));
        }
      }
    }
  }

  // ==高亮标记==：GFM 语法树不认这个扩展，按行正则扫描（避开代码块）。
  // 光标不在该行时隐藏 == 并给正文加底色。
  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    const startLine = view.state.doc.lineAt(vFrom);
    const endLine = view.state.doc.lineAt(vTo);
    for (let num = startLine.number; num <= endLine.number; num++) {
      const line = view.state.doc.line(num);
      if (codeRanges.some(([a, b]) => line.from < b && line.to > a)) continue;
      if (mathBlocks.some((block) => line.from < block.to && line.to > block.from)) continue;
      const active = isActiveLine(sel, line.from, line.to);
      const occupied = [];
      if (!active && line.text.includes("$")) {
        const mathRe = /\$([^$\n]+)\$/g;
        let match;
        while ((match = mathRe.exec(line.text)) !== null) {
          const from = line.from + match.index;
          widgets.push(Decoration.replace({ widget: new MathWidget(match[1], false) }).range(from, from + match[0].length));
          occupied.push([from, from + match[0].length]);
        }
      }
      if (!active && line.text.includes("<u>")) {
        const underlineRe = /<u>([^<\n]+)<\/u>/g;
        let match;
        while ((match = underlineRe.exec(line.text)) !== null) {
          const openAt = line.from + match.index;
          const contentTo = openAt + match[0].length - 4;
          if (occupied.some(([from, to]) => openAt < to && contentTo + 4 > from)) continue;
          occupied.push([openAt, contentTo + 4]);
          hideDecos.push(Decoration.replace({}).range(openAt, openAt + 3));
          hideDecos.push(Decoration.replace({}).range(contentTo, contentTo + 4));
          markDecos.push(Decoration.mark({ class: "cm-lp-underline" }).range(openAt + 3, contentTo));
        }
      }
      const re = /==([^=\n]+)==/g;
      let m;
      while ((m = re.exec(line.text)) !== null) {
        const openAt = line.from + m.index;
        const closeAt = openAt + m[0].length - 2;
        if (occupied.some(([from, to]) => openAt < to && closeAt + 2 > from)) continue;
        if (!active) {
          hideDecos.push(Decoration.replace({}).range(openAt, openAt + 2));
          hideDecos.push(Decoration.replace({}).range(closeAt, closeAt + 2));
          markDecos.push(Decoration.mark({ class: "cm-lp-highlight" }).range(openAt + 2, closeAt));
        }
      }
    }
  }

  try {
    return Decoration.set([...lineDecos, ...markDecos, ...hideDecos, ...widgets], true);
  } catch (error) {
    window.dispatchEvent(new ErrorEvent("error", { error }));
    return Decoration.none;
  }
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
          this.retryTimer = null;
          this.schedule(view);
        }
        update(u) {
          const imgRefresh = u.transactions.some((tr) => tr.effects.some((e) => e.is(imageRefresh)));
          if (u.docChanged || u.selectionSet || u.focusChanged || u.viewportChanged || imgRefresh) this.schedule(u.view);
        }
        schedule(view) {
          if (this.scheduled || this.destroyed) return;
          clearTimeout(this.retryTimer);
          this.scheduled = true;
          queueMicrotask(() => {
            this.scheduled = false;
            if (this.destroyed) return;
            let parsed = true;
            for (const range of view.visibleRanges) {
              parsed = forceParsing(view, range.to, 30) && parsed;
            }
            view.dispatch({ effects: decorationsEffect.of(buildDecorations(view)) });
            if (!parsed && !this.destroyed) {
              this.retryTimer = setTimeout(() => this.schedule(view), 30);
            }
          });
        }
        destroy() {
          this.destroyed = true;
          clearTimeout(this.retryTimer);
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
    ".cm-lp-underline": { "text-decoration": "underline", "text-underline-offset": "2px" },
    ".cm-lp-math": { "display": "inline-block", "vertical-align": "middle", "margin": "0 2px" },
    ".cm-lp-math-source": { "display": "none" },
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
    ".cm-lp-tablewrap": {
      "position": "relative",
      "display": "block",
      "width": "max-content",
      "max-width": "100%",
      "user-select": "text",
    },
    ".cm-lp-tabletools": {
      "position": "absolute",
      "bottom": "calc(100% + 4px)",
      "left": "0",
      "z-index": "20",
      "display": "flex",
      "align-items": "center",
      "gap": "2px",
      "padding": "3px",
      "border": "1px solid var(--color-border, #e4e4e7)",
      "border-radius": "8px",
      "background": "var(--color-background, #fff)",
      "box-shadow": "0 6px 20px rgba(0,0,0,0.12)",
      "max-width": "calc(100vw - 32px)",
      "overflow-x": "auto",
    },
    ".cm-lp-tabletools[hidden]": { "display": "none" },
    ".cm-lp-tabletool": {
      "display": "inline-flex",
      "align-items": "center",
      "justify-content": "center",
      "width": "28px",
      "height": "26px",
      "flex": "none",
      "padding": "0",
      "border": "none",
      "border-radius": "5px",
      "background": "none",
      "color": "inherit",
      "cursor": "pointer",
      "opacity": "0.65",
    },
    ".cm-lp-tabletool:hover": {
      "opacity": "1",
      "background": "color-mix(in srgb, var(--color-primary, #2563eb) 10%, transparent)",
    },
    ".cm-lp-tabletool.danger:hover, .cm-lp-tabletool.armed": {
      "opacity": "1",
      "color": "#dc2626",
      "background": "color-mix(in srgb, #dc2626 10%, transparent)",
    },
    ".cm-lp-tabletool-icon": {
      "display": "block",
      "width": "16px",
      "height": "16px",
      "background": "currentColor",
      "-webkit-mask-image": "var(--icon-url)",
      "mask-image": "var(--icon-url)",
      "-webkit-mask-repeat": "no-repeat",
      "mask-repeat": "no-repeat",
      "-webkit-mask-position": "center",
      "mask-position": "center",
      "-webkit-mask-size": "contain",
      "mask-size": "contain",
    },
    ".cm-lp-tabletool-sep": {
      "width": "1px",
      "height": "16px",
      "flex": "none",
      "background": "var(--color-border, #e4e4e7)",
      "margin": "0 2px",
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
      "min-width": "64px",
      "height": "36px",
      "vertical-align": "middle",
      "text-align": "left",
    },
    ".cm-lp-tbl th": {
      "background": "color-mix(in srgb, var(--color-primary, #2563eb) 7%, transparent)",
      "font-weight": "600",
    },
    ".cm-lp-tbl tr[data-row]": { "cursor": "text" },
    ".cm-lp-tbl .cm-lp-row-editing th, .cm-lp-tbl .cm-lp-row-editing td": {
      "background": "color-mix(in srgb, var(--color-primary, #2563eb) 9%, transparent)",
    },
    ".cm-lp-tbl th[contenteditable=true], .cm-lp-tbl td[contenteditable=true]": {
      "cursor": "text",
      "outline": "none",
      "white-space": "normal",
      "user-select": "text",
    },
    ".cm-lp-tbl .cm-lp-cell-source": {
      "font-family": "var(--font-mono, monospace)",
      "font-weight": "400",
    },
    ".cm-lp-tbl th[contenteditable=true]:focus, .cm-lp-tbl td[contenteditable=true]:focus": {
      "box-shadow": "inset 0 0 0 2px color-mix(in srgb, var(--color-primary, #2563eb) 45%, transparent)",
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
