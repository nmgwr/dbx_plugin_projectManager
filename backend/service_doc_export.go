package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

var markdownImageRef = regexp.MustCompile(`(!\[[^\]\n]*\]\()\s*<?dbx-img:([A-Za-z0-9._-]+)>?(\s*\))`)

func exportName(title string) string {
	name := strings.Map(func(r rune) rune {
		if r < 32 || strings.ContainsRune(`<>:"/\|?*`, r) {
			return '_'
		}
		return r
	}, strings.TrimSpace(title))
	name = strings.Trim(name, ". ")
	if name == "" {
		name = "未命名文档"
	}
	if utf8.RuneCountInString(name) > 80 {
		runes := []rune(name)
		name = string(runes[:80])
	}
	return name
}

// DocExportMarkdown 把含插图的文档导出为新目录，正文使用 images/<文件名> 相对路径。
func (s *Service) DocExportMarkdown(params json.RawMessage) (any, *dbxpluginsdk.PluginError) {
	var in struct {
		Title     string `json:"title"`
		Content   string `json:"content"`
		Directory string `json:"directory"`
	}
	if e := decode(params, &in); e != nil {
		return nil, e
	}
	base, e := validateWritableDir(in.Directory)
	if e != nil {
		return nil, e
	}

	name := exportName(in.Title)
	matches := markdownImageRef.FindAllStringSubmatch(in.Content, -1)
	imageNames := []string{}
	seen := map[string]bool{}
	for _, match := range matches {
		imageName := match[2]
		if seen[imageName] {
			continue
		}
		if _, ok := imageExts[strings.ToLower(filepath.Ext(imageName))]; !ok {
			return nil, invalidParams("unsupported image type: " + imageName)
		}
		seen[imageName] = true
		imageNames = append(imageNames, imageName)
	}

	folderPath := ""
	for i := 0; i < 1000; i++ {
		candidate := name
		if i > 0 {
			candidate = fmt.Sprintf("%s %d", name, i+1)
		}
		folderPath = filepath.Join(base, candidate)
		if err := os.Mkdir(folderPath, 0o700); err == nil {
			break
		} else if !os.IsExist(err) {
			return nil, internalError(err)
		}
		folderPath = ""
	}
	if folderPath == "" {
		return nil, invalidParams("cannot allocate export directory")
	}
	completed := false
	defer func() {
		if !completed {
			os.RemoveAll(folderPath)
		}
	}()

	imagesDir := filepath.Join(folderPath, "images")
	if len(imageNames) > 0 {
		if err := os.Mkdir(imagesDir, 0o700); err != nil {
			return nil, internalError(err)
		}
	}
	for _, imageName := range imageNames {
		data, err := os.ReadFile(s.imagePath(imageName))
		if err != nil {
			return nil, notFound("image: " + imageName)
		}
		if err := os.WriteFile(filepath.Join(imagesDir, imageName), data, 0o600); err != nil {
			return nil, internalError(err)
		}
	}
	content := markdownImageRef.ReplaceAllString(in.Content, `${1}images/$2${3}`)
	filePath := filepath.Join(folderPath, name+".md")
	if err := os.WriteFile(filePath, []byte(content), 0o600); err != nil {
		return nil, internalError(err)
	}
	completed = true
	return map[string]any{
		"filePath":   filePath,
		"folderPath": folderPath,
		"imageCount": len(imageNames),
	}, nil
}
