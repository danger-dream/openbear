//go:build windows

package windesk

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

//go:embed vdd/usbmmidd-x64.zip
var displayDriver []byte

const driverDigest = "1ebe54f5ee49d19caca545ddb09390d8d8d1ebbddcb467d23e65d30f663574ba"

func verifyCatalog(path string) error {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	file := windows.WinTrustFileInfo{Size: uint32(unsafe.Sizeof(windows.WinTrustFileInfo{})), FilePath: p}
	data := windows.WinTrustData{
		Size: uint32(unsafe.Sizeof(windows.WinTrustData{})), UIChoice: windows.WTD_UI_NONE, ProvFlags: windows.WTD_CACHE_ONLY_URL_RETRIEVAL,
		UnionChoice: windows.WTD_CHOICE_FILE, StateAction: windows.WTD_STATEACTION_VERIFY,
		FileOrCatalogOrBlobOrSgnrOrCert: unsafe.Pointer(&file),
	}
	err = windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, &data)
	data.StateAction = windows.WTD_STATEACTION_CLOSE
	_ = windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, &data)
	return err
}

const (
	driverInvalid   = "Windows 节点内置的显示驱动包损坏或平台不符，请从主控重新安装匹配的节点。"
	driverStorage   = "无法写入显示驱动临时文件，请检查节点数据目录的权限和磁盘空间。"
	driverSignature = "本机无法离线验证显示驱动签名，请检查系统时间和受信任的证书链，或改用 RDP。"
	driverPolicy    = "Windows 拒绝安装显示驱动，请检查设备安装策略和节点服务权限，或改用 RDP。"
	driverFailed    = "Windows 未能将显示驱动加入驱动库，请检查设备安装日志后重试，或改用 RDP。"
)

// Only an identical published package counts, not a similarly named vendor INF.
func publishedDriver(files map[string][]byte) bool {
	root, err := windows.GetSystemDirectory()
	if err != nil {
		return false
	}
	dirs, _ := filepath.Glob(filepath.Join(root, "DriverStore", "FileRepository", "usbmmidd.inf_amd64_*"))
	published := windows.NewLazySystemDLL("setupapi.dll").NewProc("SetupGetInfPublishedNameW")
	if published.Find() != nil {
		return false
	}
next:
	for _, dir := range dirs {
		for name, want := range files {
			path := filepath.Join(dir, name)
			if stat, e := os.Stat(path); e != nil || stat.Size() != int64(len(want)) {
				continue next
			}
			if actual, e := os.ReadFile(path); e != nil || !bytes.Equal(actual, want) {
				continue next
			}
		}
		path, _ := windows.UTF16PtrFromString(filepath.Join(dir, "usbmmIdd.inf"))
		var buf [windows.MAX_PATH]uint16
		if ok, _, _ := published.Call(uintptr(unsafe.Pointer(path)), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), 0); ok != 0 {
			return true
		}
	}
	return false
}

func driverFiles() (map[string][]byte, error) {
	if runtime.GOARCH != "amd64" || fmt.Sprintf("%x", sha256.Sum256(displayDriver)) != driverDigest {
		return nil, errors.New(driverInvalid)
	}
	z, err := zip.NewReader(bytes.NewReader(displayDriver), int64(len(displayDriver)))
	if err != nil {
		return nil, err
	}
	files := map[string][]byte{}
	for _, name := range []string{"usbmmidd.cat", "usbmmIdd.inf", "x64/usbmmIdd.dll"} {
		f, e := z.Open(name)
		if e != nil {
			return nil, e
		}
		data, e := io.ReadAll(f)
		f.Close()
		if e != nil {
			return nil, e
		}
		files[name] = data
	}
	return files, nil
}

// Runs in a disposable process, with a private work directory owned by the service.
func stageDisplayDriver(work string) (string, error) {
	files, err := driverFiles()
	if err != nil {
		return driverInvalid, err
	}
	cat := filepath.Join(work, "usbmmidd.cat")
	if err = os.WriteFile(cat, files["usbmmidd.cat"], 0600); err != nil {
		return driverStorage, err
	}
	if err = verifyCatalog(cat); err != nil {
		return driverSignature, err
	}
	if publishedDriver(files) {
		return "reused", nil
	}
	if err = os.Mkdir(filepath.Join(work, "x64"), 0700); err != nil {
		return driverStorage, err
	}
	for _, name := range []string{"usbmmIdd.inf", "x64/usbmmIdd.dll"} {
		if err = os.WriteFile(filepath.Join(work, name), files[name], 0600); err != nil {
			return driverStorage, err
		}
	}
	inf, err := windows.UTF16PtrFromString(filepath.Join(work, "usbmmIdd.inf"))
	if err != nil {
		return driverStorage, err
	}
	setup := windows.NewLazySystemDLL("setupapi.dll").NewProc("SetupCopyOEMInfW")
	if ok, _, e := setup.Call(uintptr(unsafe.Pointer(inf)), 0, 1, 0, 0, 0, 0, 0); ok == 0 {
		switch {
		case errors.Is(e, windows.ERROR_DISK_FULL):
			return driverStorage, e
		case errors.Is(e, windows.ERROR_ACCESS_DENIED), errors.Is(e, windows.ERROR_ACCESS_DISABLED_BY_POLICY), errors.Is(e, windows.ERROR_DEVICE_INSTALL_BLOCKED), errors.Is(e, windows.ERROR_DRIVER_INSTALL_BLOCKED):
			return driverPolicy, e
		}
		return driverFailed, e
	}
	return "staged", nil
}

type softwareDeviceInfo struct {
	size                           uint32
	instance, hardware, compatible *uint16
	container                      *windows.GUID
	flags                          uint32
	description, location          *uint16
	security                       *windows.SECURITY_DESCRIPTOR
}

var (
	cfgMgr        = windows.NewLazySystemDLL("cfgmgr32.dll")
	createDevice  = cfgMgr.NewProc("SwDeviceCreate")
	closeDevice   = cfgMgr.NewProc("SwDeviceClose")
	deviceCreated = windows.NewCallback(func(_ uintptr, result uint32, _, _ uintptr) uintptr {
		if int32(result) < 0 {
			log.Printf("desktop: enumerating virtual display: 0x%08x", result)
		}
		return 0
	})
)

// Handle lifetime, not parent lifetime: Windows removes this particular device
// when the session closes its handle, even if the node exits unexpectedly.
func openDisplayDevice() (func(), error) {
	if err := createDevice.Find(); err != nil {
		return nil, err
	}
	if err := closeDevice.Find(); err != nil {
		return nil, err
	}
	enumerator, _ := windows.UTF16PtrFromString("OpenBear")
	parent, _ := windows.UTF16PtrFromString(`HTREE\ROOT\0`)
	id, _ := windows.UTF16PtrFromString("BearDesk")
	desc, _ := windows.UTF16PtrFromString("BearDesk Virtual Display")
	hardware, _ := windows.UTF16FromString("usbmmIdd")
	hardware = append(hardware, 0) // MULTI_SZ
	info := softwareDeviceInfo{
		size: uint32(unsafe.Sizeof(softwareDeviceInfo{})), instance: id, description: desc,
		hardware: &hardware[0], flags: 1 | 2 | 8, // removable, silent, driver required
	}
	var h uintptr
	hr, _, _ := createDevice.Call(uintptr(unsafe.Pointer(enumerator)), uintptr(unsafe.Pointer(parent)),
		uintptr(unsafe.Pointer(&info)), 0, 0, deviceCreated, 0, uintptr(unsafe.Pointer(&h)))
	if int32(hr) < 0 || h == 0 {
		return nil, fmt.Errorf("SwDeviceCreate: 0x%08x", uint32(hr))
	}
	return func() { closeDevice.Call(h) }, nil
}

// Filter by the software instance, never the first adapter of this class:
// other applications can have their own USB Mobile Monitor devices.
func plugDisplay(ctx context.Context, before func() error) error {
	class := windows.GUID{Data1: 0xb5ffd75f, Data2: 0xda40, Data3: 0x4353, Data4: [8]byte{0x8f, 0xf8, 0xb6, 0xda, 0xf6, 0xf1, 0xd8, 0xca}}
	var readyAt time.Time
	for {
		paths, err := windows.CM_Get_Device_Interface_List(`SWD\OpenBear\BearDesk`, &class, 0)
		// The interface appears before IddCx finishes initializing the adapter.
		// A plug sent in that interval can succeed without creating a monitor.
		if err != nil || len(paths) != 1 {
			readyAt = time.Time{}
		} else if readyAt.IsZero() {
			readyAt = time.Now().Add(time.Second)
		} else if time.Now().After(readyAt) {
			if err := before(); err != nil {
				return err
			}
			p, err := windows.UTF16PtrFromString(paths[0])
			if err != nil {
				return err
			}
			h, err := windows.CreateFile(p, windows.GENERIC_READ|windows.GENERIC_WRITE, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, 0, 0)
			if err == nil {
				defer windows.CloseHandle(h)
				add := [4]byte{0x10}
				var n uint32
				return windows.DeviceIoControl(h, 2307084, &add[0], 4, nil, 0, &n, nil)
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}
