//go:build windows

package windesk

import (
	"bytes"
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	mfVersion = 0x00020070

	mftEnumFlagSyncMFT       = 0x01
	mftEnumFlagAsyncMFT      = 0x02
	mftEnumFlagHardware      = 0x04
	mftEnumFlagSortAndFilter = 0x40

	mftMessageCommandFlush        = 0x00000000
	mftMessageCommandDrain        = 0x00000001
	mftMessageSetD3DManager       = 0x00000002
	mftMessageNotifyBeginStream   = 0x10000000
	mftMessageNotifyEndStream     = 0x10000001
	mftMessageNotifyEndOfStream   = 0x10000002
	mftMessageNotifyStartOfStream = 0x10000003

	meTransformNeedInput     = 601
	meTransformHaveOutput    = 602
	meTransformDrainComplete = 603

	mfETransformNeedMoreInput = 0xC00D6D72
	mfETransformStreamChange  = 0xC00D6D61

	mftOutputStreamProvidesSamples   = 0x00000100
	mftOutputStreamCanProvideSamples = 0x00000200
)

type mftRegisterTypeInfo struct {
	major   guid
	subtype guid
}

type mftOutputStreamInfo struct {
	flags   uint32
	cbSize  uint32
	cbAlign uint32
}

type mftOutputDataBuffer struct {
	streamID uint32
	_        uint32
	sample   *comObj
	status   uint32
	_        uint32
	events   *comObj
}

type mfH264Encoder struct {
	name            string
	hardware        bool
	async           bool
	mft             *comObj
	evGen           *comObj
	codecAPI        *comObj
	devMgr          *comObj
	inStreamID      uint32
	outStreamID     uint32
	mftProvidesOut  bool
	outBufSize      uint32
	needInput       int
	width, height   int
	fps, kbps       int
	frameIndex      int64
	ps              parameterSets
	mfStarted       bool
	pendingForceIDR bool
}

func packUint64(hi, lo uint32) uint64 {
	return (uint64(hi) << 32) | uint64(lo)
}

func newMFH264Encoder(width, height, fps, kbps int, d3dDev *comObj, allowHardware bool) (*mfH264Encoder, error) {
	hr, _, _ := procMFStartup.Call(mfVersion, 0)
	if int32(hr) < 0 {
		return nil, fmt.Errorf("MFStartup: 0x%08x", uint32(hr))
	}

	var lastErr error
	if allowHardware && d3dDev != nil {
		enc, err := openMFTByFlags(width, height, fps, kbps, d3dDev, mftEnumFlagHardware|mftEnumFlagAsyncMFT|mftEnumFlagSyncMFT|mftEnumFlagSortAndFilter, true)
		if err == nil {
			enc.mfStarted = true
			return enc, nil
		}
		lastErr = err
	}

	enc, err := openMFTByFlags(width, height, fps, kbps, nil, mftEnumFlagSyncMFT|mftEnumFlagSortAndFilter, false)
	if err == nil {
		enc.mfStarted = true
		return enc, nil
	}
	procMFShutdown.Call()
	if lastErr != nil {
		return nil, fmt.Errorf("MF H.264 hw=%v sw=%v", lastErr, err)
	}
	return nil, err
}

func openMFTByFlags(width, height, fps, kbps int, d3dDev *comObj, flags uintptr, wantHW bool) (*mfH264Encoder, error) {
	outType := mftRegisterTypeInfo{major: mfMediaTypeVideo, subtype: mfVideoFormatH264}
	var activatePtrs **comObj
	var count uint32
	hr, _, _ := procMFTEnumEx.Call(
		uintptr(unsafe.Pointer(&catVideoEncoder)),
		flags,
		0,
		uintptr(unsafe.Pointer(&outType)),
		uintptr(unsafe.Pointer(&activatePtrs)),
		uintptr(unsafe.Pointer(&count)),
	)
	if int32(hr) < 0 || count == 0 || activatePtrs == nil {
		return nil, fmt.Errorf("MFTEnumEx(0x%x): hr=0x%08x count=%d", flags, uint32(hr), count)
	}
	list := unsafe.Slice(activatePtrs, count)
	defer func() {
		for _, a := range list {
			if a != nil {
				a.release()
			}
		}
		windows.CoTaskMemFree(unsafe.Pointer(activatePtrs))
	}()

	var lastErr error
	for _, act := range list {
		var mftFlags uint32
		act.call(7, uintptr(unsafe.Pointer(&mfTransformFlagsAttr)), uintptr(unsafe.Pointer(&mftFlags)))
		isHW := (mftFlags & mftEnumFlagHardware) != 0
		if wantHW && !isHW {
			continue
		}
		if !wantHW && isHW {
			continue
		}
		var nameBuf [256]uint16
		var nameLen uint32
		act.call(12, uintptr(unsafe.Pointer(&mfMFTFriendlyName)), uintptr(unsafe.Pointer(&nameBuf[0])), 256, uintptr(unsafe.Pointer(&nameLen)))
		friendly := windows.UTF16ToString(nameBuf[:])
		if friendly == "" {
			if isHW {
				friendly = "MF Hardware H.264"
			} else {
				friendly = "MF Software H.264"
			}
		}

		var mft *comObj
		if r := act.call(33, uintptr(unsafe.Pointer(&iidIMFTransform)), uintptr(unsafe.Pointer(&mft))); int32(r) < 0 || mft == nil {
			lastErr = fmt.Errorf("ActivateObject(%s): 0x%08x", friendly, r)
			continue
		}
		enc, err := configureMFT(mft, friendly, isHW, width, height, fps, kbps, d3dDev)
		if err != nil {
			mft.release()
			act.call(34) // ShutdownObject
			lastErr = fmt.Errorf("configure(%s): %w", friendly, err)
			continue
		}
		return enc, nil
	}
	if lastErr == nil {
		lastErr = errors.New("no matching H.264 MFT")
	}
	return nil, lastErr
}

func configureMFT(mft *comObj, name string, isHW bool, width, height, fps, kbps int, d3dDev *comObj) (*mfH264Encoder, error) {
	enc := &mfH264Encoder{
		name:     name,
		hardware: isHW,
		mft:      mft,
		width:    width,
		height:   height,
		fps:      fps,
		kbps:     kbps,
	}
	ok := false
	defer func() {
		if !ok {
			enc.mft = nil // caller releases on failure
			enc.evGen.release()
			enc.codecAPI.release()
			enc.devMgr.release()
		}
	}()

	// Unlock async MFT and enable low-latency attribute before setting types.
	var attrs *comObj
	if r := mft.call(8, uintptr(unsafe.Pointer(&attrs))); int32(r) >= 0 && attrs != nil {
		var asyncVal uint32
		if ar := attrs.call(7, uintptr(unsafe.Pointer(&mfTransformAsync)), uintptr(unsafe.Pointer(&asyncVal))); int32(ar) >= 0 && asyncVal != 0 {
			enc.async = true
			if ur := attrs.call(21, uintptr(unsafe.Pointer(&mfTransformAsyncUnlock)), 1); int32(ur) < 0 {
				attrs.release()
				return nil, fmt.Errorf("MF_TRANSFORM_ASYNC_UNLOCK: 0x%08x", ur)
			}
		}
		attrs.call(21, uintptr(unsafe.Pointer(&mfLowLatency)), 1)
		attrs.release()
	}

	if enc.async {
		evGen, hr := mft.qi(&iidIMFMediaEventGenerator)
		if int32(hr) < 0 || evGen == nil {
			return nil, fmt.Errorf("QI IMFMediaEventGenerator: 0x%08x", hr)
		}
		enc.evGen = evGen
	}

	// Bind D3D11 device manager for zero-copy GPU hardware MFT.
	if isHW && d3dDev != nil {
		var resetToken uint32
		var devMgr *comObj
		hr, _, _ := procMFCreateDXGIDevMgr.Call(uintptr(unsafe.Pointer(&resetToken)), uintptr(unsafe.Pointer(&devMgr)))
		if int32(hr) >= 0 && devMgr != nil {
			if r := devMgr.call(7, uintptr(unsafe.Pointer(d3dDev)), uintptr(resetToken)); int32(r) >= 0 {
				if r2 := mft.call(23, mftMessageSetD3DManager, uintptr(unsafe.Pointer(devMgr))); int32(r2) >= 0 {
					enc.devMgr = devMgr
				} else {
					devMgr.release()
				}
			} else {
				devMgr.release()
			}
		}
	}

	// Query stream IDs (fallback to 0, 0 if E_NOTIMPL).
	var inIDs, outIDs [1]uint32
	if r := mft.call(5, 1, uintptr(unsafe.Pointer(&inIDs[0])), 1, uintptr(unsafe.Pointer(&outIDs[0]))); int32(r) >= 0 {
		enc.inStreamID = inIDs[0]
		enc.outStreamID = outIDs[0]
	}

	// Configure ICodecAPI properties before setting types.
	if capi, hr := mft.qi(&iidICodecAPI); int32(hr) >= 0 && capi != nil {
		enc.codecAPI = capi
		enc.setCodecBool(&codecAPIAVLowLatencyMode, true)
		enc.setCodecUI4(&codecAPIAVEncMPVDefaultBPicCount, 0)
		enc.setCodecUI4(&codecAPIAVEncMPVGOPSize, uint32(max(fps*2, 30)))
		// CBR targets an average, not a fixed size for each frame.
		enc.setCodecUI4(&codecAPIAVEncCommonRateControl, 0)
		enc.setCodecUI4(&codecAPIAVEncCommonMeanBitRate, uint32(kbps*1000))
		enc.setCodecUI4(&codecAPIAVEncCommonMaxBitRate, uint32(kbps*1100))
		enc.setCodecUI4(&codecAPIAVEncCommonQuality, 75)
		enc.setCodecUI4(&codecAPIAVEncCommonQualityVsSpeed, 0)
	}

	// Set Output Type (H.264) first; try Baseline (66) then Main (77).
	if err := enc.setOutputType(66); err != nil {
		if err2 := enc.setOutputType(77); err2 != nil {
			return nil, fmt.Errorf("SetOutputType: %v / %v", err, err2)
		}
	}

	// Set Input Type (NV12) second.
	if err := enc.setInputType(); err != nil {
		return nil, err
	}

	// Re-apply low-latency / bitrate / no-B-frames after types are negotiated.
	if enc.codecAPI != nil {
		enc.setCodecBool(&codecAPIAVLowLatencyMode, true)
		enc.setCodecUI4(&codecAPIAVEncMPVDefaultBPicCount, 0)
		enc.setCodecUI4(&codecAPIAVEncCommonMeanBitRate, uint32(kbps*1000))
	}

	var outInfo mftOutputStreamInfo
	if r := mft.call(7, uintptr(enc.outStreamID), uintptr(unsafe.Pointer(&outInfo))); int32(r) >= 0 {
		enc.mftProvidesOut = (outInfo.flags & (mftOutputStreamProvidesSamples | mftOutputStreamCanProvideSamples)) != 0
		enc.outBufSize = outInfo.cbSize
		if enc.outBufSize < 256<<10 {
			enc.outBufSize = 512 << 10
		}
	} else {
		enc.outBufSize = 512 << 10
	}

	if r := mft.call(23, mftMessageNotifyBeginStream, 0); int32(r) < 0 {
		return nil, fmt.Errorf("BEGIN_STREAMING: 0x%08x", r)
	}
	if r := mft.call(23, mftMessageNotifyStartOfStream, 0); int32(r) < 0 {
		return nil, fmt.Errorf("START_OF_STREAM: 0x%08x", r)
	}

	ok = true
	return enc, nil
}

func (e *mfH264Encoder) setCodecUI4(api *guid, val uint32) uint32 {
	if e.codecAPI == nil {
		return 0x80004001
	}
	v := variantUI4(val)
	return e.codecAPI.call(9, uintptr(unsafe.Pointer(api)), uintptr(unsafe.Pointer(&v)))
}

func (e *mfH264Encoder) setCodecBool(api *guid, val bool) uint32 {
	if e.codecAPI == nil {
		return 0x80004001
	}
	v := variantBool(val)
	return e.codecAPI.call(9, uintptr(unsafe.Pointer(api)), uintptr(unsafe.Pointer(&v)))
}

// Both media types must describe the NV12 samples supplied by the converters.
func setDesktopColor(mt *comObj) {
	mt.call(21, uintptr(unsafe.Pointer(&mfMTNominalRange)), 2)     // MFNominalRange_16_235
	mt.call(21, uintptr(unsafe.Pointer(&mfMTYUVMatrix)), 1)        // MFVideoTransferMatrix_BT709
	mt.call(21, uintptr(unsafe.Pointer(&mfMTVideoPrimaries)), 2)   // MFVideoPrimaries_BT709
	mt.call(21, uintptr(unsafe.Pointer(&mfMTTransferFunction)), 5) // MFVideoTransFunc_709
}

func (e *mfH264Encoder) setOutputType(profile uint32) error {
	var mt *comObj
	hr, _, _ := procMFCreateMediaType.Call(uintptr(unsafe.Pointer(&mt)))
	if int32(hr) < 0 || mt == nil {
		return fmt.Errorf("MFCreateMediaType: 0x%08x", uint32(hr))
	}
	defer mt.release()

	mt.call(24, uintptr(unsafe.Pointer(&mfMTMajorType)), uintptr(unsafe.Pointer(&mfMediaTypeVideo)))
	mt.call(24, uintptr(unsafe.Pointer(&mfMTSubtype)), uintptr(unsafe.Pointer(&mfVideoFormatH264)))
	mt.call(21, uintptr(unsafe.Pointer(&mfMTAvgBitrate)), uintptr(e.kbps*1000))
	mt.call(21, uintptr(unsafe.Pointer(&mfMTInterlaceMode)), 2) // Progressive
	mt.call(22, uintptr(unsafe.Pointer(&mfMTFrameSize)), uintptr(packUint64(uint32(e.width), uint32(e.height))))
	mt.call(22, uintptr(unsafe.Pointer(&mfMTFrameRate)), uintptr(packUint64(uint32(e.fps), 1)))
	mt.call(22, uintptr(unsafe.Pointer(&mfMTPixelAspectRatio)), uintptr(packUint64(1, 1)))
	setDesktopColor(mt)
	mt.call(21, uintptr(unsafe.Pointer(&mfMTMPEG2Profile)), uintptr(profile))

	if r := e.mft.call(16, uintptr(e.outStreamID), uintptr(unsafe.Pointer(mt)), 0); int32(r) < 0 {
		return fmt.Errorf("SetOutputType(profile=%d): 0x%08x", profile, r)
	}
	return nil
}

func (e *mfH264Encoder) setInputType() error {
	var mt *comObj
	hr, _, _ := procMFCreateMediaType.Call(uintptr(unsafe.Pointer(&mt)))
	if int32(hr) < 0 || mt == nil {
		return fmt.Errorf("MFCreateMediaType: 0x%08x", uint32(hr))
	}
	defer mt.release()

	mt.call(24, uintptr(unsafe.Pointer(&mfMTMajorType)), uintptr(unsafe.Pointer(&mfMediaTypeVideo)))
	mt.call(24, uintptr(unsafe.Pointer(&mfMTSubtype)), uintptr(unsafe.Pointer(&mfVideoFormatNV12)))
	mt.call(21, uintptr(unsafe.Pointer(&mfMTInterlaceMode)), 2)
	mt.call(22, uintptr(unsafe.Pointer(&mfMTFrameSize)), uintptr(packUint64(uint32(e.width), uint32(e.height))))
	mt.call(22, uintptr(unsafe.Pointer(&mfMTFrameRate)), uintptr(packUint64(uint32(e.fps), 1)))
	mt.call(22, uintptr(unsafe.Pointer(&mfMTPixelAspectRatio)), uintptr(packUint64(1, 1)))
	setDesktopColor(mt)

	if r := e.mft.call(15, uintptr(e.inStreamID), uintptr(unsafe.Pointer(mt)), 0); int32(r) < 0 {
		return fmt.Errorf("SetInputType(NV12): 0x%08x", r)
	}
	return nil
}

func (e *mfH264Encoder) ForceKeyFrame() {
	e.pendingForceIDR = true
	e.setCodecUI4(&codecAPIAVEncVideoForceKeyFrame, 1)
}

func (e *mfH264Encoder) SetBitrate(kbps int) bool {
	if kbps == e.kbps {
		return true
	}
	if kbps < 250 || int32(e.setCodecUI4(&codecAPIAVEncCommonMeanBitRate, uint32(kbps*1000))) < 0 {
		return false
	}
	e.kbps = kbps
	return true
}

func (e *mfH264Encoder) UsesGPUSurface() bool {
	return e.hardware && e.devMgr != nil
}

func (e *mfH264Encoder) createGPUSample(nv12Tex *comObj, pts100ns, dur100ns int64) (*comObj, error) {
	var buf *comObj
	hr, _, _ := procMFCreateDXGISurfBuf.Call(
		uintptr(unsafe.Pointer(&iidID3D11Texture2D)),
		uintptr(unsafe.Pointer(nv12Tex)),
		0, 0,
		uintptr(unsafe.Pointer(&buf)),
	)
	if int32(hr) < 0 || buf == nil {
		return nil, fmt.Errorf("MFCreateDXGISurfaceBuffer: 0x%08x", uint32(hr))
	}
	// Query IMF2DBuffer::GetContiguousLength / SetCurrentLength
	var sample *comObj
	hr, _, _ = procMFCreateSample.Call(uintptr(unsafe.Pointer(&sample)))
	if int32(hr) < 0 || sample == nil {
		buf.release()
		return nil, fmt.Errorf("MFCreateSample: 0x%08x", uint32(hr))
	}
	sample.call(42, uintptr(unsafe.Pointer(buf))) // AddBuffer
	buf.release()
	sample.call(36, uintptr(pts100ns)) // SetSampleTime
	sample.call(38, uintptr(dur100ns)) // SetSampleDuration
	return sample, nil
}

func (e *mfH264Encoder) createCPUSample(nv12 []byte, pts100ns, dur100ns int64) (*comObj, error) {
	var buf *comObj
	hr, _, _ := procMFCreateMemoryBuffer.Call(uintptr(len(nv12)), uintptr(unsafe.Pointer(&buf)))
	if int32(hr) < 0 || buf == nil {
		return nil, fmt.Errorf("MFCreateMemoryBuffer: 0x%08x", uint32(hr))
	}
	var dstPtr *byte
	var maxLen, curLen uint32
	if r := buf.call(3, uintptr(unsafe.Pointer(&dstPtr)), uintptr(unsafe.Pointer(&maxLen)), uintptr(unsafe.Pointer(&curLen))); int32(r) < 0 || dstPtr == nil {
		buf.release()
		return nil, fmt.Errorf("IMFMediaBuffer.Lock: 0x%08x", r)
	}
	copy(unsafe.Slice(dstPtr, len(nv12)), nv12)
	buf.call(4)                     // Unlock
	buf.call(6, uintptr(len(nv12))) // SetCurrentLength

	var sample *comObj
	hr, _, _ = procMFCreateSample.Call(uintptr(unsafe.Pointer(&sample)))
	if int32(hr) < 0 || sample == nil {
		buf.release()
		return nil, fmt.Errorf("MFCreateSample: 0x%08x", uint32(hr))
	}
	sample.call(42, uintptr(unsafe.Pointer(buf)))
	buf.release()
	sample.call(36, uintptr(pts100ns))
	sample.call(38, uintptr(dur100ns))
	return sample, nil
}

// EncodeGPU encodes one GPU NV12 texture directly via IMFDXGIDeviceManager.
func (e *mfH264Encoder) EncodeGPU(nv12Tex *comObj) ([][]byte, error) {
	dur := int64(10_000_000 / max(e.fps, 1))
	pts := e.frameIndex * dur
	e.frameIndex++
	sample, err := e.createGPUSample(nv12Tex, pts, dur)
	if err != nil {
		return nil, err
	}
	defer sample.release()
	return e.encodeSample(sample)
}

// EncodeCPU encodes one CPU NV12 buffer.
func (e *mfH264Encoder) EncodeCPU(nv12 []byte) ([][]byte, error) {
	dur := int64(10_000_000 / max(e.fps, 1))
	pts := e.frameIndex * dur
	e.frameIndex++
	sample, err := e.createCPUSample(nv12, pts, dur)
	if err != nil {
		return nil, err
	}
	defer sample.release()
	return e.encodeSample(sample)
}

func (e *mfH264Encoder) encodeSample(sample *comObj) ([][]byte, error) {
	var aus [][]byte
	var err error
	if e.async {
		aus, err = e.encodeAsync(sample)
	} else {
		aus, err = e.encodeSync(sample)
	}
	if e.pendingForceIDR && !e.hardware {
		e.pendingForceIDR = false
		e.setCodecUI4(&codecAPIAVEncVideoForceKeyFrame, 0)
	} else if e.pendingForceIDR {
		e.pendingForceIDR = false
	}
	return aus, err
}

func (e *mfH264Encoder) encodeAsync(sample *comObj) ([][]byte, error) {
	var packets [][]byte
	// Wait until MFT signals METransformNeedInput (draining any pending outputs first).
	for e.needInput <= 0 {
		var ev *comObj
		if r := e.evGen.call(3, 0, uintptr(unsafe.Pointer(&ev))); int32(r) < 0 || ev == nil {
			return nil, fmt.Errorf("GetEvent(waitInput): 0x%08x", r)
		}
		var evType uint32
		ev.call(33, uintptr(unsafe.Pointer(&evType)))
		ev.release()
		switch evType {
		case meTransformNeedInput:
			e.needInput++
		case meTransformHaveOutput:
			if au, err := e.pullOutput(); err == nil && len(au) > 0 {
				packets = append(packets, au)
			}
		}
	}

	e.needInput--
	if r := e.mft.call(24, uintptr(e.inStreamID), uintptr(unsafe.Pointer(sample)), 0); int32(r) < 0 {
		return nil, fmt.Errorf("ProcessInput(async): 0x%08x", r)
	}

	// Pull output for this frame (low latency: usually arrives immediately; cap iterations).
	for i := 0; i < 8; i++ {
		var ev *comObj
		if r := e.evGen.call(3, 0, uintptr(unsafe.Pointer(&ev))); int32(r) < 0 || ev == nil {
			return packets, fmt.Errorf("GetEvent(waitOutput): 0x%08x", r)
		}
		var evType uint32
		ev.call(33, uintptr(unsafe.Pointer(&evType)))
		ev.release()
		switch evType {
		case meTransformNeedInput:
			e.needInput++
			// In the rare case a driver buffers 1 initial frame before first output, let caller feed next frame.
			if len(packets) == 0 && e.frameIndex <= 2 {
				return packets, nil
			}
		case meTransformHaveOutput:
			au, err := e.pullOutput()
			if err != nil {
				return packets, err
			}
			if len(au) > 0 {
				packets = append(packets, au)
			}
			return packets, nil
		}
	}
	return packets, nil
}

func (e *mfH264Encoder) encodeSync(sample *comObj) ([][]byte, error) {
	if r := e.mft.call(24, uintptr(e.inStreamID), uintptr(unsafe.Pointer(sample)), 0); int32(r) < 0 {
		return nil, fmt.Errorf("ProcessInput(sync): 0x%08x", r)
	}
	var packets [][]byte
	for {
		au, err := e.pullOutput()
		if err == errMFNeedMoreInput {
			break
		}
		if err != nil {
			return packets, err
		}
		if len(au) > 0 {
			packets = append(packets, au)
		}
	}
	return packets, nil
}

var errMFNeedMoreInput = errors.New("mf need more input")

func (e *mfH264Encoder) pullOutput() ([]byte, error) {
	var outData mftOutputDataBuffer
	outData.streamID = e.outStreamID
	var ownedSample *comObj
	if !e.mftProvidesOut {
		var buf *comObj
		hr, _, _ := procMFCreateMemoryBuffer.Call(uintptr(e.outBufSize), uintptr(unsafe.Pointer(&buf)))
		if int32(hr) < 0 || buf == nil {
			return nil, fmt.Errorf("alloc out buf: 0x%08x", uint32(hr))
		}
		hr, _, _ = procMFCreateSample.Call(uintptr(unsafe.Pointer(&ownedSample)))
		if int32(hr) < 0 || ownedSample == nil {
			buf.release()
			return nil, fmt.Errorf("alloc out sample: 0x%08x", uint32(hr))
		}
		ownedSample.call(42, uintptr(unsafe.Pointer(buf)))
		buf.release()
		outData.sample = ownedSample
	}
	defer func() {
		if ownedSample != nil {
			ownedSample.release()
		}
	}()

	var status uint32
	r := e.mft.call(25, 0, 1, uintptr(unsafe.Pointer(&outData)), uintptr(unsafe.Pointer(&status)))
	if outData.events != nil {
		outData.events.release()
	}
	if r == mfETransformNeedMoreInput {
		return nil, errMFNeedMoreInput
	}
	if r == mfETransformStreamChange {
		// Re-negotiate output type from MFT's preferred output type 0.
		var avail *comObj
		if gr := e.mft.call(14, uintptr(e.outStreamID), 0, uintptr(unsafe.Pointer(&avail))); int32(gr) >= 0 && avail != nil {
			e.mft.call(16, uintptr(e.outStreamID), uintptr(unsafe.Pointer(avail)), 0)
			avail.release()
		}
		return nil, nil
	}
	if int32(r) < 0 {
		return nil, fmt.Errorf("ProcessOutput: 0x%08x", r)
	}
	resSample := outData.sample
	if resSample == nil {
		return nil, nil
	}
	if e.mftProvidesOut {
		defer resSample.release()
	}

	var contig *comObj
	if cr := resSample.call(41, uintptr(unsafe.Pointer(&contig))); int32(cr) < 0 || contig == nil {
		return nil, fmt.Errorf("ConvertToContiguousBuffer: 0x%08x", cr)
	}
	defer contig.release()

	var ptr *byte
	var maxLen, curLen uint32
	if lr := contig.call(3, uintptr(unsafe.Pointer(&ptr)), uintptr(unsafe.Pointer(&maxLen)), uintptr(unsafe.Pointer(&curLen))); int32(lr) < 0 || ptr == nil {
		return nil, fmt.Errorf("Lock output: 0x%08x", lr)
	}
	raw := bytes.Clone(unsafe.Slice(ptr, curLen))
	contig.call(4) // Unlock

	if len(raw) == 0 {
		return nil, nil
	}
	au, err := e.ps.normalizeMFT(raw)
	if err != nil {
		return nil, nil
	}
	return au, nil
}

func (e *mfH264Encoder) Close() {
	if e.mft != nil {
		e.mft.call(23, mftMessageNotifyEndOfStream, 0)
		e.mft.call(23, mftMessageNotifyEndStream, 0)
	}
	e.codecAPI.release()
	e.evGen.release()
	e.mft.release()
	e.devMgr.release()
	if e.mfStarted {
		procMFShutdown.Call()
	}
	*e = mfH264Encoder{}
}
