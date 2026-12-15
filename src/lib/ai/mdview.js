import katex from "katex";

// 轻量 Markdown 渲染（助手气泡用）：先转义 HTML 再按块/行内转换。
// 支持：标题、加粗/斜体/删除线、行内代码、代码块、引用、无序/有序/待办列表、
// GFM 表格、分隔线、http(s) 链接。模型输出不可信，全程先转义（排查经验原则）。

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function mathToHtml(text, displayMode) {
  return katex.renderToString(String(text), { displayMode, throwOnError: false, strict: "ignore" });
}

export function mdInlineToHtml(text, images = null) {
  let out = escapeHtml(text);
  // 行内代码先占位（\x00 包裹的索引不会出现在转义文本里），防内部再被规则命中
  const codes = [];
  out = out.replace(/`([^`]+)`/g, (_, code) => {
    codes.push(`<code>${code}</code>`);
    return `\x00${codes.length - 1}\x00`;
  });
  out = out.replace(/\$([^$\n]+)\$/g, (_, math) => {
    codes.push(`<span class="md-math">${mathToHtml(math, false)}</span>`);
    return `\x00${codes.length - 1}\x00`;
  });
  out = out
    .replace(/&lt;u&gt;([\s\S]+?)&lt;\/u&gt;/g, "<u>$1</u>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/==([^=]+)==/g, "<mark>$1</mark>")
    // 图片：只放行 http(s)/data 源，其他引用降级为文本
    .replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+|data:image\/[^)\s]+)\)/g, '<img alt="$1" src="$2">')
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, alt, src) => {
      const resolved = images?.[src];
      return resolved && /^(https?:\/\/|data:image\/)/i.test(resolved)
        ? `<img alt="${alt}" src="${resolved}">`
        : `🖼 ${alt}`;
    })
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  return out.replace(/\x00(\d+)\x00/g, (_, i) => codes[Number(i)]);
}

function isTableSep(line) {
  return /^\|?[\s:|-]+\|[\s:|-]*$/.test(line.trim()) && line.includes("-");
}

function splitRow(line) {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  return t.split("|").map((c) => c.trim());
}

export function mdToHtml(md, images = null) {
  const lines = String(md ?? "").split("\n");
  const html = [];
  let i = 0;
  let para = [];

  const flushPara = () => {
    if (para.length) {
      html.push(`<p>${para.map((line) => mdInlineToHtml(line, images)).join("<br>")}</p>`);
      para = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // 公式块
    if (trimmed.startsWith("$$")) {
      flushPara();
      let math = trimmed.slice(2);
      if (math.endsWith("$$") && math.length >= 2) {
        math = math.slice(0, -2);
      } else {
        const buf = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith("$$")) buf.push(lines[i++]);
        math += (math ? "\n" : "") + buf.join("\n");
      }
      html.push(`<div class="md-math-block">${mathToHtml(math, true)}</div>`);
      i++;
      continue;
    }
    // 代码块
    if (trimmed.startsWith("```")) {
      flushPara();
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        buf.push(lines[i]);
        i++;
      }
      i++; // skip closing fence
      html.push(`<pre><code>${escapeHtml(buf.join("\n"))}</code></pre>`);
      continue;
    }
    // 空行
    if (!trimmed) {
      flushPara();
      i++;
      continue;
    }
    // 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushPara();
      html.push("<hr>");
      i++;
      continue;
    }
    // 标题
    const h = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara();
      const level = h[1].length;
      html.push(`<h${level}>${mdInlineToHtml(h[2], images)}</h${level}>`);
      i++;
      continue;
    }
    // 引用
    if (trimmed.startsWith(">")) {
      flushPara();
      const buf = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        buf.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      html.push(`<blockquote>${buf.map((line) => mdInlineToHtml(line, images)).join("<br>")}</blockquote>`);
      continue;
    }
    // 表格：当前行含 | 且下一行是分隔行
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flushPara();
      const head = splitRow(trimmed);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes("|") && lines[i].trim() !== "") {
        rows.push(splitRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${head.map((c) => `<th>${mdInlineToHtml(c, images)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${mdInlineToHtml(c, images)}</td>`).join("")}</tr>`).join("")}</tbody>`;
      html.push(`<table>${thead}${tbody}</table>`);
      continue;
    }
    // 列表：连续 ul/ol/task 项
    const liMatch = trimmed.match(/^([-*+]|\d+\.)\s+(.*)$/) || trimmed.match(/^[-*+]\s+\[( |x|X)\]\s+(.*)$/);
    if (liMatch || /^[-*+]\s+\[( |x|X)\]/.test(trimmed)) {
      flushPara();
      const items = [];
      let ordered = /^\d+\./.test(trimmed);
      while (i < lines.length) {
        const t = lines[i].trim();
        const taskM = t.match(/^[-*+]\s+\[( |x|X)\]\s+(.*)$/);
        const m = t.match(/^([-*+]|\d+\.)\s+(.*)$/);
        if (taskM) {
          items.push(`<li class="task ${taskM[1].toLowerCase() === "x" ? "done" : ""}">${mdInlineToHtml(taskM[2], images)}</li>`);
          i++;
        } else if (m) {
          items.push(`<li>${mdInlineToHtml(m[2], images)}</li>`);
          i++;
        } else break;
      }
      html.push(`<${ordered ? "ol" : "ul"}>${items.join("")}</${ordered ? "ol" : "ul"}>`);
      continue;
    }
    // 普通段落行
    para.push(trimmed);
    i++;
  }
  flushPara();
  return html.join("");
}
