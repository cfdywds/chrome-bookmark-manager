package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func createZipBytes(t *testing.T, files map[string]string) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("create zip entry %s: %v", name, err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatalf("write zip entry %s: %v", name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	raw := buf.Bytes()
	sum := sha256.Sum256(raw)
	return raw, hex.EncodeToString(sum[:])
}

func TestNativeFrameRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	in := nativeRequest{ID: "req-1", Action: "PING"}
	if err := writeNativeFrame(&buf, in); err != nil {
		t.Fatalf("writeNativeFrame failed: %v", err)
	}
	raw, err := readNativeFrame(&buf)
	if err != nil {
		t.Fatalf("readNativeFrame failed: %v", err)
	}
	resp := handleNativeMessage(raw)
	if resp.Status != "ok" || resp.Action != "PONG" || resp.ID != "req-1" {
		t.Fatalf("unexpected ping response: %+v", resp)
	}
}

func TestDownloadURLWhitelist(t *testing.T) {
	valid := []string{
		"https://github.com/cfdywds/chrome-bookmark-manager/releases/download/v1.0.4/bookmark-manager-1.0.4.zip",
		"https://gh-proxy.com/https://github.com/cfdywds/chrome-bookmark-manager/releases/download/v1.0.4/bookmark-manager-1.0.4.zip",
		"https://ghproxy.net/https://github.com/cfdywds/chrome-bookmark-manager/releases/download/v1.0.4/bookmark-manager-1.0.4.zip",
	}
	for _, u := range valid {
		if !isAllowedDownloadURL(u) {
			t.Errorf("expected allowed URL: %s", u)
		}
	}

	invalid := []string{
		"http://github.com/cfdywds/chrome-bookmark-manager/releases/download/v1.0.4/bookmark-manager-1.0.4.zip",
		"https://github.com/other/repo/releases/download/v1.0.4/evil.zip",
		"https://evil.example.com/https://github.com/cfdywds/chrome-bookmark-manager/releases/download/v1.0.4/bookmark-manager-1.0.4.zip",
		"file:///etc/passwd",
	}
	for _, u := range invalid {
		if isAllowedDownloadURL(u) {
			t.Errorf("expected rejected URL: %s", u)
		}
	}
}

func TestExtractZipRejectsZipSlip(t *testing.T) {
	zipRaw, _ := createZipBytes(t, map[string]string{
		"../escaped.txt": "pwned",
	})
	tmp := t.TempDir()
	zipPath := filepath.Join(tmp, "evil.zip")
	if err := os.WriteFile(zipPath, zipRaw, 0o644); err != nil {
		t.Fatal(err)
	}
	err := extractZipSafe(zipPath, filepath.Join(tmp, "out"))
	if err == nil || !strings.Contains(err.Error(), "Zip-Slip") {
		t.Fatalf("expected Zip-Slip rejection, got: %v", err)
	}
}

func TestPerformExtensionUpdateVerifyAndReplace(t *testing.T) {
	// 构造一个压缩后 >1KB 的合法书签管家更新包
	var noise strings.Builder
	for i := 0; i < 400; i++ {
		noise.WriteByte(byte('a' + (i*7+i/3)%26))
		noise.WriteByte(byte('0' + (i*13)%10))
		if i%40 == 39 {
			noise.WriteByte('\n')
		}
	}
	zipRaw, goodHash := createZipBytes(t, map[string]string{
		"manifest.json":    `{"manifest_version":3,"name":"Bookmark Manager","version":"1.0.4","background":{"service_worker":"js/background.js"},"side_panel":{"default_path":"popup.html"}}`,
		"js/background.js": "// v1.0.4\n// " + noise.String(),
		"popup.html":       "<html><body>v1.0.4</body></html>",
		"options.html":     "<html><body>options</body></html>",
		"newtab.html":      "<html><body>newtab</body></html>",
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(zipRaw)
	}))
	defer srv.Close()

	targetDir := t.TempDir()
	// 写入旧版文件 + 应被清理的旧 JS + 应被保留的非托管用户文件
	if err := os.MkdirAll(filepath.Join(targetDir, "js"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(targetDir, "manifest.json"), []byte(`{"name":"Bookmark Manager","version":"1.0.3"}`), 0o644)
	_ = os.WriteFile(filepath.Join(targetDir, "js", "legacy-obsolete.js"), []byte("old"), 0o644)
	_ = os.WriteFile(filepath.Join(targetDir, "user-note.txt"), []byte("keep me"), 0o644)

	// 1. 错误 SHA-256 必须被拦截，且原目录丝毫无损
	badHash := strings.Repeat("a", 64)
	if _, err := performExtensionUpdateWithClient(srv.Client(), []string{srv.URL}, badHash, "1.0.4", []string{targetDir}); err == nil {
		t.Fatal("expected SHA-256 mismatch error")
	}
	if _, err := os.Stat(filepath.Join(targetDir, "js", "legacy-obsolete.js")); err != nil {
		t.Fatal("failed update should not modify existing files")
	}

	// 2. 正确 SHA-256 成功原子替换，清理旧托管文件，保留非托管文件
	res, err := performExtensionUpdateWithClient(srv.Client(), []string{srv.URL}, goodHash, "1.0.4", []string{targetDir})
	if err != nil {
		t.Fatalf("expected update success, got: %v", err)
	}
	if res.Version != "1.0.4" || len(res.TargetDirs) != 1 {
		t.Fatalf("unexpected update result: %+v", res)
	}
	if _, err := os.Stat(filepath.Join(targetDir, "js", "legacy-obsolete.js")); !os.IsNotExist(err) {
		t.Fatal("obsolete managed file should be removed after update")
	}
	note, err := os.ReadFile(filepath.Join(targetDir, "user-note.txt"))
	if err != nil || string(note) != "keep me" {
		t.Fatalf("unmanaged user file should be preserved, got %q err=%v", string(note), err)
	}
	manifestBytes, err := os.ReadFile(filepath.Join(targetDir, "manifest.json"))
	if err != nil || !strings.Contains(string(manifestBytes), `"1.0.4"`) {
		t.Fatalf("manifest was not updated: %s", string(manifestBytes))
	}
}

func TestScanPreferencesDetectsBookmarkManagerExtension(t *testing.T) {
	tmp := t.TempDir()
	extDir := filepath.Join(tmp, "bookmark-ext")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(extDir, "manifest.json"), []byte(`{"name":"Bookmark Manager","version":"1.0.3"}`), 0o644)

	extID := "abcdefghijklmnopabcdefghijklmnop"
	prefDoc := map[string]any{
		"extensions": map[string]any{
			"settings": map[string]any{
				extID: map[string]any{
					"path":     extDir,
					"location": 4,
				},
				"pppppppppppppppppppppppppppppppp": map[string]any{
					"path":     filepath.Join(tmp, "other-ext"),
					"location": 4,
				},
			},
		},
	}
	prefBytes, _ := json.Marshal(prefDoc)
	prefFile := filepath.Join(tmp, "Secure Preferences")
	_ = os.WriteFile(prefFile, prefBytes, 0o644)

	found := scanPreferencesFile(prefFile)
	if len(found) != 1 || found[0].ID != extID || found[0].Path != extDir {
		t.Fatalf("expected to detect bookmark manager extension, got: %+v", found)
	}
}
