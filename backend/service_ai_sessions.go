package main

import (
	"encoding/json"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// AI 助手历史会话（doc/AI功能规划.md）：失去焦点或手动「新对话」时归档到
// 数据目录 data.db 的 ai_sessions 表，支持查看/继续/删除。messages 为前端
// 消息数组的 JSON 原文（role/content/tool/summary/ok），后端不解析。

// AiSessionSave 归档一条会话。title 缺省时由前端传首条用户消息截断。
func (s *Service) AiSessionSave(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string          `json:"workspaceId"`
		Title       string          `json:"title"`
		Messages    json.RawMessage `json:"messages"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	if in.WorkspaceID == "" || len(in.Messages) == 0 {
		return nil, invalidParams("workspaceId and messages are required")
	}
	// 防御：确认是合法 JSON 数组，单条会话上限 512KB（正常会话几十 KB 以内）
	var arr []any
	if err := json.Unmarshal(in.Messages, &arr); err != nil {
		return nil, invalidParams("messages must be a JSON array")
	}
	if len(in.Messages) > 512*1024 {
		return nil, invalidParams("session too large")
	}
	id := newULID()
	ts := now()
	if _, err := s.store.db.Exec(
		`INSERT INTO ai_sessions (id, workspace_id, title, messages, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		id, in.WorkspaceID, in.Title, string(in.Messages), ts, ts); err != nil {
		return nil, internalError(err)
	}
	s.aiLogEvent("ai/sessionSave", map[string]any{"id": id, "title": in.Title, "messages": len(arr)})
	return map[string]any{"ok": true, "id": id}, nil
}

// AiSessionList 按工作空间列出历史会话（新的在前），不含 messages 正文。
func (s *Service) AiSessionList(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	if in.WorkspaceID == "" {
		return nil, invalidParams("workspaceId is required")
	}
	rows, err := s.store.db.Query(
		`SELECT id, title, created_at, updated_at, json_array_length(messages) FROM ai_sessions
		 WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 100`, in.WorkspaceID)
	if err != nil {
		return nil, internalError(err)
	}
	defer rows.Close()
	type SessionMeta struct {
		ID        string `json:"id"`
		Title     string `json:"title"`
		CreatedAt string `json:"createdAt"`
		UpdatedAt string `json:"updatedAt"`
		MsgCount  int    `json:"msgCount"`
	}
	out := []SessionMeta{}
	for rows.Next() {
		var m SessionMeta
		if err := rows.Scan(&m.ID, &m.Title, &m.CreatedAt, &m.UpdatedAt, &m.MsgCount); err != nil {
			return nil, internalError(err)
		}
		out = append(out, m)
	}
	return map[string]any{"sessions": out}, nil
}

// AiSessionGet 读取一条会话的完整消息。
func (s *Service) AiSessionGet(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID string `json:"id"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	var title, messages, createdAt, updatedAt string
	err := s.store.db.QueryRow(
		`SELECT title, messages, created_at, updated_at FROM ai_sessions WHERE id = ? AND deleted_at IS NULL`, in.ID).
		Scan(&title, &messages, &createdAt, &updatedAt)
	if err != nil {
		return nil, notFound("session")
	}
	var arr []any
	if err := json.Unmarshal([]byte(messages), &arr); err != nil {
		arr = []any{}
	}
	return map[string]any{
		"session": map[string]any{
			"id": in.ID, "title": title, "messages": arr, "createdAt": createdAt, "updatedAt": updatedAt,
		},
	}, nil
}

// AiSessionDelete 软删除一条历史会话。
func (s *Service) AiSessionDelete(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID string `json:"id"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	if _, err := s.store.db.Exec(`UPDATE ai_sessions SET deleted_at = ? WHERE id = ?`, now(), in.ID); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"ok": true}, nil
}

// AiSessionClear 软删除某工作空间的全部历史会话。
func (s *Service) AiSessionClear(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		WorkspaceID string `json:"workspaceId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	if in.WorkspaceID == "" {
		return nil, invalidParams("workspaceId is required")
	}
	if _, err := s.store.db.Exec(`UPDATE ai_sessions SET deleted_at = ? WHERE workspace_id = ? AND deleted_at IS NULL`, now(), in.WorkspaceID); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{"ok": true}, nil
}
