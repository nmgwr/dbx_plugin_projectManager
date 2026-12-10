package main

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// 资料管理（M4）：文件夹树 + 文件分块上传/下载。
// 文件实体存 files/assets/<id>，将来上云换成对象存储 key（见 doc/技术架构.md 第 4 节）。

type AssetFolder struct {
	ID          string  `json:"id"`
	WorkspaceID string  `json:"workspaceId"`
	ParentID    *string `json:"parentId"`
	Name        string  `json:"name"`
	Sort        int64   `json:"sort"`
	UpdatedAt   string  `json:"updatedAt"`
}

type Asset struct {
	ID          string  `json:"id"`
	WorkspaceID string  `json:"workspaceId"`
	FolderID    *string `json:"folderId"`
	Name        string  `json:"name"`
	Size        int64   `json:"size"`
	Mime        string  `json:"mime"`
	StorageKey  string  `json:"storageKey"`
	Sort        int64   `json:"sort"`
	CreatedAt   string  `json:"createdAt"`
	UpdatedAt   string  `json:"updatedAt"`
}

// 磁盘文件名带原始扩展名（files/assets/<id>.xlsx）：系统应用按扩展名识别默认
// 打开方式，外部编辑（含原子保存）也直接落在正文件上，预览/下载按路径读不受影响。
func (s *Service) assetDiskPath(id, name string) string {
	return filepath.Join(s.store.dataDir, "files", "assets", id+filepath.Ext(name))
}

// assetDiskPaths 按 id 通配磁盘文件：兼容老的无扩展名文件，也用于删除清理。
func (s *Service) assetDiskPaths(id string) []string {
	matches, _ := filepath.Glob(filepath.Join(s.store.dataDir, "files", "assets", id+"*"))
	return matches
}

func (s *Service) uploadPath(id string) string {
	return filepath.Join(s.store.dataDir, "files", "uploads", id+".part")
}

func (s *Service) AssetTree(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	folders := []AssetFolder{}
	rows, err := s.store.db.Query(
		`SELECT id, workspace_id, parent_id, name, sort, updated_at FROM asset_folders WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY sort`, in.WorkspaceID)
	if err != nil {
		return nil, internalError(err)
	}
	for rows.Next() {
		var f AssetFolder
		if err := rows.Scan(&f.ID, &f.WorkspaceID, &f.ParentID, &f.Name, &f.Sort, &f.UpdatedAt); err != nil {
			rows.Close()
			return nil, internalError(err)
		}
		folders = append(folders, f)
	}
	rows.Close()

	files := []Asset{}
	rows, err = s.store.db.Query(
		`SELECT id, workspace_id, folder_id, name, size, mime, storage_key, sort, created_at, updated_at FROM assets WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY sort, created_at`, in.WorkspaceID)
	if err != nil {
		return nil, internalError(err)
	}
	for rows.Next() {
		var a Asset
		if err := rows.Scan(&a.ID, &a.WorkspaceID, &a.FolderID, &a.Name, &a.Size, &a.Mime, &a.StorageKey, &a.Sort, &a.CreatedAt, &a.UpdatedAt); err != nil {
			rows.Close()
			return nil, internalError(err)
		}
		files = append(files, a)
	}
	rows.Close()
	return map[string]any{"folders": folders, "files": files}, nil
}

func (s *Service) AssetCreateFolder(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string  `json:"workspaceId"`
		ParentID    *string `json:"parentId"`
		Name        string  `json:"name"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.WorkspaceID == "" || in.Name == "" {
		return nil, invalidParams("workspaceId and name are required")
	}
	scope := ""
	if in.ParentID != nil {
		scope = *in.ParentID
	}
	sort, err := s.store.nextSort("asset_folders", "COALESCE(parent_id, '')", scope)
	if err != nil {
		return nil, internalError(err)
	}
	now := now()
	f := AssetFolder{ID: newULID(), WorkspaceID: in.WorkspaceID, ParentID: in.ParentID, Name: in.Name, Sort: sort, UpdatedAt: now}
	if _, err := s.store.db.Exec(
		`INSERT INTO asset_folders (id, workspace_id, parent_id, name, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		f.ID, f.WorkspaceID, f.ParentID, f.Name, f.Sort, now, now); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"folder": f}, nil
}

// AssetRename 重命名文件夹或文件；文件扩展名变化时同步改磁盘文件名与 storage_key。
func (s *Service) AssetRename(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		Kind string `json:"kind"` // folder | file
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" {
		return nil, invalidParams("name is required")
	}
	table := "asset_folders"
	if in.Kind == "file" {
		table = "assets"
	}
	res, err := s.store.db.Exec(
		`UPDATE `+table+` SET name = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`, in.Name, now(), in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound(in.Kind)
	}
	if in.Kind == "file" {
		newExt := filepath.Ext(in.Name)
		for _, p := range s.assetDiskPaths(in.ID) {
			if filepath.Ext(p) != newExt {
				dest := s.assetDiskPath(in.ID, in.Name)
				if err := os.Rename(p, dest); err != nil {
					return nil, internalError(err)
				}
				if _, err := s.store.db.Exec(`UPDATE assets SET storage_key = ? WHERE id = ?`, "assets/"+in.ID+newExt, in.ID); err != nil {
					return nil, internalError(err)
				}
			}
		}
	}
	return map[string]any{"ok": true}, nil
}

// AssetMove 拖拽移动：换父级 + 定位（null 末尾），文件夹含防环校验。
func (s *Service) AssetMove(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		Kind     string  `json:"kind"` // folder | file
		ID       string  `json:"id"`
		ParentID *string `json:"parentId"`
		BeforeID *string `json:"beforeId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	table := "assets"
	if in.Kind == "folder" {
		table = "asset_folders"
		cur := in.ParentID
		for cur != nil {
			if *cur == in.ID {
				return nil, invalidParams("cannot move a folder into its own descendant")
			}
			var parent *string
			if err := s.store.db.QueryRow(`SELECT parent_id FROM asset_folders WHERE id = ? AND deleted_at IS NULL`, *cur).Scan(&parent); err != nil {
				break
			}
			cur = parent
		}
	}

	scope := ""
	if in.ParentID != nil {
		scope = *in.ParentID
	}
	parentCol := "folder_id"
	if table == "asset_folders" {
		parentCol = "parent_id"
	}
	var newSort int64
	if in.BeforeID != nil {
		var beforeSort int64
		err := s.store.db.QueryRow(`SELECT sort FROM `+table+` WHERE id = ? AND deleted_at IS NULL`, *in.BeforeID).Scan(&beforeSort)
		if err != nil {
			return nil, notFound("before asset")
		}
		prev := sql.NullInt64{}
		if err := s.store.db.QueryRow(
			`SELECT MAX(sort) FROM `+table+` WHERE COALESCE(`+parentCol+`, '') = ? AND sort < ? AND id != ? AND deleted_at IS NULL`,
			scope, beforeSort, in.ID).Scan(&prev); err != nil {
			return nil, internalError(err)
		}
		prevSort := prev.Int64
		newSort = prevSort + (beforeSort-prevSort)/2
		if newSort == prevSort || newSort == beforeSort {
			if perr := s.renormalizeScope(table, parentCol, scope); perr != nil {
				return nil, perr
			}
			return s.AssetMove(params)
		}
	} else {
		sort, err := s.store.nextSort(table, "COALESCE("+parentCol+", '')", scope)
		if err != nil {
			return nil, internalError(err)
		}
		newSort = sort
	}
	res, err := s.store.db.Exec(
		`UPDATE `+table+` SET `+parentCol+` = ?, sort = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
		in.ParentID, newSort, now(), in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound(in.Kind)
	}
	return map[string]any{"ok": true, "sort": newSort}, nil
}

func (s *Service) renormalizeScope(table, parentCol, scope string) *dbxpluginsdk.PluginError {
	rows, err := s.store.db.Query(
		`SELECT id FROM `+table+` WHERE COALESCE(`+parentCol+`, '') = ? AND deleted_at IS NULL ORDER BY sort`, scope)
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
		if _, err := s.store.db.Exec(`UPDATE `+table+` SET sort = ? WHERE id = ?`, int64((i+1)*1000), id); err != nil {
			return internalError(err)
		}
	}
	return nil
}

// AssetDelete 删除文件夹（含子树）或文件（连带磁盘文件）。
func (s *Service) AssetDelete(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		Kind string `json:"kind"`
		ID   string `json:"id"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	now := now()
	if in.Kind == "file" {
		res, err := s.store.db.Exec(`UPDATE assets SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`, now, now, in.ID)
		if err != nil {
			return nil, internalError(err)
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return nil, notFound("file")
		}
		for _, p := range s.assetDiskPaths(in.ID) {
			os.Remove(p)
		}
		return map[string]any{"ok": true}, nil
	}
	// 文件夹：收集子树
	ids := []string{in.ID}
	for i := 0; i < len(ids); i++ {
		rows, err := s.store.db.Query(`SELECT id FROM asset_folders WHERE parent_id = ? AND deleted_at IS NULL`, ids[i])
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
	tx, err := s.store.db.Begin()
	if err != nil {
		return nil, internalError(err)
	}
	defer tx.Rollback()
	for _, id := range ids {
		if _, err := tx.Exec(`UPDATE asset_folders SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`, now, now, id); err != nil {
			return nil, internalError(err)
		}
		if _, err := tx.Exec(`UPDATE assets SET deleted_at = ?, updated_at = ? WHERE folder_id = ? AND deleted_at IS NULL`, now, now, id); err != nil {
			return nil, internalError(err)
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"ok": true}, nil
}

// ---------- 分块上传/下载 ----------

// AssetUploadBegin 开始上传：返回 uploadId（= 未来 asset id）。
func (s *Service) AssetUploadBegin(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string  `json:"workspaceId"`
		FolderID    *string `json:"folderId"`
		Name        string  `json:"name"`
		Mime        string  `json:"mime"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.WorkspaceID == "" || in.Name == "" {
		return nil, invalidParams("workspaceId and name are required")
	}
	if in.Mime == "" {
		in.Mime = "application/octet-stream"
	}
	id := newULID()
	if err := os.MkdirAll(filepath.Dir(s.uploadPath(id)), 0o700); err != nil {
		return nil, internalError(err)
	}
	if err := os.WriteFile(s.uploadPath(id), []byte{}, 0o600); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{
		"uploadId": id,
		"asset":    map[string]any{"id": id, "name": in.Name, "mime": in.Mime, "folderId": in.FolderID, "workspaceId": in.WorkspaceID},
	}, nil
}

// AssetUploadChunk 追加一块 base64 数据。
func (s *Service) AssetUploadChunk(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		UploadID   string `json:"uploadId"`
		DataBase64 string `json:"dataBase64"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	data, err := base64.StdEncoding.DecodeString(in.DataBase64)
	if err != nil {
		return nil, invalidParams("invalid base64")
	}
	f, err := os.OpenFile(s.uploadPath(in.UploadID), os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, internalError(err)
	}
	defer f.Close()
	if _, err := f.Write(data); err != nil {
		return nil, internalError(err)
	}
	info, err := f.Stat()
	if err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"ok": true, "received": info.Size()}, nil
}

// AssetUploadFinish 落盘为正式文件并写元数据。
func (s *Service) AssetUploadFinish(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		UploadID string `json:"uploadId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	info, err := os.Stat(s.uploadPath(in.UploadID))
	if err != nil {
		return nil, notFound("upload")
	}
	// 元数据从 begin 传入的参数重建：名称/MIME 由 finish 附带
	var meta struct {
		WorkspaceID string  `json:"workspaceId"`
		FolderID    *string `json:"folderId"`
		Name        string  `json:"name"`
		Mime        string  `json:"mime"`
	}
	if err := json.Unmarshal(params, &meta); err != nil || meta.Name == "" {
		return nil, invalidParams("upload meta is required")
	}
	// 落盘文件名带扩展名：系统应用按扩展名识别打开方式（见 assetDiskPath 注释）。
	dest := s.assetDiskPath(in.UploadID, meta.Name)
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return nil, internalError(err)
	}
	if err := os.Rename(s.uploadPath(in.UploadID), dest); err != nil {
		return nil, internalError(err)
	}
	scope := ""
	if meta.FolderID != nil {
		scope = *meta.FolderID
	}
	sort, err := s.store.nextSort("assets", "COALESCE(folder_id, '')", scope)
	if err != nil {
		return nil, internalError(err)
	}
	now := now()
	storageKey := "assets/" + in.UploadID + filepath.Ext(meta.Name)
	if _, err := s.store.db.Exec(
		`INSERT INTO assets (id, workspace_id, folder_id, name, size, mime, storage_key, sort, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		in.UploadID, meta.WorkspaceID, meta.FolderID, meta.Name, info.Size(), meta.Mime, storageKey, sort, now, now); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"ok": true, "asset": map[string]any{
		"id": in.UploadID, "name": meta.Name, "mime": meta.Mime, "size": info.Size(),
		"folderId": meta.FolderID, "workspaceId": meta.WorkspaceID, "storageKey": storageKey, "sort": sort, "updatedAt": now,
	}}, nil
}

func (s *Service) AssetUploadCancel(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		UploadID string `json:"uploadId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	os.Remove(s.uploadPath(in.UploadID))
	return map[string]any{"ok": true}, nil
}

// AssetDownloadChunk 按 offset/length 读文件块，用于保存到本地和预览。
func (s *Service) AssetDownloadChunk(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID     string `json:"id"`
		Offset int64  `json:"offset"`
		Length int64  `json:"length"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	var name, mime, key string
	err := s.store.db.QueryRow(
		`SELECT name, mime, storage_key FROM assets WHERE id = ? AND deleted_at IS NULL`, in.ID).Scan(&name, &mime, &key)
	if err != nil {
		return nil, notFound("file")
	}
	f, err := os.Open(s.assetDiskPath(in.ID, name))
	if err != nil {
		return nil, internalError(err)
	}
	defer f.Close()
	if _, err := f.Seek(in.Offset, 0); err != nil {
		return nil, internalError(err)
	}
	if in.Length <= 0 || in.Length > 4*1024*1024 {
		in.Length = 256 * 1024
	}
	buf := make([]byte, in.Length)
	n, _ := f.Read(buf)
	info, err := f.Stat()
	if err != nil {
		return nil, internalError(err)
	}
	return map[string]any{
		"name":        name,
		"contentType": mime,
		"dataBase64":  base64.StdEncoding.EncodeToString(buf[:n]),
		"length":      n,
		"size":        info.Size(),
		"eof":         in.Offset+int64(n) >= info.Size(),
	}, nil
}

// ---------- 概览统计（M5） ----------

func (s *Service) StatsWorkspace(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	out := map[string]any{}

	// 各列任务数
	type ColCount struct {
		Name  string `json:"name"`
		Count int    `json:"count"`
	}
	byColumn := []ColCount{}
	rows, err := s.store.db.Query(
		`SELECT c.name, COUNT(t.id) FROM task_columns c
		 LEFT JOIN tasks t ON t.column_id = c.id AND t.deleted_at IS NULL
		 WHERE c.workspace_id = ? AND c.deleted_at IS NULL GROUP BY c.id ORDER BY c.sort`, in.WorkspaceID)
	if err != nil {
		return nil, internalError(err)
	}
	doneCount := 0
	total := 0
	for rows.Next() {
		var c ColCount
		if err := rows.Scan(&c.Name, &c.Count); err != nil {
			rows.Close()
			return nil, internalError(err)
		}
		byColumn = append(byColumn, c)
		total += c.Count
		lower := strings.ToLower(c.Name)
		if strings.Contains(lower, "完成") || strings.Contains(lower, "done") {
			doneCount += c.Count
		}
	}
	rows.Close()
	out["byColumn"] = byColumn
	out["taskTotal"] = total
	out["doneCount"] = doneCount

	// 逾期 / 近 7 天到期
	today := timeToday()
	rows, err = s.store.db.Query(
		`SELECT t.id, t.title, t.due_date FROM tasks t
		 WHERE t.workspace_id = ? AND t.deleted_at IS NULL AND t.due_date IS NOT NULL AND t.due_date < ?
		 ORDER BY t.due_date`, in.WorkspaceID, today)
	if err != nil {
		return nil, internalError(err)
	}
	overdue := []map[string]string{}
	for rows.Next() {
		var id, title, due string
		if err := rows.Scan(&id, &title, &due); err != nil {
			rows.Close()
			return nil, internalError(err)
		}
		overdue = append(overdue, map[string]string{"id": id, "title": title, "dueDate": due})
	}
	rows.Close()
	out["overdue"] = overdue

	rows, err = s.store.db.Query(
		`SELECT t.id, t.title, t.due_date FROM tasks t
		 WHERE t.workspace_id = ? AND t.deleted_at IS NULL AND t.due_date IS NOT NULL
		 AND t.due_date >= ? AND t.due_date <= ?
		 ORDER BY t.due_date`, in.WorkspaceID, today, dateAfterDays(7))
	if err != nil {
		return nil, internalError(err)
	}
	dueSoon := []map[string]string{}
	for rows.Next() {
		var id, title, due string
		if err := rows.Scan(&id, &title, &due); err != nil {
			rows.Close()
			return nil, internalError(err)
		}
		dueSoon = append(dueSoon, map[string]string{"id": id, "title": title, "dueDate": due})
	}
	rows.Close()
	out["dueSoon"] = dueSoon

	// 子任务完成度
	var subTotal, subDone int
	if err := s.store.db.QueryRow(
		`SELECT COUNT(*), COALESCE(SUM(done), 0) FROM subtasks WHERE deleted_at IS NULL
		 AND task_id IN (SELECT id FROM tasks WHERE workspace_id = ? AND deleted_at IS NULL)`, in.WorkspaceID).Scan(&subTotal, &subDone); err != nil {
		return nil, internalError(err)
	}
	out["subtaskTotal"] = subTotal
	out["subtaskDone"] = subDone

	// 文档 / 资料 / 评论计数
	var docCount, assetCount, commentCount int
	s.store.db.QueryRow(`SELECT COUNT(*) FROM docs WHERE workspace_id = ? AND deleted_at IS NULL AND is_folder = 0`, in.WorkspaceID).Scan(&docCount)
	s.store.db.QueryRow(`SELECT COUNT(*) FROM assets WHERE workspace_id = ? AND deleted_at IS NULL`, in.WorkspaceID).Scan(&assetCount)
	s.store.db.QueryRow(`SELECT COUNT(*) FROM comments WHERE deleted_at IS NULL AND task_id IN (SELECT id FROM tasks WHERE workspace_id = ? AND deleted_at IS NULL)`, in.WorkspaceID).Scan(&commentCount)
	out["docCount"] = docCount
	out["assetCount"] = assetCount
	out["commentCount"] = commentCount

	return out, nil
}

// AssetPreview 预览：顺手按磁盘刷新文件的 size 和 updated_at（外部修改也能对上）。
func (s *Service) AssetPreview(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID string `json:"id"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	var name, mime string
	err := s.store.db.QueryRow(`SELECT name, mime FROM assets WHERE id = ? AND deleted_at IS NULL`, in.ID).Scan(&name, &mime)
	if err != nil {
		return nil, notFound("file")
	}
	diskPath := s.assetDiskPath(in.ID, name)
	info, err := os.Stat(diskPath)
	if err != nil {
		return nil, internalError(err)
	}
	mtime := info.ModTime().UTC().Format(time.RFC3339Nano)
	if _, err := s.store.db.Exec(`UPDATE assets SET size = ?, updated_at = ? WHERE id = ?`, info.Size(), mtime, in.ID); err != nil {
		return nil, internalError(err)
	}
	data, err := os.ReadFile(diskPath)
	if err != nil {
		return nil, internalError(err)
	}
	// 每个响应都带上刷新后的 size/updatedAt，前端顺手同步列表显示。
	meta := func() map[string]any { return map[string]any{"size": info.Size(), "updatedAt": mtime} }
	withMeta := func(m map[string]any) map[string]any {
		for k, v := range meta() {
			m[k] = v
		}
		m["name"] = name
		return m
	}
	if strings.HasPrefix(mime, "image/") {
		if len(data) > 8*1024*1024 {
			return nil, invalidParams("image too large for inline preview")
		}
		return withMeta(map[string]any{"kind": "image", "dataUrl": "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data)}), nil
	}
	if strings.HasPrefix(mime, "video/") || strings.HasPrefix(mime, "audio/") {
		// 视频/音频：前端分块组装 Blob URL 原生播放，预览只给元信息
		return withMeta(map[string]any{"kind": "media", "mime": mime}), nil
	}
	if strings.HasPrefix(mime, "text/") || mime == "" || strings.Contains(mime, "json") {
		const maxPreview = 512 * 1024
		truncated := false
		if len(data) > maxPreview {
			data = data[:maxPreview]
			truncated = true
		}
		return withMeta(map[string]any{"kind": "text", "content": string(data), "truncated": truncated}), nil
	}
	// 其余格式（Office/PDF/压缩包等）：插件内不预览，建议系统应用打开
	return withMeta(map[string]any{"kind": "unsupported", "mime": mime}), nil
}

// timeToday 与 dateAfterDays 用于概览统计。
func timeNowLocal() time.Time { return time.Now() }

func timeToday() string {
	t := timeNowLocal()
	return fmt.Sprintf("%04d-%02d-%02d", t.Year(), int(t.Month()), t.Day())
}

func dateAfterDays(n int) string {
	t := timeNowLocal().AddDate(0, 0, n)
	return fmt.Sprintf("%04d-%02d-%02d", t.Year(), int(t.Month()), t.Day())
}
