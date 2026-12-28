//go:build windows

package windesk

import (
	"errors"
	"fmt"
	"unsafe"
)

const (
	dxgiErrorWaitTimeout = 0x887A0027
	dxgiErrorAccessLost  = 0x887A0026

	dxgiFormatB8G8R8A8UNorm = 87
	dxgiFormatNV12          = 103
)

type dxgiOutputDesc struct {
	deviceName         [32]uint16
	desktopCoordinates rect
	attachedToDesktop  int32
	rotation           uint32
	monitor            uintptr
}

type dxgiOutduplFrameInfo struct {
	lastPresentTime           int64
	lastMouseUpdateTime       int64
	accumulatedFrames         uint32
	rectsCoalesced            int32
	protectedContentMaskedOut int32
	pointerPosition           struct {
		x, y    int32
		visible int32
	}
	totalMetadataBufferSize uint32
	pointerShapeBufferSize  uint32
}

type d3d11Texture2DDesc struct {
	width          uint32
	height         uint32
	mipLevels      uint32
	arraySize      uint32
	format         uint32
	sampleCount    uint32
	sampleQuality  uint32
	usage          uint32
	bindFlags      uint32
	cpuAccessFlags uint32
	miscFlags      uint32
}

type d3d11MappedSubresource struct {
	pData      uintptr
	rowPitch   uint32
	depthPitch uint32
}

type d3d11VideoProcessorContentDesc struct {
	inputFrameFormat uint32
	inputFrameRate   [2]uint32
	inputWidth       uint32
	inputHeight      uint32
	outputFrameRate  [2]uint32
	outputWidth      uint32
	outputHeight     uint32
	usage            uint32
}

type d3d11VideoProcessorInputViewDesc struct {
	fourCC        uint32
	viewDimension uint32 // 1 = D3D11_VPIV_DIMENSION_TEXTURE2D
	mipSlice      uint32
	arraySlice    uint32
}

type d3d11VideoProcessorOutputViewDesc struct {
	viewDimension uint32 // 1 = D3D11_VPOV_DIMENSION_TEXTURE2D
	mipSlice      uint32
	_             uint32
}

type d3d11VideoProcessorStream struct {
	enable                uint32
	outputIndex           uint32
	inputFrameOrField     uint32
	pastFrames            uint32
	futureFrames          uint32
	_                     uint32
	ppPastSurfaces        uintptr
	pInputSurface         *comObj
	ppFutureSurfaces      uintptr
	ppPastSurfacesRight   uintptr
	pInputSurfaceRight    uintptr
	ppFutureSurfacesRight uintptr
}

var (
	errDXGITimeout    = errors.New("dxgi timeout")
	errDXGIAccessLost = errors.New("dxgi access lost")
)

type dxgiCapturer struct {
	dev  *comObj
	ctx  *comObj
	dupl *comObj
	srcW int
	srcH int
	dstW int
	dstH int

	// GPU BGRA -> NV12 VideoProcessor (when ID3D11VideoDevice is available)
	vdev      *comObj
	vctx      *comObj
	vpEnum    *comObj
	vp        *comObj
	bgraTex   *comObj
	nv12Tex   *comObj
	vpInView  *comObj
	vpOutView *comObj

	// CPU staging fallback (when hardware MFT / VideoProcessor is unavailable)
	staging *comObj

	// What the last frame said of the desktop and pointer: whether the
	// image updated, whether the pointer updated, and whether duplication
	// keeps the pointer apart from the image.
	framePresented, pointerMoved, pointerSeparate bool
}

func newDXGICapturer(mon monitor, dstW, dstH int) (*dxgiCapturer, error) {
	var dev, ctx *comObj
	var fl uint32
	levels := [3]uint32{0xb100, 0xb000, 0xa100}
	hr, _, _ := procD3D11CreateDevice.Call(
		0,
		1, // D3D_DRIVER_TYPE_HARDWARE
		0,
		0x20, // D3D11_CREATE_DEVICE_BGRA_SUPPORT
		uintptr(unsafe.Pointer(&levels[0])),
		uintptr(len(levels)),
		7, // D3D11_SDK_VERSION
		uintptr(unsafe.Pointer(&dev)),
		uintptr(unsafe.Pointer(&fl)),
		uintptr(unsafe.Pointer(&ctx)),
	)
	if int32(hr) < 0 || dev == nil || ctx == nil {
		return nil, fmt.Errorf("D3D11CreateDevice failed: 0x%08x", uint32(hr))
	}

	c := &dxgiCapturer{dev: dev, ctx: ctx, dstW: dstW, dstH: dstH}
	ok := false
	defer func() {
		if !ok {
			c.Close()
		}
	}()

	// Enable D3D10 multithread protection for Media Foundation DXGI device manager sharing.
	if mt, qhr := dev.qi(&iidID3D10Multithread); int32(qhr) >= 0 && mt != nil {
		mt.call(5, 1) // SetMultithreadProtected(TRUE)
		mt.release()
	}

	dxgiDev, qhr := dev.qi(&iidIDXGIDevice)
	if int32(qhr) < 0 || dxgiDev == nil {
		return nil, fmt.Errorf("QI IDXGIDevice: 0x%08x", qhr)
	}
	defer dxgiDev.release()

	var adapter *comObj
	if r := dxgiDev.call(7, uintptr(unsafe.Pointer(&adapter))); int32(r) < 0 || adapter == nil {
		return nil, fmt.Errorf("GetAdapter: 0x%08x", r)
	}
	defer adapter.release()

	var matchedOutput *comObj
	for idx := uint32(0); idx < 16; idx++ {
		var out *comObj
		if r := adapter.call(7, uintptr(idx), uintptr(unsafe.Pointer(&out))); int32(r) < 0 || out == nil {
			break
		}
		var desc dxgiOutputDesc
		if r := out.call(7, uintptr(unsafe.Pointer(&desc))); int32(r) >= 0 && mon.matchesOutput(desc.monitor, desc.attachedToDesktop != 0) {
			matchedOutput = out
			c.srcW = int(desc.desktopCoordinates.right - desc.desktopCoordinates.left)
			c.srcH = int(desc.desktopCoordinates.bottom - desc.desktopCoordinates.top)
			break
		}
		out.release()
	}
	if matchedOutput == nil {
		return nil, errors.New("no DXGI output found")
	}
	defer matchedOutput.release()

	out1, qhr := matchedOutput.qi(&iidIDXGIOutput1)
	if int32(qhr) < 0 || out1 == nil {
		return nil, fmt.Errorf("QI IDXGIOutput1: 0x%08x", qhr)
	}
	defer out1.release()

	if r := out1.call(22, uintptr(unsafe.Pointer(dev)), uintptr(unsafe.Pointer(&c.dupl))); int32(r) < 0 || c.dupl == nil {
		return nil, fmt.Errorf("DuplicateOutput: 0x%08x", r)
	}

	if c.srcW < 2 || c.srcH < 2 {
		c.srcW, c.srcH = mon.Width, mon.Height
	}
	c.initGPUVideoProcessor()
	ok = true
	return c, nil
}

func (c *dxgiCapturer) initGPUVideoProcessor() {
	vdev, hr := c.dev.qi(&iidID3D11VideoDevice)
	if int32(hr) < 0 || vdev == nil {
		return
	}
	vctx, hr := c.ctx.qi(&iidID3D11VideoContext)
	if int32(hr) < 0 || vctx == nil {
		vdev.release()
		return
	}

	cdesc := d3d11VideoProcessorContentDesc{
		inputFrameFormat: 0, // D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE
		inputFrameRate:   [2]uint32{60, 1},
		inputWidth:       uint32(c.srcW),
		inputHeight:      uint32(c.srcH),
		outputFrameRate:  [2]uint32{60, 1},
		outputWidth:      uint32(c.dstW),
		outputHeight:     uint32(c.dstH),
		usage:            1, // D3D11_VIDEO_USAGE_OPTIMAL_SPEED
	}
	var vpEnum *comObj
	if r := vdev.call(10, uintptr(unsafe.Pointer(&cdesc)), uintptr(unsafe.Pointer(&vpEnum))); int32(r) < 0 || vpEnum == nil {
		vctx.release()
		vdev.release()
		return
	}
	var vp *comObj
	if r := vdev.call(4, uintptr(unsafe.Pointer(vpEnum)), 0, uintptr(unsafe.Pointer(&vp))); int32(r) < 0 || vp == nil {
		vpEnum.release()
		vctx.release()
		vdev.release()
		return
	}

	// D3D11_VIDEO_PROCESSOR_COLOR_SPACE: matrix bit 2, nominal range bits 4–5.
	// Some drivers default to full-range NV12, while H.264 defaults to studio range.
	input, output := uint32(1<<2|2<<4), uint32(1<<2|1<<4)
	vctx.call(28, uintptr(unsafe.Pointer(vp)), 0, uintptr(unsafe.Pointer(&input))) // SetStreamColorSpace
	vctx.call(15, uintptr(unsafe.Pointer(vp)), uintptr(unsafe.Pointer(&output)))   // SetOutputColorSpace
	vctx.call(37, uintptr(unsafe.Pointer(vp)), 0, 0)                               // SetStreamAutoProcessingMode(FALSE)

	// Working BGRA texture owned by us so we can release DXGI desktop frame immediately after CopyResource.
	bgraDesc := d3d11Texture2DDesc{
		width: uint32(c.srcW), height: uint32(c.srcH),
		mipLevels: 1, arraySize: 1,
		format: dxgiFormatB8G8R8A8UNorm, sampleCount: 1,
		usage: 0, bindFlags: 0x20 | 0x08, // RENDER_TARGET | SHADER_RESOURCE
	}
	var bgraTex *comObj
	if r := c.dev.call(5, uintptr(unsafe.Pointer(&bgraDesc)), 0, uintptr(unsafe.Pointer(&bgraTex))); int32(r) < 0 || bgraTex == nil {
		vp.release()
		vpEnum.release()
		vctx.release()
		vdev.release()
		return
	}

	// Output NV12 texture on GPU for direct zero-copy feed into NVIDIA/QSV/AMF MF MFT.
	nv12Desc := d3d11Texture2DDesc{
		width: uint32(c.dstW), height: uint32(c.dstH),
		mipLevels: 1, arraySize: 1,
		format: dxgiFormatNV12, sampleCount: 1,
		usage: 0, bindFlags: 0x20 | 0x08, // RENDER_TARGET | SHADER_RESOURCE
	}
	var nv12Tex *comObj
	if r := c.dev.call(5, uintptr(unsafe.Pointer(&nv12Desc)), 0, uintptr(unsafe.Pointer(&nv12Tex))); int32(r) < 0 || nv12Tex == nil {
		bgraTex.release()
		vp.release()
		vpEnum.release()
		vctx.release()
		vdev.release()
		return
	}

	inViewDesc := d3d11VideoProcessorInputViewDesc{viewDimension: 1}
	var inView *comObj
	if r := vdev.call(8, uintptr(unsafe.Pointer(bgraTex)), uintptr(unsafe.Pointer(vpEnum)), uintptr(unsafe.Pointer(&inViewDesc)), uintptr(unsafe.Pointer(&inView))); int32(r) < 0 || inView == nil {
		nv12Tex.release()
		bgraTex.release()
		vp.release()
		vpEnum.release()
		vctx.release()
		vdev.release()
		return
	}

	outViewDesc := d3d11VideoProcessorOutputViewDesc{viewDimension: 1}
	var outView *comObj
	if r := vdev.call(9, uintptr(unsafe.Pointer(nv12Tex)), uintptr(unsafe.Pointer(vpEnum)), uintptr(unsafe.Pointer(&outViewDesc)), uintptr(unsafe.Pointer(&outView))); int32(r) < 0 || outView == nil {
		inView.release()
		nv12Tex.release()
		bgraTex.release()
		vp.release()
		vpEnum.release()
		vctx.release()
		vdev.release()
		return
	}

	c.vdev = vdev
	c.vctx = vctx
	c.vpEnum = vpEnum
	c.vp = vp
	c.bgraTex = bgraTex
	c.nv12Tex = nv12Tex
	c.vpInView = inView
	c.vpOutView = outView
}

func (c *dxgiCapturer) hasGPUConverter() bool {
	return c.vp != nil && c.nv12Tex != nil && c.vpInView != nil && c.vpOutView != nil
}

func (c *dxgiCapturer) ensureStaging() error {
	if c.staging != nil {
		return nil
	}
	desc := d3d11Texture2DDesc{
		width: uint32(c.srcW), height: uint32(c.srcH),
		mipLevels: 1, arraySize: 1,
		format: dxgiFormatB8G8R8A8UNorm, sampleCount: 1,
		usage:          3,       // D3D11_USAGE_STAGING
		cpuAccessFlags: 0x20000, // D3D11_CPU_ACCESS_READ
	}
	if r := c.dev.call(5, uintptr(unsafe.Pointer(&desc)), 0, uintptr(unsafe.Pointer(&c.staging))); int32(r) < 0 || c.staging == nil {
		return fmt.Errorf("CreateTexture2D staging: 0x%08x", r)
	}
	return nil
}

// AcquireGPU captures one frame into GPU bgraTex (if hasGPUConverter) or staging texture.
// Returns (acquiredNewFrame, error).
func (c *dxgiCapturer) AcquireFrame(timeoutMs uint32, wantGPU bool) error {
	var info dxgiOutduplFrameInfo
	var res *comObj
	r := c.dupl.call(8, uintptr(timeoutMs), uintptr(unsafe.Pointer(&info)), uintptr(unsafe.Pointer(&res)))
	if r == dxgiErrorWaitTimeout {
		return errDXGITimeout
	}
	if r == dxgiErrorAccessLost || int32(r) < 0 || res == nil {
		return errDXGIAccessLost
	}
	defer func() {
		res.release()
		c.dupl.call(14) // ReleaseFrame
	}()
	c.framePresented = info.lastPresentTime != 0
	c.pointerMoved = info.lastMouseUpdateTime != 0
	c.pointerSeparate = info.pointerPosition.visible != 0
	if !c.framePresented {
		return nil // Keep the last desktop texture for an idle comparison.
	}

	tex, qhr := res.qi(&iidID3D11Texture2D)
	if int32(qhr) < 0 || tex == nil {
		return errDXGIAccessLost
	}
	defer tex.release()

	if wantGPU && c.hasGPUConverter() {
		c.ctx.call(47, uintptr(unsafe.Pointer(c.bgraTex)), uintptr(unsafe.Pointer(tex))) // CopyResource
		return nil
	}
	if err := c.ensureStaging(); err != nil {
		return err
	}
	c.ctx.call(47, uintptr(unsafe.Pointer(c.staging)), uintptr(unsafe.Pointer(tex)))
	return nil
}

// UploadBGRA keeps the GPU conversion and encoder alive while GDI supplies frames.
func (c *dxgiCapturer) UploadBGRA(bgra []byte, stride int) bool {
	if c.bgraTex == nil || stride < c.srcW*4 || len(bgra) < stride*c.srcH {
		return false
	}
	// ID3D11DeviceContext::UpdateSubresource = slot 48
	c.ctx.call(48, uintptr(unsafe.Pointer(c.bgraTex)), 0, 0, uintptr(unsafe.Pointer(&bgra[0])), uintptr(stride), 0)
	return true
}

// ConvertGPUNV12 runs ID3D11VideoContext::VideoProcessorBlt from bgraTex -> nv12Tex on GPU.
func (c *dxgiCapturer) ConvertGPUNV12() error {
	if !c.hasGPUConverter() {
		return errors.New("no GPU video processor")
	}
	stream := d3d11VideoProcessorStream{
		enable:        1,
		pInputSurface: c.vpInView,
	}
	r := c.vctx.call(53, uintptr(unsafe.Pointer(c.vp)), uintptr(unsafe.Pointer(c.vpOutView)), 0, 1, uintptr(unsafe.Pointer(&stream)))
	if int32(r) < 0 {
		return fmt.Errorf("VideoProcessorBlt: 0x%08x", r)
	}
	return nil
}

func (c *dxgiCapturer) matchLast(p *desktopProbe, pixels []byte, gpu bool) {
	if gpu {
		if c.ensureStaging() != nil {
			return
		}
		c.ctx.call(47, uintptr(unsafe.Pointer(c.staging)), uintptr(unsafe.Pointer(c.bgraTex)))
	}
	_ = c.readStaging(func(src []byte, pitch int) {
		p.matchesLast(pixels, src, c.srcW, c.srcH, pitch)
	})
}

func (c *dxgiCapturer) ConvertCPUNV12(dstNV12 []byte) error {
	return c.readStaging(func(src []byte, pitch int) {
		bgraToNV12(src, c.srcW, c.srcH, pitch, dstNV12, c.dstW, c.dstH)
	})
}

func (c *dxgiCapturer) readStaging(read func([]byte, int)) error {
	if c.staging == nil {
		return errors.New("no staging texture")
	}
	var mapped d3d11MappedSubresource
	if r := c.ctx.call(14, uintptr(unsafe.Pointer(c.staging)), 0, 1, 0, uintptr(unsafe.Pointer(&mapped))); int32(r) < 0 {
		return fmt.Errorf("Map staging: 0x%08x", r)
	}
	defer c.ctx.call(15, uintptr(unsafe.Pointer(c.staging)), 0)
	src := unsafe.Slice((*byte)(unsafe.Pointer(mapped.pData)), int(mapped.rowPitch)*c.srcH)
	read(src, int(mapped.rowPitch))
	return nil
}

func (c *dxgiCapturer) Close() {
	c.vpOutView.release()
	c.vpInView.release()
	c.nv12Tex.release()
	c.bgraTex.release()
	c.vp.release()
	c.vpEnum.release()
	c.vctx.release()
	c.vdev.release()
	c.staging.release()
	c.dupl.release()
	c.ctx.release()
	c.dev.release()
	*c = dxgiCapturer{}
}
