package main

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var (
	sha256Pattern  = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	trustedMirrors = []string{
		"https://gh-proxy.com/",
		"https://ghproxy.net/",
		"https://mirror.ghproxy.com/",
	}
	// 与 .github/workflows/release.yml 保持一致的扩展运行白名单：
	// 只替换这些文件/目录，既清理旧版废弃文件，又绝不触碰 .git 或用户额外保留的本地文件。
	managedExtensionEntries = []string{
		"css",
		"icons",
		"js",
		"manifest.json",
		"newtab.html",
		"options.html",
		"popup.html",
	}
)

type updatePayload struct {
	DownloadURL       string `json:"downloadUrl"`
	DirectDownloadURL string `json:"directDownloadUrl"`
	LatestVersion     string `json:"latestVersion"`
	SHA256            string `json:"sha256"`
	ExtensionID       string `json:"extensionId"`
	TargetDir         string `json:"targetDir"`
}

type updateResult struct {
	Version    string   `json:"version"`
	TargetDirs []string `json:"targetDirs"`
	SHA256     string   `json:"sha256"`
}

type extensionManifest struct {
	Name       string `json:"name"`
	Version    string `json:"version"`
	Background struct {
		ServiceWorker string `json:"service_worker"`
	} `json:"background"`
	SidePanel struct {
		DefaultPath string `json:"default_path"`
	} `json:"side_panel"`
}

// isAllowedDownloadURL 仅放行指向本仓库 GitHub Release 或受控镜像包装后的 Release 下载地址
func isAllowedDownloadURL(rawURL string) bool {
	u := strings.TrimSpace(rawURL)
	if u == "" {
		return false
	}
	canonicalPrefix := strings.ToLower("https://github.com/" + repoSlug + "/releases/download/")
	lower := strings.ToLower(u)
	if strings.HasPrefix(lower, canonicalPrefix) {
		return true
	}
	for _, mirror := range trustedMirrors {
		if strings.HasPrefix(lower, strings.ToLower(mirror)+canonicalPrefix) {
			return true
		}
	}
	return false
}

// buildDownloadCandidates 构建去重后的候选下载列表（受控镜像 + GitHub 官方直链）
func buildDownloadCandidates(downloadURL, directURL string) []string {
	var list []string
	add := func(u string) {
		u = strings.TrimSpace(u)
		if u == "" || !isAllowedDownloadURL(u) {
			return
		}
		for _, existing := range list {
			if existing == u {
				return
			}
		}
		list = append(list, u)
	}

	add(downloadURL)
	add(directURL)

	rawCanonical := ""
	for _, candidate := range []string{directURL, downloadURL} {
		idx := strings.Index(strings.ToLower(candidate), "https://github.com/")
		if idx >= 0 {
			rawCanonical = candidate[idx:]
			break
		}
	}
	if rawCanonical != "" {
		for _, mirror := range trustedMirrors {
			add(mirror + rawCanonical)
		}
		add(rawCanonical)
	}
	return list
}

func downloadAndVerify(client *http.Client, url, destPath, expectedSHA256 string) error {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "BookmarkManager-NativeUpdater/"+HelperVersion)

	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP 状态码 %d", resp.StatusCode)
	}

	out, err := os.Create(destPath)
	if err != nil {
		return err
	}

	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(out, hasher), io.LimitReader(resp.Body, 50*1024*1024))
	closeErr := out.Close()
	if copyErr != nil {
		_ = os.Remove(destPath)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(destPath)
		return closeErr
	}
	if written < 1024 {
		_ = os.Remove(destPath)
		return fmt.Errorf("下载包体积异常（%d 字节）", written)
	}

	actualHash := strings.ToLower(hex.EncodeToString(hasher.Sum(nil)))
	if actualHash != strings.ToLower(strings.TrimSpace(expectedSHA256)) {
		_ = os.Remove(destPath)
		return fmt.Errorf("SHA-256 校验失败: 期望 %s, 实际 %s", expectedSHA256, actualHash)
	}
	return nil
}

// extractZipSafe 解压 ZIP 并严格阻止 Zip-Slip 路径穿越攻击
func extractZipSafe(zipPath, destDir string) error {
	reader, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer reader.Close()

	cleanDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	prefix := cleanDest + string(os.PathSeparator)

	for _, f := range reader.File {
		relName := filepath.Clean(strings.ReplaceAll(f.Name, "\\", "/"))
		if relName == "." || relName == "" {
			continue
		}
		targetPath := filepath.Join(cleanDest, relName)
		absTarget, err := filepath.Abs(targetPath)
		if err != nil {
			return err
		}
		if absTarget != cleanDest && !strings.HasPrefix(absTarget, prefix) {
			return fmt.Errorf("检测到非法压缩路径（Zip-Slip）: %s", f.Name)
		}

		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(absTarget, 0o755); err != nil {
				return err
			}
			continue
		}

		if err := os.MkdirAll(filepath.Dir(absTarget), 0o755); err != nil {
			return err
		}
		src, err := f.Open()
		if err != nil {
			return err
		}
		dst, err := os.OpenFile(absTarget, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			_ = src.Close()
			return err
		}
		_, copyErr := io.Copy(dst, io.LimitReader(src, 20*1024*1024))
		_ = src.Close()
		closeErr := dst.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return nil
}

func locateExtractedRoot(extractDir string) (string, *extensionManifest, error) {
	checkDir := func(dir string) (*extensionManifest, bool) {
		raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
		if err != nil {
			return nil, false
		}
		var m extensionManifest
		if err := json.Unmarshal(raw, &m); err != nil {
			return nil, false
		}
		return &m, true
	}

	if m, ok := checkDir(extractDir); ok {
		return extractDir, m, nil
	}
	entries, err := os.ReadDir(extractDir)
	if err != nil {
		return "", nil, err
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		sub := filepath.Join(extractDir, entry.Name())
		if m, ok := checkDir(sub); ok {
			return sub, m, nil
		}
	}
	return "", nil, errors.New("解压包内未找到有效的 manifest.json")
}

func isBookmarkManagerManifest(m *extensionManifest) bool {
	if m == nil {
		return false
	}
	nameLower := strings.ToLower(strings.TrimSpace(m.Name))
	if strings.Contains(nameLower, "bookmark manager") || strings.Contains(m.Name, "书签管家") {
		return true
	}
	return m.Background.ServiceWorker == "js/background.js" && m.SidePanel.DefaultPath == "popup.html"
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

func copyPath(src, dst string) error {
	info, err := os.Stat(src)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return copyFile(src, dst)
	}
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return err
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if err := copyPath(filepath.Join(src, entry.Name()), filepath.Join(dst, entry.Name())); err != nil {
			return err
		}
	}
	return nil
}

// applyManagedReplacement 仅对扩展运行白名单做备份 + 整洁替换，任一步失败自动回滚备份
func applyManagedReplacement(sourceDir, targetDir string) error {
	backupDir, err := os.MkdirTemp("", "bm-ext-backup-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(backupDir)

	backedUp := make([]string, 0, len(managedExtensionEntries))
	for _, entry := range managedExtensionEntries {
		targetPath := filepath.Join(targetDir, entry)
		if _, statErr := os.Stat(targetPath); statErr == nil {
			if err := copyPath(targetPath, filepath.Join(backupDir, entry)); err != nil {
				return fmt.Errorf("备份现有文件 %s 失败: %w", entry, err)
			}
			backedUp = append(backedUp, entry)
		}
	}

	rollback := func() {
		for _, entry := range managedExtensionEntries {
			_ = os.RemoveAll(filepath.Join(targetDir, entry))
		}
		for _, entry := range backedUp {
			_ = copyPath(filepath.Join(backupDir, entry), filepath.Join(targetDir, entry))
		}
	}

	for _, entry := range managedExtensionEntries {
		srcPath := filepath.Join(sourceDir, entry)
		dstPath := filepath.Join(targetDir, entry)
		if err := os.RemoveAll(dstPath); err != nil {
			rollback()
			return fmt.Errorf("清理旧文件 %s 失败: %w", entry, err)
		}
		if _, statErr := os.Stat(srcPath); statErr == nil {
			if err := copyPath(srcPath, dstPath); err != nil {
				rollback()
				return fmt.Errorf("写入新文件 %s 失败: %w", entry, err)
			}
		}
	}
	return nil
}

func performExtensionUpdate(payload updatePayload) (*updateResult, error) {
	expectedHash := strings.ToLower(strings.TrimSpace(payload.SHA256))
	if !sha256Pattern.MatchString(expectedHash) {
		return nil, errors.New("缺少合法的 64 位 SHA-256 校验值，已拒绝更新")
	}

	candidates := buildDownloadCandidates(payload.DownloadURL, payload.DirectDownloadURL)
	if len(candidates) == 0 {
		return nil, errors.New("下载地址不在仓库白名单内，已拒绝下载")
	}

	var targetDirs []string
	if dir := strings.TrimSpace(payload.TargetDir); dir != "" {
		if _, err := os.Stat(filepath.Join(dir, "manifest.json")); err == nil {
			targetDirs = []string{dir}
		}
	}
	if len(targetDirs) == 0 {
		targetDirs = findInstalledExtensionDirs(strings.TrimSpace(payload.ExtensionID))
	}
	if len(targetDirs) == 0 {
		return nil, errors.New("未能定位本机解压版书签管家目录，请确认扩展已以“加载已解压的扩展程序”方式加载")
	}

	return performExtensionUpdateWithClient(&http.Client{Timeout: 45 * time.Second}, candidates, expectedHash, strings.TrimPrefix(strings.TrimSpace(payload.LatestVersion), "v"), targetDirs)
}

func performExtensionUpdateWithClient(
	client *http.Client,
	candidates []string,
	expectedHash string,
	expectedVersion string,
	targetDirs []string,
) (*updateResult, error) {
	workDir, err := os.MkdirTemp("", "bm-ext-update-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(workDir)

	zipPath := filepath.Join(workDir, "update.zip")
	extractDir := filepath.Join(workDir, "extracted")
	if err := os.MkdirAll(extractDir, 0o755); err != nil {
		return nil, err
	}

	var lastErr error
	downloaded := false
	for _, url := range candidates {
		if err := downloadAndVerify(client, url, zipPath, expectedHash); err != nil {
			lastErr = err
			continue
		}
		downloaded = true
		break
	}
	if !downloaded {
		return nil, fmt.Errorf("所有发布节点下载或校验失败: %v", lastErr)
	}

	if err := extractZipSafe(zipPath, extractDir); err != nil {
		return nil, fmt.Errorf("解压更新包失败: %w", err)
	}

	sourceDir, manifest, err := locateExtractedRoot(extractDir)
	if err != nil {
		return nil, err
	}
	if !isBookmarkManagerManifest(manifest) {
		return nil, errors.New("下载包并非书签管家扩展，已中止替换")
	}
	if expectedVersion != "" && strings.TrimSpace(manifest.Version) != expectedVersion {
		return nil, fmt.Errorf("下载包版本不匹配: 期望 %s, 实际 %s", expectedVersion, manifest.Version)
	}

	updated := make([]string, 0, len(targetDirs))
	for _, dir := range targetDirs {
		if err := applyManagedReplacement(sourceDir, dir); err != nil {
			return nil, fmt.Errorf("更新目录 %s 失败（已回滚）: %w", dir, err)
		}
		updated = append(updated, dir)
	}

	return &updateResult{
		Version:    manifest.Version,
		TargetDirs: updated,
		SHA256:     expectedHash,
	}, nil
}
