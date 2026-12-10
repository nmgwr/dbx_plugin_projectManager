package main

import (
	"encoding/json"
	"strings"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// MCP 工具面（AI-1）：向 DBX 内置 AI 助手暴露工作空间的读工具 + 写工具。
// 宿主经 mcp/tools 发现工具、经 mcp/call 调用；写工具不标 readOnlyHint，
// DBX 每次调用前会向用户展示完整参数确认（见 doc/AI功能规划.md）。
// 工具实现全部复用 service 层方法，不新增存储路径。

// mcpCallInput 是宿主调用载荷；arguments 为工具参数对象。
type mcpCallInput struct {
	Tool      string          `json:"tool"`
	Arguments json.RawMessage `json:"arguments"`
}

func roTool(name, desc string, props map[string]any, required []string) map[string]any {
	return map[string]any{
		"name":        name,
		"description": desc,
		"inputSchema": map[string]any{
			"type":       "object",
			"properties": props,
			"required":   required,
		},
		"annotations": map[string]any{"readOnlyHint": true},
	}
}

func writeTool(name, desc string, props map[string]any, required []string) map[string]any {
	t := roTool(name, desc, props, required)
	// 写工具不带 readOnlyHint：宿主逐次参数确认
	delete(t, "annotations")
	return t
}

func strProp(desc string) map[string]any { return map[string]any{"type": "string", "description": desc} }

// MCPTools 返回工具清单。宿主会传入正在绑定的 connectionId（无连接插件忽略）。
func (s *Service) MCPTools(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	wsId := strProp("工作空间 id（先调 list_workspaces 获取）")
	taskId := strProp("任务 id（经 list_tasks/search 获取）")
	docId := strProp("文档 id（经 list_docs/search 获取）")
	tools := []map[string]any{
		roTool("list_workspaces", "列出全部工作空间：id、名称、简介、颜色。", map[string]any{}, nil),
		roTool("list_tasks", "列出工作空间的任务：标题、所属列、优先级、起止日期、负责人、标签、子任务进度。先粗查标题，相关任务再调 get_task 看描述和评论详情。",
			map[string]any{"workspaceId": wsId}, []string{"workspaceId"}),
		roTool("list_docs", "列出工作空间的文档树：标题、文件夹层级。相关文档再调 get_doc 读正文。",
			map[string]any{"workspaceId": wsId}, []string{"workspaceId"}),
		roTool("list_assets", "列出工作空间的资料文件和文件夹树：名称、类型、大小。",
			map[string]any{"workspaceId": wsId}, []string{"workspaceId"}),
		roTool("get_task", "读取任务完整详情：描述、子任务、评论、标签、关联的文档和文件。",
			map[string]any{"taskId": taskId}, []string{"taskId"}),
		roTool("get_doc", "读取文档完整正文（Markdown）。",
			map[string]any{"docId": docId}, []string{"docId"}),
		roTool("search", "在工作空间内按关键词搜索任务标题/描述、文档标题、资料文件名。",
			map[string]any{
				"workspaceId": wsId,
				"query":       strProp("搜索关键词"),
			}, []string{"workspaceId", "query"}),
		writeTool("create_task", "在工作空间创建任务。columnId 省略时放入第一列。",
			map[string]any{
				"workspaceId": wsId,
				"title":       strProp("任务标题"),
				"columnId":    strProp("目标列 id，省略时放入第一列"),
				"priority":    map[string]any{"type": "string", "enum": []string{"none", "low", "medium", "high", "urgent"}, "description": "优先级"},
			}, []string{"workspaceId", "title"}),
	}
	return map[string]any{"tools": tools}, nil
}

// MCPCall 执行一次工具调用，返回 MCP CallToolResult。
func (s *Service) MCPCall(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in mcpCallInput
	if e := decode(params, &in); e != nil {
		return mcpError("invalid params"), nil
	}
	// 宿主可能带前缀（pm__name），按后缀匹配，兼容两种形态。
	name := in.Tool
	if i := strings.LastIndex(name, "__"); i >= 0 {
		name = name[i+2:]
	}
	res, errText := s.dispatchTool(name, in.Arguments)
	if errText != "" {
		return mcpError(errText), nil
	}
	payload, _ := json.Marshal(res)
	return map[string]any{
		"content": []map[string]any{{"type": "text", "text": string(payload)}},
		"isError": false,
	}, nil
}

func mcpError(text string) map[string]any {
	return map[string]any{
		"content": []map[string]any{{"type": "text", "text": text}},
		"isError": true,
	}
}

// dispatchTool 把工具调用分发到 service 层读方法；写方法另行校验。
func (s *Service) dispatchTool(name string, args json.RawMessage) (any, string) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
		TaskID      string `json:"taskId"`
		DocID       string `json:"docId"`
		ColumnID    string `json:"columnId"`
		Title       string `json:"title"`
		Query       string `json:"query"`
		Priority    string `json:"priority"`
	}
	if len(args) > 0 {
		if err := json.Unmarshal(args, &in); err != nil {
			return nil, "invalid arguments: " + err.Error()
		}
	}
	switch name {
	case "list_workspaces":
		r, perr := s.WorkspaceList()
		if perr != nil {
			return nil, perr.Message
		}
		return r, ""
	case "list_tasks":
		if in.WorkspaceID == "" {
			return nil, "workspaceId is required"
		}
		return s.toolListTasks(in.WorkspaceID)
	case "list_docs":
		if in.WorkspaceID == "" {
			return nil, "workspaceId is required"
		}
		r, perr := s.DocTree(mustJSON(map[string]any{"workspaceId": in.WorkspaceID}))
		if perr != nil {
			return nil, perr.Message
		}
		return r, ""
	case "list_assets":
		if in.WorkspaceID == "" {
			return nil, "workspaceId is required"
		}
		r, perr := s.AssetTree(mustJSON(map[string]any{"workspaceId": in.WorkspaceID}))
		if perr != nil {
			return nil, perr.Message
		}
		return r, ""
	case "get_task":
		if in.TaskID == "" {
			return nil, "taskId is required"
		}
		r, perr := s.TaskDetail(mustJSON(map[string]any{"id": in.TaskID}))
		if perr != nil {
			return nil, perr.Message
		}
		return r, ""
	case "get_doc":
		if in.DocID == "" {
			return nil, "docId is required"
		}
		r, perr := s.DocGet(mustJSON(map[string]any{"id": in.DocID}))
		if perr != nil {
			return nil, perr.Message
		}
		return r, ""
	case "search":
		if in.WorkspaceID == "" || strings.TrimSpace(in.Query) == "" {
			return nil, "workspaceId and query are required"
		}
		return s.toolSearch(in.WorkspaceID, in.Query)
	case "create_task":
		if in.WorkspaceID == "" || strings.TrimSpace(in.Title) == "" {
			return nil, "workspaceId and title are required"
		}
		return s.toolCreateTask(in.WorkspaceID, in.ColumnID, in.Title, in.Priority)
	default:
		return nil, "unknown tool: " + name
	}
}

func mustJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

// toolListTasks 任务列表带列名：模型读列名比读 id 更直观。
func (s *Service) toolListTasks(workspaceID string) (any, string) {
	colsRes, perr := s.ColumnList(mustJSON(map[string]any{"workspaceId": workspaceID}))
	if perr != nil {
		return nil, perr.Message
	}
	colNames := map[string]string{}
	if m, ok := colsRes.(map[string]any); ok {
		if cols, ok := m["columns"].([]Column); ok {
			for _, c := range cols {
				colNames[c.ID] = c.Name
			}
		}
	}
	tasksRes, perr := s.TaskList(mustJSON(map[string]any{"workspaceId": workspaceID}))
	if perr != nil {
		return nil, perr.Message
	}
	m, ok := tasksRes.(map[string]any)
	if !ok {
		return nil, "unexpected task list result"
	}
	tasks, _ := m["tasks"].([]Task)
	out := []map[string]any{}
	const maxRows = 300
	for _, t := range tasks {
		if len(out) >= maxRows {
			break
		}
		out = append(out, map[string]any{
			"id": t.ID, "title": t.Title, "column": colNames[t.ColumnID],
			"priority": t.Priority, "startDate": t.StartDate, "dueDate": t.DueDate,
			"assignee": t.Assignee, "labels": t.Labels,
			"subtaskDone": t.SubtaskDone, "subtaskTotal": t.SubtaskTotal,
		})
	}
	return map[string]any{
		"tasks":     out,
		"truncated": len(tasks) > maxRows,
		"note":      "相关任务请调 get_task 读取描述、子任务与评论详情",
	}, ""
}

// toolSearch 跨任务/文档/资料按关键词模糊匹配（标题类字段 LIKE）。
func (s *Service) toolSearch(workspaceID, query string) (any, string) {
	like := "%" + strings.TrimSpace(query) + "%"
	type hit struct {
		Kind  string `json:"kind"` // task | doc | asset
		ID    string `json:"id"`
		Title string `json:"title"`
	}
	hits := []hit{}
	const perKind = 20
	rows, err := s.store.db.Query(
		`SELECT id, title FROM tasks WHERE workspace_id = ? AND deleted_at IS NULL AND (title LIKE ? OR description_md LIKE ?) LIMIT ?`,
		workspaceID, like, like, perKind)
	if err != nil {
		return nil, err.Error()
	}
	for rows.Next() {
		var id, title string
		if rows.Scan(&id, &title) == nil {
			hits = append(hits, hit{Kind: "task", ID: id, Title: title})
		}
	}
	rows.Close()
	rows, err = s.store.db.Query(
		`SELECT id, title FROM docs WHERE workspace_id = ? AND deleted_at IS NULL AND title LIKE ? LIMIT ?`,
		workspaceID, like, perKind)
	if err != nil {
		return nil, err.Error()
	}
	for rows.Next() {
		var id, title string
		if rows.Scan(&id, &title) == nil {
			hits = append(hits, hit{Kind: "doc", ID: id, Title: title})
		}
	}
	rows.Close()
	rows, err = s.store.db.Query(
		`SELECT id, name FROM assets WHERE workspace_id = ? AND deleted_at IS NULL AND name LIKE ? LIMIT ?`,
		workspaceID, like, perKind)
	if err != nil {
		return nil, err.Error()
	}
	for rows.Next() {
		var id, title string
		if rows.Scan(&id, &title) == nil {
			hits = append(hits, hit{Kind: "asset", ID: id, Title: title})
		}
	}
	rows.Close()
	return map[string]any{
		"query": query,
		"hits":  hits,
		"note":  "kind=task 用 get_task、kind=doc 用 get_doc 读详情",
	}, ""
}

// toolCreateTask 写工具：未提供 columnId 时落到工作空间第一列。
func (s *Service) toolCreateTask(workspaceID, columnID, title, priority string) (any, string) {
	if columnID == "" {
		var first string
		err := s.store.db.QueryRow(
			`SELECT id FROM task_columns WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY sort LIMIT 1`, workspaceID).Scan(&first)
		if err != nil {
			return nil, "no column found in workspace"
		}
		columnID = first
	}
	params := map[string]any{"workspaceId": workspaceID, "columnId": columnID, "title": strings.TrimSpace(title)}
	if priority != "" {
		params["priority"] = priority
	}
	r, perr := s.TaskCreate(mustJSON(params))
	if perr != nil {
		return nil, perr.Message
	}
	return r, ""
}

