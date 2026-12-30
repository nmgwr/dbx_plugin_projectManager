package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// 多连接数据目录模型（目录完全由插件 sidecar 分配与维护，不写宿主 external_config）：
// - 新建连接表单只填连接名称；connect 时程序自动分配 defaultDataDir()/connections/<清洗连接名>，
//   保证未被其他连接占用且目录不存在/为空；分配一次后固定不变（改连接名不搬目录）。
// - 升级前的老连接若 lifecycle 参数仍带 external_config.storage_dir，优先沿用老目录，老数据不动。
// - 不同目录各自持有独立 Store（独立 data.db 与 files/），同时开窗口互不串数据；
//   同一目录多入口共享同一套数据。业务 RPC 带 sessionConnId 时以 sidecar 映射为权威路由目标目录。
// - 目录映射 conn-dirs.json 存在宿主默认数据目录下，sidecar 重启不丢。

type connDirEntry struct {
	Dir  string `json:"dir"`
	Name string `json:"name"`
}

func connDirsFile() string {
	return filepath.Join(defaultDataDir(), "conn-dirs.json")
}

func loadConnDirs() map[string]connDirEntry {
	m := map[string]connDirEntry{}
	b, err := os.ReadFile(connDirsFile())
	if err != nil {
		return m
	}
	_ = json.Unmarshal(b, &m)
	if m == nil {
		m = map[string]connDirEntry{}
	}
	return m
}

func (p *plugin) saveConnDirsLocked() error {
	b, err := json.MarshalIndent(p.connDirs, "", "  ")
	if err != nil {
		return err
	}
	path := connDirsFile()
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// ---------- 参数解析 ----------

func requestDataDir(params json.RawMessage) string {
	if len(params) == 0 {
		return ""
	}
	var in struct {
		DataDir string `json:"dataDir"`
	}
	if json.Unmarshal(params, &in) != nil {
		return ""
	}
	return normalizeDataDir(in.DataDir)
}

func requestSessionConnID(params json.RawMessage) string {
	if len(params) == 0 {
		return ""
	}
	var in struct {
		SessionConnID string `json:"sessionConnId"`
	}
	if json.Unmarshal(params, &in) != nil {
		return ""
	}
	return strings.TrimSpace(in.SessionConnID)
}

func strField(m map[string]any, keys ...string) string {
	if m == nil {
		return ""
	}
	for _, k := range keys {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func mapField(m map[string]any, key string) map[string]any {
	if m == nil {
		return nil
	}
	sub, _ := m[key].(map[string]any)
	return sub
}

// extractStorageDirFromParams 仅用于兼容升级前旧表单保存的 external_config.storage_dir。
func extractStorageDirFromParams(params json.RawMessage) string {
	var m map[string]any
	if json.Unmarshal(params, &m) != nil {
		return ""
	}
	if conn := mapField(m, "connection"); conn != nil {
		for _, subKey := range []string{"external_config", "config"} {
			if v := strField(mapField(conn, subKey), "storage_dir", "storageDir"); v != "" {
				return v
			}
		}
	}
	if v := strField(m, "storage_dir", "storageDir"); v != "" {
		return v
	}
	for _, subKey := range []string{"config", "external_config"} {
		if v := strField(mapField(m, subKey), "storage_dir", "storageDir"); v != "" {
			return v
		}
	}
	return ""
}

func connectionMetaFromParams(params json.RawMessage) (id, name string) {
	var m map[string]any
	if json.Unmarshal(params, &m) != nil {
		return "", ""
	}
	id = strField(m, "connectionId")
	name = strField(m, "connectionName")
	if conn := mapField(m, "connection"); conn != nil {
		if v := strField(conn, "id"); v != "" {
			id = v
		}
		if v := strField(conn, "name"); v != "" {
			name = v
		}
	}
	return id, name
}

// ---------- Store 解析（按目录缓存，connWriteMu 串行化分配/迁移） ----------

func (p *plugin) resolveStore(dir string) (*Store, error) {
	dir = normalizeDataDir(dir)
	if dir == "" || sameDirPath(dir, p.dataDir) {
		return p.store, p.initErr
	}
	key := storeCacheKey(dir)
	p.storesMu.Lock()
	defer p.storesMu.Unlock()
	if p.extraStores == nil {
		p.extraStores = map[string]*Store{}
	}
	if st, ok := p.extraStores[key]; ok {
		return st, nil
	}
	st, err := OpenStore(dir)
	if err != nil {
		return nil, err
	}
	p.extraStores[key] = st
	return st, nil
}

func (p *plugin) storeForParams(params json.RawMessage) (*Store, error) {
	sid := requestSessionConnID(params)
	if sid != "" {
		p.connMu.Lock()
		entry, ok := p.connDirs[sid]
		p.connMu.Unlock()
		if ok && entry.Dir != "" {
			return p.resolveStore(entry.Dir)
		}
	}
	dir := requestDataDir(params)
	if dir != "" {
		return p.resolveStore(dir)
	}
	return p.store, p.initErr
}

// ---------- 跨平台目录名清洗与自动分配 ----------

var windowsReservedNames = map[string]bool{
	"CON": true, "PRN": true, "AUX": true, "NUL": true,
	"COM1": true, "COM2": true, "COM3": true, "COM4": true, "COM5": true,
	"COM6": true, "COM7": true, "COM8": true, "COM9": true,
	"LPT1": true, "LPT2": true, "LPT3": true, "LPT4": true, "LPT5": true,
	"LPT6": true, "LPT7": true, "LPT8": true, "LPT9": true,
}

// sanitizeDirName 生成跨 Windows / macOS / Linux 都合法的安全目录名（最长 32 个字符）。
func sanitizeDirName(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		// Windows 禁用字符 + 控制字符 + Unix 分隔符 /
		if r < 32 || strings.ContainsRune(`<>:"/\|?*`, r) {
			b.WriteRune('-')
		} else {
			b.WriteRune(r)
		}
	}
	s := strings.TrimSpace(b.String())
	// Windows 不允许以点或空格结尾；Unix 下去掉前导点避免变成隐藏目录
	s = strings.TrimLeft(s, ".")
	s = strings.TrimRight(s, ". ")
	if s == "" {
		s = "conn"
	}
	firstPart := strings.ToUpper(strings.SplitN(s, ".", 2)[0])
	if windowsReservedNames[firstPart] {
		s = "_" + s
	}
	runes := []rune(s)
	if len(runes) > 32 {
		s = string(runes[:32])
	}
	s = strings.TrimRight(s, ". -")
	if s == "" {
		s = "conn"
	}
	return s
}

// allocateNewConnDirLocked 调用方须持有 connWriteMu，保证并发新建不会分到同一目录。
func (p *plugin) allocateNewConnDirLocked(connName string) string {
	root := filepath.Join(defaultDataDir(), "connections")
	base := sanitizeDirName(connName)

	p.connMu.Lock()
	used := make(map[string]bool, len(p.connDirs))
	for _, e := range p.connDirs {
		if e.Dir != "" {
			used[storeCacheKey(e.Dir)] = true
		}
	}
	p.connMu.Unlock()

	for i := 1; ; i++ {
		name := base
		if i > 1 {
			suffix := fmt.Sprintf("-%d", i)
			b := []rune(base)
			limit := 32 - len([]rune(suffix))
			if limit < 1 {
				limit = 1
			}
			if len(b) > limit {
				b = b[:limit]
			}
			name = strings.TrimRight(string(b), ". -") + suffix
		}
		cand := normalizeDataDir(filepath.Join(root, name))
		if used[storeCacheKey(cand)] {
			continue
		}
		entries, err := os.ReadDir(cand)
		if err == nil && len(entries) > 0 {
			// 目录非空则不抢用（防止误写已有文件）
			continue
		}
		if err != nil && !os.IsNotExist(err) {
			continue
		}
		return cand
	}
}

func (p *plugin) lookupConnDir(connID string) (connDirEntry, bool) {
	p.connMu.Lock()
	defer p.connMu.Unlock()
	e, ok := p.connDirs[connID]
	return e, ok
}

// ---------- 连接生命周期 RPC ----------

func (p *plugin) ConnectionTest(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	connID, name := connectionMetaFromParams(params)
	if name == "" {
		name = "轻量项目管理"
	}
	legacyDir := strings.TrimSpace(extractStorageDirFromParams(params))

	var dir string
	if connID != "" {
		if e, ok := p.lookupConnDir(connID); ok && e.Dir != "" {
			dir = e.Dir
		}
	}
	if dir == "" && legacyDir != "" {
		dir = normalizeDataDir(legacyDir)
	}
	if dir == "" {
		p.connWriteMu.Lock()
		// 预览时也检查实时占用（已有映射在 lock 后重查一次）
		dir = p.allocateNewConnDirLocked(name)
		p.connWriteMu.Unlock()
	}

	cleanDir, perr := validateWritableDir(dir)
	if perr != nil {
		return map[string]any{"success": false, "message": "自动分配的数据目录不可写：" + perr.Message}, nil
	}
	_, statErr := os.Stat(filepath.Join(cleanDir, "data.db"))
	if statErr == nil {
		return map[string]any{
			"success": true,
			"message": "连接测试通过：将使用该目录已有的项目管理数据（" + cleanDir + "）。",
		}, nil
	}
	return map[string]any{
		"success": true,
		"message": "连接测试通过：将为该连接使用独立的数据存储目录（" + cleanDir + "）。",
	}, nil
}

func (p *plugin) ConnectionConnect(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	p.connWriteMu.Lock()
	defer p.connWriteMu.Unlock()

	connID, name := connectionMetaFromParams(params)
	if name == "" {
		name = "轻量项目管理"
	}
	legacyDir := strings.TrimSpace(extractStorageDirFromParams(params))

	var dir string
	if connID != "" {
		if e, ok := p.lookupConnDir(connID); ok && e.Dir != "" {
			dir = e.Dir
		}
	}
	if dir == "" && legacyDir != "" {
		dir = normalizeDataDir(legacyDir)
	}
	if dir == "" {
		dir = p.allocateNewConnDirLocked(name)
	}

	cleanDir, perr := validateWritableDir(dir)
	if perr != nil {
		return map[string]any{"success": false, "message": "数据存储目录不可用：" + perr.Message}, nil
	}
	st, err := p.resolveStore(cleanDir)
	if err != nil || st == nil {
		msg := "数据库打开失败"
		if err != nil {
			msg = err.Error()
		}
		return map[string]any{"success": false, "message": "无法在数据目录打开数据库：" + msg}, nil
	}
	if connID != "" {
		p.connMu.Lock()
		if p.connDirs == nil {
			p.connDirs = map[string]connDirEntry{}
		}
		p.connDirs[connID] = connDirEntry{Dir: st.dataDir, Name: name}
		_ = p.saveConnDirsLocked()
		p.connMu.Unlock()
	}
	return map[string]any{
		"success":    true,
		"message":    "已连接到轻量项目管理（数据目录：" + st.dataDir + "）",
		"storageDir": st.dataDir,
	}, nil
}

func (p *plugin) ConnectionDisconnect(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	return map[string]any{"success": true}, nil
}

// ---------- 会话初始化与连接目录列表 ----------

func (p *plugin) StorageSessionInit(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ConnectionID string `json:"connectionId"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	connID := strings.TrimSpace(in.ConnectionID)
	if connID != "" {
		entry, ok := p.lookupConnDir(connID)
		if ok && entry.Dir != "" {
			return map[string]any{
				"dataDir":        entry.Dir,
				"connectionId":   connID,
				"connectionName": entry.Name,
			}, nil
		}
		return map[string]any{"needsReconnect": true, "connectionId": connID}, nil
	}
	return map[string]any{
		"dataDir":        normalizeDataDir(p.dataDir),
		"connectionId":   "",
		"connectionName": "",
	}, nil
}

func (p *plugin) StorageConnectionDirs() (any, *dbxpluginsdk.PluginError) {
	p.connMu.Lock()
	items := make([]map[string]any, 0, len(p.connDirs))
	for id, entry := range p.connDirs {
		items = append(items, map[string]any{"connectionId": id, "dir": entry.Dir, "name": entry.Name})
	}
	p.connMu.Unlock()
	return map[string]any{
		"defaultDir": normalizeDataDir(p.dataDir),
		"items":      items,
	}, nil
}

// ---------- 连接设置页修改数据目录（含迁移与共用目录提示） ----------

func stringSliceSet(list []string) map[string]bool {
	s := make(map[string]bool, len(list))
	for _, v := range list {
		if v = strings.TrimSpace(v); v != "" {
			s[v] = true
		}
	}
	return s
}

// sharedConnDirs 返回 connDirs 中同样指向 oldDir 的条目（若 aliveIds 非 nil 则只看仍存在的连接）。
func (p *plugin) sharedConnDirs(excludeID, oldDir string, aliveIds []string) []map[string]any {
	var alive map[string]bool
	if aliveIds != nil {
		alive = stringSliceSet(aliveIds)
	}
	p.connMu.Lock()
	defer p.connMu.Unlock()
	out := make([]map[string]any, 0)
	for id, e := range p.connDirs {
		if id == excludeID || e.Dir == "" {
			continue
		}
		if alive != nil && !alive[id] {
			continue
		}
		if sameDirPath(e.Dir, oldDir) {
			out = append(out, map[string]any{"connectionId": id, "name": e.Name})
		}
	}
	return out
}

func (p *plugin) StorageCheckConnDir(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ConnectionID string   `json:"connectionId"`
		Dir          string   `json:"dir"`
		AliveIds     []string `json:"aliveIds"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	connID := strings.TrimSpace(in.ConnectionID)
	if connID == "" {
		return nil, invalidParams("connectionId is required")
	}
	if strings.TrimSpace(in.Dir) == "" {
		return nil, invalidParams("dir is required")
	}
	oldDir := ""
	if e, ok := p.lookupConnDir(connID); ok {
		oldDir = e.Dir
	}
	if oldDir == "" {
		oldDir = p.dataDir
	}
	targetDir := normalizeDataDir(in.Dir)
	_, statErr := os.Stat(filepath.Join(targetDir, "data.db"))
	shared := p.sharedConnDirs(connID, oldDir, in.AliveIds)
	if shared == nil {
		shared = []map[string]any{}
	}
	return map[string]any{
		"oldDir":            oldDir,
		"targetDir":         targetDir,
		"sameDir":           sameDirPath(oldDir, targetDir),
		"sharedConnections": shared,
		"targetHasData":     statErr == nil,
	}, nil
}

func (p *plugin) StorageUpdateConnDir(params json.RawMessage, emitter *dbxpluginsdk.Emitter) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ConnectionID       string   `json:"connectionId"`
		Dir                string   `json:"dir"`
		Migrate            bool     `json:"migrate"`
		AliveIds           []string `json:"aliveIds"`
		ConfirmedSharedIds []string `json:"confirmedSharedIds"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	connID := strings.TrimSpace(in.ConnectionID)
	if connID == "" {
		return nil, invalidParams("connectionId is required")
	}

	oldDir := ""
	oldName := ""
	if e, ok := p.lookupConnDir(connID); ok {
		oldDir, oldName = e.Dir, e.Name
	}
	if oldDir == "" {
		oldDir = p.dataDir
	}

	cleanTarget, perr := validateWritableDir(in.Dir)
	if perr != nil {
		return map[string]any{"ok": false, "message": "目标目录不可用：" + perr.Message}, nil
	}
	targetDir := cleanTarget
	if sameDirPath(oldDir, targetDir) {
		return map[string]any{"ok": true, "dataDir": oldDir, "migrated": false, "message": "目录未变化"}, nil
	}

	if in.Migrate {
		if _, err := os.Stat(filepath.Join(targetDir, "data.db")); err == nil {
			return map[string]any{
				"ok":      false,
				"message": "目标目录里已有项目管理数据库（data.db）。为避免覆盖已有数据已取消操作：请换一个空目录，或取消勾选「迁移现有数据」直接切换目录。",
			}, nil
		}
	}

	// 再次核对未确认的共用连接（防确认期间状态变化）
	sharedNow := p.sharedConnDirs(connID, oldDir, in.AliveIds)
	confirmed := stringSliceSet(in.ConfirmedSharedIds)
	var unconfirmed []map[string]any
	for _, s := range sharedNow {
		id, _ := s["connectionId"].(string)
		if !confirmed[id] {
			unconfirmed = append(unconfirmed, s)
		}
	}
	if len(unconfirmed) > 0 {
		return map[string]any{
			"ok":                false,
			"needConfirm":       true,
			"sharedConnections": unconfirmed,
			"message":           "有其他连接也在使用当前目录，请先确认",
		}, nil
	}

	if in.Migrate {
		srcStore, err := p.resolveStore(oldDir)
		if err != nil || srcStore == nil {
			msg := "旧目录数据库不可用"
			if err != nil {
				msg = err.Error()
			}
			return map[string]any{"ok": false, "message": "无法读取旧目录数据：" + msg}, nil
		}
		srcStore.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
		if err := copyDirData(oldDir, targetDir); err != nil {
			return map[string]any{"ok": false, "message": "迁移复制数据失败：" + err.Error()}, nil
		}
	}

	// 先确保新目录 Store 可打开，再一次性切换所有指向旧目录的连接映射
	newStore, err := p.resolveStore(targetDir)
	if err != nil || newStore == nil {
		msg := "新目录数据库打开失败"
		if err != nil {
			msg = err.Error()
		}
		return map[string]any{"ok": false, "message": msg}, nil
	}

	affectedSet := map[string]bool{connID: true}
	p.connMu.Lock()
	if p.connDirs == nil {
		p.connDirs = map[string]connDirEntry{}
	}
	for id, e := range p.connDirs {
		if e.Dir != "" && sameDirPath(e.Dir, oldDir) {
			e.Dir = newStore.dataDir
			p.connDirs[id] = e
			affectedSet[id] = true
		}
	}
	curEntry := p.connDirs[connID]
	if oldName != "" && curEntry.Name == "" {
		curEntry.Name = oldName
	}
	curEntry.Dir = newStore.dataDir
	p.connDirs[connID] = curEntry
	_ = p.saveConnDirsLocked()
	p.connMu.Unlock()

	affectedIDs := make([]string, 0, len(affectedSet))
	for id := range affectedSet {
		affectedIDs = append(affectedIDs, id)
	}
	if emitter != nil {
		_ = emitter.Event("pm/connDirsChanged", map[string]any{
			"affectedConnectionIds": affectedIDs,
			"oldDir":                oldDir,
			"newDir":                newStore.dataDir,
		})
	}

	return map[string]any{
		"ok":                    true,
		"dataDir":               newStore.dataDir,
		"migrated":              in.Migrate,
		"affectedConnectionIds": affectedIDs,
		"message":               "数据目录已更新",
	}, nil
}
