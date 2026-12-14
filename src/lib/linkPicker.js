function linkedIds(linked) {
  return new Set((linked ?? []).map((item) => item.id));
}

export function filterLinkCandidates(items, linked, query, titleKey) {
  const linkedIdSet = linkedIds(linked);
  const q = query.trim().toLocaleLowerCase();
  return items.filter((item) => {
    if (linkedIdSet.has(item.id)) return false;
    return !q || String(item[titleKey] ?? "").toLocaleLowerCase().includes(q);
  });
}

function sortedChildren(items, parentKey, parentId) {
  return items
    .filter((item) => (item[parentKey] ?? null) === parentId)
    .sort((a, b) => a.sort - b.sort);
}

export function docLinkTreeRows(nodes, linked, expanded) {
  const linkedIdSet = linkedIds(linked);
  const rows = [];
  function walk(parentId, depth) {
    for (const node of sortedChildren(nodes, "parentId", parentId)) {
      if (node.isFolder) {
        rows.push({ kind: "folder", node, depth });
        if (expanded.has(node.id)) walk(node.id, depth + 1);
      } else if (!linkedIdSet.has(node.id)) {
        rows.push({ kind: "doc", node, depth });
      }
    }
  }
  walk(null, 0);
  return rows;
}

export function assetLinkTreeRows(folders, files, linked, expanded) {
  const linkedIdSet = linkedIds(linked);
  const rows = [];
  function walk(parentId, depth) {
    for (const folder of sortedChildren(folders, "parentId", parentId)) {
      rows.push({ kind: "folder", node: folder, depth });
      if (expanded.has(folder.id)) walk(folder.id, depth + 1);
    }
    for (const file of sortedChildren(files, "folderId", parentId)) {
      if (!linkedIdSet.has(file.id)) rows.push({ kind: "asset", node: file, depth });
    }
  }
  walk(null, 0);
  return rows;
}
