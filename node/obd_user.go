package node

// These are separate RPCs, not a flag on exec: an older node must never
// ignore a flag and run a user's command as the service account. The service
// selects the active login, then runs ONE worker in that user's context.
import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

var (
	// Different nodes (or a restarted node) can have the same local seat ID.
	obdInstance        = rand.Text()
	obdNoSession       = errors.New("desktop_no_active_session")
	obdDenied          = errors.New("desktop_permission_denied")
	obdChanged         = errors.New("desktop_session_changed")
	obdLocked          = errors.New("desktop_session_locked")
	obdBadRequest      = errors.New("invalid_params")
	obdUnsupportedArgs = errors.New("desktop_app_args_unsupported")
	obdInputBusy       = errors.New("desktop_input_busy")
	obdNoSAS           = errors.New("desktop_sas_unsupported")
	obdLost            = errors.New("desktop_worker_lost")
)

const obdClipboardPageBytes = 4 << 20

type obdUser struct {
	Username  string `json:"username"`
	Home      string `json:"home"`
	Desktop   string `json:"desktop"`
	Downloads string `json:"downloads"`
	Session   string `json:"session"`
	Kind      string `json:"kind"`
	Locked    bool   `json:"locked"`
	InputSAS  bool   `json:"inputSAS,omitempty"`
}

type obdOperation struct {
	ClipboardVersion string   `json:"clipboardVersion,omitempty"`
	Op               string   `json:"op"`
	CheckHeld        bool     `json:"checkHeld,omitempty"` // set locally for a standalone desktop share
	App              string   `json:"app,omitempty"`
	Args             []string `json:"args,omitempty"`
	Text             string   `json:"text,omitempty"`
	Key              string   `json:"key,omitempty"`
	X                *float64 `json:"x,omitempty"`
	Y                *float64 `json:"y,omitempty"`
	Offset           int      `json:"offset,omitempty"`
	MaxBytes         int      `json:"maxBytes,omitempty"`
	ChunkID          string   `json:"chunkId,omitempty"`
	ChunkIndex       int      `json:"chunkIndex,omitempty"`
	EOF              *bool    `json:"eof,omitempty"`
}

// Distinguish URI handlers (including mailto: and ms-settings:) from
// executables. A Windows drive letter is not a URI scheme.
func (op obdOperation) isURI() bool {
	if runtime.GOOS == "windows" && filepath.VolumeName(op.App) != "" {
		return false
	}
	target, err := url.Parse(op.App)
	return strings.Contains(op.App, "://") || err == nil && target.Scheme != ""
}

func (op obdOperation) validApp() bool {
	if op.App == "" || strings.TrimSpace(op.App) != op.App || strings.ContainsAny(op.App, "\x00\r\n") {
		return false
	}
	for _, arg := range op.Args {
		if strings.ContainsRune(arg, 0) {
			return false
		}
	}
	return true
}

// A single chord: modifiers followed by one physical key (or a standalone modifier).
func obdValidChord(key string) bool {
	if key == "" || len(key) > 80 {
		return false
	}
	parts := strings.Split(key, "+")
	seen := make(map[string]bool)
	for i, code := range parts {
		if !obdKeySupported(code) {
			return false
		}
		family := strings.TrimSuffix(strings.TrimSuffix(code, "Left"), "Right")
		switch family {
		case "Control", "Shift", "Alt", "Meta":
			if seen[family] {
				return false
			}
			seen[family] = true
		default:
			return i == len(parts)-1
		}
	}
	return true
}

func (op obdOperation) isSAS() bool {
	if op.Op != "key" || op.Text != "" {
		return false
	}
	parts := strings.Split(op.Key, "+")
	if len(parts) != 3 || parts[2] != "Delete" {
		return false
	}
	one, two := parts[0], parts[1]
	if strings.HasPrefix(one, "Alt") {
		one, two = two, one
	}
	return (one == "ControlLeft" || one == "ControlRight") && (two == "AltLeft" || two == "AltRight")
}

func (op obdOperation) valid() bool {
	if op.Op != "open_app" && (op.App != "" || op.Args != nil) {
		return false
	}
	if op.Op != "clipboard_write" && (op.ChunkID != "" || op.ChunkIndex != 0 || op.EOF != nil) {
		return false
	}
	if op.Op != "clipboard_read" && (op.Offset != 0 || op.MaxBytes != 0 || op.ClipboardVersion != "") {
		return false
	}
	switch op.Op {
	case "screenshot":
		return op.Text == "" && op.Key == "" && op.X == nil && op.Y == nil
	case "clipboard_read":
		return op.Text == "" && op.Key == "" && op.X == nil && op.Y == nil && op.Offset >= 0 && op.MaxBytes >= 0
	case "clipboard_write":
		if op.Key != "" || op.X != nil || op.Y != nil {
			return false
		}
		if op.ChunkID != "" && (len(op.ChunkID) > 64 || op.ChunkIndex < 0 || op.EOF == nil) {
			return false
		}
		return op.Text != "" && utf8.ValidString(op.Text) && !strings.ContainsRune(op.Text, 0)
	case "open_app":
		return op.Text == "" && op.Key == "" && op.X == nil && op.Y == nil && op.validApp()
	case "click":
		return op.Text == "" && op.Key == "" && op.X != nil && op.Y != nil && *op.X >= 0 && *op.X <= 1 && *op.Y >= 0 && *op.Y <= 1
	case "key":
		if op.X != nil || op.Y != nil {
			return false
		}
		if op.Key != "" && op.Text != "" {
			return false
		}
		if op.Key != "" {
			return obdValidChord(op.Key)
		}
		return op.Text != "" && utf8.ValidString(op.Text) && !strings.ContainsRune(op.Text, 0)
	}
	return false
}

type obdChunkEntry struct {
	nextIndex int
	buf       strings.Builder
	expiry    *time.Timer
}

var (
	obdChunkMu sync.Mutex
	obdChunks  = map[string]*obdChunkEntry{}
)

func obdDiscardClipboard(key string) {
	if entry := obdChunks[key]; entry != nil {
		if entry.expiry != nil {
			entry.expiry.Stop()
		}
		delete(obdChunks, key)
	}
}

func obdAssembleClipboardChunk(session string, op *obdOperation) (bool, error) {
	return obdClipboardChunk(session, op, 2*time.Minute)
}

func obdClipboardChunk(session string, op *obdOperation, ttl time.Duration) (bool, error) {
	obdChunkMu.Lock()
	defer obdChunkMu.Unlock()
	key := session + "\x00" + op.ChunkID
	if op.Op == "clipboard_abort" {
		obdDiscardClipboard(key)
		return false, nil
	}
	entry := obdChunks[key]
	if op.ChunkIndex == 0 {
		obdDiscardClipboard(key)
		entry = &obdChunkEntry{}
		obdChunks[key] = entry
	} else if entry == nil || entry.nextIndex != op.ChunkIndex {
		obdDiscardClipboard(key)
		return false, obdBadRequest
	}
	entry.buf.WriteString(op.Text)
	entry.nextIndex++
	if op.EOF != nil && *op.EOF {
		op.Text = entry.buf.String()
		obdDiscardClipboard(key)
		op.ChunkID = ""
		op.ChunkIndex = 0
		op.EOF = nil
		return true, nil
	}
	if entry.expiry != nil {
		entry.expiry.Stop()
	}
	// A callback already waiting on the mutex must not evict a newer chunk.
	index := entry.nextIndex
	entry.expiry = time.AfterFunc(ttl, func() {
		obdChunkMu.Lock()
		defer obdChunkMu.Unlock()
		if obdChunks[key] == entry && entry.nextIndex == index {
			delete(obdChunks, key)
		}
	})
	return false, nil
}

func obdClipboardVersion(session, full string) string {
	h := sha256.New()
	io.WriteString(h, session)
	h.Write([]byte{0})
	io.WriteString(h, full)
	return hex.EncodeToString(h.Sum(nil)[:16])
}

func (answer *obdReply) pageClipboard(p obdRequest) error {
	if answer.Text == "" || !utf8.ValidString(answer.Text) || strings.ContainsRune(answer.Text, 0) {
		return errors.New("desktop_clipboard_unavailable")
	}
	// Check the version before interpreting a byte offset from a different
	// clipboard. It may now be past EOF or inside a UTF-8 code point.
	version := obdClipboardVersion(p.Session, answer.Text)
	if p.ClipboardVersion != "" && p.ClipboardVersion != version {
		return errors.New("desktop_clipboard_changed")
	}
	slice, total, next, eof, sliceErr := obdSliceClipboard(answer.Text, p.Offset, p.MaxBytes)
	if sliceErr != nil {
		return sliceErr
	}
	if p.Offset > 0 || p.MaxBytes > 0 || !eof {
		answer.ClipboardVersion = version
		answer.Offset = p.Offset
		answer.TotalBytes = total
		answer.NextOffset = next
		answer.EOF = &eof
	}
	answer.Text = slice
	return nil
}

func obdSliceClipboard(full string, offset, maxBytes int) (text string, total, next int, eof bool, err error) {
	total = len(full)
	if offset < 0 || offset > total || (offset < total && !utf8.RuneStart(full[offset])) {
		return "", 0, 0, false, errors.New("invalid_offset")
	}
	limit := maxBytes
	if limit <= 0 || limit > obdClipboardPageBytes {
		limit = obdClipboardPageBytes
	}
	end := min(total, offset+limit)
	for end > offset && end < total && !utf8.RuneStart(full[end]) {
		end--
	}
	// Ensure JSON-escaped slice fits comfortably inside a single node RPC frame.
	for end > offset {
		slice := full[offset:end]
		if encoded, e := json.Marshal(slice); e == nil && len(encoded)+1024 < maxMessage {
			eof = end == total
			if !eof {
				next = end
			}
			return slice, total, next, eof, nil
		}
		step := max(1, (end-offset)/2)
		end = offset + step
		for end > offset && end < total && !utf8.RuneStart(full[end]) {
			end--
		}
	}
	if offset == total {
		return "", total, 0, true, nil
	}
	return "", 0, 0, false, errors.New("desktop_result_too_large")
}

type obdRequest struct {
	Session string            `json:"session"`
	Command string            `json:"command,omitempty"`
	Cwd     string            `json:"cwd,omitempty"`
	Timeout int               `json:"timeout,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
	obdOperation
}

// A viewer can interrupt a slow startup or a running text operation. After
// committing a tap/click to the pipe, never kill it between down and up.
type obdInputTurn struct {
	once    sync.Once
	cancel  context.CancelFunc
	typing  bool
	aborted bool
}

func (t *obdInputTurn) interrupt() {
	t.once.Do(func() { t.aborted = true })
	if t.aborted || t.typing {
		t.cancel()
	}
}

func (t *obdInputTurn) commit() bool {
	t.once.Do(func() {})
	return !t.aborted
}

type obdJob struct {
	turn   *obdInputTurn // local only, not part of a worker request
	Method string
	User   obdUser
	Params obdRequest
	Core   *obdCoreInbox `json:"core,omitempty"`
}

type obdReply struct {
	Error            string           `json:"error,omitempty"`
	User             *obdUser         `json:"user,omitempty"`
	Exec             *ExecResult      `json:"exec,omitempty"`
	Image            []byte           `json:"image,omitempty"`
	Text             string           `json:"text,omitempty"`
	Offset           int              `json:"offset,omitempty"`
	TotalBytes       int              `json:"totalBytes,omitempty"`
	ClipboardVersion string           `json:"clipboardVersion,omitempty"`
	NextOffset       int              `json:"nextOffset,omitempty"`
	EOF              *bool            `json:"eof,omitempty"`
	Done             bool             `json:"done,omitempty"`
	SAS              bool             `json:"sas,omitempty"`
	Prepared         *obdCorePrepared `json:"prepared,omitempty"`
}

const obdSwitchedToDefault = "desktop_switched_to_default"

// A lost receipt is not evidence that the worker skipped the action.
func (r obdReply) skippedForDesktopChange(err error) bool {
	return err == nil && !r.Done && r.Error == obdSwitchedToDefault
}

// Old standalone helpers cannot participate in the host queue. Wait on
// native state in the selected desktop instead of treating a share as busy.
func obdWaitIdle(ctx context.Context, idle func() (bool, error)) error {
	wait, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	for wait.Err() == nil {
		ok, err := idle()
		if err != nil {
			return obdDenied
		}
		if ok && wait.Err() == nil {
			return nil
		}
		select {
		case <-wait.Done():
		case <-time.After(15 * time.Millisecond):
		}
	}
	return obdInputBusy
}

func (m *desktopManager) dispatchSAS(ctx context.Context, check func() error) (obdReply, error) {
	if m.options.OnSAS == nil {
		return obdReply{}, obdNoSAS
	}
	if err := check(); err != nil {
		return obdReply{}, err
	}
	if ctx.Err() != nil {
		return obdReply{}, obdInputBusy
	}
	// Use exactly the existing service callback. Its void OS API reports
	// dispatch only, not a verified transition of the interactive desktop.
	if m.options.OnSAS(ctx) != nil {
		return obdReply{}, obdNoSAS
	}
	return obdReply{Done: true, SAS: true}, nil
}

func (a *Agent) desktopUserCall(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p obdRequest
	var core *obdCoreInbox
	// The signed inbox is not an exec or interaction request, even partially.
	if method != "desktop.clientCore" {
		if len(raw) > maxMessage || json.Unmarshal(raw, &p) != nil || len(raw) > 1<<20 && !p.clipboardWrite(method) {
			return nil, obdBadRequest
		}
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
		if p.Op == "clipboard_abort" && p.Session != "" && p.ChunkID != "" && len(p.ChunkID) <= 64 && p.Text == "" && p.Command == "" && p.Env == nil {
			// Cleanup must still work if the original user has logged out.
			_, err := obdAssembleClipboardChunk(p.Session, &p.obdOperation)
			return obdReply{Done: err == nil}, err
		}
		if p.Session == "" || !p.valid() || p.Command != "" || p.Env != nil {
			return nil, obdBadRequest
		}
		seconds = 45
	default:
		return nil, obdBadRequest
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(seconds)*time.Second)
	defer cancel()
	var turn *obdInputTurn
	if method == "desktop.interact" && (p.Op == "key" || p.Op == "click") {
		turn = &obdInputTurn{cancel: cancel, typing: p.Text != ""}
		release, legacy, err := a.desktopMgr().waitInput(ctx, p.Op == "click", turn.interrupt)
		if err != nil {
			return nil, err
		}
		defer release()
		p.CheckHeld = legacy
	}
	s, err := obdLogin(ctx)
	if err != nil && ctx.Err() != nil && turn != nil {
		return nil, obdInputBusy
	}
	if err != nil {
		return nil, err
	}
	defer s.close()
	job := obdJob{Method: method, User: s.obdUser, Params: p, Core: core, turn: turn}
	if err := job.pinSession(); err != nil {
		return nil, err
	}
	if method == "desktop.interact" {
		if s.Kind == "wayland" {
			return nil, errors.New("desktop_wayland_unsupported")
		}
		if s.Kind == "windows" && p.isSAS() {
			return a.desktopMgr().dispatchSAS(ctx, s.checkSAS)
		}
		if job.Params.Op == "clipboard_write" && job.Params.ChunkID != "" {
			ready, err := obdAssembleClipboardChunk(job.Params.Session, &job.Params.obdOperation)
			if err != nil {
				return nil, err
			}
			if !ready {
				return obdReply{Done: true}, nil
			}
		}
	}
	if turn != nil && ctx.Err() != nil {
		return nil, obdInputBusy
	}
	reply, err := s.run(ctx, job)
	if turn != nil && !turn.commit() {
		return nil, obdInputBusy
	}
	if err != nil {
		return nil, err
	}
	if method == "desktop.userInfo" && reply.User != nil && s.Kind == "windows" {
		reply.User.InputSAS = a.desktopMgr().options.OnSAS != nil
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

func (p obdRequest) clipboardWrite(method string) bool {
	return method == "desktop.interact" && p.Op == "clipboard_write"
}

func writeOBDJob(out io.Writer, j obdJob) error {
	if j.turn != nil && !j.turn.commit() {
		return obdInputBusy
	}
	encoder := json.NewEncoder(out)
	encoder.SetEscapeHTML(false)
	return encoder.Encode(j)
}

func readOBDJob(in io.Reader) (obdJob, error) {
	var j obdJob
	d := json.NewDecoder(in)
	if d.Decode(&j) != nil {
		return obdJob{}, obdBadRequest
	}
	if !j.Params.clipboardWrite(j.Method) {
		limit := 2 << 20
		if j.Method == "desktop.clientCore" {
			limit = obdCoreRPCMax
		}
		if d.InputOffset() > int64(limit) {
			return obdJob{}, obdBadRequest
		}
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
		if !p.valid() {
			return obdReply{}, obdBadRequest
		}
		answer, err := obdInteract(ctx, j.User, p.obdOperation)
		if err != nil {
			return obdReply{}, err
		}
		if len(answer.Image) > 9<<20 {
			return obdReply{}, errors.New("desktop_result_too_large")
		}
		if p.Op == "clipboard_read" {
			if err := answer.pageClipboard(p); err != nil {
				return obdReply{}, err
			}
		}
		answer.Done = true
		return answer, nil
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
