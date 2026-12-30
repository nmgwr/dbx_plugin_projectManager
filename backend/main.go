package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// stripWindowsVerbatimPrefix 去掉 Windows canonicalize 产生的 \\?\ / \\?\UNC\ 前缀。
// 该前缀里的 "?" 会被 SQLite 驱动当作查询参数分隔符截断路径（见排查经验 #61）。
func stripWindowsVerbatimPrefix(p string) string {
	switch {
	case strings.HasPrefix(p, `\\?\UNC\`):
		return `\\` + p[len(`\\?\UNC\`):]
	case strings.HasPrefix(p, `//?/UNC/`):
		return `//` + p[len(`//?/UNC/`):]
	case len(p) >= 6 && (strings.HasPrefix(p, `\\?\`) || strings.HasPrefix(p, `//?/`)) && p[5] == ':':
		return p[4:]
	default:
		return p
	}
}

func normalizeDataDir(dir string) string {
	if dir == "" {
		return ""
	}
	dir = stripWindowsVerbatimPrefix(dir)
	abs, err := filepath.Abs(dir)
	if err != nil {
		return filepath.Clean(dir)
	}
	return abs
}

// sameDirPath 跨平台比较目录是否相同：Windows 文件系统默认大小写不敏感。
func sameDirPath(a, b string) bool {
	a, b = normalizeDataDir(a), normalizeDataDir(b)
	if a == "" || b == "" {
		return a == b
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func storeCacheKey(dir string) string {
	dir = normalizeDataDir(dir)
	if runtime.GOOS == "windows" {
		return strings.ToLower(dir)
	}
	return dir
}

// defaultDataDir 是宿主下发的插件数据目录；开发宿主不下发时落到用户缓存目录，
// 保证 dbx-plugin dev 里也能持久化联调。
func defaultDataDir() string {
	if dir := normalizeDataDir(dbxpluginsdk.DataDir()); dir != "" {
		if err := os.MkdirAll(dir, 0o700); err == nil {
			return dir
		}
	}
	cache, err := os.UserCacheDir()
	if err != nil {
		log.Fatal("plugin data directory unavailable: ", err)
	}
	dir := filepath.Join(cache, "com.nmgjiahang.dbx-plugin-pm")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		log.Fatal("plugin data directory unavailable: ", err)
	}
	return dir
}

// resolveDataDir 支持自定义存储位置：默认目录里的 settings.json 指针存在
// 且目录可用时用之，否则回退默认目录（见 backend/service_storage.go）。
func resolveDataDir() string {
	def := defaultDataDir()
	if custom := readCustomDir(def); custom != "" {
		if err := os.MkdirAll(custom, 0o700); err == nil {
			return custom
		}
	}
	return def
}

// plugin 持有数据访问层并把 JSON-RPC 方法分发给 service 层。
// service 层的方法签名与未来云端 REST API 一一对应，UI 不感知存储细节。
type plugin struct {
	mu          sync.RWMutex
	store       *Store
	dataDir     string
	initErr     error
	storesMu    sync.Mutex
	extraStores map[string]*Store
	connMu      sync.Mutex
	connDirs    map[string]connDirEntry
	connWriteMu sync.Mutex
}

func readOnlyMethod(method string) bool {
	switch method {
	case "workspace/list", "workspace/get",
		"column/list", "task/list", "task/get", "task/detail",
		"subtask/list", "comment/list", "label/list",
		"doc/tree", "doc/get", "doc/imageGet", "link/list",
		"asset/tree", "asset/downloadChunk", "asset/open", "asset/readText",
		"storage/getInfo", "system/pickDirectory", "stats/workspace",
		"mcp/tools", "ai/search", "ai/linkedIds", "ai/sessionList", "ai/sessionGet":
		return true
	default:
		return false
	}
}

func (p *plugin) Handle(
	_ dbxpluginsdk.RequestContext,
	method string,
	params json.RawMessage,
	emitter *dbxpluginsdk.Emitter,
) (any, *dbxpluginsdk.PluginError) {
	if method == "storage/setCustom" {
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.StorageSetCustom(params)
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	switch method {
	case "connection/test":
		return p.ConnectionTest(params)
	case "connection/connect":
		return p.ConnectionConnect(params)
	case "connection/disconnect":
		return p.ConnectionDisconnect(params)
	case "storage/sessionInit":
		return p.StorageSessionInit(params)
	case "storage/connectionDirs":
		return p.StorageConnectionDirs()
	case "storage/checkConnDir":
		return p.StorageCheckConnDir(params)
	case "storage/updateConnDir":
		p.connWriteMu.Lock()
		defer p.connWriteMu.Unlock()
		return p.StorageUpdateConnDir(params, emitter)
	}

	st, storeErr := p.storeForParams(params)
	if storeErr != nil && method != "storage/getInfo" {
		return nil, internalError(fmt.Errorf("storage initialization failed: %w", storeErr))
	}
	if st == nil && method != "storage/getInfo" {
		return nil, internalError(fmt.Errorf("storage store unavailable"))
	}
	if !readOnlyMethod(method) {
		st.writeMu.Lock()
		defer st.writeMu.Unlock()
	}

	svc := &Service{store: st}
	switch method {
	// 工作空间
	case "workspace/list":
		return svc.WorkspaceList()
	case "workspace/create":
		return svc.WorkspaceCreate(params)
	case "workspace/update":
		return svc.WorkspaceUpdate(params)
	case "workspace/archive":
		return svc.WorkspaceArchive(params)
	case "workspace/delete":
		return svc.WorkspaceDelete(params)
	// 看板列
	case "column/list":
		return svc.ColumnList(params)
	case "column/create":
		return svc.ColumnCreate(params)
	case "column/update":
		return svc.ColumnUpdate(params)
	case "column/delete":
		return svc.ColumnDelete(params)
	case "column/reorder":
		return svc.ColumnReorder(params)
	// 任务
	case "task/list":
		return svc.TaskList(params)
	case "task/create":
		return svc.TaskCreate(params)
	case "task/update":
		return svc.TaskUpdate(params)
	case "task/move":
		return svc.TaskMove(params)
	case "task/delete":
		return svc.TaskDelete(params)
	case "task/detail":
		return svc.TaskDetail(params)
	// 子任务
	case "subtask/create":
		return svc.SubtaskCreate(params)
	case "subtask/toggle":
		return svc.SubtaskToggle(params)
	case "subtask/delete":
		return svc.SubtaskDelete(params)
	// 评论
	case "comment/create":
		return svc.CommentCreate(params)
	case "comment/delete":
		return svc.CommentDelete(params)
	// 标签
	case "label/list":
		return svc.LabelList(params)
	case "label/create":
		return svc.LabelCreate(params)
	case "label/delete":
		return svc.LabelDelete(params)
	case "task/setLabels":
		return svc.TaskSetLabels(params)
	// 文档
	case "doc/tree":
		return svc.DocTree(params)
	case "doc/get":
		return svc.DocGet(params)
	case "doc/create":
		return svc.DocCreate(params)
	case "doc/update":
		return svc.DocUpdate(params)
	case "doc/exportMarkdown":
		return svc.DocExportMarkdown(params)
	case "doc/move":
		return svc.DocMove(params)
	case "doc/delete":
		return svc.DocDelete(params)
	// 通用关联
	case "link/list":
		return svc.LinkList(params)
	case "link/add":
		return svc.LinkAdd(params)
	case "link/remove":
		return svc.LinkRemove(params)
	// 资料
	case "asset/tree":
		return svc.AssetTree(params)
	case "asset/createFolder":
		return svc.AssetCreateFolder(params)
	case "asset/rename":
		return svc.AssetRename(params)
	case "asset/move":
		return svc.AssetMove(params)
	case "asset/delete":
		return svc.AssetDelete(params)
	case "asset/uploadBegin":
		return svc.AssetUploadBegin(params)
	case "asset/uploadChunk":
		return svc.AssetUploadChunk(params)
	case "asset/uploadFinish":
		return svc.AssetUploadFinish(params)
	case "asset/uploadCancel":
		return svc.AssetUploadCancel(params)
	case "asset/downloadChunk":
		return svc.AssetDownloadChunk(params)
	case "asset/preview":
		return svc.AssetPreview(params)
	case "asset/open":
		return svc.AssetOpen(params)
	// 存储位置（走 plugin 方法：需要换 store 或读会话目录）
	case "storage/getInfo":
		return p.StorageGetInfoFor(st, storeErr, requestDataDir(params))
	// 系统
	case "system/pickDirectory":
		return svc.SystemPickDirectory(params)
	// 概览统计
	case "stats/workspace":
		return svc.StatsWorkspace(params)
	// MCP 工具面（向 DBX 内置 AI 助手暴露，doc/AI功能规划.md）
	case "mcp/tools":
		return svc.MCPTools(params)
	case "mcp/call":
		return svc.MCPCall(params)
	// AI Agent 循环的内容读取通道
	case "asset/readText":
		return svc.AssetReadText(params)
	// AI 全文检索（v3：确定性检索代替模型规划）
	case "ai/search":
		return svc.AISearch(params)
	// Agent 写接口（前端按"需我确认/完全自动"门禁）
	case "ai/createTask":
		return svc.AiCreateTask(params)
	case "ai/createDoc":
		return svc.AiCreateDoc(params)
	case "ai/addLink":
		return svc.AiAddLink(params)
	case "ai/log":
		return svc.AILog(params)
	// AI 助手：任务栏目范围裁剪与历史会话
	case "ai/linkedIds":
		return svc.AiLinkedIDs(params)
	case "ai/sessionSave":
		return svc.AiSessionSave(params)
	case "ai/sessionList":
		return svc.AiSessionList(params)
	case "ai/sessionGet":
		return svc.AiSessionGet(params)
	case "ai/sessionDelete":
		return svc.AiSessionDelete(params)
	case "ai/sessionClear":
		return svc.AiSessionClear(params)
	// 文档插图
	case "doc/imageSave":
		return svc.DocImageSave(params)
	case "doc/imageGet":
		return svc.DocImageGet(params)
	default:
		// 宿主观测事件等未知方法：识别信封 {kind:"ai.*", payload} 并转发给工作台 UI（排查经验 #18）
		var env struct {
			Kind    string          `json:"kind"`
			Payload json.RawMessage `json:"payload"`
		}
		if json.Unmarshal(params, &env) == nil && strings.HasPrefix(env.Kind, "ai.") {
			emitter.Event("ai/observe", map[string]any{"kind": env.Kind, "payload": env.Payload})
			return map[string]any{"ok": true}, nil
		}
		return nil, dbxpluginsdk.MethodNotFound(method)
	}
}

func main() {
	dataDir := resolveDataDir()
	store, initErr := OpenStore(dataDir)
	if initErr != nil {
		log.Printf("storage initialization failed: %v", initErr)
	}
	metadata := dbxpluginsdk.Metadata{
		ID:           "com.nmgjiahang.dbx-plugin-pm",
		Version:      "0.8.5",
		Capabilities: []string{"connections"},
	}
	p := &plugin{
		store:       store,
		dataDir:     dataDir,
		initErr:     initErr,
		extraStores: map[string]*Store{},
		connDirs:    loadConnDirs(),
	}
	server := dbxpluginsdk.NewServer(metadata, p)
	if err := server.Serve(); err != nil {
		log.Fatal(err)
	}
}
