// Standalone, synthetic inputs only. No application, wire, SCStream or device startup.
#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

// Keep Capture.m's encoder settings (including its fallback), but make hardware
// mandatory on BOTH attempts. This override is confined to this translation unit.
static BOOL lowLatency;
static NSDictionary *hardwareOnly(CFDictionaryRef options) {
    NSMutableDictionary *spec = [NSMutableDictionary dictionary];
    if (options) [spec addEntriesFromDictionary:(__bridge NSDictionary *)options];
    spec[(__bridge NSString *)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder] = @YES;
    lowLatency = [spec[(__bridge NSString *)kVTVideoEncoderSpecification_EnableLowLatencyRateControl] boolValue];
    return spec;
}
#define VTCompressionSessionCreate(a,w,h,c,spec,...) \
    VTCompressionSessionCreate(a,w,h,c,(__bridge CFDictionaryRef)hardwareOnly(spec),__VA_ARGS__)
#import "../native/Capture.m"
#undef VTCompressionSessionCreate

#define CHECK(test, ...) do { if (!(test)) { fprintf(stderr, "FAIL line %d: ", __LINE__); \
    fprintf(stderr, __VA_ARGS__); fputc('\n', stderr); exit(1); } } while (0)
#define OK(call) do { OSStatus err_ = (call); CHECK(!err_, "%s: %d", #call, (int)err_); } while (0)

enum { W = 1920, H = 1080, FPS = 30, FRAMES = 2 * FPS, KBPS = 4500 };
static double nowMS(void) { return clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1e6; }

// BT.709 video-range color bars with a moving checkerboard and progress strip.
static CVPixelBufferRef pattern(int frame) {
    static const uint8_t yuv[8][3] = {
        {235,128,128}, {219,16,138}, {188,154,16}, {173,42,26},
        {78,214,230}, {63,102,240}, {32,240,118}, {16,128,128}
    };
    NSDictionary *attrs = @{(__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey:@{}};
    CVPixelBufferRef buffer = NULL;
    OK(CVPixelBufferCreate(NULL, W, H, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                           (__bridge CFDictionaryRef)attrs, &buffer));
    OK(CVPixelBufferLockBaseAddress(buffer, 0));
    uint8_t *y = CVPixelBufferGetBaseAddressOfPlane(buffer, 0);
    uint8_t *uv = CVPixelBufferGetBaseAddressOfPlane(buffer, 1);
    const size_t sy = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0);
    const size_t suv = CVPixelBufferGetBytesPerRowOfPlane(buffer, 1);
    CHECK(y && uv && sy >= W && suv >= W, "invalid NV12 layout");
    for (int bar = 0; bar < 8; ++bar) {
        memset(y + bar * W / 8, yuv[bar][0], W / 8);
        for (int x = bar * W / 8; x < (bar + 1) * W / 8; x += 2) {
            uv[x] = yuv[bar][1]; uv[x + 1] = yuv[bar][2];
        }
    }
    for (int row = 1; row < H; ++row) memcpy(y + row * sy, y, W);
    for (int row = 1; row < H / 2; ++row) memcpy(uv + row * suv, uv, W);
    int left = (W - 384) * frame / (FRAMES - 1) & ~1;
    int top = 96 + 22 * abs(frame - FPS);
    for (int row = 0; row < 256; ++row) {
        for (int x = 0; x < 384; x += 32)
            memset(y + (row + top) * sy + left + x, ((x ^ row) & 32) ? 235 : 16, 32);
        if (!(row & 1)) memset(uv + ((row + top) / 2) * suv + left, 128, 384);
    }
    for (int row = H - 32; row < H; ++row) {
        memset(y + row * sy, 16, W);
        memset(y + row * sy, 235, (frame + 1) * W / FRAMES);
        if (!(row & 1)) memset(uv + (row / 2) * suv, 128, W);
    }
    OK(CVPixelBufferUnlockBaseAddress(buffer, 0));
    return buffer;
}

// Inspect the actual Annex B output, independently of the AVCC conversion code.
static BOOL inspectAU(NSData *unit, int frame) {
    const uint8_t *p = unit.bytes;
    size_t size = unit.length;
    BOOL sps = NO, pps = NO, idr = NO, delta = NO;
    CHECK(size >= 5 && size <= BD_PACKET_LIMIT && !memcmp(p, "\0\0\0\1", 4), "frame %d: bad AU", frame);
    for (size_t i = 0; i + 4 < size; ++i) {
        if (p[i] || p[i+1] || p[i+2] || p[i+3] != 1) continue;
        switch (p[i+4] & 31) {
            case 7: sps = YES; break;
            case 8: pps = YES; break;
            case 5: CHECK(sps && pps, "frame %d: IDR without leading SPS/PPS", frame); idr = YES; break;
            case 1: delta = YES; break;
        }
        i += 4;
    }
    CHECK(idr != delta && (frame % FPS != 0 || idr), "frame %d: missing/invalid picture or requested IDR", frame);
    return idr;
}

static int compareDouble(const void *a, const void *b) {
    double x = *(const double *)a, y = *(const double *)b;
    return (x > y) - (x < y);
}

static void testVideo(void) {
    double setup = nowMS();
    VTCompressionSessionRef encoder = createEncoder(W, H, FPS, KBPS);
    CHECK(encoder, "hardware H.264 encoder unavailable or settings rejected");
    setup = nowMS() - setup;
    static NSData *units[FRAMES];
    static double latency[FRAMES], packTime[FRAMES];
    const double start = nowMS();
    // Pace submissions at 30 Hz, without waiting for each callback. No device clock.
    for (int frame = 0; frame < FRAMES; ++frame) {
        @autoreleasepool {
            CVPixelBufferRef image = pattern(frame);
            double delay = start + 1000.0 * frame / FPS - nowMS();
            if (delay > 0) [NSThread sleepForTimeInterval:delay / 1000.0];
            NSDictionary *props = frame % FPS == 0 ? @{(__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame:@YES} : nil;
            double sent = nowMS();
            OSStatus result = VTCompressionSessionEncodeFrameWithOutputHandler(encoder, image,
                CMTimeMake(frame, FPS), CMTimeMake(1, FPS), (__bridge CFDictionaryRef)props, NULL,
                ^(OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
                    @autoreleasepool {
                        double received = nowMS();
                        CHECK(!status && sample && !(flags & kVTEncodeInfo_FrameDropped),
                              "frame %d: status=%d flags=%u", frame, (int)status, (unsigned)flags);
                        if (!frame) {
                            CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sample);
                            NSDictionary *tags = (__bridge NSDictionary *)CMFormatDescriptionGetExtensions(fmt);
                            for (NSString *key in @[(__bridge NSString *)kCMFormatDescriptionExtension_ColorPrimaries,
                                                     (__bridge NSString *)kCMFormatDescriptionExtension_TransferFunction,
                                                     (__bridge NSString *)kCMFormatDescriptionExtension_YCbCrMatrix]) {
                                CHECK([tags[key] isEqual:@"ITU_R_709_2"], "missing BT.709 %s", key.UTF8String);
                            }
                        }
                        units[frame] = annexB(sample);
                        latency[frame] = nowMS() - sent;
                        packTime[frame] = latency[frame] - (received - sent);
                    }
                });
            CVPixelBufferRelease(image);
            CHECK(!result, "frame %d: encode submit failed (%d)", frame, (int)result);
        }
    }
    OK(VTCompressionSessionCompleteFrames(encoder, kCMTimeInvalid));
    double elapsed = nowMS() - start;
    CFTypeRef hardware = NULL;
    OSStatus query = VTSessionCopyProperty(encoder, kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder, NULL, &hardware);
    if (query == kVTPropertyNotSupportedErr) {
        puts("UsingHardware property unsupported; both session creation paths require hardware");
    } else {
        CHECK(!query && hardware && CFEqual(hardware, kCFBooleanTrue), "hardware encoder not confirmed (%d)", (int)query);
    }
    if (hardware) CFRelease(hardware);
    VTCompressionSessionInvalidate(encoder);
    CFRelease(encoder);

    NSMutableData *stream = [NSMutableData data];
    int keys = 0;
    double total = 0, packing = 0;
    for (int i = 0; i < FRAMES; ++i) {
        if (inspectAU(units[i], i)) {
            ++keys;
            printf("frame=%d SPS+PPS+IDR bytes=%zu\n", i, (size_t)units[i].length);
        }
        [stream appendData:units[i]];
        total += latency[i]; packing += packTime[i];
    }
    CHECK(keys < FRAMES && !inspectAU(units[1], 1) && !inspectAU(units[FPS+1], FPS+1), "missing follow-up non-IDR pictures");
    CHECK([stream writeToFile:@"sample.h264" atomically:YES], "cannot save sample.h264");
    double first = latency[0];
    qsort(latency, FRAMES, sizeof(double), compareDouble);
    printf("video PASS hardware=yes mode=%s %dx%d@%d frames=%d idr=%d non_idr=%d bytes=%zu\n",
           lowLatency ? "low-latency" : "baseline-fallback", W, H, FPS, FRAMES, keys, FRAMES - keys, (size_t)stream.length);
    printf("ms setup=%.2f paced_run=%.2f submit_to_annexB(first=%.2f mean=%.2f p95=%.2f max=%.2f) annexB_mean=%.3f\n",
           setup, elapsed, first, total / FRAMES, latency[(FRAMES * 95 + 99) / 100 - 1], latency[FRAMES-1], packing / FRAMES);
}

// In-memory substitute for Wire.m. Only synthetic packets may reach it.
static int packets;
static const float input[] = {-1.25f, -1.f, -0.5f, 0.f, 0.25f, 0.5f, 1.f, 1.25f};
static const int16_t expected[] = {-32768, -32768, -16384, 0, 8192, 16384, 32767, 32767};
bool BDCurrent(uint64_t generation) { return generation == 1; }
void BDError(uint64_t generation, NSString *message) {
    (void)generation;
    CHECK(false, "%s", message.UTF8String);
}
bool BDSend(uint64_t generation, uint8_t kind, NSData *payload) {
#ifdef BD_TEST_VIDEO_SINK
    if (kind == 1) return BD_TEST_VIDEO_SINK(generation, kind, payload);
#endif
    CHECK(BDCurrent(generation) && kind == 2 && payload.length == 3840, "bad PCM packet");
    const uint8_t *p = payload.bytes;
    for (int i = 0; i < 960; ++i, p += 4) {
        int t = packets * 960 + i;
        CHECK((int16_t)(p[0] | (p[1] << 8)) == expected[(t / 7) % 8] &&
              (int16_t)(p[2] | (p[3] << 8)) == expected[(t / 11 + 3) % 8], "bad PCM at frame %d", t);
    }
    ++packets;
    return true;
}

static void testAudio(void) {
    BDCapture *capture = [[BDCapture alloc] initWithConfig:@{@"fps":@(FPS)} generation:1];
    AudioStreamBasicDescription asbd = {
        .mSampleRate = 48000, .mFormatID = kAudioFormatLinearPCM,
        .mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved,
        .mBytesPerPacket = 4, .mFramesPerPacket = 1, .mBytesPerFrame = 4, .mChannelsPerFrame = 2, .mBitsPerChannel = 32
    };
    CMAudioFormatDescriptionRef desc = NULL;
    OK(CMAudioFormatDescriptionCreate(NULL, &asbd, 0, NULL, 0, NULL, NULL, &desc));
    enum { N = 640 };
    for (int base = 0; base < 3 * N; base += N) {
        float l[N], r[N];
        for (int i = 0; i < N; ++i) {
            l[i] = input[((base + i) / 7) % 8];
            r[i] = input[((base + i) / 11 + 3) % 8];
        }
        struct { UInt32 count; AudioBuffer buffers[2]; } list = {2, {{1, sizeof l, l}, {1, sizeof r, r}}};
        CMSampleBufferRef sample = NULL;
        OK(CMAudioSampleBufferCreateWithPacketDescriptions(NULL, NULL, false, NULL, NULL, desc, N,
                                                           CMTimeMake(base, 48000), NULL, &sample));
        OK(CMSampleBufferSetDataBufferFromAudioBufferList(sample, NULL, NULL, 0, (const AudioBufferList *)&list));
        OK(CMSampleBufferSetDataReady(sample));
        CHECK([capture audio:sample], "Capture.m rejected synthetic float stereo");
        CFRelease(sample);
    }
    CFRelease(desc);
    CHECK(packets == 2, "expected 2 audio packets, got %d", packets);
    puts("audio PASS 3x640 planar float -> 2x960 interleaved s16le stereo 48000Hz (20ms each)");
}

int main(void) {
    @autoreleasepool { testVideo(); testAudio(); }
    return 0;
}
