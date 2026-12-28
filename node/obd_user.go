package node

// These are separate RPCs, not a flag on exec: an older node must never
// ignore a flag and run a user's command as the service account. The service
// selects the active login, then runs ONE worker in that user's context. Only
// that worker may read user files, open applications or interact with the UI.
import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

var (
	// Different nodes (or a restarted node) can have the same local seat ID.
	obdInstance   = rand.Text()
	obdNoSession  = errors.New("desktop_no_active_session")
	obdDenied     = errors.New("desktop_permission_denied")
	obdChanged    = errors.New("desktop_session_changed")
	obdLocked     = errors.New("desktop_session_locked")
	obdDeclined   = errors.New("desktop_consent_denied")
	obdBadRequest = errors.New("invalid_params")
	obdLost       = errors.New("desktop_worker_lost")
	obdAppName    = regexp.MustCompile(`^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,95}$`)
)

type obdUser struct {
	Username  string `json:"username"`
	Home      string `json:"home"`
	Desktop   string `json:"desktop"`
	Downloads string `json:"downloads"`
	Session   string `json:"session"`
	Kind      string `json:"kind"`
	Locked    bool   `json:"locked"`
}

type obdOperation struct {
	Op   string   `json:"op"`
	App  string   `json:"app,omitempty"`
	Text string   `json:"text,omitempty"`
	Key  string   `json:"key,omitempty"`
	X    *float64 `json:"x,omitempty"`
	Y    *float64 `json:"y,omitempty"`
}

// One complete press only. No hooks, arbitrary key sequences, held state,
// secure attention sequences, lock screen access or recording.
func (op obdOperation) prompt() string {
	switch op.Op {
	case "screenshot":
		return "截取主屏幕一次并发送到 OpenBear 会话（可能含私人信息）"
	case "clipboard_read":
		return "读取剪贴板文本并发送到 OpenBear 会话（可能含私人信息）"
	case "clipboard_write":
		if op.Text != "" && len(op.Text) <= 4096 && !strings.ContainsRune(op.Text, 0) {
			return fmt.Sprintf("替换剪贴板文本（%d 字节）", len(op.Text))
		}
	case "open_app":
		if obdAppName.MatchString(op.App) && strings.TrimSpace(op.App) == op.App && !strings.Contains(op.App, "..") {
			return "打开应用：" + op.App
		}
	case "click":
		if op.X != nil && op.Y != nil && *op.X >= 0 && *op.X <= 1 && *op.Y >= 0 && *op.Y <= 1 {
			return fmt.Sprintf("在主屏幕左起 %.2f%%、上起 %.2f%% 处单击鼠标左键", *op.X*100, *op.Y*100)
		}
	case "key":
		switch op.Key {
		case "Enter", "Escape", "Space", "Tab", "Backspace", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown":
			return "向前台窗口发送一次按键：" + op.Key
		}
	}
	return ""
}

type obdRequest struct {
	Session string            `json:"session"`
	Command string            `json:"command,omitempty"`
	Cwd     string            `json:"cwd,omitempty"`
	Timeout int               `json:"timeout,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
	obdOperation
}

type obdJob struct {
	Method string
	User   obdUser
	Params obdRequest
	Core   *obdCoreInbox `json:"core,omitempty"`
}

type obdReply struct {
	Error    string           `json:"error,omitempty"`
	User     *obdUser         `json:"user,omitempty"`
	Exec     *ExecResult      `json:"exec,omitempty"`
	Image    []byte           `json:"image,omitempty"`
	Text     string           `json:"text,omitempty"`
	Done     bool             `json:"done,omitempty"`
	Prepared *obdCorePrepared `json:"prepared,omitempty"`
}

func desktopUserCall(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p obdRequest
	var core *obdCoreInbox
	// The signed inbox is not an exec or interaction request, even partially.
	if method != "desktop.clientCore" && (len(raw) > 1<<20 || json.Unmarshal(raw, &p) != nil) {
		return nil, obdBadRequest
	}
	seconds := 10
	switch method {
	case "desktop.userInfo":
		p = obdRequest{}
	case "fs.accessGuide":
		var fields map[string]json.RawMessage
		if p.Session == "" || json.Unmarshal(raw, &fields) != nil || len(fields) != 1 || fields["session"] == nil {
			return nil, obdBadRequest
		}
		if runtime.GOOS != "darwin" {
			return nil, errors.New("desktop_platform_unsupported")
		}
	case "desktop.clientCore":
		core = &obdCoreInbox{}
		if !core.parseRPC(raw, &p.Session) {
			return nil, obdBadRequest
		}
		seconds = 30
	case "desktop.userExec":
		if p.Session == "" || strings.TrimSpace(p.Command) == "" || p.Timeout < 1 || p.Timeout > 3600 || !validEnv(p.Env) {
			return nil, obdBadRequest
		}
		seconds += p.Timeout
	case "desktop.interact":
		if p.Session == "" || p.prompt() == "" || p.Command != "" || p.Env != nil {
			return nil, obdBadRequest
		}
		seconds = 75 // includes the local consent dialog
	default:
		return nil, obdBadRequest
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(seconds)*time.Second)
	defer cancel()
	s, err := obdLogin(ctx)
	if err != nil {
		return nil, err
	}
	defer s.close()
	job := obdJob{Method: method, User: s.obdUser, Params: p, Core: core}
	if err := job.pinSession(); err != nil {
		return nil, err
	}
	if method == "desktop.interact" {
		if s.Locked {
			return nil, obdLocked
		}
		if s.Kind == "wayland" {
			return nil, errors.New("desktop_wayland_unsupported")
		}
	}
	reply, err := s.run(ctx, job)
	if err != nil {
		return nil, err
	}
	return job.result(reply)
}

func (j *obdJob) pinSession() error {
	if j.Method == "desktop.userInfo" {
		return nil
	}
	if j.User.Session == "" || j.Params.Session != obdInstance+":"+j.User.Session {
		return obdChanged
	}
	if j.Method == "desktop.clientCore" || j.Method == "fs.accessGuide" {
		// After checking the complete nonce-bound session, only send the
		// OS login ID to this worker. Neither identifier goes on disk.
		j.Params.Session = j.User.Session
	}
	return nil
}

func (j obdJob) result(reply obdReply) (any, error) {
	if reply.Error != "" {
		if j.Method == "desktop.clientCore" {
			// Do not relay arbitrary user-side error text, paths or data.
			for _, err := range []error{obdBadRequest, obdDenied, obdUnpaired, obdInvalidCore, obdRuntimeMismatch, obdNotNewer} {
				if reply.Error == err.Error() {
					return nil, err
				}
			}
			return nil, obdLost
		}
		return nil, errors.New(reply.Error)
	}
	switch j.Method {
	case "desktop.userInfo":
		if u := reply.User; u != nil && u.Session == j.User.Session && filepath.IsAbs(u.Desktop) && filepath.IsAbs(u.Downloads) {
			u.Session = obdInstance + ":" + j.User.Session
			return u, nil
		}
	case "desktop.clientCore":
		if j.Core != nil && reply.Prepared != nil {
			if m, ok := j.Core.manifest(); ok && *reply.Prepared == m.prepared() {
				return reply.Prepared, nil
			}
		}
	case "desktop.userExec":
		if reply.Exec != nil {
			return reply.Exec, nil
		}
	case "fs.accessGuide":
		if reply.Done {
			return map[string]bool{"opened": true}, nil
		}
	case "desktop.interact":
		if reply.Done {
			return reply, nil
		}
	}
	return nil, obdLost
}

// The larger private pipe payload is only for the base64-encoded signed core.
func readOBDJob(in io.Reader) (obdJob, error) {
	var j obdJob
	d := json.NewDecoder(io.LimitReader(in, obdCoreRPCMax))
	if d.Decode(&j) != nil || j.Method != "desktop.clientCore" && d.InputOffset() > 2<<20 {
		return obdJob{}, obdBadRequest
	}
	return j, nil
}

// Pass user data through a private pipe only. Closing the service end
// cancels a running shell, as on ordinary exec.
func obdServe(ctx context.Context, in io.Reader, out io.Writer) error {
	j, err := readOBDJob(in)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	if runtime.GOOS != "windows" { // Windows cancels the whole job, including the worker.
		go func() { io.Copy(io.Discard, in); cancel() }()
	}
	reply, err := j.perform(ctx)
	if err != nil {
		reply = obdReply{Error: err.Error()}
	}
	return json.NewEncoder(out).Encode(reply)
}

func (j obdJob) perform(ctx context.Context) (obdReply, error) {
	if !obdOwnLogin(j.User) || !filepath.IsAbs(j.User.Home) || os.Chdir(j.User.Home) != nil {
		return obdReply{}, obdDenied
	}
	p := j.Params
	switch j.Method {
	case "fs.accessGuide":
		if j.User.Kind != "aqua" || j.User.Session == "" || p.Session != j.User.Session {
			return obdReply{}, obdBadRequest
		}
		err := obdFileAccessGuide(ctx)
		return obdReply{Done: err == nil}, err
	case "desktop.userInfo":
		err := obdFolders(ctx, &j.User)
		return obdReply{User: &j.User}, err
	case "desktop.clientCore":
		if j.Core == nil || j.User.Session == "" || p.Session != j.User.Session {
			return obdReply{}, obdBadRequest
		}
		prepared, err := j.Core.prepare(ctx, j.User.Home)
		return obdReply{Prepared: prepared}, err
	case "desktop.userExec":
		raw, err := json.Marshal(ExecParams{Command: p.Command, Timeout: p.Timeout, Cwd: p.Cwd, Env: p.Env})
		if err != nil {
			return obdReply{}, obdBadRequest
		}
		result, err := obdExec(ctx, raw)
		return obdReply{Exec: &result}, err
	case "desktop.interact":
		if p.prompt() == "" {
			return obdReply{}, obdBadRequest
		}
		answer, err := obdInteract(ctx, j.User, p.obdOperation)
		if len(answer.Image) > 9<<20 || len(answer.Text) > 4096 {
			return obdReply{}, errors.New("desktop_result_too_large")
		}
		answer.Done = err == nil
		return answer, err
	}
	return obdReply{}, obdBadRequest
}

// Both BearDesk grabbers provide BGRA pixels. Keep a single still in memory,
// never start a video stream or leave temporary screen files on the node.
func obdJPEG(pixels []byte, width, height int) (obdReply, error) {
	if width < 2 || height < 2 || width > 65535 || height > 65535 || width*height > 32<<20 || len(pixels) != width*height*4 {
		return obdReply{}, errors.New("desktop_invalid_display")
	}
	for i := 0; i < len(pixels); i += 4 {
		pixels[i], pixels[i+2], pixels[i+3] = pixels[i+2], pixels[i], 255
	}
	var buf bytes.Buffer
	img := &image.RGBA{Pix: pixels, Stride: width * 4, Rect: image.Rect(0, 0, width, height)}
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 88}); err != nil {
		return obdReply{}, err
	}
	return obdReply{Image: buf.Bytes()}, nil
}
