package main

import (
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// 存储位置自定义 + 系统应用打开文件。
// 指针文件 settings.json 固定放在默认数据目录里：{"customDir": "..."}，
// 有它则用自定义目录，没有或目录不可用则回退默认（见 doc/技术架构.md）。

// AssetOpen 用系统默认应用打开文件（方案A）：外部修改直接落在插件保存的文件上，
// 下次 AssetPreview 会顺手刷新 size/updated_at，两边始终对得上。
// 磁盘文件名带扩展名（assetDiskPath），macOS 才能按 .xlsx/.docx 选对 Office。
func (s *Service) AssetOpen(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		ID string `json:"id"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	var name string
	if err := s.store.db.QueryRow(`SELECT name FROM assets WHERE id = ? AND deleted_at IS NULL`, in.ID).Scan(&name); err != nil {
		return nil, notFound("file")
	}
	path := s.assetDiskPath(in.ID, name)
	if _, err := os.Stat(path); err != nil {
		return nil, notFound("file on disk")
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", path)
	case "windows":
		cmd = exec.Command("cmd", "/c", "start", "", path)
	default:
		cmd = exec.Command("xdg-open", path)
	}
	if err := cmd.Start(); err != nil {
		return nil, internalError(err)
	}
	// 不等进程退出：open/xdg-open 都是发完请求就返回。
	go cmd.Wait()
	return map[string]any{"ok": true}, nil
}

// ---------- 系统目录选择器 ----------

// SystemPickDirectory 调原生目录选择对话框（sidecar 就是原生进程，不依赖宿主能力）。
// 用户取消时返回 cancelled=true，不报错。
func (s *Service) SystemPickDirectory(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("osascript", "-e",
			`set f to choose folder with prompt "选择数据存储目录"`+"\n"+`POSIX path of f`)
	case "windows":
		cmd = exec.Command("powershell", "-NoProfile", "-Command",
			`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }`)
	default:
		// 优先 zenity，退化 kdialog
		if _, err := exec.LookPath("zenity"); err == nil {
			cmd = exec.Command("zenity", "--file-selection", "--directory", "--title=选择数据存储目录")
		} else {
			cmd = exec.Command("kdialog", "--getexistingdirectory")
		}
	}
	out, err := cmd.Output()
	if err != nil {
		// 取消/关闭对话框：退出码非 0，静默返回 cancelled
		return map[string]any{"cancelled": true}, nil
	}
	dir := normalizeDataDir(strings.TrimRight(string(out), "\r\n"))
	if dir == "" {
		return map[string]any{"cancelled": true}, nil
	}
	return map[string]any{"cancelled": false, "dir": dir}, nil
}

// ---------- 存储位置 ----------

func pointerPath(defaultDir string) string {
	return filepath.Join(defaultDir, "settings.json")
}

// readCustomDir 读指针文件；指针坏了返回 ""（静默回退默认，不删文件——
// 目录可能只是临时不可用，比如外接盘没挂载）。
func readCustomDir(defaultDir string) string {
	b, err := os.ReadFile(pointerPath(defaultDir))
	if err != nil {
		return ""
	}
	var s struct {
		CustomDir string `json:"customDir"`
	}
	if json.Unmarshal(b, &s) != nil {
		return ""
	}
	return normalizeDataDir(s.CustomDir)
}

// validateWritableDir 确认目录可建可写，返回规整后的绝对路径。
func validateWritableDir(dir string) (string, *dbxpluginsdk.PluginError) {
	dir = normalizeDataDir(strings.TrimSpace(dir))
	if dir == "" {
		return "", invalidParams("dir is required")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return "", invalidParams("invalid dir")
	}
	abs = normalizeDataDir(abs)
	if err := os.MkdirAll(abs, 0o700); err != nil {
		return "", invalidParams("cannot create dir: " + err.Error())
	}
	probe, err := os.CreateTemp(abs, ".probe-*")
	if err != nil {
		return "", invalidParams("dir is not writable: " + err.Error())
	}
	probe.Close()
	os.Remove(probe.Name())
	return abs, nil
}

// StorageGetInfo 返回当前会话/默认/自定义路径，设置弹层用（无参数调用时返回默认目录信息）。
func (p *plugin) StorageGetInfo() (any, *dbxpluginsdk.PluginError) {
	return p.StorageGetInfoFor(p.store, p.initErr, "")
}

func (p *plugin) StorageGetInfoFor(st *Store, storeErr error, reqDir string) (any, *dbxpluginsdk.PluginError) {
	def := defaultDataDir()
	cur := normalizeDataDir(p.dataDir)
	if st != nil {
		cur = st.dataDir
	} else if d := normalizeDataDir(reqDir); d != "" {
		cur = d
	}
	out := map[string]any{
		"currentDir": cur,
		"defaultDir": def,
		"customDir":  readCustomDir(def),
		"available":  storeErr == nil && st != nil,
	}
	if storeErr != nil {
		out["error"] = storeErr.Error()
	}
	return out, nil
}

// StorageSetCustom 切换数据目录。dir 为空串表示恢复默认；migrate=true 时
// 把当前目录的 data.db 和 files/ 整棵复制过去，否则直接在新目录开库
// （新目录已有数据则原样接管，方便指回旧副本）。
func (p *plugin) StorageSetCustom(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		Dir     string `json:"dir"`
		Migrate bool   `json:"migrate"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	def := defaultDataDir()
	cur := normalizeDataDir(p.dataDir)
	target := strings.TrimSpace(in.Dir)
	if target == "" {
		target = def
	} else {
		abs, perr := validateWritableDir(target)
		if perr != nil {
			return nil, perr
		}
		target = abs
	}
	if target == cur && p.initErr == nil {
		// 目录没变，只是补写/清除指针
		if target == def {
			os.Remove(pointerPath(def))
		} else {
			if err := writePointer(def, target); err != nil {
				return nil, internalError(err)
			}
		}
		return p.StorageGetInfo()
	}

	// 迁移源目录取当前窗口正在使用的目录（多连接场景下默认目录可能与窗口目录不同）。
	srcDir := cur
	if reqDir := requestDataDir(params); reqDir != "" {
		srcDir = reqDir
	}

	if in.Migrate {
		if srcDir == "" {
			return nil, invalidParams("cannot migrate unavailable storage; retry without migration")
		}
		if filepath.Clean(srcDir) != filepath.Clean(target) {
			srcStore, err := p.resolveStore(srcDir)
			if err != nil || srcStore == nil {
				msg := "storage unavailable"
				if err != nil {
					msg = err.Error()
				}
				return nil, invalidParams("cannot migrate unavailable storage: " + msg)
			}
			// 先把 WAL 里的内容 checkpoint 回主文件，保证只拷 data.db 也不丢数据。
			srcStore.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
			if err := copyDirData(srcDir, target); err != nil {
				return nil, invalidParams("migrate failed: " + err.Error())
			}
		}
	}

	// 先开新库确认可用，再写指针并替换默认库；开库失败时默认库和原指针都不动。
	st, err := OpenStore(target)
	if err != nil {
		return nil, internalError(err)
	}
	if target == def {
		os.Remove(pointerPath(def))
	} else if err := writePointer(def, target); err != nil {
		st.Close()
		return nil, internalError(err)
	}
	p.storesMu.Lock()
	if cached, ok := p.extraStores[target]; ok {
		st.Close()
		st = cached
		delete(p.extraStores, target)
	}
	old := p.store
	p.store = st
	p.dataDir = target
	p.initErr = nil
	oldStillUsed := false
	for _, s := range p.extraStores {
		if s == old {
			oldStillUsed = true
			break
		}
	}
	p.storesMu.Unlock()
	if old != nil && old != st && !oldStillUsed {
		old.Close()
	}
	return p.StorageGetInfoFor(st, nil, target)
}

func writePointer(defaultDir, customDir string) error {
	b, err := json.Marshal(map[string]string{"customDir": customDir})
	if err != nil {
		return err
	}
	return os.WriteFile(pointerPath(defaultDir), b, 0o600)
}

// copyDirData 把源目录的 data.db*、files/、ui-storage.json 复制到目标目录。
// settings.json 不拷（指针只属于默认目录，拷过去会造成误读）。
func copyDirData(src, dst string) error {
	if err := os.MkdirAll(dst, 0o700); err != nil {
		return err
	}
	for _, name := range []string{"data.db", "data.db-wal", "data.db-shm", "ui-storage.json"} {
		if err := copyFileIfExists(filepath.Join(src, name), filepath.Join(dst, name)); err != nil {
			return err
		}
	}
	srcFiles := filepath.Join(src, "files")
	if _, err := os.Stat(srcFiles); err == nil {
		if err := copyTree(srcFiles, filepath.Join(dst, "files")); err != nil {
			return err
		}
	}
	return nil
}

func copyFileIfExists(src, dst string) error {
	info, err := os.Stat(src)
	if err != nil {
		return nil // 源文件不存在不算错误（比如没有 ui-storage.json）
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, info.Mode())
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

func copyTree(src, dst string) error {
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if info.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		// 跳过上传残留的临时文件，拷过去也是垃圾
		if strings.HasSuffix(info.Name(), ".part") {
			return nil
		}
		return copyFileIfExists(path, target)
	})
}
