//go:build windows

package windesk

import (
	"errors"
	"io"
	"net"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	procCreateNamedPipeW = kernel.NewProc("CreateNamedPipeW")
	procConnectNamedPipe = kernel.NewProc("ConnectNamedPipe")
	procWaitNamedPipeW   = kernel.NewProc("WaitNamedPipeW")
	procDisconnectPipe   = kernel.NewProc("DisconnectNamedPipe")
	procCancelIoEx       = kernel.NewProc("CancelIoEx")
)

// pipeConn implements full-duplex concurrent Read and Write over a Windows
// FILE_FLAG_OVERLAPPED Named Pipe. Concurrent ReadFile and WriteFile on the
// same handle never block each other.
type pipeConn struct {
	h      windows.Handle
	rmu    sync.Mutex
	wmu    sync.Mutex
	cmu    sync.Mutex
	closed bool
}

func (p *pipeConn) Read(b []byte) (int, error) {
	if len(b) == 0 {
		return 0, nil
	}
	p.rmu.Lock()
	defer p.rmu.Unlock()

	ev, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(ev)

	var ov windows.Overlapped
	ov.HEvent = ev
	var n uint32
	err = windows.ReadFile(p.h, b, &n, &ov)
	if errors.Is(err, windows.ERROR_IO_PENDING) {
		err = windows.GetOverlappedResult(p.h, &ov, &n, true)
	}
	if err != nil {
		if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_PIPE_NOT_CONNECTED) || errors.Is(err, windows.ERROR_OPERATION_ABORTED) {
			return int(n), io.EOF
		}
		return int(n), err
	}
	return int(n), nil
}

func (p *pipeConn) Write(b []byte) (int, error) {
	p.wmu.Lock()
	defer p.wmu.Unlock()

	total := 0
	for total < len(b) {
		ev, err := windows.CreateEvent(nil, 1, 0, nil)
		if err != nil {
			return total, err
		}
		var ov windows.Overlapped
		ov.HEvent = ev
		var n uint32
		err = windows.WriteFile(p.h, b[total:], &n, &ov)
		if errors.Is(err, windows.ERROR_IO_PENDING) {
			err = windows.GetOverlappedResult(p.h, &ov, &n, true)
		}
		windows.CloseHandle(ev)
		total += int(n)
		if err != nil {
			return total, err
		}
		if n == 0 {
			return total, io.ErrShortWrite
		}
	}
	return total, nil
}

func (p *pipeConn) Close() error {
	p.cmu.Lock()
	if p.closed {
		p.cmu.Unlock()
		return nil
	}
	p.closed = true
	p.cmu.Unlock()
	procCancelIoEx.Call(uintptr(p.h), 0)
	procDisconnectPipe.Call(uintptr(p.h))
	return windows.CloseHandle(p.h)
}

func (p *pipeConn) LocalAddr() net.Addr                { return pipeAddr("local") }
func (p *pipeConn) RemoteAddr() net.Addr               { return pipeAddr("remote") }
func (p *pipeConn) SetDeadline(t time.Time) error      { return nil }
func (p *pipeConn) SetReadDeadline(t time.Time) error  { return nil }
func (p *pipeConn) SetWriteDeadline(t time.Time) error { return nil }

type pipeAddr string

func (a pipeAddr) Network() string { return "pipe" }
func (a pipeAddr) String() string  { return string(a) }

func createNamedPipeServer(pipeName string, sddl string) (windows.Handle, error) {
	namePtr, err := windows.UTF16PtrFromString(pipeName)
	if err != nil {
		return windows.InvalidHandle, err
	}
	var sa *windows.SecurityAttributes
	if sddl != "" {
		sd, err := windows.SecurityDescriptorFromString(sddl)
		if err == nil {
			sa = &windows.SecurityAttributes{
				Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
				SecurityDescriptor: sd,
			}
		}
	}
	const (
		pipeAccessDuplex   = 0x00000003
		fileFlagOverlapped = 0x40000000
		pipeTypeByte       = 0x00000000
		pipeReadmodeByte   = 0x00000000
		pipeWait           = 0x00000000
		pipeRejectRemote   = 0x00000008
		pipeUnlimitedInst  = 255
	)
	h, _, e1 := procCreateNamedPipeW.Call(
		uintptr(unsafe.Pointer(namePtr)),
		pipeAccessDuplex|fileFlagOverlapped,
		pipeTypeByte|pipeReadmodeByte|pipeWait|pipeRejectRemote,
		pipeUnlimitedInst,
		512<<10,
		512<<10,
		0,
		uintptr(unsafe.Pointer(sa)),
	)
	if windows.Handle(h) == windows.InvalidHandle || h == 0 {
		if e1 != nil {
			return windows.InvalidHandle, e1
		}
		return windows.InvalidHandle, errors.New("CreateNamedPipeW failed")
	}
	return windows.Handle(h), nil
}

func acceptNamedPipe(h windows.Handle) (net.Conn, error) {
	ev, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		windows.CloseHandle(h)
		return nil, err
	}
	defer windows.CloseHandle(ev)

	var ov windows.Overlapped
	ov.HEvent = ev
	r, _, e1 := procConnectNamedPipe.Call(uintptr(h), uintptr(unsafe.Pointer(&ov)))
	if r == 0 {
		errno, _ := e1.(syscall.Errno)
		if errno == windows.ERROR_IO_PENDING {
			var dummy uint32
			if err := windows.GetOverlappedResult(h, &ov, &dummy, true); err != nil {
				windows.CloseHandle(h)
				return nil, err
			}
		} else if errno != windows.ERROR_PIPE_CONNECTED {
			windows.CloseHandle(h)
			return nil, e1
		}
	}
	return &pipeConn{h: h}, nil
}

func dialNamedPipe(pipeName string, timeout time.Duration) (net.Conn, error) {
	namePtr, err := windows.UTF16PtrFromString(pipeName)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(timeout)
	for {
		h, err := windows.CreateFile(
			namePtr,
			windows.GENERIC_READ|windows.GENERIC_WRITE,
			0, nil,
			windows.OPEN_EXISTING,
			windows.FILE_FLAG_OVERLAPPED, 0,
		)
		if err == nil {
			return &pipeConn{h: h}, nil
		}
		if time.Now().After(deadline) {
			return nil, err
		}
		procWaitNamedPipeW.Call(uintptr(unsafe.Pointer(namePtr)), 200)
		time.Sleep(30 * time.Millisecond)
	}
}
