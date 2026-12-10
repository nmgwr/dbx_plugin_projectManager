package main

import (
	"database/sql"
	"encoding/json"
	"strings"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// Service 是业务接口层：每个方法对应一个 JSON-RPC 方法，
// 也是未来云端 REST API 的端点雏形（见 doc/技术架构.md 第 5 节）。
type Service struct {
	store *Store
}

func invalidParams(msg string) *dbxpluginsdk.PluginError {
	return dbxpluginsdk.NewError(-32602, msg)
}

func internalError(err error) *dbxpluginsdk.PluginError {
	return dbxpluginsdk.NewError(-32000, err.Error())
}

func notFound(what string) *dbxpluginsdk.PluginError {
	return dbxpluginsdk.NewError(-32004, what+" not found")
}

func decode(params json.RawMessage, v any) *dbxpluginsdk.PluginError {
	if err := json.Unmarshal(params, v); err != nil {
		return invalidParams("invalid request parameters")
	}
	return nil
}

// ---------- 工作空间 ----------

type Workspace struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Color       string `json:"color"`
	Icon        string `json:"icon"`
	Sort        int64  `json:"sort"`
	Archived    bool   `json:"archived"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
}

func (s *Service) scanWorkspaces(rows *sql.Rows) ([]Workspace, error) {
	out := []Workspace{}
	for rows.Next() {
		var w Workspace
		var archived int
		if err := rows.Scan(&w.ID, &w.Name, &w.Description, &w.Color, &w.Icon, &w.Sort, &archived, &w.CreatedAt, &w.UpdatedAt); err != nil {
			return nil, err
		}
		w.Archived = archived != 0
		out = append(out, w)
	}
	return out, rows.Err()
}

const workspaceCols = `id, name, description, color, icon, sort, archived, created_at, updated_at`

func (s *Service) WorkspaceList() (any, *dbxpluginsdk.PluginError) {
	rows, err := s.store.db.Query(
		`SELECT ` + workspaceCols + ` FROM workspaces WHERE deleted_at IS NULL ORDER BY archived, sort, created_at`)
	if err != nil {
		return nil, internalError(err)
	}
	defer rows.Close()
	list, err := s.scanWorkspaces(rows)
	if err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"workspaces": list}, nil
}

func (s *Service) WorkspaceCreate(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		Name        string `json:"name"`
		Description string `json:"description"`
		Color       string `json:"color"`
		Icon        string `json:"icon"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" {
		return nil, invalidParams("name is required")
	}
	sort, err := s.store.nextSort("workspaces", "1", "1")
	if err != nil {
		return nil, internalError(err)
	}
	now := now()
	w := Workspace{
		ID: newULID(), Name: in.Name, Description: in.Description,
		Color: in.Color, Icon: in.Icon, Sort: sort, CreatedAt: now, UpdatedAt: now,
	}
	tx, err := s.store.db.Begin()
	if err != nil {
		return nil, internalError(err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(
		`INSERT INTO workspaces (id, name, description, color, icon, sort, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		w.ID, w.Name, w.Description, w.Color, w.Icon, w.Sort, now, now); err != nil {
		return nil, internalError(err)
	}
	// 新工作空间预置三个看板列。
	for i, name := range []string{"待办", "进行中", "已完成"} {
		if _, err := tx.Exec(
			`INSERT INTO task_columns (id, workspace_id, name, sort, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			newULID(), w.ID, name, int64((i+1)*1000), now, now); err != nil {
			return nil, internalError(err)
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, internalError(err)
	}
	// 预置"欢迎使用"示例文档（doc/交互设计.md 第 5 节空态原则）
	if err := s.seedWelcomeDoc(w.ID); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"workspace": w}, nil
}

func (s *Service) WorkspaceUpdate(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID          string `json:"id"`
		Name        string `json:"name"`
		Description string `json:"description"`
		Color       string `json:"color"`
		Icon        string `json:"icon"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.ID == "" || in.Name == "" {
		return nil, invalidParams("id and name are required")
	}
	res, err := s.store.db.Exec(
		`UPDATE workspaces SET name = ?, description = ?, color = ?, icon = ?, updated_at = ?
		 WHERE id = ? AND deleted_at IS NULL`,
		in.Name, in.Description, in.Color, in.Icon, now(), in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound("workspace")
	}
	return map[string]any{"ok": true}, nil
}

func (s *Service) WorkspaceArchive(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID       string `json:"id"`
		Archived bool   `json:"archived"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	archived := 0
	if in.Archived {
		archived = 1
	}
	res, err := s.store.db.Exec(
		`UPDATE workspaces SET archived = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
		archived, now(), in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound("workspace")
	}
	return map[string]any{"ok": true}, nil
}

func (s *Service) WorkspaceDelete(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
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
	// 软删除工作空间及其下的列和任务，保证将来同步语义一致。
	for _, stmt := range []string{
		`UPDATE tasks SET deleted_at = ?, updated_at = ? WHERE workspace_id = ? AND deleted_at IS NULL`,
		`UPDATE task_columns SET deleted_at = ?, updated_at = ? WHERE workspace_id = ? AND deleted_at IS NULL`,
		`UPDATE workspaces SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
	} {
		if _, err := tx.Exec(stmt, now, now, in.ID); err != nil {
			return nil, internalError(err)
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"ok": true}, nil
}

// ---------- 看板列 ----------

type Column struct {
	ID          string `json:"id"`
	WorkspaceID string `json:"workspaceId"`
	Name        string `json:"name"`
	Sort        int64  `json:"sort"`
	WipLimit    *int64 `json:"wipLimit"`
	UpdatedAt   string `json:"updatedAt"`
}

const columnCols = `id, workspace_id, name, sort, wip_limit, updated_at`

func (s *Service) ColumnList(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	rows, err := s.store.db.Query(
		`SELECT `+columnCols+` FROM task_columns WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY sort`, in.WorkspaceID)
	if err != nil {
		return nil, internalError(err)
	}
	defer rows.Close()
	out := []Column{}
	for rows.Next() {
		var c Column
		if err := rows.Scan(&c.ID, &c.WorkspaceID, &c.Name, &c.Sort, &c.WipLimit, &c.UpdatedAt); err != nil {
			return nil, internalError(err)
		}
		out = append(out, c)
	}
	return map[string]any{"columns": out}, nil
}

func (s *Service) ColumnCreate(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
		Name        string `json:"name"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.WorkspaceID == "" || in.Name == "" {
		return nil, invalidParams("workspaceId and name are required")
	}
	sort, err := s.store.nextSort("task_columns", "workspace_id", in.WorkspaceID)
	if err != nil {
		return nil, internalError(err)
	}
	now := now()
	c := Column{ID: newULID(), WorkspaceID: in.WorkspaceID, Name: in.Name, Sort: sort, UpdatedAt: now}
	if _, err := s.store.db.Exec(
		`INSERT INTO task_columns (id, workspace_id, name, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		c.ID, c.WorkspaceID, c.Name, c.Sort, now, now); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"column": c}, nil
}

func (s *Service) ColumnUpdate(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID       string `json:"id"`
		Name     string `json:"name"`
		WipLimit *int64 `json:"wipLimit"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.ID == "" || in.Name == "" {
		return nil, invalidParams("id and name are required")
	}
	res, err := s.store.db.Exec(
		`UPDATE task_columns SET name = ?, wip_limit = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
		in.Name, in.WipLimit, now(), in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound("column")
	}
	return map[string]any{"ok": true}, nil
}

func (s *Service) ColumnDelete(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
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
	if _, err := tx.Exec(
		`UPDATE tasks SET deleted_at = ?, updated_at = ? WHERE column_id = ? AND deleted_at IS NULL`, now, now, in.ID); err != nil {
		return nil, internalError(err)
	}
	res, err := tx.Exec(
		`UPDATE task_columns SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`, now, now, in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound("column")
	}
	if err := tx.Commit(); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"ok": true}, nil
}

// ColumnReorder 按给定 id 顺序重排某工作空间的列。
func (s *Service) ColumnReorder(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string   `json:"workspaceId"`
		OrderedIDs  []string `json:"orderedIds"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	tx, err := s.store.db.Begin()
	if err != nil {
		return nil, internalError(err)
	}
	defer tx.Rollback()
	for i, id := range in.OrderedIDs {
		if _, err := tx.Exec(
			`UPDATE task_columns SET sort = ?, updated_at = ? WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
			int64((i+1)*1000), now(), id, in.WorkspaceID); err != nil {
			return nil, internalError(err)
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"ok": true}, nil
}

// ---------- 任务 ----------

type Task struct {
	ID            string  `json:"id"`
	WorkspaceID   string  `json:"workspaceId"`
	ColumnID      string  `json:"columnId"`
	Title         string  `json:"title"`
	DescriptionMD string  `json:"descriptionMd"`
	Priority      string  `json:"priority"`
	StartDate     *string `json:"startDate"`
	DueDate       *string `json:"dueDate"`
	Assignee      string  `json:"assignee"`
	Sort          int64   `json:"sort"`
	UpdatedAt     string  `json:"updatedAt"`
	// 卡片回显聚合数据（doc/交互设计.md 第 6 节）
	SubtaskDone  int     `json:"subtaskDone"`
	SubtaskTotal int     `json:"subtaskTotal"`
	CommentCount int     `json:"commentCount"`
	LinkCount    int     `json:"linkCount"`
	Labels       []Label `json:"labels"`
}

type Label struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Color string `json:"color"`
}

const taskCols = `id, workspace_id, column_id, title, description_md, priority, start_date, due_date, assignee, sort, updated_at`

func (s *Service) TaskList(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	rows, err := s.store.db.Query(
		`SELECT `+taskCols+` FROM tasks WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY column_id, sort`, in.WorkspaceID)
	if err != nil {
		return nil, internalError(err)
	}
	defer rows.Close()
	out := []Task{}
	for rows.Next() {
		var t Task
		t.Labels = []Label{}
		if err := rows.Scan(&t.ID, &t.WorkspaceID, &t.ColumnID, &t.Title, &t.DescriptionMD, &t.Priority, &t.StartDate, &t.DueDate, &t.Assignee, &t.Sort, &t.UpdatedAt); err != nil {
			return nil, internalError(err)
		}
		out = append(out, t)
	}
	if err := s.fillTaskCardData(out); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"tasks": out}, nil
}

// fillTaskCardData 给任务列表挂载子任务进度、评论数和标签（三次聚合查询）。
func (s *Service) fillTaskCardData(tasks []Task) error {
	if len(tasks) == 0 {
		return nil
	}
	ids := make([]string, len(tasks))
	index := map[string]int{}
	for i, t := range tasks {
		ids[i] = t.ID
		index[t.ID] = i
	}
	marks := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		marks[i] = "?"
		args[i] = id
	}
	in := "(" + joinStrings(marks, ",") + ")"

	rows, err := s.store.db.Query(
		`SELECT task_id, COUNT(*), COALESCE(SUM(done), 0) FROM subtasks WHERE deleted_at IS NULL AND task_id IN `+in+` GROUP BY task_id`, args...)
	if err != nil {
		return err
	}
	for rows.Next() {
		var taskID string
		var total, done int
		if err := rows.Scan(&taskID, &total, &done); err != nil {
			rows.Close()
			return err
		}
		if i, ok := index[taskID]; ok {
			tasks[i].SubtaskTotal = total
			tasks[i].SubtaskDone = done
		}
	}
	rows.Close()

	rows, err = s.store.db.Query(
		`SELECT task_id, COUNT(*) FROM comments WHERE deleted_at IS NULL AND task_id IN `+in+` GROUP BY task_id`, args...)
	if err != nil {
		return err
	}
	for rows.Next() {
		var taskID string
		var count int
		if err := rows.Scan(&taskID, &count); err != nil {
			rows.Close()
			return err
		}
		if i, ok := index[taskID]; ok {
			tasks[i].CommentCount = count
		}
	}
	rows.Close()

	rows, err = s.store.db.Query(
		`SELECT from_id, COUNT(*) FROM links WHERE from_type = 'task' AND from_id IN `+in+` GROUP BY from_id`, args...)
	if err != nil {
		return err
	}
	for rows.Next() {
		var fromID string
		var count int
		if err := rows.Scan(&fromID, &count); err != nil {
			rows.Close()
			return err
		}
		if i, ok := index[fromID]; ok {
			tasks[i].LinkCount = count
		}
	}
	rows.Close()

	rows, err = s.store.db.Query(
		`SELECT l.task_id, lb.id, lb.name, lb.color FROM task_label_links l
		 JOIN task_labels lb ON lb.id = l.label_id AND lb.deleted_at IS NULL
		 WHERE l.task_id IN `+in, args...)
	if err != nil {
		return err
	}
	for rows.Next() {
		var taskID string
		var lb Label
		if err := rows.Scan(&taskID, &lb.ID, &lb.Name, &lb.Color); err != nil {
			rows.Close()
			return err
		}
		if i, ok := index[taskID]; ok {
			tasks[i].Labels = append(tasks[i].Labels, lb)
		}
	}
	rows.Close()
	return nil
}

func joinStrings(parts []string, sep string) string {
	out := ""
	for i, p := range parts {
		if i > 0 {
			out += sep
		}
		out += p
	}
	return out
}

var validPriorities = map[string]bool{"none": true, "low": true, "medium": true, "high": true, "urgent": true}

func (s *Service) TaskCreate(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string  `json:"workspaceId"`
		ColumnID    string  `json:"columnId"`
		Title       string  `json:"title"`
		Priority    string  `json:"priority"`
		DueDate     *string `json:"dueDate"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Title = strings.TrimSpace(in.Title)
	if in.WorkspaceID == "" || in.ColumnID == "" || in.Title == "" {
		return nil, invalidParams("workspaceId, columnId and title are required")
	}
	if in.Priority == "" {
		in.Priority = "none"
	}
	if !validPriorities[in.Priority] {
		return nil, invalidParams("invalid priority")
	}
	sort, err := s.store.nextSort("tasks", "column_id", in.ColumnID)
	if err != nil {
		return nil, internalError(err)
	}
	now := now()
	t := Task{
		ID: newULID(), WorkspaceID: in.WorkspaceID, ColumnID: in.ColumnID,
		Title: in.Title, Priority: in.Priority, DueDate: in.DueDate, Sort: sort, UpdatedAt: now,
		Labels: []Label{},
	}
	if _, err := s.store.db.Exec(
		`INSERT INTO tasks (id, workspace_id, column_id, title, priority, due_date, sort, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		t.ID, t.WorkspaceID, t.ColumnID, t.Title, t.Priority, t.DueDate, t.Sort, now, now); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"task": t}, nil
}

func (s *Service) TaskUpdate(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID            string  `json:"id"`
		Title         string  `json:"title"`
		DescriptionMD string  `json:"descriptionMd"`
		Priority      string  `json:"priority"`
		StartDate     *string `json:"startDate"`
		DueDate       *string `json:"dueDate"`
		Assignee      string  `json:"assignee"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	in.Title = strings.TrimSpace(in.Title)
	if in.ID == "" || in.Title == "" {
		return nil, invalidParams("id and title are required")
	}
	if !validPriorities[in.Priority] {
		return nil, invalidParams("invalid priority")
	}
	res, err := s.store.db.Exec(
		`UPDATE tasks SET title = ?, description_md = ?, priority = ?, start_date = ?, due_date = ?, assignee = ?, updated_at = ?
		 WHERE id = ? AND deleted_at IS NULL`,
		in.Title, in.DescriptionMD, in.Priority, in.StartDate, in.DueDate, in.Assignee, now(), in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound("task")
	}
	return map[string]any{"ok": true}, nil
}

// TaskMove 拖拽移动：换列 + 定位到 beforeId 之前（null 表示列尾）。
func (s *Service) TaskMove(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID       string  `json:"id"`
		ColumnID string  `json:"columnId"`
		BeforeID *string `json:"beforeId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	if in.ID == "" || in.ColumnID == "" {
		return nil, invalidParams("id and columnId are required")
	}
	var newSort int64
	if in.BeforeID != nil {
		// 找到目标位置的卡片及其前一张卡片的 sort，取中点。
		var beforeSort, prevSort int64
		err := s.store.db.QueryRow(
			`SELECT sort FROM tasks WHERE id = ? AND deleted_at IS NULL`, *in.BeforeID).Scan(&beforeSort)
		if err != nil {
			return nil, notFound("before task")
		}
		prev := sql.NullInt64{}
		if err := s.store.db.QueryRow(
			`SELECT MAX(sort) FROM tasks WHERE column_id = ? AND sort < ? AND id != ? AND deleted_at IS NULL`,
			in.ColumnID, beforeSort, in.ID).Scan(&prev); err != nil {
			return nil, internalError(err)
		}
		prevSort = prev.Int64
		newSort = prevSort + (beforeSort-prevSort)/2
		if newSort == prevSort || newSort == beforeSort {
			// 间隔耗尽：重整该列后重算一次。
			if perr := s.renormalizeColumn(in.ColumnID); perr != nil {
				return nil, perr
			}
			return s.TaskMove(params)
		}
	} else {
		sort, err := s.store.nextSort("tasks", "column_id", in.ColumnID)
		if err != nil {
			return nil, internalError(err)
		}
		newSort = sort
	}
	res, err := s.store.db.Exec(
		`UPDATE tasks SET column_id = ?, sort = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
		in.ColumnID, newSort, now(), in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound("task")
	}
	return map[string]any{"ok": true, "sort": newSort}, nil
}

func (s *Service) renormalizeColumn(columnID string) *dbxpluginsdk.PluginError {
	rows, err := s.store.db.Query(
		`SELECT id FROM tasks WHERE column_id = ? AND deleted_at IS NULL ORDER BY sort`, columnID)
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
		if _, err := s.store.db.Exec(`UPDATE tasks SET sort = ? WHERE id = ?`, int64((i+1)*1000), id); err != nil {
			return internalError(err)
		}
	}
	return nil
}

func (s *Service) TaskDelete(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID string `json:"id"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	res, err := s.store.db.Exec(
		`UPDATE tasks SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`, now(), now(), in.ID)
	if err != nil {
		return nil, internalError(err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, notFound("task")
	}
	return map[string]any{"ok": true}, nil
}
