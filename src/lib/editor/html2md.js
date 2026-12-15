// 粘贴富文本 → Markdown 的轻量转换（参考 uTools「Markdown 笔记」的粘贴体验）。
// 覆盖常见结构：标题/加粗/斜体/删除线/行内代码/链接/图片/列表/引用/代码块/表格/换行。
// 只处理语义标签，样式全部丢弃；认不出的结构按文本保留，保证不丢内容。

function text(node) {
  return node.textContent ?? "";
}

function children(node) {
  return Array.from(node.childNodes);
}

function inline(node) {
  return children(node).map((n) => {
    if (n.nodeType === Node.TEXT_NODE) return n.textContent.replace(/\s+/g, " ");
    if (n.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = n.tagName.toLowerCase();
    const inner = inline(n);
    if (tag === "span" && n.classList.contains("md-math")) {
      const source = n.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? text(n);
      return `$${source}$`;
    }
    switch (tag) {
      case "b": case "strong": return inner.trim() ? `**${inner.trim()}**` : inner;
      case "i": case "em": return inner.trim() ? `*${inner.trim()}*` : inner;
      case "s": case "del": case "strike": return inner.trim() ? `~~${inner.trim()}~~` : inner;
      case "code": return `\`${text(n).trim()}\``;
      case "a": {
        const href = n.getAttribute("href") ?? "";
        const label = inner.trim() || href;
        return href && !href.startsWith("javascript:") ? `[${label}](${href})` : label;
      }
      case "img": {
        const src = n.getAttribute("src") ?? "";
        const alt = n.getAttribute("alt") ?? "图片";
        return /^https?:|^data:image\//.test(src) ? `![${alt}](${src})` : "";
      }
      case "br": return "  \n";
      case "u": return `<u>${inner}</u>`;
      case "span": case "font": case "mark":
        return tag === "mark" ? `==${inner.trim()}==` : inner;
      default:
        return inner;
    }
  }).join("");
}

function listMd(node, depth, ordered) {
  const out = [];
  for (const li of children(node)) {
    if (li.tagName?.toLowerCase() !== "li") continue;
    const pad = "  ".repeat(depth);
    let body = "";
    const subs = [];
    for (const c of children(li)) {
      const tag = c.tagName?.toLowerCase();
      if (tag === "ul" || tag === "ol") subs.push(c);
      else body += c.nodeType === Node.TEXT_NODE ? c.textContent : inline(c);
    }
    // 待办：<li><input type=checkbox checked> 文本
    const box = li.querySelector(":scope > input[type=checkbox]");
    const mark = ordered ? `${out.filter((l) => l.startsWith(pad)).length + 1}. ` : "- ";
    const task = box ? `[${box.checked || box.hasAttribute("checked") ? "x" : " "}] ` : "";
    out.push(pad + mark + task + body.trim());
    for (const s of subs) out.push(listMd(s, depth + 1, s.tagName.toLowerCase() === "ol"));
  }
  return out.join("\n");
}

function tableMd(node) {
  const rows = Array.from(node.querySelectorAll("tr")).map((tr) =>
    Array.from(tr.querySelectorAll("th,td")).map((c) => inline(c).trim().replace(/\|/g, "\\|"))
  );
  if (rows.length === 0) return "";
  const head = rows[0];
  const sep = head.map(() => "---");
  const line = (r) => "| " + r.join(" | ") + " |";
  return [line(head), line(sep), ...rows.slice(1).map(line)].join("\n");
}

function block(node) {
  const out = [];
  for (const n of children(node)) {
    if (n.nodeType === Node.TEXT_NODE) {
      const t = n.textContent.trim();
      if (t) out.push(t);
      continue;
    }
    if (n.nodeType !== Node.ELEMENT_NODE) continue;
    const tag = n.tagName.toLowerCase();
    const h = tag.match(/^h([1-6])$/);
    if (h) { out.push("#".repeat(Number(h[1])) + " " + inline(n).trim()); continue; }
    switch (tag) {
      case "p": { const t = inline(n).trim(); if (t) out.push(t); break; }
      case "ul": case "ol": out.push(listMd(n, 0, tag === "ol")); break;
      case "blockquote": out.push(block(n).split("\n").map((l) => "> " + l).join("\n")); break;
      case "pre": out.push("```\n" + text(n).replace(/\n$/, "") + "\n```"); break;
      case "table": { const t = tableMd(n); if (t) out.push(t); break; }
      case "hr": out.push("---"); break;
      case "div": case "section": case "article": case "main": case "figure": case "li": {
        const t = block(n); if (t.trim()) out.push(t); break;
      }
      default: { const t = inline(n).trim(); if (t) out.push(t); }
    }
  }
  return out.join("\n\n");
}

export function htmlInlineToMd(html) {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    return inline(doc.body).replace(/\s*\n\s*/g, " ").trim();
  } catch {
    return "";
  }
}

// 入口：HTML 字符串 → Markdown；解析失败返回空串（调用方回退纯文本粘贴）
export function htmlToMd(html) {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    return block(doc.body).trim();
  } catch {
    return "";
  }
}
