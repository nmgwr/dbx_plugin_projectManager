// Agent 动作协议解析（纯函数，不依赖 Svelte/RPC，便于独立单测）。
// 协议：{"action":"tool","tool":"...","args":{...},"note":"..."} 或 {"action":"final","text":"Markdown"}。
// 安全原则：被截断的工具调用绝不自动执行（防止把半截 content 写进用户文档），只允许修复救回 final 文本。

// 容错 JSON.parse：模型常在字符串值里直接写未转义的换行/制表符或尾随逗号，
// 标准 JSON.parse 会整段拒绝；先原样解析，失败后仅在字符串内部转义控制字符、在字符串外部去尾随逗号。
function looseJsonParse(str) {
  try { return JSON.parse(str); } catch {}
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === "\\") { out += ch; esc = true; continue; }
      if (ch === '"') { out += ch; inStr = false; continue; }
      if (ch === "\n") { out += "\\n"; continue; }
      if (ch === "\r") { out += "\\r"; continue; }
      if (ch === "\t") { out += "\\t"; continue; }
      const code = ch.charCodeAt(0);
      if (code < 0x20) { out += "\\u" + code.toString(16).padStart(4, "0"); continue; }
      out += ch;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === ",") {
      let j = i + 1;
      while (j < str.length && /\s/.test(str[j])) j++;
      if (str[j] === "}" || str[j] === "]") continue;
    }
    out += ch;
  }
  return JSON.parse(out);
}

function scanBalanced(text, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (esc) { esc = false; continue; }
    if (ch === "\\") { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

// 把不完整 JSON 片段补齐引号与括号；失败则逐步回退到最后一个完整值/逗号边界重试。
function tryCompleteJsonFragment(fragment) {
  let frag = fragment;
  for (let attempt = 0; attempt < 40 && frag.length > 2; attempt++) {
    const stack = [];
    let inStr = false;
    let esc = false;
    for (let i = 0; i < frag.length; i++) {
      const ch = frag[i];
      if (esc) { esc = false; continue; }
      if (inStr && ch === "\\") { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === "{" || ch === "[") stack.push(ch);
      else if (ch === "}" || ch === "]") stack.pop();
    }
    let tail = inStr ? '"' : "";
    for (let i = stack.length - 1; i >= 0; i--) tail += stack[i] === "{" ? "}" : "]";
    try {
      return looseJsonParse(frag + tail);
    } catch {
      const cut = Math.max(frag.lastIndexOf(","), frag.lastIndexOf("{"));
      if (cut <= 0) break;
      frag = frag.slice(0, cut + (frag[cut] === "{" ? 1 : 0));
    }
  }
  return null;
}

function salvageTruncatedFinal(text) {
  let i = text.indexOf("{");
  while (i >= 0) {
    const obj = tryCompleteJsonFragment(text.slice(i));
    if (obj && obj.action === "final" && typeof obj.text === "string" && obj.text.trim()) {
      return { action: "final", text: obj.text.trim(), repaired: true };
    }
    i = text.indexOf("{", i + 1);
  }
  const tagStart = text.search(/<final(?:_answer)?>/);
  if (tagStart >= 0 && !/<\/final(?:_answer)?>/.test(text)) {
    const inner = text.slice(text.slice(tagStart).indexOf(">") + tagStart + 1).trim();
    if (inner.length > 10 && !inner.startsWith("{")) return { action: "final", text: inner, repaired: true };
  }
  return null;
}

export function looksLikeBrokenJson(text) {
  const s = String(text || "");
  return s.includes("```json") || s.includes('"action"') || s.includes('"tool"') || s.trimStart().startsWith("{");
}

export function parseAction(raw) {
  const text = String(raw ?? "");
  if (!text.trim()) return null;

  // 1. 平衡括号扫描收集完整 JSON 对象，按出现顺序取第一个有效动作（排查经验 #24/#28）。
  const actions = [];
  let i = text.indexOf("{");
  while (i >= 0) {
    const j = scanBalanced(text, i);
    if (j < 0) break;
    try {
      const obj = looseJsonParse(text.slice(i, j));
      if (obj && (obj.action === "final" || obj.action === "tool")) actions.push(obj);
    } catch {
      // 跳过坏块继续找
    }
    i = text.indexOf("{", j);
  }
  for (const a of actions) {
    if (a.action === "tool" && typeof a.tool === "string") {
      return { action: "tool", tool: a.tool, args: a.args && typeof a.args === "object" ? a.args : {}, note: String(a.note ?? ""), extraActions: actions.length - 1 };
    }
    if (a.action === "final" && typeof a.text === "string" && a.text.trim()) {
      return { action: "final", text: a.text, extraActions: actions.length - 1 };
    }
  }

  // 2. 完整标签兜底。
  const fm = text.match(/<final(?:_answer)?>([\s\S]*?)<\/final(?:_answer)?>/);
  if (fm && fm[1].trim().length > 2) return { action: "final", text: fm[1].trim() };

  // 3. 截断恢复（只恢复 final 文本；残缺 tool 一律不恢复执行，交给上层格式纠错重试）。
  return salvageTruncatedFinal(text);
}
