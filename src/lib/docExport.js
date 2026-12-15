import { fileTransfer, rpc } from "./bridge.js";
import { getImageDataUrl } from "./editor/livePreview.js";
import { jsPDF } from "jspdf";

const localImagePattern = /!\[[^\]\n]*\]\(\s*<?(dbx-img:[A-Za-z0-9._-]+)>?\s*\)/g;
const anyImagePattern = /!\[([^\]\n]*)\]\(\s*<?([^\s>)]+)>?\s*\)/g;

export function localImageRefs(content) {
  const matches = String(content ?? "").matchAll(localImagePattern);
  return [...new Set(Array.from(matches, (match) => match[1]))];
}

async function saveBytes(name, bytes, contentType) {
  const ft = fileTransfer();
  if (!ft?.beginSave) {
    const url = URL.createObjectURL(new Blob([bytes], { type: contentType }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { cancelled: false, filePath: null };
  }
  const target = await ft.beginSave({ name, size: bytes.length, contentType });
  if (!target) return { cancelled: true };
  try {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    await ft.write(target.handleId, 0, btoa(bin));
    await ft.finish(target.handleId);
    return { cancelled: false, filePath: target.path ?? null };
  } catch (error) {
    try { await ft.cancel(target.handleId); } catch { /* 保留原始错误 */ }
    throw error;
  }
}

export async function exportMarkdown(title, content) {
  const name = (title || "未命名文档") + ".md";
  if (localImageRefs(content).length === 0) {
    return saveBytes(name, new TextEncoder().encode(content), "text/markdown");
  }
  const picked = await rpc("system/pickDirectory");
  if (picked.cancelled) return { cancelled: true };
  const result = await rpc("doc/exportMarkdown", { title, content, directory: picked.dir });
  return { cancelled: false, ...result };
}

function plainInline(text) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<\/?u>/g, "")
    .replace(/(\*\*|__|~~|==|`)/g, "")
    .replace(/\$/g, "")
    .replace(/\*/g, "");
}

function wrapCanvasText(context, text, maxWidth) {
  const lines = [];
  let current = "";
  for (const char of text) {
    if (current && context.measureText(current + char).width > maxWidth) {
      lines.push(current.trimEnd());
      current = char === " " ? "" : char;
    } else {
      current += char;
    }
  }
  lines.push(current);
  return lines.length ? lines : [""];
}

function splitTableRow(line) {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|")) text = text.slice(0, -1);
  return text.split("|").map((cell) => plainInline(cell.trim()));
}

async function loadImage(src, localImages) {
  const source = localImages.get(src) ?? src;
  const image = new Image();
  if (/^https?:/i.test(src)) image.crossOrigin = "anonymous";
  const loaded = new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = () => reject(new Error("image load failed"));
  });
  image.src = source;
  await Promise.race([
    loaded,
    new Promise((_, reject) => setTimeout(() => reject(new Error("image load timed out")), 8000)),
  ]);
  return image;
}

async function loadPdfImages(content) {
  const refs = localImageRefs(content);
  const localImages = new Map(await Promise.all(refs.map(async (ref) => [ref, await getImageDataUrl(ref)])));
  const sources = [...new Set(Array.from(String(content).matchAll(anyImagePattern), (match) => match[2]))];
  const loaded = await Promise.all(sources.map(async (src) => {
    try {
      return [src, await loadImage(src, localImages)];
    } catch (error) {
      if (localImages.has(src)) throw error;
      return [src, null];
    }
  }));
  return new Map(loaded);
}

function buildPdfOperations(content, images) {
  const measure = document.createElement("canvas").getContext("2d");
  const operations = [];
  const pageWidth = 794;
  const margin = 40;
  const contentWidth = pageWidth - margin * 2;
  let y = margin;

  function text(value, { size = 14, weight = 400, family = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif', color = "#18181b", x = margin, width = contentWidth, lineHeight = size * 1.65, gap = 8 } = {}) {
    const font = `${weight} ${size}px ${family}`;
    measure.font = font;
    const lines = wrapCanvasText(measure, plainInline(value), width);
    for (const line of lines) {
      operations.push({ type: "text", text: line, x, y: y + size, font, color });
      y += lineHeight;
    }
    y += gap;
  }

  function image(image, alt) {
    if (!image) {
      text(`[图片：${alt || "无法加载"}]`, { color: "#71717a", gap: 12 });
      return;
    }
    const width = contentWidth;
    const height = image.naturalHeight * width / image.naturalWidth;
    operations.push({ type: "image", image, x: margin, y, width, height });
    y += height + 16;
  }

  function table(rows) {
    if (!rows.length) return;
    const columns = Math.max(...rows.map((row) => row.length));
    const cellWidth = contentWidth / columns;
    rows.forEach((row, rowIndex) => {
      const cells = [];
      let lineCount = 1;
      measure.font = `${rowIndex === 0 ? 600 : 400} 12px -apple-system, "PingFang SC", sans-serif`;
      for (let column = 0; column < columns; column++) {
        const lines = wrapCanvasText(measure, row[column] ?? "", cellWidth - 12);
        lineCount = Math.max(lineCount, lines.length);
        cells.push(lines);
      }
      const rowHeight = lineCount * 19 + 10;
      cells.forEach((lines, column) => {
        const x = margin + column * cellWidth;
        operations.push({ type: "rect", x, y, width: cellWidth, height: rowHeight, fill: rowIndex === 0 ? "#f4f4f5" : "#ffffff", stroke: "#d4d4d8" });
        lines.forEach((line, index) => operations.push({ type: "text", text: line, x: x + 6, y: y + 20 + index * 19, font: measure.font, color: "#18181b" }));
      });
      y += rowHeight;
    });
    y += 16;
  }

  const lines = String(content ?? "").replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      y += 8;
      continue;
    }
    if (trimmed.startsWith("```")) {
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) code.push(lines[i++]);
      const startY = y;
      const codeLines = [];
      measure.font = '12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      for (const codeLine of code) codeLines.push(...wrapCanvasText(measure, codeLine, contentWidth - 20));
      operations.push({ type: "rect", x: margin, y: startY, width: contentWidth, height: codeLines.length * 20 + 20, fill: "#f4f4f5" });
      codeLines.forEach((codeLine) => {
        operations.push({ type: "text", text: codeLine, x: margin + 10, y: y + 20, font: measure.font, color: "#27272a" });
        y += 20;
      });
      y += 28;
      continue;
    }
    const imageMatch = trimmed.match(/^!\[([^\]]*)\]\(\s*<?([^\s>)]+)>?\s*\)$/);
    if (imageMatch) {
      image(images.get(imageMatch[2]), imageMatch[1]);
      continue;
    }
    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const size = [26, 22, 19, 17, 15, 14][heading[1].length - 1];
      text(heading[2], { size, weight: 700, lineHeight: size * 1.45, gap: 10 });
      continue;
    }
    if (trimmed.includes("|") && i + 1 < lines.length && /^\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1].trim()) && lines[i + 1].includes("-")) {
      const rows = [splitTableRow(trimmed)];
      i += 2;
      while (i < lines.length && lines[i].trim().includes("|") && lines[i].trim()) rows.push(splitTableRow(lines[i++]));
      i--;
      table(rows);
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      operations.push({ type: "line", x1: margin, y1: y, x2: margin + contentWidth, y2: y, color: "#d4d4d8" });
      y += 24;
      continue;
    }
    const task = trimmed.match(/^[-*+]\s+\[( |x|X)\]\s+(.*)$/);
    if (task) {
      text(`${task[1].toLowerCase() === "x" ? "☑" : "☐"} ${task[2]}`, { x: margin + 16, width: contentWidth - 16, gap: 2 });
      continue;
    }
    const list = trimmed.match(/^([-*+]|\d+\.)\s+(.*)$/);
    if (list) {
      text(`${/^\d/.test(list[1]) ? list[1] : "•"} ${list[2]}`, { x: margin + 16, width: contentWidth - 16, gap: 2 });
      continue;
    }
    if (trimmed.startsWith(">")) {
      text(trimmed.replace(/^>\s?/, ""), { x: margin + 12, width: contentWidth - 12, color: "#52525b" });
      continue;
    }
    text(trimmed);
  }
  return { operations, width: pageWidth, height: Math.ceil(y + margin) };
}

function renderPdfCanvas(content, images) {
  const { operations, width, height } = buildPdfOperations(content, images);
  const canvas = document.createElement("canvas");
  canvas.width = width * 2;
  canvas.height = height * 2;
  const context = canvas.getContext("2d");
  context.scale(2, 2);
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  for (const op of operations) {
    if (op.type === "text") {
      context.font = op.font;
      context.fillStyle = op.color;
      context.fillText(op.text, op.x, op.y);
    } else if (op.type === "image") {
      context.drawImage(op.image, op.x, op.y, op.width, op.height);
    } else if (op.type === "rect") {
      context.fillStyle = op.fill;
      context.fillRect(op.x, op.y, op.width, op.height);
      if (op.stroke) {
        context.strokeStyle = op.stroke;
        context.strokeRect(op.x, op.y, op.width, op.height);
      }
    } else if (op.type === "line") {
      context.strokeStyle = op.color;
      context.beginPath();
      context.moveTo(op.x1, op.y1);
      context.lineTo(op.x2, op.y2);
      context.stroke();
    }
  }
  return canvas;
}

export async function exportPdf(title, content) {
  const images = await loadPdfImages(content);
  const canvas = renderPdfCanvas(content, images);
  const pdf = new jsPDF({ orientation: "portrait", unit: "px", format: "a4", hotfixes: ["px_scaling"], compress: true });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const scale = pageWidth / canvas.width;
  const sourcePageHeight = pageHeight / scale;
  let page = 0;
  for (let sourceY = 0; sourceY < canvas.height; sourceY += sourcePageHeight) {
    const sliceHeight = Math.min(sourcePageHeight, canvas.height - sourceY);
    const pageCanvas = document.createElement("canvas");
    pageCanvas.width = canvas.width;
    pageCanvas.height = Math.ceil(sliceHeight);
    const context = pageCanvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, pageCanvas.width, pageCanvas.height);
    context.drawImage(canvas, 0, sourceY, canvas.width, sliceHeight, 0, 0, canvas.width, sliceHeight);
    if (page > 0) pdf.addPage();
    pdf.addImage(pageCanvas.toDataURL("image/jpeg", 0.94), "JPEG", 0, 0, pageWidth, pageCanvas.height * scale, undefined, "FAST");
    page++;
  }
  const bytes = new Uint8Array(pdf.output("arraybuffer"));
  return saveBytes((title || "未命名文档") + ".pdf", bytes, "application/pdf");
}
