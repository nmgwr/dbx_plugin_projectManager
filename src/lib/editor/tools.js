// MdEditor 工具栏：工具定义与插入动作。
// 工具集可按组件参数裁剪，用户还能通过设置按钮自定义（见 doc/交互设计.md）。

// 每个动作接收 EditorView，直接 dispatch 修改。
function linePrefix(view, prefix) {
  const { state } = view;
  const changes = [];
  const seen = new Set();
  for (const range of state.selection.ranges) {
    const from = state.doc.lineAt(range.from);
    const to = state.doc.lineAt(range.to);
    for (let pos = from.from; pos <= to.from; ) {
      const line = state.doc.lineAt(pos);
      if (!seen.has(line.from)) {
        seen.add(line.from);
        const text = line.text;
        if (text.startsWith(prefix)) {
          changes.push({ from: line.from, to: line.from + prefix.length });
        } else {
          changes.push({ from: line.from, insert: prefix });
        }
      }
      pos = line.to + 1;
      if (pos > state.doc.length) break;
    }
  }
  view.dispatch({ changes, scrollIntoView: true });
  view.focus();
}

function heading(view, level) {
  const { state } = view;
  const changes = [];
  const seen = new Set();
  const want = "#".repeat(level) + " ";
  for (const range of state.selection.ranges) {
    const from = state.doc.lineAt(range.from);
    const to = state.doc.lineAt(range.to);
    for (let pos = from.from; pos <= to.from; ) {
      const line = state.doc.lineAt(pos);
      if (!seen.has(line.from)) {
        seen.add(line.from);
        const m = line.text.match(/^(#{1,6})\s/);
        if (m && m[0] === want) {
          changes.push({ from: line.from, to: line.from + m[0].length });
        } else if (m) {
          changes.push({ from: line.from, to: line.from + m[0].length, insert: want });
        } else {
          changes.push({ from: line.from, insert: want });
        }
      }
      pos = line.to + 1;
      if (pos > state.doc.length) break;
    }
  }
  view.dispatch({ changes, scrollIntoView: true });
  view.focus();
}

function wrap(view, mark) {
  const { state } = view;
  const sel = state.selection.main;
  const text = state.sliceDoc(sel.from, sel.to);
  const before = state.sliceDoc(Math.max(0, sel.from - mark.length), sel.from);
  const after = state.sliceDoc(sel.to, sel.to + mark.length);
  if (before === mark && after === mark) {
    // 已包裹则解开
    view.dispatch({
      changes: [
        { from: sel.from - mark.length, to: sel.from },
        { from: sel.to, to: sel.to + mark.length },
      ],
    });
  } else {
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: mark + text + mark },
      selection: { anchor: sel.from + mark.length, head: sel.to + mark.length },
    });
  }
  view.focus();
}

function insertLink(view, linkText, linkUrl) {
  const { state } = view;
  const sel = state.selection.main;
  const text = state.sliceDoc(sel.from, sel.to) || linkText;
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert: `[${text}](${linkUrl})` },
    selection: { anchor: sel.from + text.length + 3, head: sel.from + text.length + 3 + linkUrl.length },
    scrollIntoView: true,
  });
  view.focus();
}

function insertBlock(view, text) {
  const { state } = view;
  const sel = state.selection.main;
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert: text },
    scrollIntoView: true,
  });
  view.focus();
}

// 全部工具。id 稳定（用户自定义记录的是 id）。
export const ALL_TOOLS = [
  { id: "heading", icon: "H", kind: "heading" },
  { id: "bold", icon: "B", run: (v) => wrap(v, "**") },
  { id: "italic", icon: "I", run: (v) => wrap(v, "*") },
  { id: "strike", icon: "S̶", run: (v) => wrap(v, "~~") },
  { id: "mark", icon: "M", run: (v) => wrap(v, "==") },
  { id: "ul", icon: "•≡", run: (v) => linePrefix(v, "- ") },
  { id: "ol", icon: "1≡", run: (v) => linePrefix(v, "1. ") },
  { id: "task", icon: "☑", run: (v) => linePrefix(v, "- [ ] ") },
  { id: "quote", icon: "❝", run: (v) => linePrefix(v, "> ") },
  { id: "code", icon: "</>", run: (v) => wrap(v, "`") },
  { id: "codeblock", icon: "{ }", run: (v) => insertBlock(v, "\n```\n\n```\n") },
  { id: "link", icon: "🔗", kind: "link" },
  { id: "image", icon: "🖼", kind: "image" }, // 选图/粘贴插图，存 数据目录/files/images/，逻辑在 MdEditor
  { id: "table", icon: "▦", run: (v) => insertBlock(v, "\n|  |  |\n| --- | --- |\n|  |  |\n") },
  { id: "hr", icon: "—", run: (v) => insertBlock(v, "\n\n---\n\n") },
];

export const TOOL_MAP = Object.fromEntries(ALL_TOOLS.map((tool) => [tool.id, tool]));

export function runTool(view, toolId, ctx) {
  const tool = TOOL_MAP[toolId];
  if (!tool) return;
  if (tool.kind === "heading") {
    heading(view, ctx?.level ?? 1);
  } else if (tool.kind === "link") {
    insertLink(view, ctx?.text ?? "链接文字", ctx?.url ?? "https://");
  } else {
    tool.run(view);
  }
}
