//go:build unix

package node

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
	"openbear/node/browser"
)

// Use the existing no-symlink directory walk, without creating anything.
// Afterwards all reads and the atomic rename are relative to that same fd.
func openOBDCoreFile(dir *os.File, name string) (*os.File, error) {
	var f *os.File
	if dir == nil {
		var err error
		f, err = browser.OpenDownloadDir(name, false)
		if err != nil {
			return nil, err
		}
	} else {
		fd, err := unix.Openat(int(dir.Fd()), name, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			return nil, err
		}
		f = os.NewFile(uintptr(fd), name)
	}
	var st unix.Stat_t
	if unix.Fstat(int(f.Fd()), &st) != nil || st.Uid != uint32(os.Geteuid()) || st.Mode&0022 != 0 ||
		dir != nil && (st.Mode&unix.S_IFMT != unix.S_IFREG || st.Nlink != 1) {
		f.Close()
		return nil, obdDenied
	}
	return f, nil
}

func newOBDCoreStage(dir *os.File) (*fileStage, error) {
	parent, err := unix.Openat(int(dir.Fd()), ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	return newFileStageAt(parent, filepath.Join(dir.Name(), obdCoreTarget))
}
