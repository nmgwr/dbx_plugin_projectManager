package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"time"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// AI 运行日志：写到数据目录 logs/ai-YYYYMMDD.log（JSONL，按天滚动，最多留 7 天）。
// 用户在 DBX 里测试后，下次把日志交给排查即可（doc/排查经验.md #23）。
// 只在本机落盘，不出插件数据目录；含工作空间内容片段，排完障可整目录删除。

const aiLogKeepDays = 7

func aiLogFile(dataDir string) string {
	return filepath.Join(dataDir, "logs", "ai-"+time.Now().Format("20060102")+".log")
}

// appendAILogs 追加 JSONL 日志行并顺手清理过期日志。
func appendAILogs(dataDir string, entries []map[string]any) {
	path := aiLogFile(dataDir)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	for _, e := range entries {
		if _, ok := e["ts"]; !ok {
			e["ts"] = time.Now().Format(time.RFC3339)
		}
		b, err := json.Marshal(e)
		if err != nil {
			continue
		}
		f.Write(append(b, '\n'))
	}
	rotateAILogs(dataDir)
}

func rotateAILogs(dataDir string) {
	matches, err := filepath.Glob(filepath.Join(dataDir, "logs", "ai-*.log"))
	if err != nil || len(matches) <= aiLogKeepDays {
		return
	}
	sort.Strings(matches) // 文件名含日期，字典序即时间序
	for _, old := range matches[:len(matches)-aiLogKeepDays] {
		os.Remove(old)
	}
}

// aiLogEvent 供 service 层在工具执行时自动记录（同步、失败静默）。
func (s *Service) aiLogEvent(event string, fields map[string]any) {
	e := map[string]any{"event": event, "side": "sidecar"}
	for k, v := range fields {
		e[k] = v
	}
	appendAILogs(s.store.dataDir, []map[string]any{e})
}

// AILog 接收前端批量上报的 Agent 循环日志（每轮模型回复原文/解析结果/错误）。
func (s *Service) AILog(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		Lines []map[string]any `json:"lines"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	for i := range in.Lines {
		in.Lines[i]["side"] = "ui"
	}
	appendAILogs(s.store.dataDir, in.Lines)
	return map[string]any{"ok": true}, nil
}
