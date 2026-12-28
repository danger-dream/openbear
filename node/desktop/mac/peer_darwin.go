package macdesk

import (
	"bytes"
	"net"
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

// The socket is shared by the system login window and Aqua. Accept only the
// signed helper's executable in the active console user's session.
func ValidAgent(c net.Conn) bool {
	u, ok := c.(*net.UnixConn)
	if !ok {
		return false
	}
	raw, err := u.SyscallConn()
	if err != nil {
		return false
	}
	console, err := os.Stat("/dev/console")
	if err != nil {
		return false
	}
	uid := console.Sys().(*syscall.Stat_t).Uid
	valid := false
	err = raw.Control(func(fd uintptr) {
		cred, err := unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
		if err != nil || cred.Uid != uid {
			return
		}
		pid, err := unix.GetsockoptInt(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERPID)
		if err != nil || pid <= 0 {
			return
		}
		args, err := unix.SysctlRaw("kern.procargs2", pid)
		if err != nil || len(args) < 5 {
			return
		}
		path, _, found := bytes.Cut(args[4:], []byte{0})
		valid = found && string(path) == macAppExecPath
	})
	return err == nil && valid
}
