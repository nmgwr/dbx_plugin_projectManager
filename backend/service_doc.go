package main

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// 文档管理（M3）：文档树存 SQLite，正文以 .md 存插件数据目录 files/docs/<id>.md。
// 将来上云时 file_path 换成对象存储 key（见 doc/技术架构.md 第 4 节）。

type DocNode struct {
	ID          string  `json:"id"`
	WorkspaceID string  `json:"workspaceId"`
	ParentID    *string `json:"parentId"`
	Title       string  `json:"title"`
	IsFolder    bool    `json:"isFolder"`
	Sort        int64   `json:"sort"`
	UpdatedAt   string  `json:"updatedAt"`
}

const docCols = `id, workspace_id, parent_id, title, is_folder, sort, updated_at`

func (s *Service) docPath(id string) string {
	return filepath.Join(s.store.dataDir, "files", "docs", id+".md")
}

func (s *Service) scanDocs(rows *sql.Rows) ([]DocNode, error) {
	out := []DocNode{}
	for rows.Next() {
		var d DocNode
		var folder int
		if err := rows.Scan(&d.ID, &d.WorkspaceID, &d.ParentID, &d.Title, &folder, &d.Sort, &d.UpdatedAt); err != nil {
			return nil, err
		}
		d.IsFolder = folder != 0
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Service) DocTree(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	rows, err := s.store.db.Query(
		`SELECT `+docCols+` FROM docs WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY sort, created_at`, in.WorkspaceID)
	if err != nil {
		return nil, internalError(err)
	}
	defer rows.Close()
	nodes, err := s.scanDocs(rows)
	if err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"docs": nodes}, nil
}

func (s *Service) DocGet(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID string `json:"id"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	var d DocNode
	var folder int
	err := s.store.db.QueryRow(
		`SELECT `+docCols+` FROM docs WHERE id = ? AND deleted_at IS NULL`, in.ID).
		Scan(&d.ID, &d.WorkspaceID, &d.ParentID, &d.Title, &folder, &d.Sort, &d.UpdatedAt)
	if err != nil {
		return nil, notFound("doc")
	}
	d.IsFolder = folder != 0
	content := ""
	if !d.IsFolder {
		if data, err := os.ReadFile(s.docPath(d.ID)); err == nil {
			content = string(data)
		}
	}
	return map[string]any{"doc": d, "content": content}, nil
}

func (s *Service) DocCreate(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string  `json:"workspaceId"`
		ParentID    *string `json:"parentId"`
		Title       string  `json:"title"`
		IsFolder    bool    `json:"isFolder"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Title = strings.TrimSpace(in.Title)
	if in.WorkspaceID == "" || in.Title == "" {
		return nil, invalidParams("workspaceId and title are required")
	}
	scope := ""
	if in.ParentID != nil {
		scope = *in.ParentID
	}
	sort, err := s.store.nextSort("docs", "COALESCE(parent_id, '')", scope)
	if err != nil {
		return nil, internalError(err)
	}
	now := now()
	d := DocNode{
		ID: newULID(), WorkspaceID: in.WorkspaceID, ParentID: in.ParentID,
		Title: in.Title, IsFolder: in.IsFolder, Sort: sort, UpdatedAt: now,
	}
	folder := 0
	if d.IsFolder {
		folder = 1
	}
	if _, err := s.store.db.Exec(
		`INSERT INTO docs (id, workspace_id, parent_id, title, is_folder, sort, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		d.ID, d.WorkspaceID, d.ParentID, d.Title, folder, d.Sort, now, now); err != nil {
		return nil, internalError(err)
	}
	if !d.IsFolder {
		if err := os.MkdirAll(filepath.Dir(s.docPath(d.ID)), 0o700); err != nil {
			return nil, internalError(err)
		}
		if err := os.WriteFile(s.docPath(d.ID), []byte(""), 0o600); err != nil {
			return nil, internalError(err)
		}
	}
	return map[string]any{"doc": d}, nil
}

func (s *Service) DocUpdate(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID      string  `json:"id"`
		Title   *string `json:"title"`
		Content *string `json:"content"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	if in.ID == "" {
		return nil, invalidParams("id is required")
	}
	if in.Title != nil {
		title := strings.TrimSpace(*in.Title)
		if title == "" {
			return nil, invalidParams("title cannot be empty")
		}
		res, err := s.store.db.Exec(
			`UPDATE docs SET title = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`, title, now(), in.ID)
		if err != nil {
			return nil, internalError(err)
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return nil, notFound("doc")
		}
	}
	if in.Content != nil {
		if err := os.MkdirAll(filepath.Dir(s.docPath(in.ID)), 0o700); err != nil {
			return nil, internalError(err)
		}
		if err := os.WriteFile(s.docPath(in.ID), []byte(*in.Content), 0o600); err != nil {
			return nil, internalError(err)
		}
		if _, err := s.store.db.Exec(`UPDATE docs SET updated_at = ? WHERE id = ?`, now(), in.ID); err != nil {
			return nil, internalError(err)
		}
	}
	return map[string]any{"ok": true}, nil
}

// DocMove 拖拽移动/整理：换父级 + 定位到 beforeId 之前（null 表示同级末尾）。
func (s *Service) DocMove(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID       string  `json:"id"`
		ParentID *string `json:"parentId"`
		BeforeID *string `json:"beforeId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	if in.ID == "" {
		return nil, invalidParams("id is required")
	}
	// 防环：目标父级不能是自己或自己的后代
	cur := in.ParentID
	for cur != nil {
		if *cur == in.ID {
			return nil, invalidParams("cannot move a folder into its own descendant")
		}
		var parent *string
		if err := s.store.db.QueryRow(`SELECT parent_id FROM docs WHERE id = ? AND deleted_at IS NULL`, *cur).Scan(&parent); err != nil {
			break
		}
		cur = parent
	}

	scope := ""
	if in.ParentID != nil {
		scope = *in.ParentID
	}
	var newSort int64
	if in.BeforeID != nil {
		var beforeSort int64
		err := s.store.db.QueryRow(
			`SELECT sort FROM docs WHERE id = ? AND deleted_at IS NULL`, *in.BeforeID).Scan(&beforeSort)
		if err != nil {
			return nil, notFound("before doc")
		}
		prev := sql.NullInt64{}
		if err := s.store.db.QueryRow(
			`SELECT MAX(sort) FROM docs WHERE COALESCE(parent_id, '') = ? AND sort < ? AND id != ? AND deleted_at IS NULL`,
			scope, beforeSort, in.ID).Scan(&prev); err != nil {
			return nil, internalError(err)
		}
		prevSort := prev.Int64
		newSort = prevSort + (beforeSort-prevSort)/2
		if newSort == prevSort || newSort == beforeSort {
			if perr := s.renormalizeDocs(scope); perr != nil {
				return nil, perr
			}
			return s.DocMove(params)
		}
	} else {
		sort, err := s.store.nextSort("docs", "COALESCE(parent_id, '')", scope)
		if err != nil {
			return nil, internalError(err)
		}
		newSort = sort
	}

	res, err := s.store.db.Exec(
		`UPDATE docs SET parent_id = ?, sort = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
		in.ParentID, newSort, now(), in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound("doc")
	}
	return map[string]any{"ok": true, "sort": newSort}, nil
}

// renormalizeDocs 排序间隔耗尽时重整某父级下的全部同级。
func (s *Service) renormalizeDocs(scope string) *dbxpluginsdk.PluginError {
	rows, err := s.store.db.Query(
		`SELECT id FROM docs WHERE COALESCE(parent_id, '') = ? AND deleted_at IS NULL ORDER BY sort`, scope)
	if err != nil {
		return internalError(err)
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return internalError(err)
		}
		ids = append(ids, id)
	}
	rows.Close()
	for i, id := range ids {
		if _, err := s.store.db.Exec(`UPDATE docs SET sort = ? WHERE id = ?`, int64((i+1)*1000), id); err != nil {
			return internalError(err)
		}
	}
	return nil
}

// DocDelete 软删除节点及其整棵子树，并同时清掉磁盘上的正文文件（永久删除）。
func (s *Service) DocDelete(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID string `json:"id"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	// 收集子树 id
	ids := []string{in.ID}
	for i := 0; i < len(ids); i++ {
		rows, err := s.store.db.Query(`SELECT id FROM docs WHERE parent_id = ? AND deleted_at IS NULL`, ids[i])
		if err != nil {
			return nil, internalError(err)
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return nil, internalError(err)
			}
			ids = append(ids, id)
		}
		rows.Close()
	}
	now := now()
	tx, err := s.store.db.Begin()
	if err != nil {
		return nil, internalError(err)
	}
	defer tx.Rollback()
	for _, id := range ids {
		if _, err := tx.Exec(`UPDATE docs SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`, now, now, id); err != nil {
			return nil, internalError(err)
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, internalError(err)
	}
	// 正文文件随删除一起清盘；失败不影响删除结果（下次全量清理时可再收）
	for _, id := range ids {
		os.Remove(s.docPath(id))
	}
	return map[string]any{"ok": true}, nil
}

// seedWelcomeDoc 新工作空间的"欢迎使用"示例文档（doc/交互设计.md 第 5 节）。
func (s *Service) seedWelcomeDoc(workspaceID string) error {
	now := now()
	id := newULID()
	if _, err := s.store.db.Exec(
		`INSERT INTO docs (id, workspace_id, title, is_folder, sort, created_at, updated_at)
		 VALUES (?, ?, ?, 0, 1000, ?, ?)`, id, workspaceID, "欢迎使用", now, now); err != nil {
		return err
	}
	content := `# 欢迎使用轻量项目管理

这里是你在这个工作空间的**第一篇文档**。

## 能做什么

- 左侧树里新建文件夹和文档，自由编排
- 编辑器直接写 Markdown：**光标所在行**显示源码，其余行实时渲染
- 右下角 ⚙ 展开工具栏，不会 MD 语法也能排版
- 文档可以关联到任务（打开任务 → 关联文档）

试着把这行改成你自己的内容吧。
`
	if err := os.MkdirAll(filepath.Dir(s.docPath(id)), 0o700); err != nil {
		return err
	}
	return os.WriteFile(s.docPath(id), []byte(content), 0o600)
}

// ---------- 通用关联（links） ----------

func (s *Service) LinkList(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		FromType string `json:"fromType"`
		FromID   string `json:"fromId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	rows, err := s.store.db.Query(
		`SELECT to_type, to_id FROM links WHERE from_type = ? AND from_id = ?`, in.FromType, in.FromID)
	if err != nil {
		return nil, internalError(err)
	}
	defer rows.Close()
	type Link struct {
		ToType string `json:"toType"`
		ToID   string `json:"toId"`
	}
	out := []Link{}
	for rows.Next() {
		var l Link
		if err := rows.Scan(&l.ToType, &l.ToID); err != nil {
			return nil, internalError(err)
		}
		out = append(out, l)
	}
	return map[string]any{"links": out}, nil
}

func (s *Service) LinkAdd(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		FromType string `json:"fromType"`
		FromID   string `json:"fromId"`
		ToType   string `json:"toType"`
		ToID     string `json:"toId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	if in.FromType == "" || in.FromID == "" || in.ToType == "" || in.ToID == "" {
		return nil, invalidParams("fromType, fromId, toType and toId are required")
	}
	if _, err := s.store.db.Exec(
		`INSERT OR IGNORE INTO links (from_type, from_id, to_type, to_id, created_at) VALUES (?, ?, ?, ?, ?)`,
		in.FromType, in.FromID, in.ToType, in.ToID, now()); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"ok": true}, nil
}

func (s *Service) LinkRemove(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		FromType string `json:"fromType"`
		FromID   string `json:"fromId"`
		ToType   string `json:"toType"`
		ToID     string `json:"toId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	if _, err := s.store.db.Exec(
		`DELETE FROM links WHERE from_type = ? AND from_id = ? AND to_type = ? AND to_id = ?`,
		in.FromType, in.FromID, in.ToType, in.ToID); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"ok": true}, nil
}
