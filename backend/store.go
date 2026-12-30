package main

import (
	"crypto/rand"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

// Store 是 SQLite 数据访问层。全表 ULID 主键 + 软删除 + updated_at，
// 为将来的云端同步预留（见 doc/技术架构.md）。
type Store struct {
	db      *sql.DB
	dataDir string
	writeMu sync.Mutex
}

// schema 只随版本追加迁移，不修改已发布的语句。
var schema = []string{
	`CREATE TABLE IF NOT EXISTS workspaces (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		description TEXT NOT NULL DEFAULT '',
		color TEXT NOT NULL DEFAULT '',
		icon TEXT NOT NULL DEFAULT '',
		sort INTEGER NOT NULL DEFAULT 0,
		archived INTEGER NOT NULL DEFAULT 0,
		created_by TEXT NOT NULL DEFAULT 'local',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		deleted_at TEXT
	)`,
	`CREATE TABLE IF NOT EXISTS task_columns (
		id TEXT PRIMARY KEY,
		workspace_id TEXT NOT NULL,
		name TEXT NOT NULL,
		sort INTEGER NOT NULL DEFAULT 0,
		wip_limit INTEGER,
		created_by TEXT NOT NULL DEFAULT 'local',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		deleted_at TEXT
	)`,
	`CREATE INDEX IF NOT EXISTS idx_task_columns_ws ON task_columns(workspace_id, sort)`,
	`CREATE TABLE IF NOT EXISTS tasks (
		id TEXT PRIMARY KEY,
		workspace_id TEXT NOT NULL,
		column_id TEXT NOT NULL,
		title TEXT NOT NULL,
		description_md TEXT NOT NULL DEFAULT '',
		priority TEXT NOT NULL DEFAULT 'none',
		due_date TEXT,
		assignee TEXT NOT NULL DEFAULT '',
		sort INTEGER NOT NULL DEFAULT 0,
		created_by TEXT NOT NULL DEFAULT 'local',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		deleted_at TEXT
	)`,
	`CREATE INDEX IF NOT EXISTS idx_tasks_ws ON tasks(workspace_id, column_id, sort)`,
	`CREATE TABLE IF NOT EXISTS subtasks (
		id TEXT PRIMARY KEY,
		task_id TEXT NOT NULL,
		title TEXT NOT NULL,
		done INTEGER NOT NULL DEFAULT 0,
		sort INTEGER NOT NULL DEFAULT 0,
		created_by TEXT NOT NULL DEFAULT 'local',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		deleted_at TEXT
	)`,
	`CREATE INDEX IF NOT EXISTS idx_subtasks_task ON subtasks(task_id, sort)`,
	`CREATE TABLE IF NOT EXISTS comments (
		id TEXT PRIMARY KEY,
		task_id TEXT NOT NULL,
		content_md TEXT NOT NULL,
		created_by TEXT NOT NULL DEFAULT 'local',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		deleted_at TEXT
	)`,
	`CREATE INDEX IF NOT EXISTS idx_comments_task ON comments(task_id, created_at)`,
	`CREATE TABLE IF NOT EXISTS task_labels (
		id TEXT PRIMARY KEY,
		workspace_id TEXT NOT NULL,
		name TEXT NOT NULL,
		color TEXT NOT NULL DEFAULT '',
		created_by TEXT NOT NULL DEFAULT 'local',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		deleted_at TEXT
	)`,
	`CREATE INDEX IF NOT EXISTS idx_task_labels_ws ON task_labels(workspace_id)`,
	`CREATE TABLE IF NOT EXISTS task_label_links (
		task_id TEXT NOT NULL,
		label_id TEXT NOT NULL,
		created_at TEXT NOT NULL,
		PRIMARY KEY (task_id, label_id)
	)`,
	`CREATE TABLE IF NOT EXISTS docs (
		id TEXT PRIMARY KEY,
		workspace_id TEXT NOT NULL,
		parent_id TEXT,
		title TEXT NOT NULL,
		is_folder INTEGER NOT NULL DEFAULT 0,
		sort INTEGER NOT NULL DEFAULT 0,
		created_by TEXT NOT NULL DEFAULT 'local',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		deleted_at TEXT
	)`,
	`CREATE INDEX IF NOT EXISTS idx_docs_ws ON docs(workspace_id, parent_id, sort)`,
	`CREATE TABLE IF NOT EXISTS links (
		from_type TEXT NOT NULL,
		from_id TEXT NOT NULL,
		to_type TEXT NOT NULL,
		to_id TEXT NOT NULL,
		created_at TEXT NOT NULL,
		PRIMARY KEY (from_type, from_id, to_type, to_id)
	)`,
	`CREATE TABLE IF NOT EXISTS asset_folders (
		id TEXT PRIMARY KEY,
		workspace_id TEXT NOT NULL,
		parent_id TEXT,
		name TEXT NOT NULL,
		sort INTEGER NOT NULL DEFAULT 0,
		created_by TEXT NOT NULL DEFAULT 'local',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		deleted_at TEXT
	)`,
	`CREATE INDEX IF NOT EXISTS idx_asset_folders_ws ON asset_folders(workspace_id, parent_id, sort)`,
	`CREATE TABLE IF NOT EXISTS assets (
		id TEXT PRIMARY KEY,
		workspace_id TEXT NOT NULL,
		folder_id TEXT,
		name TEXT NOT NULL,
		size INTEGER NOT NULL DEFAULT 0,
		mime TEXT NOT NULL DEFAULT '',
		storage_key TEXT NOT NULL,
		sort INTEGER NOT NULL DEFAULT 0,
		created_by TEXT NOT NULL DEFAULT 'local',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		deleted_at TEXT
	)`,
	`CREATE INDEX IF NOT EXISTS idx_assets_ws ON assets(workspace_id, folder_id, sort)`,
	`CREATE TABLE IF NOT EXISTS ai_sessions (
		id TEXT PRIMARY KEY,
		workspace_id TEXT NOT NULL,
		title TEXT NOT NULL DEFAULT '',
		messages TEXT NOT NULL DEFAULT '[]',
		created_by TEXT NOT NULL DEFAULT 'local',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		deleted_at TEXT
	)`,
	`CREATE INDEX IF NOT EXISTS idx_ai_sessions_ws ON ai_sessions(workspace_id, updated_at)`,
}

// sqliteDSN 用 file: URI 传路径并转义特殊字符（?、#、%、空格、中文等），
// 避免路径里的 "?"（如 Windows \\?\ 前缀）被当作查询参数起点而截断文件名。
func sqliteDSN(dbPath string) string {
	slash := filepath.ToSlash(dbPath)
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	u := &url.URL{Scheme: "file", Path: slash}
	u.RawQuery = url.Values{
		"_pragma": []string{"busy_timeout(5000)", "journal_mode(WAL)", "foreign_keys(1)"},
	}.Encode()
	return u.String()
}

func OpenStore(dataDir string) (*Store, error) {
	dataDir = normalizeDataDir(dataDir)
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", sqliteDSN(filepath.Join(dataDir, "data.db")))
	if err != nil {
		return nil, err
	}
	// SQLite 单写者：串行化连接，配合 main 里的互斥锁足够安全。
	db.SetMaxOpenConns(1)
	for _, stmt := range schema {
		if _, err := db.Exec(stmt); err != nil {
			db.Close()
			return nil, fmt.Errorf("schema: %w", err)
		}
	}
	if err := migrate(db); err != nil {
		db.Close()
		return nil, fmt.Errorf("migrate: %w", err)
	}
	if err := migrateAssetFiles(db, dataDir); err != nil {
		db.Close()
		return nil, fmt.Errorf("migrate asset files: %w", err)
	}
	return &Store{db: db, dataDir: dataDir}, nil
}

// migrate 处理老库的增量列变更（CREATE TABLE IF NOT EXISTS 管不到已有表）。
func migrate(db *sql.DB) error {
	cols, err := tableColumns(db, "tasks")
	if err != nil {
		return err
	}
	if !cols["start_date"] {
		if _, err := db.Exec(`ALTER TABLE tasks ADD COLUMN start_date TEXT`); err != nil {
			return err
		}
	}
	return nil
}

// migrateAssetFiles 给 0.7.0 之前上传的无扩展名磁盘文件补扩展名并同步 storage_key，
// 让"用系统应用打开"能按扩展名选对应用（见 service_asset.go assetDiskPath 注释）。
func migrateAssetFiles(db *sql.DB, dataDir string) error {
	rows, err := db.Query(`SELECT id, name, storage_key FROM assets`)
	if err != nil {
		return err
	}
	type assetRow struct{ id, name, key string }
	var assets []assetRow
	for rows.Next() {
		var a assetRow
		if err := rows.Scan(&a.id, &a.name, &a.key); err != nil {
			rows.Close()
			return err
		}
		assets = append(assets, a)
	}
	rows.Close()
	for _, a := range assets {
		want := "assets/" + a.id + filepath.Ext(a.name)
		if a.key == want {
			continue
		}
		oldPath := filepath.Join(dataDir, "files", "assets", a.id)
		newPath := filepath.Join(dataDir, "files", want)
		if _, err := os.Stat(oldPath); err == nil {
			if err := os.Rename(oldPath, newPath); err != nil {
				return err
			}
		}
		if _, err := db.Exec(`UPDATE assets SET storage_key = ? WHERE id = ?`, want, a.id); err != nil {
			return err
		}
	}
	return nil
}

func tableColumns(db *sql.DB, table string) (map[string]bool, error) {
	rows, err := db.Query(`PRAGMA table_info(` + table + `)`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dflt any
		var pk int
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			return nil, err
		}
		out[name] = true
	}
	return out, rows.Err()
}

func (s *Store) Close() error { return s.db.Close() }

// --- 通用辅助 ---

func now() string { return time.Now().UTC().Format(time.RFC3339Nano) }

// newULID 生成 26 字符 Crockford Base32 ULID（时间有序，多端合并不撞主键）。
func newULID() string {
	const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
	var b [16]byte
	ms := time.Now().UnixMilli()
	b[0] = byte(ms >> 40)
	b[1] = byte(ms >> 32)
	b[2] = byte(ms >> 24)
	b[3] = byte(ms >> 16)
	b[4] = byte(ms >> 8)
	b[5] = byte(ms)
	if _, err := rand.Read(b[6:]); err != nil {
		panic(err)
	}
	// 130 位输出：前 2 位为 0 填充，后 128 位取自 b（MSB 优先）。
	var out [26]byte
	bit := 0
	for i := 0; i < 26; i++ {
		var v byte
		for j := 0; j < 5; j++ {
			v <<= 1
			if bit >= 2 {
				idx := (bit - 2) / 8
				off := uint(7 - ((bit - 2) % 8))
				v |= (b[idx] >> off) & 1
			}
			bit++
		}
		out[i] = alphabet[v]
	}
	return string(out[:])
}

// nextSort 返回某排序作用域内追加到末尾的 sort 值（步进 1000，便于插入）。
func (s *Store) nextSort(table, scopeColumn, scopeID string) (int64, error) {
	var max sql.NullInt64
	query := fmt.Sprintf(`SELECT MAX(sort) FROM %s WHERE %s = ? AND deleted_at IS NULL`, table, scopeColumn)
	if err := s.db.QueryRow(query, scopeID).Scan(&max); err != nil {
		return 0, err
	}
	if !max.Valid {
		return 1000, nil
	}
	return max.Int64 + 1000, nil
}
