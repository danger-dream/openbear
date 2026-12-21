//go:build windows

package windesk

import (
	"runtime"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

type guid = windows.GUID

type comObj struct {
	vtbl *[128]uintptr
}

//go:uintptrescapes
func (o *comObj) call(slot int, args ...uintptr) uint32 {
	params := make([]uintptr, 1+len(args))
	params[0] = uintptr(unsafe.Pointer(o))
	copy(params[1:], args)
	hr, _, _ := syscall.SyscallN(o.vtbl[slot], params...)
	runtime.KeepAlive(o)
	return uint32(hr)
}

func (o *comObj) release() {
	if o != nil {
		o.call(2)
	}
}

func (o *comObj) qi(iid *guid) (*comObj, uint32) {
	if o == nil {
		return nil, 0x80004003
	}
	var out *comObj
	hr := o.call(0, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&out)))
	if int32(hr) < 0 {
		return nil, hr
	}
	return out, hr
}

// VARIANT on Windows amd64 (24 bytes).
type winVariant struct {
	vt  uint16
	r1  uint16
	r2  uint16
	r3  uint16
	val uint64
	pad uint64
}

func variantUI4(v uint32) winVariant {
	return winVariant{vt: 19, val: uint64(v)} // VT_UI4
}

func variantBool(v bool) winVariant {
	var b uint64
	if v {
		b = 0xFFFF // VARIANT_TRUE
	}
	return winVariant{vt: 11, val: b} // VT_BOOL
}

var (
	d3d11DLL  = windows.NewLazySystemDLL("d3d11.dll")
	mfplatDLL = windows.NewLazySystemDLL("mfplat.dll")
	advapiDLL = windows.NewLazySystemDLL("advapi32.dll")
	shell32   = windows.NewLazySystemDLL("shell32.dll")
	sasDLL    = windows.NewLazySystemDLL("sas.dll")

	procD3D11CreateDevice    = d3d11DLL.NewProc("D3D11CreateDevice")
	procMFStartup            = mfplatDLL.NewProc("MFStartup")
	procMFShutdown           = mfplatDLL.NewProc("MFShutdown")
	procMFTEnumEx            = mfplatDLL.NewProc("MFTEnumEx")
	procMFCreateMediaType    = mfplatDLL.NewProc("MFCreateMediaType")
	procMFCreateSample       = mfplatDLL.NewProc("MFCreateSample")
	procMFCreateMemoryBuffer = mfplatDLL.NewProc("MFCreateMemoryBuffer")
	procMFCreateDXGISurfBuf  = mfplatDLL.NewProc("MFCreateDXGISurfaceBuffer")
	procMFCreateDXGIDevMgr   = mfplatDLL.NewProc("MFCreateDXGIDeviceManager")
)

var (
	iidIDXGIDevice        = mustGUID("{54EC77FA-1377-44E6-8C32-88FD5F44C84C}")
	iidIDXGIOutput1       = mustGUID("{00CDDEA8-939B-4B83-A340-A685226666CC}")
	iidID3D11Texture2D    = mustGUID("{6F15AAF2-D208-4E89-9AB4-489535D34F9C}")
	iidID3D10Multithread  = mustGUID("{9B7E4E00-342C-4106-A19F-4F2704F689F0}")
	iidID3D11VideoDevice  = mustGUID("{10EC4D5B-975A-4689-B9E4-D0AAC30FE333}")
	iidID3D11VideoContext = mustGUID("{61F21C45-3C0E-4A74-9CEA-67100D9AD5E4}")

	catVideoEncoder           = mustGUID("{F79EAC7D-E545-4387-BDEE-D647D7BDE42A}")
	iidIMFTransform           = mustGUID("{BF94C121-5B05-4E6F-8000-BA598961414D}")
	iidIMFMediaEventGenerator = mustGUID("{2CD0BD52-BCD5-4B89-B62C-EADC0C031E7D}")
	iidICodecAPI              = mustGUID("{901DB4C7-31CE-41A2-85DC-8FA0BF41B8DA}")
	clsidCMSH264EncoderMFT    = mustGUID("{6CA50344-051A-4DED-9779-A43305165E35}")

	mfMTMajorType        = mustGUID("{48EBA18E-F8C9-4687-BF11-0A74C9F96A8F}")
	mfMTSubtype          = mustGUID("{F7E34C9A-42E8-4714-B74B-CB29D72C35E5}")
	mfMTFrameSize        = mustGUID("{1652C33D-D6B2-4012-B834-72030849A37D}")
	mfMTFrameRate        = mustGUID("{C459A2E8-3D2C-4E44-B132-FEE5156C7BB0}")
	mfMTInterlaceMode    = mustGUID("{E2724BB8-E676-4806-B4B2-A8D6EFB44CCD}")
	mfMTAvgBitrate       = mustGUID("{20332624-FB0D-4D9E-BD0D-CBF6786C102E}")
	mfMTNominalRange     = mustGUID("{C21B8EE5-B956-4071-8DAF-325EDF5CAB11}")
	mfMTYUVMatrix        = mustGUID("{3E23D450-2C75-4D25-A00E-B91670D12327}")
	mfMTVideoPrimaries   = mustGUID("{DBFBE4D7-0740-4EE0-8192-850AB0E21935}")
	mfMTTransferFunction = mustGUID("{5FB0FCE9-BE5C-4935-A811-EC838F8EED93}")
	mfMTMPEG2Profile     = mustGUID("{AD76A80B-2D5C-4E0B-B375-64E520137036}")
	mfMTPixelAspectRatio = mustGUID("{C6376A1E-8D0A-4027-BE45-6D9A0AD39BB6}")
	mfMediaTypeVideo     = mustGUID("{73646976-0000-0010-8000-00AA00389B71}")
	mfVideoFormatH264    = mustGUID("{34363248-0000-0010-8000-00AA00389B71}")
	mfVideoFormatNV12    = mustGUID("{3231564E-0000-0010-8000-00AA00389B71}")

	mfTransformAsync       = mustGUID("{F81A699A-649A-497D-8C73-29F8FED6AD7A}")
	mfTransformAsyncUnlock = mustGUID("{E5666D6B-3422-4EB6-A421-DA7DB1F8E207}")
	mfTransformFlagsAttr   = mustGUID("{9359BB7E-6275-46C4-A025-1C01E45F1A86}")
	mfMFTFriendlyName      = mustGUID("{314FFBAE-5B41-4C95-9C19-4E7D586FACE3}")
	mfLowLatency           = mustGUID("{9C27891A-ED7A-40E1-88E8-B22727A024EE}")

	// ICodecAPI GUIDs
	codecAPIAVLowLatencyMode          = mustGUID("{9C27891A-ED7A-40E1-88E8-B22727A024EE}")
	codecAPIAVEncCommonRateControl    = mustGUID("{1C0608E9-370C-4710-8A58-CB6181C42423}")
	codecAPIAVEncCommonMeanBitRate    = mustGUID("{F7222374-2144-4815-B550-A37F8E12EE52}")
	codecAPIAVEncCommonMaxBitRate     = mustGUID("{9651EAE4-39B9-4EBF-85EF-D7F444EC7465}")
	codecAPIAVEncCommonQuality        = mustGUID("{FCBF57A3-7EA5-4B0C-9644-69B40C39C391}")
	codecAPIAVEncMPVDefaultBPicCount  = mustGUID("{8D390AAC-DC5C-4200-B57F-814D04BABAB2}")
	codecAPIAVEncMPVGOPSize           = mustGUID("{95F31B26-95A4-41AA-9303-246A7FC6EEF1}")
	codecAPIAVEncVideoForceKeyFrame   = mustGUID("{398C1B98-8353-475A-9EF2-8F265D260345}")
	codecAPIAVEncCommonQualityVsSpeed = mustGUID("{98332DF8-03CD-476B-89FA-3F9E442DEC9F}")
)
