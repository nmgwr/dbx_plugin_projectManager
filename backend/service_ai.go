package main

import (
	"archive/zip"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// 资产正文提取（AI Agent 循环的"读取内容"通道，doc/AI功能规划.md）。
// 按扩展名选提取器：文本类直读；docx/xlsx 用 zip+XML 解析（stdlib）；
// doc/rtf 走 macOS textutil；pdf 试 Spotlight mdls 的 kMDItemTextContent。
// 统一返回 { kind:"text"|"unsupported", extractor, content, truncated }。

const (
	defaultReadBytes = 8192
	maxReadBytes     = 65536
)

// 直读文本的扩展名白名单（常见代码/数据/笔记格式）。
var textExts = map[string]bool{
	".txt": true, ".md": true, ".json": true, ".xml": true, ".sql": true,
	".csv": true, ".log": true, ".yaml": true, ".yml": true, ".html": true,
	".htm": true, ".js": true, ".ts": true, ".css": true, ".ini": true,
	".cfg": true, ".conf": true, ".sh": true, ".py": true, ".go": true,
	".java": true, ".c": true, ".cpp": true, ".h": true, ".vue": true,
	".svelte": true, ".toml": true,
}

func (s *Service) AssetReadText(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID       string `json:"id"`
		MaxBytes int    `json:"maxBytes"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	var name string
	err := s.store.db.QueryRow(`SELECT name FROM assets WHERE id = ? AND deleted_at IS NULL`, in.ID).Scan(&name)
	if err != nil {
		return nil, notFound("file")
	}
	if in.MaxBytes <= 0 || in.MaxBytes > maxReadBytes {
		in.MaxBytes = defaultReadBytes
	}
	path := s.assetDiskPath(in.ID, name)
	ext := strings.ToLower(filepath.Ext(name))

	var content, extractor string
	var extractErr error
	switch {
	case textExts[ext]:
		content, extractor, extractErr = readPlain(path, in.MaxBytes)
	case ext == ".docx":
		content, extractor, extractErr = readDocx(path, in.MaxBytes)
	case ext == ".xlsx":
		content, extractor, extractErr = readXlsx(path, in.MaxBytes)
	case ext == ".doc" || ext == ".rtf" || ext == ".odt":
		content, extractor, extractErr = readViaTextutil(path, in.MaxBytes)
	case ext == ".pdf":
		content, extractor, extractErr = readViaMdls(path, in.MaxBytes)
	default:
		return map[string]any{"kind": "unsupported", "reason": "no extractor for " + ext, "name": name}, nil
	}
	if extractErr != nil {
		return map[string]any{"kind": "unsupported", "reason": extractErr.Error(), "extractor": extractor, "name": name}, nil
	}
	truncated := len(content) >= in.MaxBytes
	s.aiLogEvent("asset/readText", map[string]any{"id": in.ID, "name": name, "extractor": extractor, "chars": len(content), "truncated": truncated})
	return map[string]any{
		"kind": "text", "extractor": extractor, "content": content, "truncated": truncated, "name": name,
	}, nil
}

func readPlain(path string, max int) (string, string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", "direct", err
	}
	if len(b) > max {
		b = b[:max]
	}
	return string(b), "direct", nil
}

// stripXML 粗粒度去标签：段落/换行先转成换行符，再去掉所有标签，反转义实体。
var (
	reParaBreak = regexp.MustCompile(`<(w:p|w:br|w:tr|si|row)[ >]`)
	reAnyTag    = regexp.MustCompile(`<[^>]+>`)
)

func stripXML(xml string) string {
	xml = reParaBreak.ReplaceAllString(xml, "\n<")
	xml = reAnyTag.ReplaceAllString(xml, "")
	repl := strings.NewReplacer("&amp;", "&", "&lt;", "<", "&gt;", ">", "&quot;", `"`, "&apos;", "'")
	return strings.TrimSpace(repl.Replace(xml))
}

func zipEntry(z *zip.ReadCloser, suffix string) (string, error) {
	for _, f := range z.File {
		if strings.HasSuffix(strings.ToLower(f.Name), suffix) {
			rc, err := f.Open()
			if err != nil {
				return "", err
			}
			defer rc.Close()
			b, err := io.ReadAll(io.LimitReader(rc, 4*1024*1024))
			if err != nil {
				return "", err
			}
			return string(b), nil
		}
	}
	return "", os.ErrNotExist
}

// readDocx 解析 word/document.xml 的正文文本。
func readDocx(path string, max int) (string, string, error) {
	z, err := zip.OpenReader(path)
	if err != nil {
		return "", "docx", err
	}
	defer z.Close()
	xml, err := zipEntry(z, "word/document.xml")
	if err != nil {
		return "", "docx", err
	}
	text := stripXML(xml)
	if len(text) > max {
		text = text[:max]
	}
	return text, "docx", nil
}

// readXlsx 读 sharedStrings（覆盖大部分文本单元格）+ sheet 的 inlineStr 兜底。
func readXlsx(path string, max int) (string, string, error) {
	z, err := zip.OpenReader(path)
	if err != nil {
		return "", "xlsx", err
	}
	defer z.Close()
	var parts []string
	if ss, err := zipEntry(z, "xl/sharedstrings.xml"); err == nil {
		parts = append(parts, stripXML(ss))
	}
	if len(parts) == 0 {
		if sheet, err := zipEntry(z, "xl/worksheets/sheet1.xml"); err == nil {
			parts = append(parts, stripXML(sheet))
		}
	}
	text := strings.Join(parts, "\n")
	if len(text) > max {
		text = text[:max]
	}
	return text, "xlsx", nil
}

// readViaTextutil macOS 自带 doc/rtf/odt → txt 转换器。
func readViaTextutil(path string, max int) (string, string, error) {
	if runtime.GOOS != "darwin" {
		return "", "textutil", os.ErrNotExist
	}
	out, err := exec.Command("textutil", "-convert", "txt", "-stdout", path).Output()
	if err != nil {
		return "", "textutil", err
	}
	text := string(out)
	if len(text) > max {
		text = text[:max]
	}
	return text, "textutil", nil
}

// readViaMdls 用 Spotlight 元数据里的提取文本（macOS 索引过的 PDF/Office）。
func readViaMdls(path string, max int) (string, string, error) {
	if runtime.GOOS != "darwin" {
		return "", "mdls", os.ErrNotExist
	}
	out, err := exec.Command("mdls", "-raw", "-name", "kMDItemTextContent", path).Output()
	if err != nil {
		return "", "mdls", err
	}
	text := strings.TrimSpace(string(out))
	if text == "" || text == "(null)" {
		return "", "mdls", os.ErrNotExist
	}
	if len(text) > max {
		text = text[:max]
	}
	return text, "mdls", nil
}

// ---------- Agent 写接口（名称式参数，模型不用记 id；写权限门禁在前端，doc/AI功能规划.md） ----------

// taskLinkedIDs 返回工作空间内「被任意任务关联过」的文档/资料 id 集合，
// 供 AI 助手任务栏目范围裁剪使用（任务 tab 下只可读任务及其关联内容）。
func (s *Service) taskLinkedIDs(workspaceID string) (docIDs, assetIDs map[string]bool, err error) {
	docIDs = map[string]bool{}
	assetIDs = map[string]bool{}
	rows, err := s.store.db.Query(
		`SELECT l.to_type, l.to_id FROM links l
		 JOIN tasks t ON t.id = l.from_id AND t.deleted_at IS NULL
		 WHERE l.from_type = 'task' AND t.workspace_id = ?`, workspaceID)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var toType, toID string
		if rows.Scan(&toType, &toID) != nil {
			continue
		}
		if toType == "doc" {
			docIDs[toID] = true
		} else if toType == "asset" {
			assetIDs[toID] = true
		}
	}
	return docIDs, assetIDs, rows.Err()
}

// AiLinkedIDs：任务栏目下前端校验 get_doc/read_asset 是否越权用。
func (s *Service) AiLinkedIDs(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	if in.WorkspaceID == "" {
		return nil, invalidParams("workspaceId is required")
	}
	docIDs, assetIDs, err := s.taskLinkedIDs(in.WorkspaceID)
	if err != nil {
		return nil, internalError(err)
	}
	docs := []string{}
	for id := range docIDs {
		docs = append(docs, id)
	}
	assets := []string{}
	for id := range assetIDs {
		assets = append(assets, id)
	}
	return map[string]any{"docIds": docs, "assetIds": assets}, nil
}

// AiCreateTask：column 按名称模糊匹配（不区分大小写，含即可），缺省/未命中落第一列。
func (s *Service) AiCreateTask(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string  `json:"workspaceId"`
		Title       string  `json:"title"`
		Column      string  `json:"column"`
		Description string  `json:"description"`
		Priority    string  `json:"priority"`
		StartDate   *string `json:"startDate"`
		DueDate     *string `json:"dueDate"`
		Assignee    string  `json:"assignee"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Title = strings.TrimSpace(in.Title)
	if in.WorkspaceID == "" || in.Title == "" {
		return nil, invalidParams("workspaceId and title are required")
	}
	// 解析列：名称模糊命中 → 第一列兜底
	columnID := ""
	colName := ""
	rows, err := s.store.db.Query(
		`SELECT id, name FROM task_columns WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY sort`, in.WorkspaceID)
	if err != nil {
		return nil, internalError(err)
	}
	type col struct{ id, name string }
	cols := []col{}
	for rows.Next() {
		var c col
		if rows.Scan(&c.id, &c.name) == nil {
			cols = append(cols, c)
		}
	}
	rows.Close()
	if len(cols) == 0 {
		return nil, invalidParams("no column in workspace")
	}
	if in.Column != "" {
		want := strings.ToLower(in.Column)
		for _, c := range cols {
			if strings.Contains(strings.ToLower(c.name), want) {
				columnID, colName = c.id, c.name
				break
			}
		}
	}
	if columnID == "" {
		columnID, colName = cols[0].id, cols[0].name
	}
	createParams := map[string]any{"workspaceId": in.WorkspaceID, "columnId": columnID, "title": in.Title}
	if in.Priority != "" {
		createParams["priority"] = in.Priority
	}
	if in.DueDate != nil {
		createParams["dueDate"] = in.DueDate
	}
	created, perr := s.TaskCreate(mustJSON(createParams))
	if perr != nil {
		return nil, perr
	}
	taskID := ""
	if m, ok := created.(map[string]any); ok {
		if t, ok := m["task"].(Task); ok {
			taskID = t.ID
		}
	}
	// 补 descriptionMd / startDate / assignee（TaskCreate 不收这些字段）
	if taskID != "" && (in.Description != "" || in.StartDate != nil || in.Assignee != "") {
		upd := map[string]any{
			"id": taskID, "title": in.Title, "descriptionMd": in.Description,
			"priority": "none", "startDate": in.StartDate, "dueDate": in.DueDate, "assignee": in.Assignee,
		}
		if in.Priority != "" {
			upd["priority"] = in.Priority
		}
		if _, perr := s.TaskUpdate(mustJSON(upd)); perr != nil {
			return nil, perr
		}
	}
	s.aiLogEvent("ai/createTask", map[string]any{"title": in.Title, "column": colName, "taskId": taskID, "dueDate": in.DueDate, "assignee": in.Assignee})
	return map[string]any{"ok": true, "taskId": taskID, "column": colName}, nil
}

// AiCreateDoc：folderPath 如 "报告" 或 "笔记/工作"，逐级解析；不存在则创建（最多 3 层）。
func (s *Service) AiCreateDoc(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
		Title       string `json:"title"`
		Content     string `json:"content"`
		FolderPath  string `json:"folderPath"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Title = strings.TrimSpace(in.Title)
	if in.WorkspaceID == "" || in.Title == "" {
		return nil, invalidParams("workspaceId and title are required")
	}
	var parentID *string
	createdFolders := []string{}
	if strings.TrimSpace(in.FolderPath) != "" {
		parts := []string{}
		for _, p := range strings.Split(in.FolderPath, "/") {
			if p = strings.TrimSpace(p); p != "" {
				parts = append(parts, p)
			}
		}
		if len(parts) > 3 {
			parts = parts[:3]
		}
		for _, name := range parts {
			var id *string
			query := `SELECT id FROM docs WHERE workspace_id = ? AND COALESCE(parent_id,'') = ? AND is_folder = 1 AND title = ? AND deleted_at IS NULL`
			scope := ""
			if parentID != nil {
				scope = *parentID
			}
			if err := s.store.db.QueryRow(query, in.WorkspaceID, scope, name).Scan(&id); err == nil {
				parentID = id
				continue
			}
			created, perr := s.DocCreate(mustJSON(map[string]any{
				"workspaceId": in.WorkspaceID, "parentId": parentID, "title": name, "isFolder": true,
			}))
			if perr != nil {
				return nil, perr
			}
			if m, ok := created.(map[string]any); ok {
				if d, ok := m["doc"].(DocNode); ok {
					id = &d.ID
				}
			}
			if id == nil {
				return nil, internalError(fmt.Errorf("folder creation returned no id"))
			}
			parentID = id
			createdFolders = append(createdFolders, name)
		}
	}
	created, perr := s.DocCreate(mustJSON(map[string]any{
		"workspaceId": in.WorkspaceID, "parentId": parentID, "title": in.Title, "isFolder": false,
	}))
	if perr != nil {
		return nil, perr
	}
	docID := ""
	if m, ok := created.(map[string]any); ok {
		if d, ok := m["doc"].(DocNode); ok {
			docID = d.ID
		}
	}
	if docID != "" && in.Content != "" {
		if _, perr := s.DocUpdate(mustJSON(map[string]any{"id": docID, "content": in.Content})); perr != nil {
			return nil, perr
		}
	}
	s.aiLogEvent("ai/createDoc", map[string]any{"title": in.Title, "folderPath": in.FolderPath, "docId": docID, "createdFolders": createdFolders, "contentChars": len(in.Content)})
	return map[string]any{"ok": true, "docId": docID, "createdFolders": createdFolders}, nil
}

// AiAddLink：任务 ↔ 文档/资料 关联（taskId + docId 或 assetId 二选一）。
func (s *Service) AiAddLink(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		TaskID  string `json:"taskId"`
		DocID   string `json:"docId"`
		AssetID string `json:"assetId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	if in.TaskID == "" || (in.DocID == "" && in.AssetID == "") {
		return nil, invalidParams("taskId and (docId or assetId) are required")
	}
	toType, toID := "doc", in.DocID
	if in.DocID == "" {
		toType, toID = "asset", in.AssetID
	}
	s.aiLogEvent("ai/addLink", map[string]any{"taskId": in.TaskID, "toType": toType, "toId": toID})
	return s.LinkAdd(mustJSON(map[string]any{
		"fromType": "task", "fromId": in.TaskID, "toType": toType, "toId": toID,
	}))
}
