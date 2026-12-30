// 看板卡片字段自定义（issue #3 / 需求池 F-001）。
// 默认配置与原有卡片展示保持一致（描述默认不显示，避免老用户升级后卡片突然变高）。

export const CARD_STORAGE_KEY = "board.cardFields";
export const DESCRIPTION_PREVIEW_MAX = 30;

export const DEFAULT_CARD_FIELDS = Object.freeze({
  description: false,
  labels: true,
  assignee: true,
  subtasks: true,
  priority: true,
  dueDate: true,
  commentCount: true,
  linkCount: true,
});

export const CARD_FIELD_DEFS = [
  { key: "description", labelKey: "cardFieldDescription" },
  { key: "labels", labelKey: "cardFieldLabels" },
  { key: "assignee", labelKey: "cardFieldAssignee" },
  { key: "subtasks", labelKey: "cardFieldSubtasks" },
  { key: "priority", labelKey: "cardFieldPriority" },
  { key: "dueDate", labelKey: "cardFieldDueDate" },
  { key: "commentCount", labelKey: "cardFieldComments" },
  { key: "linkCount", labelKey: "cardFieldLinks" },
];

export function normalizeCardFields(raw) {
  const out = { ...DEFAULT_CARD_FIELDS };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const key of Object.keys(DEFAULT_CARD_FIELDS)) {
      if (typeof raw[key] === "boolean") out[key] = raw[key];
    }
  }
  return out;
}

export function plainDescriptionText(md) {
  if (typeof md !== "string" || !md.trim()) return "";
  let s = md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ");
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/<[^>]+>/g, " ");

  const lines = [];
  for (const rawLine of s.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(\|?[\s:|-]+\|?)$/.test(trimmed) && /[-:]/.test(trimmed)) continue;
    const cleaned = rawLine
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^\s*(?:#{1,6}\s+|>\s*|(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?)/, "")
      .replace(/\|/g, " ")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/==([^=]+)==/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/(^|[\s([{"'“‘])\*([^*\s][^*]*?)\*(?=$|[\s)\]},.!?，。！？：；"'”’])/gm, "$1$2")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) lines.push(cleaned);
  }
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

export function descriptionPreview(md, max = DESCRIPTION_PREVIEW_MAX) {
  const plain = plainDescriptionText(md);
  if (!plain) return "";
  const limit = Math.max(1, Math.floor(max) || DESCRIPTION_PREVIEW_MAX);
  const chars = Array.from(plain);
  return chars.length > limit ? chars.slice(0, limit).join("") + "…" : plain;
}

export function hasVisibleCardBadges(task, fields) {
  const f = normalizeCardFields(fields);
  return !!(
    (f.labels && (task.labels?.length ?? 0) > 0) ||
    (f.assignee && task.assignee) ||
    (f.subtasks && (task.subtaskTotal ?? 0) > 0) ||
    (f.commentCount && (task.commentCount ?? 0) > 0) ||
    (f.linkCount && (task.linkCount ?? 0) > 0) ||
    (f.dueDate && task.dueDate)
  );
}
