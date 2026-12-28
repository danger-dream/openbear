package node

import (
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

func obdCoreOwner(h windows.Handle) bool {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return false
	}
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	owner, _, err := sd.Owner()
	return err == nil && owner != nil && owner.Equals(user.User.Sid)
}

// Start at a local drive, never a UNC or device path. Pin the userData
// directory without traversing a junction. All further names are relative
// to that handle; keep the user's normal token and inherited ACLs throughout.
func openOBDCoreFile(dir *os.File, name string) (*os.File, error) {
	var root windows.Handle
	path := name
	kind := uint32(windows.FILE_NON_DIRECTORY_FILE)
	if dir == nil {
		vol := filepath.VolumeName(name)
		if len(vol) != 2 || vol[1] != ':' || !filepath.IsAbs(name) {
			return nil, obdDenied
		}
		drive := windows.StringToUTF16Ptr(vol + `\`)
		if windows.GetDriveType(drive) != windows.DRIVE_FIXED {
			return nil, obdDenied
		}
		var err error
		root, err = windows.CreateFile(drive, windows.FILE_TRAVERSE|windows.SYNCHRONIZE,
			windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
		if err != nil {
			return nil, err
		}
		defer windows.CloseHandle(root)
		path = name[len(vol)+1:]
		kind = windows.FILE_DIRECTORY_FILE
	} else {
		root = windows.Handle(dir.Fd())
	}
	object, err := windows.NewNTUnicodeString(path)
	if err != nil {
		return nil, err
	}
	attrs := windows.OBJECT_ATTRIBUTES{RootDirectory: root, ObjectName: object, Attributes: windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE}
	attrs.Length = uint32(unsafe.Sizeof(attrs))
	var h windows.Handle
	var status windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(&h, windows.FILE_GENERIC_READ, &attrs, &status, nil, 0, windows.FILE_SHARE_READ,
		windows.FILE_OPEN, kind|windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT, 0, 0)
	if err != nil {
		return nil, stageWindowsError(err)
	}
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(h, &info) != nil || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		dir != nil && info.NumberOfLinks != 1 || !obdCoreOwner(h) {
		windows.CloseHandle(h)
		return nil, obdDenied
	}
	return os.NewFile(uintptr(h), name), nil
}

func newOBDCoreStage(dir *os.File) (*fileStage, error) {
	var parent windows.Handle
	self := windows.CurrentProcess()
	if err := windows.DuplicateHandle(self, windows.Handle(dir.Fd()), self, &parent, 0, false, windows.DUPLICATE_SAME_ACCESS); err != nil {
		return nil, err
	}
	return newFileStageAt(parent, filepath.Join(dir.Name(), obdCoreTarget))
}
