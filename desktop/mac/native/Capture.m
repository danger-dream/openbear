#import "Capture.h"
#import "Wire.h"
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <VideoToolbox/VideoToolbox.h>
#import <AudioToolbox/AudioToolbox.h>
#include <stdatomic.h>
#include <math.h>

static NSDictionary *firstAttachment(CMSampleBufferRef sample) {
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, false);
    return attachments && CFArrayGetCount(attachments) ?
        (__bridge NSDictionary *)CFArrayGetValueAtIndex(attachments, 0) : nil;
}

static BOOL appendNAL(NSMutableData *dest, const uint8_t *p, size_t n) {
    static const uint8_t prefix[] = {0, 0, 0, 1};
    if (!p || !n || n > BD_PACKET_LIMIT || dest.length + 4 + n > BD_PACKET_LIMIT) return NO;
    [dest appendBytes:prefix length:4];
    [dest appendBytes:p length:n];
    return YES;
}

static NSData *annexBWithTiming(CMSampleBufferRef sample, uint64_t frameId, int64_t encUs) {
    CMFormatDescriptionRef format = CMSampleBufferGetFormatDescription(sample);
    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
    if (!format || !block) return nil;
    size_t length = CMBlockBufferGetDataLength(block);
    if (!length || length > BD_PACKET_LIMIT) return nil;
    int headerSize = 0;
    const uint8_t *param = NULL;
    size_t paramLength = 0, paramCount = 0;
    if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, 0, &param, &paramLength,
                                                         &paramCount, &headerSize) || paramCount < 2) return nil;
    char *raw = NULL;
    size_t contiguous = 0;
    __attribute__((objc_precise_lifetime)) NSMutableData *copy = nil;
    if (CMBlockBufferGetDataPointer(block, 0, &contiguous, NULL, &raw) || contiguous != length) {
        copy = [NSMutableData dataWithLength:length];
        if (CMBlockBufferCopyDataBytes(block, 0, length, copy.mutableBytes)) return nil;
    }
    const uint8_t *p = copy ? copy.bytes : (const uint8_t *)raw;
    NSMutableData *out = [NSMutableData dataWithCapacity:length + 220];
    BOOL key = ![firstAttachment(sample)[(__bridge NSString *)kCMSampleAttachmentKey_NotSync] boolValue];
    if (key) {
        for (size_t i = 0; i < paramCount; ++i) {
            if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, i, &param, &paramLength, NULL, NULL) ||
                !appendNAL(out, param, paramLength)) return nil;
        }
    }
    // Insert standard unregistered user data SEI BEFORE VCL slices (per ITU-T H.264 7.4.1.2.3).
    if (frameId > 0) {
        char jsonBuf[128];
        int n = snprintf(jsonBuf, sizeof jsonBuf, "{\"id\":%llu,\"cap\":0,\"conv\":0,\"enc\":%lld,\"tx\":0}",
                         (unsigned long long)frameId, (long long)encUs);
        if (n > 0 && n < 200) {
            static const char uuid[16] = "BearDeskTiming01";
            uint8_t total = (uint8_t)(16 + n);
            uint8_t seiHead[7] = {0, 0, 0, 1, 0x06, 0x05, total};
            uint8_t trail = 0x80;
            if (out.length + 7 + total + 1 <= BD_PACKET_LIMIT) {
                [out appendBytes:seiHead length:7];
                [out appendBytes:uuid length:16];
                [out appendBytes:jsonBuf length:(size_t)n];
                [out appendBytes:&trail length:1];
            }
        }
    }
    while (length) {
        const uint8_t *nal;
        size_t size;
        if (!BDNextNAL(&p, &length, headerSize, &nal, &size) || !appendNAL(out, nal, size)) return nil;
    }
    return out;
}

__attribute__((unused))
static NSData *annexB(CMSampleBufferRef sample) {
    return annexBWithTiming(sample, 0, 0);
}

static VTCompressionSessionRef createEncoder(int width, int height, int fps, int kbps) {
    for (int attempt = 0; attempt < 2; ++attempt) {
        NSDictionary *spec = attempt == 0 ? @{
            (__bridge NSString *)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder:@YES,
            (__bridge NSString *)kVTVideoEncoderSpecification_EnableLowLatencyRateControl:@YES
        } : nil;
        VTCompressionSessionRef encoder = NULL;
        OSStatus result = VTCompressionSessionCreate(NULL, width, height, kCMVideoCodecType_H264,
                          (__bridge CFDictionaryRef)spec, NULL, NULL, NULL, NULL, &encoder);
        if (result || !encoder) continue;
        VTSessionSetProperty(encoder, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
        VTSessionSetProperty(encoder, kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2);
        VTSessionSetProperty(encoder, kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_ITU_R_709_2);
        VTSessionSetProperty(encoder, kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2);
        VTSessionSetProperty(encoder, kVTCompressionPropertyKey_MaxFrameDelayCount, (__bridge CFNumberRef)@0);
        VTSessionSetProperty(encoder, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFNumberRef)@(fps));
        VTSessionSetProperty(encoder, kVTCompressionPropertyKey_MaxKeyFrameInterval, (__bridge CFNumberRef)@(fps * 2));
        VTSessionSetProperty(encoder, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, (__bridge CFNumberRef)@2);
        CFStringRef profile = attempt == 0 ? kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel :
                                             kVTProfileLevel_H264_Baseline_AutoLevel;
        if (!VTSessionSetProperty(encoder, kVTCompressionPropertyKey_ProfileLevel, profile) &&
            !VTSessionSetProperty(encoder, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse) &&
            !VTSessionSetProperty(encoder, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFNumberRef)@(kbps * 1000)) &&
            !VTCompressionSessionPrepareToEncodeFrames(encoder)) return encoder;
        VTCompressionSessionInvalidate(encoder);
        CFRelease(encoder);
    }
    return NULL;
}

static NSScreen *screenForID(CGDirectDisplayID displayID) {
    for (NSScreen *screen in NSScreen.screens) {
        if ([screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue] == displayID) return screen;
    }
    return nil;
}

@interface BDCapture () <SCStreamOutput, SCStreamDelegate>
@end

@implementation BDCapture {
    uint64_t _generation;
    NSDictionary *_config;
    NSDictionary *_displayStatus;
    CGRect _bounds;
    SCStream *_stream;
    SCStreamConfiguration *_streamConfig;
    BOOL _started, _retired;
    int _fps, _width, _height;
    dispatch_queue_t _samples;
    // Owned by the serial sample queue once capture begins.
    VTCompressionSessionRef _encoder;
    CVPixelBufferRef _lastFrame;
    CMTime _lastPTS;
    atomic_bool _forceIDR;
    _Atomic(uint64_t) _frameSeq;
    int _kbps;
    dispatch_source_t _staticTimer;
    BOOL _audioFailed;
    uint8_t _pcm[BD_PCM_FRAMES * 4];
    size_t _pcmFrames;
}

- (instancetype)initWithConfig:(NSDictionary *)config generation:(uint64_t)generation {
    if ((self = [super init])) {
        _generation = generation;
        _config = [config copy];
        _fps = [config[@"fps"] intValue];
        _kbps = [config[@"kbps"] intValue];
        _samples = dispatch_queue_create("de.openbear.BearDeskLab.samples", DISPATCH_QUEUE_SERIAL);
        atomic_init(&_forceIDR, true);
        atomic_init(&_frameSeq, 0);
    }
    return self;
}

- (void)fail:(NSString *)message {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (BDCurrent(self->_generation)) self.onFailure(message);
    });
}

- (void)startKeepingDisplay:(CGDirectDisplayID)previous {
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES
                                           completionHandler:^(SCShareableContent *content, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!BDCurrent(self->_generation)) return;
            if (error || !content.displays.count) {
                self.onFailure(@"无法列出显示器。请解锁 Mac，检查“屏幕与系统音频录制”权限后重新连接。");
                return;
            }
            [self configureDisplays:content.displays keeping:previous];
        });
    }];
}

- (void)configureDisplays:(NSArray<SCDisplay *> *)input keeping:(CGDirectDisplayID)previous {
    CGDirectDisplayID primary = CGMainDisplayID();
    NSArray<SCDisplay *> *displays = [input sortedArrayUsingComparator:^NSComparisonResult(SCDisplay *a, SCDisplay *b) {
        if (a.displayID == b.displayID) return NSOrderedSame;
        if (a.displayID == primary || (b.displayID != primary && a.displayID < b.displayID)) return NSOrderedAscending;
        return NSOrderedDescending;
    }];
    NSMutableArray *monitors = [NSMutableArray array];
    NSUInteger chosen = previous ? NSNotFound : [_config[@"monitor"] unsignedIntegerValue];
    SCContentFilter *filter = nil;
    for (NSUInteger i = 0; i < displays.count; ++i) {
        SCDisplay *d = displays[i];
        SCContentFilter *f = [[SCContentFilter alloc] initWithDisplay:d excludingWindows:@[]];
        CGFloat scale = f.pointPixelScale;
        NSInteger w = lround(f.contentRect.size.width * scale);
        NSInteger h = lround(f.contentRect.size.height * scale);
        if (w < 2 || h < 2) { w = d.width; h = d.height; }
        NSString *name = screenForID(d.displayID).localizedName;
        if (!name.length) name = [NSString stringWithFormat:@"显示器 %lu", (unsigned long)i + 1];
        [monitors addObject:@{@"name":name, @"width":@(w), @"height":@(h)}];
        if (previous && previous == d.displayID) chosen = i;
        if (chosen == i) filter = f;
    }
    if (!filter || chosen >= displays.count) {
        self.onFailure(@"所选显示器已断开。请检查显示器后重新连接。");
        return;
    }
    if (self.adjustDisplay && self.adjustDisplay(displays[chosen].displayID)) {
        self.adjustDisplay = nil;
        [self startKeepingDisplay:displays[chosen].displayID];
        return;
    }
    _displayID = displays[chosen].displayID;
    _bounds = CGDisplayBounds(_displayID);
    int nativeWidth = [monitors[chosen][@"width"] intValue];
    int nativeHeight = [monitors[chosen][@"height"] intValue];
    if (CGRectIsEmpty(_bounds) || nativeHeight < 2 || nativeWidth < 2) {
        self.onFailure(@"显示器不可用。请唤醒或重新连接显示器。");
        return;
    }
    _height = MIN(nativeHeight, [_config[@"height"] intValue]) & ~1;
    _width = MAX(2, (int)lround((double)nativeWidth * _height / nativeHeight) & ~1);
    _encoder = createEncoder(_width, _height, _fps, [_config[@"kbps"] intValue]);
    if (!_encoder) {
        self.onFailure(@"无法启动 H.264 编码器。请降低分辨率或帧率后重试。");
        return;
    }
    SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
    cfg.width = _width;
    cfg.height = _height;
    cfg.scalesToFit = YES;
    cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    cfg.colorSpaceName = kCGColorSpaceSRGB;
    cfg.colorMatrix = kCGDisplayStreamYCbCrMatrix_ITU_R_709_2;
    cfg.minimumFrameInterval = CMTimeMake(1, _fps);
    cfg.queueDepth = 4;
    cfg.showsCursor = ![_config[@"control"] boolValue];
    cfg.capturesAudio = [_config[@"audio"] boolValue];
    cfg.sampleRate = 48000;
    cfg.channelCount = 2;
    cfg.excludesCurrentProcessAudio = YES;
    _streamConfig = cfg;
    _stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:self];
    NSError *error = nil;
    if (![_stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:_samples error:&error]) {
        self.onFailure(@"屏幕采集初始化失败。请检查录屏权限并重新连接。");
        return;
    }
    BOOL audioCapable = YES;
    if (cfg.capturesAudio && ![_stream addStreamOutput:self type:SCStreamOutputTypeAudio sampleHandlerQueue:_samples error:&error]) {
        audioCapable = NO;
        BDError(_generation, @"系统音频不可用，已改为仅传输画面。请检查系统音频录制权限。");
    }
    _displayStatus = @{@"t":@"display", @"monitors":monitors, @"monitor":@(chosen), @"width":@(_width),
                       @"height":@(_height), @"encoder":@"VideoToolbox", @"audio":@(audioCapable)};
    self.onDisplay(_displayStatus, _bounds);
    if (_retired) return;
    [_stream startCaptureWithCompletionHandler:^(NSError *startError) {
        dispatch_async(dispatch_get_main_queue(), ^{
            self->_started = !startError;
            if (!BDCurrent(self->_generation)) {
                if (self->_started) [self->_stream stopCaptureWithCompletionHandler:nil];
            } else if (startError) {
                self.onFailure(@"无法开始共享。请检查屏幕录制权限，若已授权请重开 BearDesk 或关闭音频后重试。");
            }
        });
    }];
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    [self fail:@"系统已停止屏幕共享。请检查登录状态、显示器和录屏权限后重新连接。"];
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
    @autoreleasepool {
        if (!BDCurrent(_generation) || !CMSampleBufferIsValid(sample) || !CMSampleBufferDataIsReady(sample)) return;
        if (type == SCStreamOutputTypeAudio) {
            if (!_audioFailed && ![self audio:sample]) {
                _audioFailed = YES;
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (!BDCurrent(self->_generation)) return;
                    NSMutableDictionary *status = [self->_displayStatus mutableCopy];
                    status[@"audio"] = @NO;
                    self.onDisplay(status, self->_bounds);
                    BDError(self->_generation, @"系统音频格式不可用，已保留画面。请检查音频输出设备。");
                });
            }
            return;
        }
        if (type != SCStreamOutputTypeScreen) return;
        NSNumber *status = firstAttachment(sample)[SCStreamFrameInfoStatus];
        if (status && status.integerValue != SCFrameStatusComplete) return;
        CVPixelBufferRef buffer = CMSampleBufferGetImageBuffer(sample);
        if (!buffer || !_encoder) return;
        if (CVPixelBufferGetWidth(buffer) != (size_t)_width || CVPixelBufferGetHeight(buffer) != (size_t)_height) {
            [self fail:@"屏幕尺寸已改变，请重新连接显示器后重试。"];
            return;
        }
        if (_lastFrame) CVPixelBufferRelease(_lastFrame);
        _lastFrame = CVPixelBufferRetain(buffer);
        [self armStaticRefresh];
        [self encodeCurrentFrameHighQuality:NO];
    }
}

- (void)armStaticRefresh {
    if (_staticTimer) {
        dispatch_source_cancel(_staticTimer);
        _staticTimer = nil;
    }
    dispatch_source_t t = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, _samples);
    dispatch_source_set_timer(t, dispatch_time(DISPATCH_TIME_NOW, 320 * NSEC_PER_MSEC), DISPATCH_TIME_FOREVER, 20 * NSEC_PER_MSEC);
    __weak BDCapture *weakSelf = self;
    dispatch_source_set_event_handler(t, ^{
        BDCapture *s = weakSelf;
        if (!s || s->_retired || !BDCurrent(s->_generation)) return;
        if (s->_staticTimer) {
            dispatch_source_cancel(s->_staticTimer);
            s->_staticTimer = nil;
        }
        atomic_store(&s->_forceIDR, true);
        [s encodeCurrentFrameHighQuality:YES];
    });
    _staticTimer = t;
    dispatch_resume(t);
}

- (void)encodeCurrentFrame {
    [self encodeCurrentFrameHighQuality:NO];
}

- (void)encodeCurrentFrameHighQuality:(BOOL)hq {
    if (!_encoder || !_lastFrame || !BDCurrent(_generation)) return;
    CMTime now = CMClockGetTime(CMClockGetHostTimeClock());
    if (CMTIME_IS_VALID(_lastPTS) && CMTimeCompare(now, _lastPTS) <= 0) now = CMTimeAdd(_lastPTS, CMTimeMake(1, 1000000));
    _lastPTS = now;
    if (hq) {
        int boost = MIN(_kbps * 2, 24000);
        VTSessionSetProperty(_encoder, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFNumberRef)@(boost * 1000));
    }
    BOOL requested = atomic_exchange(&_forceIDR, false);
    NSDictionary *properties = requested ?
        @{(__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame:@YES} : nil;
    uint64_t frameId = atomic_fetch_add(&_frameSeq, 1) + 1;
    uint64_t t0 = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
    OSStatus result = VTCompressionSessionEncodeFrameWithOutputHandler(_encoder, _lastFrame, now,
        CMTimeMake(1, _fps), (__bridge CFDictionaryRef)properties, NULL,
        ^(OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
            @autoreleasepool {
                if (!BDCurrent(self->_generation)) return;
                if (status) { [self fail:@"视频编码失败。请降低视频质量后重新连接。"]; return; }
                if (!sample || (flags & kVTEncodeInfo_FrameDropped)) {
                    if (requested) atomic_store(&self->_forceIDR, true);
                    return;
                }
                int64_t encUs = (int64_t)((clock_gettime_nsec_np(CLOCK_UPTIME_RAW) - t0) / 1000);
                NSData *unit = annexBWithTiming(sample, frameId, encUs);
                if (!unit) { [self fail:@"视频数据异常或帧过大。请降低分辨率后重试。"]; return; }
                if (!BDSend(self->_generation, 1, unit)) atomic_store(&self->_forceIDR, true);
            }
        });
    if (hq) {
        VTSessionSetProperty(_encoder, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFNumberRef)@(_kbps * 1000));
    }
    if (result) [self fail:@"H.264 编码中断。请降低分辨率后重新连接。"];
}

- (void)requestKeyframe {
    atomic_store(&_forceIDR, true);
    dispatch_async(_samples, ^{
        if (atomic_load(&self->_forceIDR)) [self encodeCurrentFrameHighQuality:NO];
    });
}

- (void)showCursor:(BOOL)show {
    if (!_stream || !_streamConfig || _streamConfig.showsCursor == show) return;
    _streamConfig.showsCursor = show;
    [_stream updateConfiguration:_streamConfig completionHandler:nil];
}

- (void)updateBitrate:(int)kbps {
    if (kbps < 250) return;
    dispatch_async(_samples, ^{
        if (!self->_encoder || !BDCurrent(self->_generation) || self->_kbps == kbps) return;
        if (VTSessionSetProperty(self->_encoder, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFNumberRef)@(kbps * 1000))) {
            VTCompressionSessionRef fresh = createEncoder(self->_width, self->_height, self->_fps, kbps);
            if (!fresh) {
                [self fail:@"调整视频码率失败。请降低画质后重试。"];
                return;
            }
            VTCompressionSessionInvalidate(self->_encoder);
            CFRelease(self->_encoder);
            self->_encoder = fresh;
        }
        self->_kbps = kbps;
        atomic_store(&self->_forceIDR, true);
        [self encodeCurrentFrame];
    });
}

- (BOOL)audio:(CMSampleBufferRef)sample {
    CMFormatDescriptionRef desc = CMSampleBufferGetFormatDescription(sample);
    const AudioStreamBasicDescription *fmt = desc ? CMAudioFormatDescriptionGetStreamBasicDescription(desc) : NULL;
    if (!fmt || fmt->mFormatID != kAudioFormatLinearPCM || fmt->mSampleRate != 48000 ||
        fmt->mChannelsPerFrame < 1 || fmt->mChannelsPerFrame > 2 || (fmt->mFormatFlags & kAudioFormatFlagIsBigEndian)) return NO;
    BOOL floating = (fmt->mFormatFlags & kAudioFormatFlagIsFloat) != 0;
    if (floating ? fmt->mBitsPerChannel != 32 :
        (!(fmt->mFormatFlags & kAudioFormatFlagIsSignedInteger) || fmt->mBitsPerChannel != 16)) return NO;
    CMItemCount count = CMSampleBufferGetNumSamples(sample);
    if (count <= 0) return YES;
    union { AudioBufferList list; uint8_t space[offsetof(AudioBufferList, mBuffers) + 2 * sizeof(AudioBuffer)]; } buffers;
    AudioBufferList *abl = &buffers.list;
    CMBlockBufferRef owner = NULL;
    OSStatus result = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sample, NULL, abl, sizeof buffers,
                                    NULL, NULL, kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, &owner);
    BOOL planar = (fmt->mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
    size_t stride = fmt->mBytesPerFrame, bytes = fmt->mBitsPerChannel / 8;
    BOOL valid = !result && abl->mNumberBuffers == (planar ? fmt->mChannelsPerFrame : 1) &&
                 stride >= bytes * (planar ? 1 : fmt->mChannelsPerFrame);
    if (valid) {
        for (UInt32 i = 0; i < abl->mNumberBuffers; ++i) {
            if (!abl->mBuffers[i].mData || abl->mBuffers[i].mDataByteSize / stride < (size_t)count) valid = NO;
        }
    }
    if (valid) {
        const uint8_t *l = abl->mBuffers[0].mData;
        const uint8_t *r = fmt->mChannelsPerFrame == 1 ? l : (planar ? abl->mBuffers[1].mData : l + bytes);
        for (size_t i = 0; i < (size_t)count; ++i) {
            BDPCMFrame(_pcm + _pcmFrames * 4, l + stride * i, r + stride * i, floating);
            if (++_pcmFrames == BD_PCM_FRAMES) {
                BDSend(_generation, 2, [NSData dataWithBytes:_pcm length:sizeof _pcm]);
                _pcmFrames = 0;
            }
        }
    }
    if (owner) CFRelease(owner);
    return valid;
}

- (void)close {
    if (_retired) return;
    _retired = YES;
    if (_started) [_stream stopCaptureWithCompletionHandler:nil];
    dispatch_async(_samples, ^{
        if (self->_staticTimer) {
            dispatch_source_cancel(self->_staticTimer);
            self->_staticTimer = nil;
        }
        if (self->_encoder) {
            VTCompressionSessionInvalidate(self->_encoder);
            CFRelease(self->_encoder);
            self->_encoder = NULL;
        }
        if (self->_lastFrame) {
            CVPixelBufferRelease(self->_lastFrame);
            self->_lastFrame = NULL;
        }
    });
}
@end
