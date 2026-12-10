package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// AI 全文检索（v3 架构）：插件自己做"先查标题再读内容"——确定性检索代替模型规划。
// 任务（标题/描述）、文档（标题/正文）、资料（文件名/可提取正文）统一 LIKE 匹配，
// 返回带上下文片段的命中结果，供单轮问答使用（见 doc/AI功能规划.md）。

const (
	aiSearchMaxHitsDefault = 20
	aiSearchMaxHitsCap     = 30
	aiDocReadCap           = 256 * 1024 // 文档正文读取上限
	aiAssetExtractCap      = 32 * 1024  // 资料提取上限
	aiAssetContentScanCap  = 400        // 参与正文检索的资料文件上限
	aiDocScanCap           = 400        // 参与正文检索的文档上限
	snippetRadius          = 160        // 命中点两侧保留的字符数（按 rune）
)

type aiSearchHit struct {
	Kind    string `json:"kind"` // task | doc | asset
	ID      string `json:"id"`
	Title   string `json:"title"`
	Source  string `json:"source"` // name | content
	Snippet string `json:"snippet"`
}

func lowerText(s string) string { return strings.ToLower(s) }

// findSnippet 返回命中点上下文片段（按 rune 安全切分，带省略号）。
func findSnippet(text string, keywords []string, radius int) string {
	lower := lowerText(text)
	idx := -1
	kwLen := 0
	for _, kw := range keywords {
		k := lowerText(kw)
		if k == "" {
			continue
		}
		if i := strings.Index(lower, k); i >= 0 {
			idx = i
			kwLen = len([]rune(k))
			break
		}
	}
	if idx < 0 {
		r := []rune(text)
		if len(r) > radius {
			return string(r[:radius]) + "…"
		}
		return text
	}
	runes := []rune(text)
	// byte idx → rune idx
	byteToRune := len([]rune(text[:idx]))
	start := byteToRune - radius
	if start < 0 {
		start = 0
	}
	end := byteToRune + kwLen + radius
	if end > len(runes) {
		end = len(runes)
	}
	prefix := ""
	if start > 0 {
		prefix = "…"
	}
	suffix := ""
	if end < len(runes) {
		suffix = "…"
	}
	return prefix + string(runes[start:end]) + suffix
}

func anyKeywordMatch(text string, keywords []string) bool {
	lower := lowerText(text)
	for _, kw := range keywords {
		if strings.Contains(lower, lowerText(kw)) {
			return true
		}
	}
	return false
}

func (s *Service) AISearch(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string   `json:"workspaceId"`
		Keywords    []string `json:"keywords"`
		MaxHits     int      `json:"maxHits"`
		Scope       string   `json:"scope"` // all(默认) | tasks | docs | assets —— AI 助手按当前栏目裁剪检索范围
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	kws := []string{}
	seen := map[string]bool{}
	for _, kw := range in.Keywords {
		kw = strings.TrimSpace(kw)
		if len([]rune(kw)) < 1 || seen[kw] {
			continue
		}
		seen[kw] = true
		kws = append(kws, kw)
	}
	if len(kws) == 0 {
		return nil, invalidParams("keywords are required")
	}
	if in.MaxHits <= 0 || in.MaxHits > aiSearchMaxHitsCap {
		in.MaxHits = aiSearchMaxHitsDefault
	}

	// 范围裁剪：tasks = 任务 + 任务关联过的文档/资料；docs/assets = 仅本栏目。
	scope := in.Scope
	withTasks := scope == "" || scope == "all" || scope == "tasks"
	withDocs := scope == "" || scope == "all" || scope == "docs" || scope == "tasks"
	withAssets := scope == "" || scope == "all" || scope == "assets" || scope == "tasks"
	var linkedDocs, linkedAssets map[string]bool
	if scope == "tasks" {
		var lerr error
		linkedDocs, linkedAssets, lerr = s.taskLinkedIDs(in.WorkspaceID)
		if lerr != nil {
			return nil, internalError(lerr)
		}
	}

	hits := []aiSearchHit{}
	seenID := map[string]bool{}
	notes := []string{}
	push := func(h aiSearchHit) bool {
		key := h.Kind + "/" + h.ID
		if seenID[key] || len(hits) >= in.MaxHits {
			return false
		}
		seenID[key] = true
		hits = append(hits, h)
		return true
	}

	// ---- 任务：标题/描述 ----
	if withTasks {
		rows, err := s.store.db.Query(
			`SELECT id, title, description_md FROM tasks WHERE workspace_id = ? AND deleted_at IS NULL`, in.WorkspaceID)
		if err != nil {
			return nil, internalError(err)
		}
		for rows.Next() {
			var id, title, desc string
			if rows.Scan(&id, &title, &desc) != nil {
				continue
			}
			if anyKeywordMatch(title, kws) {
				push(aiSearchHit{Kind: "task", ID: id, Title: title, Source: "name", Snippet: title})
			} else if anyKeywordMatch(desc, kws) {
				push(aiSearchHit{Kind: "task", ID: id, Title: title, Source: "content", Snippet: findSnippet(desc, kws, snippetRadius)})
			}
		}
		rows.Close()
	}

	// ---- 文档：标题/正文 ----
	if withDocs {
		docRows, err := s.store.db.Query(
			`SELECT id, title, is_folder FROM docs WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY sort`, in.WorkspaceID)
		if err != nil {
			return nil, internalError(err)
		}
		type docRow struct{ id, title string }
		docs := []docRow{}
		for docRows.Next() {
			var id, title string
			var folder int
			if docRows.Scan(&id, &title, &folder) != nil {
				continue
			}
			if folder != 0 {
				continue
			}
			docs = append(docs, docRow{id, title})
		}
		docRows.Close()
		if len(docs) > aiDocScanCap {
			notes = append(notes, "文档正文检索仅覆盖前 400 篇")
			docs = docs[:aiDocScanCap]
		}
		for _, d := range docs {
			if scope == "tasks" && !linkedDocs[d.id] {
				continue
			}
			if anyKeywordMatch(d.title, kws) {
				push(aiSearchHit{Kind: "doc", ID: d.id, Title: d.title, Source: "name", Snippet: d.title})
				continue
			}
			b, err := os.ReadFile(s.docPath(d.id))
			if err != nil || len(b) == 0 {
				continue
			}
			if len(b) > aiDocReadCap {
				b = b[:aiDocReadCap]
			}
			content := string(b)
			if anyKeywordMatch(content, kws) {
				push(aiSearchHit{Kind: "doc", ID: d.id, Title: d.title, Source: "content", Snippet: findSnippet(content, kws, snippetRadius)})
			}
		}

	}

	// ---- 资料文件夹名命中（列出其中的文件清单供 AI 参考）----
	// 任务范围不含文件夹（文件夹不能被任务关联）。
	if withAssets && scope != "tasks" {
		folderRows, err := s.store.db.Query(
			`SELECT f.id, f.name,
		 (SELECT COUNT(*) FROM assets a WHERE a.folder_id = f.id AND a.deleted_at IS NULL),
		 (SELECT GROUP_CONCAT(a.name, '、') FROM (SELECT name FROM assets WHERE folder_id = f.id AND deleted_at IS NULL LIMIT 10) a)
		 FROM asset_folders f WHERE f.workspace_id = ? AND f.deleted_at IS NULL`, in.WorkspaceID)
		if err != nil {
			return nil, internalError(err)
		}
		for folderRows.Next() {
			var id, name string
			var count int
			var children *string
			if folderRows.Scan(&id, &name, &count, &children) != nil {
				continue
			}
			if anyKeywordMatch(name, kws) {
				snippet := name
				if children != nil && *children != "" {
					snippet = fmt.Sprintf("%s（内含 %d 个文件：%s）", name, count, *children)
				} else {
					snippet = fmt.Sprintf("%s（内含 %d 个文件）", name, count)
				}
				push(aiSearchHit{Kind: "asset", ID: id, Title: "📁" + name, Source: "name", Snippet: snippet})
			}
		}
		folderRows.Close()
	}

	// ---- 资料：文件名命中 + 可提取正文命中 ----
	if withAssets {
		assetRows, err := s.store.db.Query(
			`SELECT id, name FROM assets WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC`, in.WorkspaceID)
		if err != nil {
			return nil, internalError(err)
		}
		type assetRow struct{ id, name string }
		contentScan := []assetRow{}
		for assetRows.Next() {
			var id, name string
			if assetRows.Scan(&id, &name) != nil {
				continue
			}
			if scope == "tasks" && !linkedAssets[id] {
				continue
			}
			if anyKeywordMatch(name, kws) {
				push(aiSearchHit{Kind: "asset", ID: id, Title: name, Source: "name", Snippet: name})
			} else {
				ext := strings.ToLower(filepath.Ext(name))
				if textExts[ext] || ext == ".docx" || ext == ".xlsx" || ext == ".doc" || ext == ".rtf" || ext == ".odt" || ext == ".pdf" {
					contentScan = append(contentScan, assetRow{id, name})
				}
			}
		}
		assetRows.Close()
		// 格式优先级：docx/xlsx/doc/rtf/pdf 等办公格式最可能装商务信息，优先扫描
		office := map[string]bool{".docx": true, ".xlsx": true, ".doc": true, ".rtf": true, ".odt": true, ".pdf": true}
		priority := []assetRow{}
		rest := []assetRow{}
		for _, a := range contentScan {
			if office[strings.ToLower(filepath.Ext(a.name))] {
				priority = append(priority, a)
			} else {
				rest = append(rest, a)
			}
		}
		contentScan = append(priority, rest...)
		if len(contentScan) > aiAssetContentScanCap {
			notes = append(notes, fmt.Sprintf("资料正文检索仅覆盖 %d 个文件（办公文档优先）", aiAssetContentScanCap))
			contentScan = contentScan[:aiAssetContentScanCap]
		}
		for _, a := range contentScan {
			if len(hits) >= in.MaxHits {
				break
			}
			res, perr := s.AssetReadText(mustJSON(map[string]any{"id": a.id, "maxBytes": aiAssetExtractCap}))
			if perr != nil {
				continue
			}
			m, ok := res.(map[string]any)
			if !ok || m["kind"] != "text" {
				continue
			}
			content, _ := m["content"].(string)
			if anyKeywordMatch(content, kws) {
				push(aiSearchHit{Kind: "asset", ID: a.id, Title: a.name, Source: "content", Snippet: findSnippet(content, kws, snippetRadius)})
			}
		}
	}

	s.aiLogEvent("ai/search", map[string]any{"workspaceId": in.WorkspaceID, "keywords": kws, "hits": len(hits), "notes": notes, "scope": scope})
	return map[string]any{"hits": hits, "notes": notes}, nil
}
