package main

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

// 文档插图（doc/技术架构.md）：图片统一存 数据目录/files/images/<ulid><ext>，
// Markdown 里以 dbx-img:<文件名> 引用，编辑器渲染时经 doc/imageGet 取回 dataUrl。

const imageMaxBytes = 10 * 1024 * 1024 // 单张插图上限 10MB

var imageExts = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
	".svg": "image/svg+xml",
}

func (s *Service) imagePath(name string) string {
	return filepath.Join(s.store.dataDir, "files", "images", name)
}

// DocImageSave：保存一张插图，返回 Markdown 引用串（dbx-img:<文件名>）。
// 前端可先斩后奏：自己生成 fileName 立即把 dbx-img 引用插入文档，再异步调用落盘。
func (s *Service) DocImageSave(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		Name       string `json:"name"`
		FileName   string `json:"fileName"` // 可选：前端预生成的存储文件名（<26位>.<ext>）
		DataBase64 string `json:"dataBase64"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	ext := strings.ToLower(filepath.Ext(in.Name))
	mime, ok := imageExts[ext]
	if !ok {
		return nil, invalidParams("unsupported image type: " + ext)
	}
	data, err := base64.StdEncoding.DecodeString(in.DataBase64)
	if err != nil {
		return nil, invalidParams("invalid base64 data")
	}
	if len(data) == 0 || len(data) > imageMaxBytes {
		return nil, invalidParams("image size out of range")
	}
	name := newULID() + ext
	if in.FileName != "" {
		// 防目录穿越 + 扩展名必须与内容类型一致
		fn := filepath.Base(in.FileName)
		if fn == in.FileName && !strings.Contains(fn, "..") && strings.ToLower(filepath.Ext(fn)) == ext {
			name = fn
		}
	}
	path := s.imagePath(name)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, internalError(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return nil, internalError(err)
	}
	s.aiLogEvent("doc/imageSave", map[string]any{"name": in.Name, "stored": name, "bytes": len(data), "mime": mime})
	return map[string]any{"ok": true, "ref": "dbx-img:" + name}, nil
}

// DocImageGet：按引用串取回 dataUrl，供编辑器渲染。
func (s *Service) DocImageGet(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		Ref string `json:"ref"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	name := strings.TrimPrefix(in.Ref, "dbx-img:")
	// 防目录穿越：只允许纯文件名
	if name == "" || name != filepath.Base(name) || strings.Contains(name, "..") {
		return nil, invalidParams("invalid image ref")
	}
	mime, ok := imageExts[strings.ToLower(filepath.Ext(name))]
	if !ok {
		return nil, notFound("image")
	}
	data, err := os.ReadFile(s.imagePath(name))
	if err != nil {
		return nil, notFound("image")
	}
	return map[string]any{"dataUrl": "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data)}, nil
}
