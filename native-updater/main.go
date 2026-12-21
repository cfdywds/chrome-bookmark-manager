package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"runtime"
	"strings"
)

const (
	hostName        = "com.bookmarkmanager.updater"
	hostDescription = "Bookmark Manager Native Updater Host"
	repoSlug        = "cfdywds/chrome-bookmark-manager"
	maxFrameBytes   = 2 * 1024 * 1024 // 2 MiB 上限，防止异常帧耗尽内存
)

// HelperVersion 可在 CI 构建时通过 -ldflags "-X main.HelperVersion=..." 注入
var HelperVersion = "1.1.0"

type nativeRequest struct {
	ID      string          `json:"id"`
	Action  string          `json:"action"`
	Payload json.RawMessage `json:"payload"`
}

type nativeResponse struct {
	ID      string `json:"id,omitempty"`
	Action  string `json:"action,omitempty"`
	Status  string `json:"status"`
	Message string `json:"message,omitempty"`
	Data    any    `json:"data,omitempty"`
}

// readNativeFrame 按 Chromium Native Messaging 协议读取单帧（4 字节小端序长度 + UTF-8 JSON）
func readNativeFrame(r io.Reader) ([]byte, error) {
	var lenBuf [4]byte
	if _, err := io.ReadFull(r, lenBuf[:]); err != nil {
		return nil, err
	}
	msgLen := binary.LittleEndian.Uint32(lenBuf[:])
	if msgLen == 0 {
		return nil, errors.New("收到空消息帧")
	}
	if msgLen > maxFrameBytes {
		return nil, fmt.Errorf("消息帧超出上限: %d 字节", msgLen)
	}
	body := make([]byte, msgLen)
	if _, err := io.ReadFull(r, body); err != nil {
		return nil, err
	}
	return body, nil
}

// writeNativeFrame 按 Chromium Native Messaging 协议写入单帧（严禁向 stdout 打印任何日志）
func writeNativeFrame(w io.Writer, payload any) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if len(body) > maxFrameBytes {
		return fmt.Errorf("响应帧过大: %d 字节", len(body))
	}
	var lenBuf [4]byte
	binary.LittleEndian.PutUint32(lenBuf[:], uint32(len(body)))
	if _, err := w.Write(lenBuf[:]); err != nil {
		return err
	}
	_, err = w.Write(body)
	return err
}

func handleNativeMessage(raw []byte) nativeResponse {
	var req nativeRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nativeResponse{
			Status:  "error",
			Message: "请求 JSON 解析失败",
		}
	}

	switch req.Action {
	case "PING":
		return nativeResponse{
			ID:      req.ID,
			Action:  "PONG",
			Status:  "ok",
			Message: "PONG",
			Data: map[string]string{
				"hostName": hostName,
				"version":  HelperVersion,
				"platform": runtime.GOOS + "/" + runtime.GOARCH,
			},
		}

	case "AUTO_UPDATE_EXTENSION":
		var payload updatePayload
		if len(req.Payload) > 0 {
			if err := json.Unmarshal(req.Payload, &payload); err != nil {
				return nativeResponse{
					ID:      req.ID,
					Action:  req.Action,
					Status:  "error",
					Message: "更新参数解析失败",
				}
			}
		}
		res, err := performExtensionUpdate(payload)
		if err != nil {
			return nativeResponse{
				ID:      req.ID,
				Action:  req.Action,
				Status:  "error",
				Message: err.Error(),
			}
		}
		return nativeResponse{
			ID:      req.ID,
			Action:  req.Action,
			Status:  "ok",
			Message: fmt.Sprintf("书签管家已安全热更新至 v%s", res.Version),
			Data:    res,
		}

	default:
		return nativeResponse{
			ID:      req.ID,
			Action:  req.Action,
			Status:  "error",
			Message: "不支持的原生指令: " + req.Action,
		}
	}
}

func runStdioLoop(r io.Reader, w io.Writer) error {
	for {
		raw, err := readNativeFrame(r)
		if err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return nil
			}
			return err
		}
		resp := handleNativeMessage(raw)
		if err := writeNativeFrame(w, resp); err != nil {
			return err
		}
	}
}

func main() {
	registerFlag := flag.Bool("register", false, "将本更新助手注册到 Chrome / Edge / Brave / Chromium")
	unregisterFlag := flag.Bool("unregister", false, "卸载已注册的 Native Messaging Host 配置")
	versionFlag := flag.Bool("version", false, "输出更新助手版本")
	extIDsFlag := flag.String("extension-id", "", "额外授权的扩展 ID（多个用逗号分隔）")
	flag.Parse()

	if *versionFlag {
		fmt.Printf("%s v%s (%s/%s)\n", hostName, HelperVersion, runtime.GOOS, runtime.GOARCH)
		return
	}

	if *registerFlag {
		var extraIDs []string
		for _, item := range strings.Split(*extIDsFlag, ",") {
			trimmed := strings.TrimSpace(item)
			if trimmed != "" {
				extraIDs = append(extraIDs, trimmed)
			}
		}
		result, err := registerNativeHost(extraIDs)
		if err != nil {
			fmt.Fprintf(os.Stderr, "[失败] 注册 Native Messaging Host 失败: %v\n", err)
			os.Exit(1)
		}
		fmt.Println("========================================================")
		fmt.Println("[成功] 书签管家原生自动更新助手已注册完成")
		fmt.Printf("  宿主程序: %s\n", result.ExecutablePath)
		fmt.Printf("  授权扩展 ID (%d): %s\n", len(result.ExtensionIDs), strings.Join(result.ExtensionIDs, ", "))
		for _, target := range result.RegisteredTargets {
			fmt.Printf("  已写入目标: %s\n", target)
		}
		fmt.Println("========================================================")
		return
	}

	if *unregisterFlag {
		removed, err := unregisterNativeHost()
		if err != nil {
			fmt.Fprintf(os.Stderr, "[失败] 卸载 Native Messaging Host 失败: %v\n", err)
			os.Exit(1)
		}
		fmt.Printf("[完成] 已移除 %d 处 Native Messaging Host 注册配置\n", len(removed))
		return
	}

	if err := runStdioLoop(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "[BookmarkManagerUpdater] stdio 通信异常: %v\n", err)
		os.Exit(1)
	}
}
