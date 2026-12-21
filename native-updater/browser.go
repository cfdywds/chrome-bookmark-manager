package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
)

var chromeExtIDPattern = regexp.MustCompile(`^[a-p]{32}$`)

type nativeHostManifest struct {
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Path           string   `json:"path"`
	Type           string   `json:"type"`
	AllowedOrigins []string `json:"allowed_origins"`
}

type registerResult struct {
	ExecutablePath    string
	ExtensionIDs      []string
	RegisteredTargets []string
}

type detectedExtension struct {
	ID   string
	Path string
}

func browserUserDataDirs() []string {
	var dirs []string
	switch runtime.GOOS {
	case "windows":
		if localAppData := os.Getenv("LOCALAPPDATA"); localAppData != "" {
			dirs = append(dirs,
				filepath.Join(localAppData, "Google", "Chrome", "User Data"),
				filepath.Join(localAppData, "Microsoft", "Edge", "User Data"),
				filepath.Join(localAppData, "BraveSoftware", "Brave-Browser", "User Data"),
				filepath.Join(localAppData, "Chromium", "User Data"),
			)
		}
	case "darwin":
		if home, err := os.UserHomeDir(); err == nil {
			base := filepath.Join(home, "Library", "Application Support")
			dirs = append(dirs,
				filepath.Join(base, "Google", "Chrome"),
				filepath.Join(base, "Microsoft Edge"),
				filepath.Join(base, "BraveSoftware", "Brave-Browser"),
				filepath.Join(base, "Chromium"),
			)
		}
	default:
		if home, err := os.UserHomeDir(); err == nil {
			base := filepath.Join(home, ".config")
			dirs = append(dirs,
				filepath.Join(base, "google-chrome"),
				filepath.Join(base, "microsoft-edge"),
				filepath.Join(base, "BraveSoftware", "Brave-Browser"),
				filepath.Join(base, "chromium"),
			)
		}
	}
	return dirs
}

func isValidUnpackedBookmarkManagerDir(dir string) bool {
	if dir == "" {
		return false
	}
	raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		return false
	}
	var m extensionManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return false
	}
	return isBookmarkManagerManifest(&m)
}

// scanPreferencesFile 从单个浏览器 Preferences / Secure Preferences 文件中提取书签管家解压扩展
func scanPreferencesFile(prefFile string) []detectedExtension {
	raw, err := os.ReadFile(prefFile)
	if err != nil {
		return nil
	}
	var doc struct {
		Extensions struct {
			Settings map[string]struct {
				Path     string `json:"path"`
				Location int    `json:"location"`
			} `json:"settings"`
		} `json:"extensions"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil
	}

	var found []detectedExtension
	for extID, info := range doc.Extensions.Settings {
		if !chromeExtIDPattern.MatchString(extID) {
			continue
		}
		extPath := strings.TrimSpace(info.Path)
		if extPath == "" || !filepath.IsAbs(extPath) {
			continue
		}
		if isValidUnpackedBookmarkManagerDir(extPath) {
			found = append(found, detectedExtension{ID: extID, Path: extPath})
		}
	}
	return found
}

func discoverInstalledExtensions(userDataDirs []string) []detectedExtension {
	seen := make(map[string]bool)
	var found []detectedExtension

	for _, root := range userDataDirs {
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !entry.IsDir() {
				continue
			}
			profileDir := filepath.Join(root, entry.Name())
			for _, name := range []string{"Secure Preferences", "Preferences"} {
				for _, item := range scanPreferencesFile(filepath.Join(profileDir, name)) {
					key := item.ID + "\n" + strings.ToLower(filepath.Clean(item.Path))
					if seen[key] {
						continue
					}
					seen[key] = true
					found = append(found, item)
				}
			}
		}
	}
	return found
}

func findInstalledExtensionDirs(extensionID string) []string {
	detected := discoverInstalledExtensions(browserUserDataDirs())
	seen := make(map[string]bool)
	var exact []string
	var fallback []string

	for _, item := range detected {
		cleanPath := filepath.Clean(item.Path)
		key := strings.ToLower(cleanPath)
		if seen[key] {
			continue
		}
		seen[key] = true
		if extensionID != "" && item.ID == extensionID {
			exact = append(exact, cleanPath)
		} else {
			fallback = append(fallback, cleanPath)
		}
	}
	if len(exact) > 0 {
		return exact
	}
	return fallback
}

func writeHostManifestFile(manifestPath, execPath string, extIDs []string) error {
	origins := make([]string, 0, len(extIDs))
	for _, id := range extIDs {
		origins = append(origins, fmt.Sprintf("chrome-extension://%s/", id))
	}
	doc := nativeHostManifest{
		Name:           hostName,
		Description:    hostDescription,
		Path:           execPath,
		Type:           "stdio",
		AllowedOrigins: origins,
	}
	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	if err := os.MkdirAll(filepath.Dir(manifestPath), 0o755); err != nil {
		return err
	}
	return os.WriteFile(manifestPath, data, 0o644)
}

func collectExtensionIDsForRegistration(extraIDs []string) []string {
	idSet := make(map[string]bool)
	for _, item := range discoverInstalledExtensions(browserUserDataDirs()) {
		idSet[item.ID] = true
	}
	for _, raw := range extraIDs {
		id := strings.ToLower(strings.TrimSpace(raw))
		if chromeExtIDPattern.MatchString(id) {
			idSet[id] = true
		}
	}
	ids := make([]string, 0, len(idSet))
	for id := range idSet {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func unixNativeHostDirs() []string {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	if runtime.GOOS == "darwin" {
		base := filepath.Join(home, "Library", "Application Support")
		return []string{
			filepath.Join(base, "Google", "Chrome", "NativeMessagingHosts"),
			filepath.Join(base, "Microsoft Edge", "NativeMessagingHosts"),
			filepath.Join(base, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
			filepath.Join(base, "Chromium", "NativeMessagingHosts"),
		}
	}
	base := filepath.Join(home, ".config")
	return []string{
		filepath.Join(base, "google-chrome", "NativeMessagingHosts"),
		filepath.Join(base, "microsoft-edge", "NativeMessagingHosts"),
		filepath.Join(base, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
		filepath.Join(base, "chromium", "NativeMessagingHosts"),
	}
}

func registerNativeHost(extraIDs []string) (*registerResult, error) {
	execPath, err := os.Executable()
	if err != nil {
		return nil, err
	}
	execPath, err = filepath.Abs(execPath)
	if err != nil {
		return nil, err
	}

	extIDs := collectExtensionIDsForRegistration(extraIDs)
	if len(extIDs) == 0 {
		return nil, fmt.Errorf("未在当前系统 Chrome/Edge 配置中发现已加载的书签管家扩展，请先加载扩展或使用 --extension-id=<你的扩展ID> 手动指定")
	}

	res := &registerResult{
		ExecutablePath: execPath,
		ExtensionIDs:   extIDs,
	}

	if runtime.GOOS == "windows" {
		manifestPath := filepath.Join(filepath.Dir(execPath), hostName+".json")
		if err := writeHostManifestFile(manifestPath, execPath, extIDs); err != nil {
			return nil, err
		}
		regKeys := []string{
			`HKCU\Software\Google\Chrome\NativeMessagingHosts\` + hostName,
			`HKCU\Software\Microsoft\Edge\NativeMessagingHosts\` + hostName,
		}
		for _, regKey := range regKeys {
			cmd := exec.Command("reg", "add", regKey, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f")
			if out, err := cmd.CombinedOutput(); err != nil {
				return nil, fmt.Errorf("写入注册表 %s 失败: %v (%s)", regKey, err, strings.TrimSpace(string(out)))
			}
			res.RegisteredTargets = append(res.RegisteredTargets, regKey+" -> "+manifestPath)
		}
		return res, nil
	}

	for _, dir := range unixNativeHostDirs() {
		manifestPath := filepath.Join(dir, hostName+".json")
		if err := writeHostManifestFile(manifestPath, execPath, extIDs); err != nil {
			return nil, err
		}
		res.RegisteredTargets = append(res.RegisteredTargets, manifestPath)
	}
	return res, nil
}

func unregisterNativeHost() ([]string, error) {
	var removed []string
	if runtime.GOOS == "windows" {
		regKeys := []string{
			`HKCU\Software\Google\Chrome\NativeMessagingHosts\` + hostName,
			`HKCU\Software\Microsoft\Edge\NativeMessagingHosts\` + hostName,
		}
		for _, regKey := range regKeys {
			if err := exec.Command("reg", "delete", regKey, "/f").Run(); err == nil {
				removed = append(removed, regKey)
			}
		}
		if execPath, err := os.Executable(); err == nil {
			manifestPath := filepath.Join(filepath.Dir(execPath), hostName+".json")
			if os.Remove(manifestPath) == nil {
				removed = append(removed, manifestPath)
			}
		}
		return removed, nil
	}

	for _, dir := range unixNativeHostDirs() {
		manifestPath := filepath.Join(dir, hostName+".json")
		if os.Remove(manifestPath) == nil {
			removed = append(removed, manifestPath)
		}
	}
	return removed, nil
}
