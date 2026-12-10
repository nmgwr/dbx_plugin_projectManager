package main

import (
	"encoding/json"
	"strings"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// 任务详情抽屉相关：子任务、评论、标签（M2，见 doc/产品需求.md 2.2 节）。

type Subtask struct {
	ID        string `json:"id"`
	TaskID    string `json:"taskId"`
	Title     string `json:"title"`
	Done      bool   `json:"done"`
	Sort      int64  `json:"sort"`
	UpdatedAt string `json:"updatedAt"`
}

type Comment struct {
	ID        string `json:"id"`
	TaskID    string `json:"taskId"`
	ContentMD string `json:"contentMd"`
	CreatedBy string `json:"createdBy"`
	CreatedAt string `json:"createdAt"`
}

// TaskDetail 返回抽屉需要的全部数据：任务本体、子任务、评论、
// 工作空间全部标签、该任务已挂的标签 id。
func (s *Service) TaskDetail(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID string `json:"id"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	var t Task
	t.Labels = []Label{}
	err := s.store.db.QueryRow(
		`SELECT `+taskCols+` FROM tasks WHERE id = ? AND deleted_at IS NULL`, in.ID).
		Scan(&t.ID, &t.WorkspaceID, &t.ColumnID, &t.Title, &t.DescriptionMD, &t.Priority, &t.StartDate, &t.DueDate, &t.Assignee, &t.Sort, &t.UpdatedAt)
	if err != nil {
		return nil, notFound("task")
	}

	subtasks := []Subtask{}
	rows, err := s.store.db.Query(
		`SELECT id, task_id, title, done, sort, updated_at FROM subtasks WHERE task_id = ? AND deleted_at IS NULL ORDER BY sort`, t.ID)
	if err != nil {
		return nil, internalError(err)
	}
	for rows.Next() {
		var st Subtask
		var done int
		if err := rows.Scan(&st.ID, &st.TaskID, &st.Title, &done, &st.Sort, &st.UpdatedAt); err != nil {
			rows.Close()
			return nil, internalError(err)
		}
		st.Done = done != 0
		subtasks = append(subtasks, st)
	}
	rows.Close()

	comments := []Comment{}
	rows, err = s.store.db.Query(
		`SELECT id, task_id, content_md, created_by, created_at FROM comments WHERE task_id = ? AND deleted_at IS NULL ORDER BY created_at`, t.ID)
	if err != nil {
		return nil, internalError(err)
	}
	for rows.Next() {
		var c Comment
		if err := rows.Scan(&c.ID, &c.TaskID, &c.ContentMD, &c.CreatedBy, &c.CreatedAt); err != nil {
			rows.Close()
			return nil, internalError(err)
		}
		comments = append(comments, c)
	}
	rows.Close()

	labels, perr := s.workspaceLabels(t.WorkspaceID)
	if perr != nil {
		return nil, perr
	}

	taskLabelIDs := []string{}
	rows, err = s.store.db.Query(`SELECT label_id FROM task_label_links WHERE task_id = ?`, t.ID)
	if err != nil {
		return nil, internalError(err)
	}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, internalError(err)
		}
		taskLabelIDs = append(taskLabelIDs, id)
	}
	rows.Close()

	// 关联的文档（M3）与资料文件（M4）
	linkedDocs := []map[string]string{}
	linkedAssets := []map[string]string{}
	rows, err = s.store.db.Query(
		`SELECT l.to_type, l.to_id FROM links l WHERE l.from_type = 'task' AND l.from_id = ? AND l.to_type IN ('doc', 'asset')`, t.ID)
	if err != nil {
		return nil, internalError(err)
	}
	type linkRow struct{ toType, toID string }
	linkRows := []linkRow{}
	for rows.Next() {
		var lr linkRow
		if err := rows.Scan(&lr.toType, &lr.toID); err != nil {
			rows.Close()
			return nil, internalError(err)
		}
		linkRows = append(linkRows, lr)
	}
	rows.Close()
	for _, lr := range linkRows {
		if lr.toType == "doc" {
			var title string
			if err := s.store.db.QueryRow(`SELECT title FROM docs WHERE id = ? AND deleted_at IS NULL`, lr.toID).Scan(&title); err == nil {
				linkedDocs = append(linkedDocs, map[string]string{"id": lr.toID, "title": title})
			}
		} else {
			var name string
			if err := s.store.db.QueryRow(`SELECT name FROM assets WHERE id = ? AND deleted_at IS NULL`, lr.toID).Scan(&name); err == nil {
				linkedAssets = append(linkedAssets, map[string]string{"id": lr.toID, "title": name})
			}
		}
	}

	return map[string]any{
		"task": t, "subtasks": subtasks, "comments": comments,
		"labels": labels, "taskLabelIds": taskLabelIDs, "linkedDocs": linkedDocs, "linkedAssets": linkedAssets,
	}, nil
}

// ---------- 子任务 ----------

func (s *Service) SubtaskCreate(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		TaskID string `json:"taskId"`
		Title  string `json:"title"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Title = strings.TrimSpace(in.Title)
	if in.TaskID == "" || in.Title == "" {
		return nil, invalidParams("taskId and title are required")
	}
	sort, err := s.store.nextSort("subtasks", "task_id", in.TaskID)
	if err != nil {
		return nil, internalError(err)
	}
	now := now()
	st := Subtask{ID: newULID(), TaskID: in.TaskID, Title: in.Title, Sort: sort, UpdatedAt: now}
	if _, err := s.store.db.Exec(
		`INSERT INTO subtasks (id, task_id, title, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		st.ID, st.TaskID, st.Title, st.Sort, now, now); err != nil {
		return nil, internalError(err)
	}
	s.touchTask(in.TaskID)
	return map[string]any{"subtask": st}, nil
}

func (s *Service) SubtaskToggle(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID   string `json:"id"`
		Done bool   `json:"done"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	done := 0
	if in.Done {
		done = 1
	}
	res, err := s.store.db.Exec(
		`UPDATE subtasks SET done = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`, done, now(), in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound("subtask")
	}
	return map[string]any{"ok": true}, nil
}

func (s *Service) SubtaskDelete(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID string `json:"id"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	res, err := s.store.db.Exec(
		`UPDATE subtasks SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`, now(), now(), in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound("subtask")
	}
	return map[string]any{"ok": true}, nil
}

// ---------- 评论 ----------

func (s *Service) CommentCreate(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		TaskID    string `json:"taskId"`
		ContentMD string `json:"contentMd"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.ContentMD = strings.TrimSpace(in.ContentMD)
	if in.TaskID == "" || in.ContentMD == "" {
		return nil, invalidParams("taskId and contentMd are required")
	}
	now := now()
	c := Comment{ID: newULID(), TaskID: in.TaskID, ContentMD: in.ContentMD, CreatedBy: "local", CreatedAt: now}
	if _, err := s.store.db.Exec(
		`INSERT INTO comments (id, task_id, content_md, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		c.ID, c.TaskID, c.ContentMD, c.CreatedBy, now, now); err != nil {
		return nil, internalError(err)
	}
	s.touchTask(in.TaskID)
	return map[string]any{"comment": c}, nil
}

func (s *Service) CommentDelete(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID string `json:"id"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	res, err := s.store.db.Exec(
		`UPDATE comments SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`, now(), now(), in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound("comment")
	}
	return map[string]any{"ok": true}, nil
}

// ---------- 标签 ----------

func (s *Service) workspaceLabels(workspaceID string) ([]Label, *dbxpluginsdk.PluginError) {
	labels := []Label{}
	rows, err := s.store.db.Query(
		`SELECT id, name, color FROM task_labels WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY name`, workspaceID)
	if err != nil {
		return nil, internalError(err)
	}
	defer rows.Close()
	for rows.Next() {
		var lb Label
		if err := rows.Scan(&lb.ID, &lb.Name, &lb.Color); err != nil {
			return nil, internalError(err)
		}
		labels = append(labels, lb)
	}
	return labels, nil
}

func (s *Service) LabelList(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	labels, perr := s.workspaceLabels(in.WorkspaceID)
	if perr != nil {
		return nil, perr
	}
	return map[string]any{"labels": labels}, nil
}

func (s *Service) LabelCreate(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
		Name        string `json:"name"`
		Color       string `json:"color"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.WorkspaceID == "" || in.Name == "" {
		return nil, invalidParams("workspaceId and name are required")
	}
	now := now()
	lb := Label{ID: newULID(), Name: in.Name, Color: in.Color}
	if _, err := s.store.db.Exec(
		`INSERT INTO task_labels (id, workspace_id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		lb.ID, in.WorkspaceID, lb.Name, lb.Color, now, now); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"label": lb}, nil
}

// LabelDelete 删除工作空间标签：软删除标签本体并清掉所有任务关联。
func (s *Service) LabelDelete(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID string `json:"id"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	now := now()
	tx, err := s.store.db.Begin()
	if err != nil {
		return nil, internalError(err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM task_label_links WHERE label_id = ?`, in.ID); err != nil {
		return nil, internalError(err)
	}
	res, err := tx.Exec(
		`UPDATE task_labels SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`, now, now, in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound("label")
	}
	if err := tx.Commit(); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"ok": true}, nil
}

// TaskSetLabels 全量替换任务标签：labelIds 之外的旧关联删除。
func (s *Service) TaskSetLabels(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID       string   `json:"id"`
		LabelIDs []string `json:"labelIds"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	if in.ID == "" {
		return nil, invalidParams("id is required")
	}
	tx, err := s.store.db.Begin()
	if err != nil {
		return nil, internalError(err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM task_label_links WHERE task_id = ?`, in.ID); err != nil {
		return nil, internalError(err)
	}
	now := now()
	for _, labelID := range in.LabelIDs {
		if _, err := tx.Exec(
			`INSERT INTO task_label_links (task_id, label_id, created_at) VALUES (?, ?, ?)`, in.ID, labelID, now); err != nil {
			return nil, internalError(err)
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, internalError(err)
	}
	s.touchTask(in.ID)
	return map[string]any{"ok": true}, nil
}

// touchTask 更新任务的 updated_at，让看板聚合数据将来可按增量同步。
func (s *Service) touchTask(taskID string) {
	s.store.db.Exec(`UPDATE tasks SET updated_at = ? WHERE id = ?`, now(), taskID)
}
